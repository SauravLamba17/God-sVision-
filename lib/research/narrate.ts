import 'server-only'
// Research Agent — optional AI prose (server). Runs only when an AI provider is configured, the
// question's answer is public (never PORTFOLIO, never private data) and the user's daily AI share
// allows it (lib/ai/usage reserveUser — counted once per call, whichever provider serves it).
// Prose is cached in Postgres under a key with no user data (prose.ts proseCacheKey) and is
// re-validated against the CURRENT facts every time it is served.
import type { FactSheet, Sentence } from './types'
import { AI_LABEL, AI_TIMEOUT_MS, narratable, narrateWith, proseCacheKey, validateProse } from './prose'
import { aiEnabled, generateText } from '@/lib/ai'
import { reserveUser, usageUserId } from '@/lib/ai/usage'
import { cachedAI } from '@/lib/aiCache'

export interface Prose { label: string; provider: string; model: string; fallbackReason?: string; sentences: Sentence[]; generatedAt: number }
const TTL_SECONDS = 3600
const SYSTEM = 'You answer market research questions only from the numbered facts in the user message, following its rules exactly.'

/** AI sentences for this FactSheet, or null (not enabled, not allowed, over budget, failed or rejected). Never throws. */
export async function narrateAnswer(fs: FactSheet, userId: string, ip: string, timeoutMs = AI_TIMEOUT_MS): Promise<Prose | null> {
  if (process.env.NEXT_PHASE === 'phase-production-build' || !narratable(fs) || !aiEnabled()) return null
  type Cached = { text: string; provider: string; model: string; fallbackReason?: string }
  let meta: Omit<Cached, 'text'> | null = null
  const r = await cachedAI<Cached>(proseCacheKey(fs), TTL_SECONDS, async () => {
    const out = await narrateWith(fs, {
      reserve: async () => (await reserveUser(userId, ip)).ok,
      call: async prompt => {
        // Both attempts fit the answer's budget: Gemini (fast, flash-lite) keeps 2.25 s, Claude gets the rest.
        const g = await generateText({ feature: 'research', system: SYSTEM, prompt, maxTokens: 800, userId: usageUserId(userId), timeoutMs: Math.max(1500, timeoutMs - 2500), fallbackTimeoutMs: 2250 })
        if (!g) throw new Error('AI unavailable')
        meta = g.meta
        return g.value
      },
      timeoutMs,
    })
    if (!out.ok) throw new Error(`research prose: ${out.reason}`)
    return { text: out.text, ...meta! }
  }).catch(() => null)
  if (!r) return null
  const v = validateProse(r.data.text, fs) // a cached text must still match today's facts
  return v.ok ? { label: AI_LABEL, provider: r.data.provider, model: r.data.model, fallbackReason: r.data.fallbackReason, sentences: v.sentences, generatedAt: r.generatedAt } : null
}
