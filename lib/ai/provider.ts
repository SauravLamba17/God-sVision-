import 'server-only'
// The AI provider layer. Every feature calls generateText / generateJSON / streamText here;
// nothing else talks to an AI SDK. Per request:  Claude → Gemini → null (caller shows its
// plain/cached summary). All calls are server-side; keys never leave this module.
//
// Falls back to Gemini when Claude can't serve: billing/credits, 401/403 key problems, 429,
// 529/overloaded, 5xx, timeout or connection failure (streams: only before the first token),
// or today's Claude spend reaching AI_DAILY_BUDGET_USD. Does NOT fall back on our own bugs —
// a 400/404/413/422 request error, a refusal or output that fails its schema — those are
// logged and the caller's plain summary shows. Every result carries provider + model.
import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { GoogleGenAI } from '@google/genai'
import * as z from 'zod/v4'
import { aiConfig, budgetDay } from './config'
import { costUsd, type TokenUsage } from './prices'
import { dbStore, type UsageStore } from './usage'
import { DATA_RULE } from './prompt'
import { track } from '@/lib/feedHealth'

export type Feature = 'brief' | 'analyst' | 'why' | 'brain' | 'research'
export type ProviderName = 'anthropic' | 'gemini'
export interface AIMeta { provider: ProviderName; model: string; fallbackReason?: string }

export interface AIRequest {
  feature: Feature
  /** Feature instructions. DATA_RULE is appended to every system prompt. */
  system: string
  /** The user turn: task text plus dataBlock(...) sections. */
  prompt: string
  maxTokens: number
  /** Account id for on-demand calls (usage rows only — the caller already charged reserveUser). null = background. */
  userId?: string | null
  /** Per attempt; for streams, the wait for the first token. */
  timeoutMs?: number
  /** The Gemini attempt's timeout when it differs (default timeoutMs). */
  fallbackTimeoutMs?: number
}

interface Out<T> { value: T; usage: TokenUsage }
export interface Adapter {
  name: ProviderName
  model(feature: Feature): string
  available(): boolean
  text(req: AIRequest, model: string, signal: AbortSignal): Promise<Out<string>>
  json<T>(req: AIRequest, model: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<Out<T>>
  /** Yields text chunks and keeps `usage` current as it goes, so an aborted stream is still counted. */
  stream(req: AIRequest, model: string, signal: AbortSignal, usage: TokenUsage): AsyncGenerator<string, void>
}

// ── Claude ───────────────────────────────────────────────────────────────────
let anthropicClient: Anthropic | null = null
const claude = () => (anthropicClient ??= new Anthropic({ maxRetries: 1 })) // reads ANTHROPIC_API_KEY

// Low effort. The validated narration features (why, Market Brain, research — every output is
// checked against the evidence, and research has an 8 s budget) run Haiku without thinking;
// Haiku 5.5 accepts disabled thinking at effort ≤ high. The ⚡ brief has no validator, so it
// keeps adaptive thinking (live check: without it Haiku misread a +1.67% move as "lower").
// Sonnet 5.5 rejects disabled thinking, so the analyst keeps adaptive thinking too.
const NO_THINKING: Feature[] = ['why', 'brain', 'research']
const claudeParams = (req: AIRequest, model: string) => ({
  model, max_tokens: req.maxTokens,
  ...(model.startsWith('claude-haiku') && NO_THINKING.includes(req.feature) ? { thinking: { type: 'disabled' as const } } : {}),
  system: `${req.system}\n\n${DATA_RULE}`,
  messages: [{ role: 'user' as const, content: req.prompt }],
})
const claudeUsage = (u: Anthropic.Usage): TokenUsage => ({
  input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite5m: u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0,
  cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
})
class OutputError extends Error {} // refusal / truncated / schema-invalid output: not a provider outage
const textOf = (m: Anthropic.Message) => {
  if (m.stop_reason === 'refusal') throw new OutputError('refusal')
  if (m.stop_reason === 'max_tokens') throw new OutputError('max_tokens reached')
  return m.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('').trim()
}

export const anthropicAdapter: Adapter = {
  name: 'anthropic',
  model: f => f === 'analyst' ? aiConfig().modelSmart : aiConfig().modelFast,
  available: () => !!process.env.ANTHROPIC_API_KEY?.trim(),
  async text(req, model, signal) {
    const m = await track('Claude', () => claude().messages.create({ ...claudeParams(req, model), output_config: { effort: 'low' } }, { signal }))
    return { value: textOf(m), usage: claudeUsage(m.usage) }
  },
  async json(req, model, schema, signal) {
    const m = await track('Claude', () => claude().messages.parse({ ...claudeParams(req, model), output_config: { effort: 'low', format: zodOutputFormat(schema) } }, { signal }))
    textOf(m)
    if (m.parsed_output == null) throw new OutputError('no parsed output')
    return { value: m.parsed_output as z.infer<typeof schema>, usage: claudeUsage(m.usage) }
  },
  async *stream(req, model, signal, usage) {
    const s = claude().messages.stream({ ...claudeParams(req, model), output_config: { effort: 'low' } }, { signal })
    for await (const ev of s) {
      if (ev.type === 'message_start') Object.assign(usage, claudeUsage(ev.message.usage))
      else if (ev.type === 'message_delta') {
        usage.output = ev.usage.output_tokens ?? usage.output
        if (ev.delta.stop_reason === 'refusal') throw new OutputError('refusal')
      } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta' && ev.delta.text) yield ev.delta.text
    }
  },
}

// ── Gemini (free tier) ───────────────────────────────────────────────────────
let geminiClient: GoogleGenAI | null = null
// v1beta: the v1 API rejects systemInstruction ("Developer instruction is not enabled for api version v1").
const gemini = () => (geminiClient ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: 'v1beta' }))
const geminiConfig = (req: AIRequest, signal: AbortSignal) => ({
  systemInstruction: `${req.system}\n\n${DATA_RULE}`, maxOutputTokens: req.maxTokens, temperature: 0.2, abortSignal: signal,
})
const geminiUsage = (u?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number }): TokenUsage =>
  ({ input: u?.promptTokenCount ?? 0, output: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) })

export const geminiAdapter: Adapter = {
  name: 'gemini',
  model: () => aiConfig().geminiModel,
  available: () => !!process.env.GEMINI_API_KEY?.trim(),
  async text(req, model, signal) {
    const r = await track('Gemini', () => gemini().models.generateContent({ model, contents: req.prompt, config: geminiConfig(req, signal) }))
    return { value: (r.text ?? '').trim(), usage: geminiUsage(r.usageMetadata) }
  },
  async json(req, model, schema, signal) {
    const r = await track('Gemini', () => gemini().models.generateContent({
      model, contents: req.prompt,
      config: { ...geminiConfig(req, signal), responseMimeType: 'application/json', responseJsonSchema: z.toJSONSchema(schema) },
    }))
    const parsed = schema.safeParse(JSON.parse(r.text ?? 'null'))
    if (!parsed.success) throw new OutputError('schema mismatch')
    return { value: parsed.data, usage: geminiUsage(r.usageMetadata) }
  },
  async *stream(req, model, signal, usage) {
    const it = await gemini().models.generateContentStream({ model, contents: req.prompt, config: geminiConfig(req, signal) })
    for await (const chunk of it) {
      if (chunk.usageMetadata) Object.assign(usage, geminiUsage(chunk.usageMetadata))
      if (chunk.text) yield chunk.text
    }
  },
}

// ── Fallback rules ───────────────────────────────────────────────────────────
class TimeoutError extends Error { constructor() { super('timeout') } }
// Prepaid credits running out arrives as 402 billing_error, or as a 400 (org spend limit /
// credit balance) whose only signal is the message. ponytail: message wording can change; if it
// does, credit exhaustion degrades to the plain summary (safe), never to a bad Claude call.
const CREDITS = /credit balance|spend limit|billing/i

export type Failure = { fallback: boolean; reason: string }
/** Should a Claude error go to Gemini? Our own bugs don't. */
export function claudeFailure(e: unknown): Failure {
  if (e instanceof TimeoutError || e instanceof Anthropic.APIConnectionTimeoutError) return { fallback: true, reason: 'timeout' }
  if (e instanceof Anthropic.APIUserAbortError) return { fallback: true, reason: 'timeout' }
  if (e instanceof Anthropic.APIConnectionError) return { fallback: true, reason: 'connection' }
  if (e instanceof Anthropic.APIError) {
    const s = e.status
    if (s === 402) return { fallback: true, reason: 'billing (402)' }
    if (s === 429) return { fallback: true, reason: e.errorCode === 'enforced_spend_limit_reached' ? 'spend cap (429)' : 'rate limit (429)' }
    if (s === 529 || e.type === 'overloaded_error') return { fallback: true, reason: 'overloaded (529)' }
    if (s && s >= 500) return { fallback: true, reason: `server error (${s})` }
    if (s === 401 || s === 403) return { fallback: true, reason: `key rejected (${s})` }
    if (s === 400 && CREDITS.test(e.apiMessage ?? e.message)) return { fallback: true, reason: 'credits / spend limit (400)' }
    // A stream error event has no HTTP status: judge it by its type.
    if (!s && (e.type === 'api_error' || e.type === 'rate_limit_error' || e.type === 'timeout_error')) return { fallback: true, reason: `stream ${e.type}` }
    return { fallback: false, reason: `request error ${s ?? ''} ${e.type ?? ''}`.trim() }
  }
  return { fallback: false, reason: e instanceof OutputError ? `output: ${e.message}` : `bug: ${(e as Error)?.message ?? e}` }
}

// ── The chain ────────────────────────────────────────────────────────────────
export interface Deps { anthropic: Adapter; gemini: Adapter; store: UsageStore }
const defaultDeps: Deps = { anthropic: anthropicAdapter, gemini: geminiAdapter, store: dbStore }
let deps = defaultDeps
/** Tests only: swap the adapters/store for mocks. Call with no argument to restore. */
export function _setDepsForTest(d?: Partial<Deps>) { deps = d ? { ...defaultDeps, ...d } : defaultDeps }

function chain(): Adapter[] {
  const cfg = aiConfig()
  const pick = (n: string) => n === 'anthropic' ? deps.anthropic : n === 'gemini' ? deps.gemini : null
  if (!pick(cfg.provider)) return [] // AI_PROVIDER none/unset: no AI anywhere, whatever AI_FALLBACK says
  const list = [pick(cfg.provider), pick(cfg.fallback)].filter((a, i, all): a is Adapter => !!a && all.indexOf(a) === i)
  return list.filter(a => a.available())
}

const DEFAULT_TIMEOUT_MS = 30_000
async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      run(ctl.signal),
      new Promise<never>((_, rej) => { timer = setTimeout(() => { ctl.abort(); rej(new TimeoutError()) }, ms) }),
    ])
  } finally { clearTimeout(timer) }
}

type Attempt = { kind: 'go' } | { kind: 'skip'; reason: string }
/** Budget gates before an attempt: Claude's daily USD budget, Gemini's daily call cap. */
async function gate(a: Adapter, day: string): Promise<Attempt> {
  const cfg = aiConfig()
  if (a.name === 'anthropic') {
    const spent = await deps.store.spentTodayUsd(day).catch(() => Infinity) // unknown spend → don't spend
    return spent >= cfg.dailyBudgetUsd ? { kind: 'skip', reason: 'daily budget reached' } : { kind: 'go' }
  }
  return (await deps.store.reserveGemini(day, cfg.geminiDailyLimit)) ? { kind: 'go' } : { kind: 'skip', reason: 'Gemini daily cap reached' }
}

const building = () => process.env.NEXT_PHASE === 'phase-production-build'

async function run<T>(req: AIRequest, call: (a: Adapter, model: string, signal: AbortSignal) => Promise<Out<T>>, deferRecord = false): Promise<{ value: T; meta: AIMeta } | null> {
  if (building()) return null
  const providers = chain()
  if (!providers.length) return null // AI off: nothing to record
  const day = budgetDay()
  const base = { day, feature: req.feature, userId: req.userId ?? null }
  // Claude is the main provider but has no key: whatever serves is a fallback.
  let fallbackReason: string | undefined = aiConfig().provider === 'anthropic' && !deps.anthropic.available() ? 'Claude key not set' : undefined
  for (const a of providers) {
    const model = a.model(req.feature)
    const g = await gate(a, day)
    if (g.kind === 'skip') { fallbackReason = [fallbackReason, g.reason].filter(Boolean).join('; '); continue }
    try {
      const ms = (a.name === 'gemini' ? req.fallbackTimeoutMs : undefined) ?? req.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const { value, usage } = await withTimeout(ms, s => call(a, model, s))
      const cost = costUsd(a.name, model, usage)
      if (!deferRecord) await deps.store.record({ ...base, provider: a.name, model, inputTokens: usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite5m ?? 0) + (usage.cacheWrite1h ?? 0), outputTokens: usage.output, costUsd: cost, fallbackReason })
      return { value, meta: { provider: a.name, model, ...(a.name === 'gemini' && fallbackReason ? { fallbackReason } : {}) } }
    } catch (e) {
      const f = a.name === 'anthropic' ? claudeFailure(e) : { fallback: false, reason: `gemini: ${(e as Error)?.message ?? e}` }
      if (!f.fallback) {
        console.error(`[AI] ${req.feature}: ${a.name} ${model} failed, no fallback — ${f.reason}`)
        await deps.store.record({ ...base, provider: 'none', model, inputTokens: 0, outputTokens: 0, costUsd: 0, fallbackReason, error: `${a.name}: ${f.reason}`.slice(0, 300) })
        return null
      }
      console.warn(`[AI] ${req.feature}: Claude ${model} → fallback (${f.reason})`)
      fallbackReason = f.reason
    }
  }
  await deps.store.record({ ...base, provider: 'none', model: '-', inputTokens: 0, outputTokens: 0, costUsd: 0, fallbackReason, error: 'no provider could serve' })
  return null
}

/** Plain text, or null → show the plain/cached summary. Never throws. */
export function generateText(req: AIRequest) {
  return run(req, (a, model, s) => a.text(req, model, s)).catch(e => { console.error('[AI] generateText:', e); return null })
}

/** Schema-validated JSON (Claude: structured output; Gemini: JSON schema), or null. Never throws. */
export function generateJSON<T>(req: AIRequest, schema: z.ZodType<T>) {
  return run(req, (a, model, s) => a.json(req, model, schema, s)).catch(e => { console.error('[AI] generateJSON:', e); return null })
}

/**
 * Streamed text. Waits for the first token (fallback is only possible before it), then
 * returns a byte stream plus the provider that is serving it. A failure after the first
 * token ends the stream with a short notice. null → nothing could stream. Never throws.
 */
export async function streamText(req: AIRequest): Promise<{ stream: ReadableStream<Uint8Array>; meta: AIMeta } | null> {
  const enc = new TextEncoder()
  const box: { s?: { gen: AsyncGenerator<string, void>; first: string; ctl: AbortController; model: string; name: ProviderName; usage: TokenUsage } } = {}
  // The first-token race reuses run(): a "value" here is the opened stream.
  const opened = await run<string>(req, async (a, model, signal) => {
    const ctl = new AbortController()
    signal.addEventListener('abort', () => ctl.abort())
    const usage: TokenUsage = { input: 0, output: 0 }
    const gen = a.stream(req, model, ctl.signal, usage)
    const first = await gen.next()
    // A late first token from an attempt that already timed out must not replace the fallback's stream.
    if (signal.aborted) { ctl.abort(); throw new TimeoutError() }
    if (first.done) throw new OutputError('stream ended without text')
    box.s = { gen, first: first.value, ctl, model, name: a.name, usage }
    return { value: first.value, usage: { input: 0, output: 0 } }
  }, true).catch(() => null) // deferred: the one usage row is written when the stream ends
  const s = box.s
  if (!opened || !s) return null
  const day = budgetDay()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // The reader can go away at any time (panel closed): writes are best-effort, the usage row is not.
      const push = (t: string) => { try { controller.enqueue(enc.encode(t)) } catch { /* reader gone */ } }
      push(s.first)
      let error: string | undefined
      try {
        for (;;) {
          const r = await s.gen.next()
          if (r.done) break
          push(r.value)
        }
      } catch (e) {
        error = s.ctl.signal.aborted ? 'cancelled by the reader' : (e as Error)?.message ?? String(e)
        if (!s.ctl.signal.aborted) {
          console.error(`[AI] ${req.feature}: ${s.name} stream broke after the first token — ${error}`)
          push('\n\n— response interrupted —')
        }
      }
      try { controller.close() } catch { /* already cancelled */ }
      const usage = s.usage
      await deps.store.record({
        day, feature: req.feature, userId: req.userId ?? null, provider: s.name, model: s.model,
        inputTokens: usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite5m ?? 0) + (usage.cacheWrite1h ?? 0), outputTokens: usage.output,
        costUsd: costUsd(s.name, s.model, usage), fallbackReason: opened.meta.fallbackReason, ...(error ? { error: `stream: ${error}`.slice(0, 300) } : {}),
      })
    },
    cancel() { s.ctl.abort() },
  })
  return { stream, meta: opened.meta }
}
