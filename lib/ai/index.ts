import 'server-only'
// Background AI narration (why-it-moved lines, Market Brain prose). Both only REWRITE evidence
// computed in code; both go through lib/ai/provider (Claude → Gemini → deterministic text),
// count toward the global Claude USD budget, and never toward any user's cap.
import * as z from 'zod/v4'
import { aiConfig } from './config'
import { generateJSON, generateText } from './provider'
import { dataBlock } from './prompt'
import { reserveFeature } from './budget'
import { cachedAI } from '@/lib/aiCache'
import type { Explanation, Market, Snapshot } from '@/lib/evidence/types'
import { BANNED } from '@/lib/evidence/summary'
import { needsRecompute } from '@/lib/evidence/freshness'
import type { Brain } from '@/lib/brain/types'
import type { BrainText } from '@/lib/brain/text'
import { narrationInput, validBrainNarration } from '@/lib/brain/narration'

export { generateText, generateJSON, streamText } from './provider'
export type { AIMeta } from './provider'

/** Is any AI provider configured? (AI_PROVIDER, plus at least the key for it or its fallback.) */
export function aiEnabled(): boolean {
  const { provider, fallback } = aiConfig()
  const has = (p: string) => (p === 'anthropic' && !!process.env.ANTHROPIC_API_KEY?.trim()) || (p === 'gemini' && !!process.env.GEMINI_API_KEY?.trim())
  return (provider === 'anthropic' || provider === 'gemini') && (has(provider) || has(fallback))
}

const WHY_SYSTEM = `You rewrite market evidence into short, fluent sentences for a trading terminal.
Rules — follow exactly:
- Use ONLY the evidence given for each item. Do not add any cause, fact, number, company or event that is not in it.
- The evidence shows correlation, not proof. Use "moved with", "coincides with", "alongside", "related". Never write "because", "caused", "due to", "driven by", "thanks to", "triggered", "sparked" or "fuelled".
- Do not state the item's own price or percentage move (the screen shows it live). Other figures may be quoted exactly as given.
- If the evidence says no clear driver was found, say so plainly.
- One or two sentences, at most 220 characters, per item. Return one entry per item id.`

const BRAIN_SYSTEM = `You turn a market summary built from data into one short, fluent paragraph for a trading terminal.
Rules — follow exactly:
- Use ONLY the facts given. Do not add any cause, fact, company, sector, country or event that is not in them.
- Write NO numbers at all — no percentages, levels, counts, dates or times. The screen shows every figure live. Names like "S&P 500", "Nifty 50" or "US 10-year yield" are fine.
- Correlation, not proof: use "moved with", "coincides with", "alongside", "related". Never write "because", "caused", "due to", "driven by", "thanks to", "triggered", "sparked" or "fuelled".
- No predictions, expectations, outlooks, price targets or advice: never "will", "could", "may", "might", "expect", "likely", "should", "buy", "sell", "opportunity".
- Plain text, 2–4 sentences, at most 600 characters.`

/** The Market Brain prose request (exported for tests and debugging). */
export const brainRequest = (brain: Brain, text: BrainText) => ({
  feature: 'brain' as const, system: BRAIN_SYSTEM, maxTokens: 800,
  prompt: `Write the paragraph from these facts.\n\n${dataBlock('facts', narrationInput(brain, text), 8000)}`,
})

const WhyOut = z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) })

/** Reject narration that breaks the rules; the deterministic summary shows instead. */
export function validNarration(text: unknown, e: Explanation): text is string {
  if (typeof text !== 'string') return false
  const t = text.trim()
  if (t.length < 10 || t.length > 260 || BANNED.test(t)) return false
  // Must not restate the item's own move (it would go stale; the screen shows it live).
  const own = Math.abs(e.snapshot.changePct).toFixed(1)
  if (new RegExp(`(?<![\\d.])${own.replace('.', '\\.')}\\s?%`).test(t)) return false
  return true
}

interface Batch { items: Record<string, { text: string; snapshot: Snapshot }>; provider: string; model: string; fallbackReason?: string }

/**
 * Optional AI narration for the biggest movers: one call per window for up to
 * AI_NARRATION_BATCH items, cached in Postgres for AI_NARRATION_TTL_SECONDS.
 * Attached only where the cached narration's snapshot still matches the live
 * evidence (same direction, ≤1.5pt drift). Never throws.
 */
export async function narrateExplanations(market: Market, explanations: Record<string, Explanation>): Promise<void> {
  // Never during `next build` (ISR prerender) — it would spend budget on every deploy.
  if (process.env.NEXT_PHASE === 'phase-production-build' || !aiEnabled()) return
  const cfg = aiConfig()
  const picks = Object.values(explanations).filter(e => e.kind === 'stock')
    .sort((a, b) => Math.abs(b.snapshot.changePct) - Math.abs(a.snapshot.changePct)).slice(0, cfg.narrationBatch)
  if (!picks.length) return

  const windowStart = Math.floor(Date.now() / 1000 / cfg.narrationTtlSeconds)
  const result = await cachedAI<Batch>(`ai:why:v2:${market}:${windowStart}`, cfg.narrationTtlSeconds, async () => {
    if (!(await reserveFeature('why', cfg.narrationDailyLimit))) throw new Error('AI narration daily limit reached')
    const items = picks.map(e => ({
      id: e.id, name: e.name, direction: e.snapshot.changePct >= 0 ? 'up' : 'down',
      drivers: e.drivers.map(d => ({ label: d.label, evidence: d.evidence })),
    }))
    const r = await generateJSON({
      feature: 'why', system: WHY_SYSTEM, maxTokens: 1500,
      prompt: `Rewrite the evidence for each item below.\n\n${dataBlock('evidence', items, 8000)}`,
    }, WhyOut)
    if (!r) throw new Error('AI narration unavailable')
    const texts = Object.fromEntries(r.value.items.map(i => [i.id, i.text]))
    const out: Batch['items'] = {}
    for (const e of picks) if (validNarration(texts[e.id], e)) out[e.id] = { text: texts[e.id].trim(), snapshot: e.snapshot }
    return { items: out, provider: r.meta.provider, model: r.meta.model, fallbackReason: r.meta.fallbackReason }
  }).catch(() => null)
  if (!result) return

  for (const [id, n] of Object.entries(result.data.items)) {
    const e = explanations[id]
    if (e && !needsRecompute(n.snapshot, e.snapshot.changePct)) {
      // Provider/model stay in the cached batch (server-side); the public narration has text only.
      e.narration = { text: n.text, generatedAt: result.generatedAt, snapshot: n.snapshot }
    }
  }
}

/**
 * Optional AI prose for one market's Market Brain: at most one call per
 * AI_BRAIN_TTL_SECONDS window and AI_BRAIN_DAILY_LIMIT per market per day,
 * cached in Postgres and shared by all users. Rejected prose (causes, numbers,
 * predictions, entities not in the evidence) is never shown. Never throws.
 */
export async function narrateBrain(brain: Brain, text: BrainText): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build' || !aiEnabled()) return
  const cfg = aiConfig()
  const windowStart = Math.floor(Date.now() / 1000 / cfg.brainTtlSeconds)
  type Prose = { text: string; provider: string; model: string; fallbackReason?: string; snapshot: Brain['snapshot'] }
  const result = await cachedAI<Prose>(`ai:brain:v2:${brain.market}:${windowStart}`, cfg.brainTtlSeconds, async () => {
    if (!(await reserveFeature(`brain-${brain.market}`, cfg.brainDailyLimit))) throw new Error('AI brain daily limit reached')
    const r = await generateText(brainRequest(brain, text))
    if (!r) throw new Error('AI brain prose unavailable')
    if (!validBrainNarration(r.value, brain, text)) {
      console.warn(`[AI] brain prose (${r.meta.provider}) rejected by the evidence rules: ${String(r.value).slice(0, 300)}`)
      throw new Error('AI brain prose rejected by the evidence rules')
    }
    return { text: r.value.trim(), provider: r.meta.provider, model: r.meta.model, fallbackReason: r.meta.fallbackReason, snapshot: brain.snapshot }
  }).catch(() => null)
  if (result) brain.narration = { text: result.data.text, snapshot: result.data.snapshot, generatedAt: result.generatedAt } // no provider/model in public data
}
