// USD per million tokens. Source: https://platform.claude.com/docs/en/about-claude/pricing
// (checked 2026-12-09). Claude Haiku 5.5 is priced by prompt length: a request whose prompt
// (input + cache writes + cache reads) is over 100,000 tokens pays the second tier for ALL its tokens.
// Gemini runs on the free tier (AI Studio key without billing) → $0; tokens are still recorded.
export interface Rate { input: number; cacheWrite5m: number; cacheWrite1h: number; cacheRead: number; output: number }
interface Tier extends Rate { upTo: number } // inclusive prompt-token bound

export const PRICES: Record<string, Tier[]> = {
  'claude-haiku-5-5': [
    { upTo: 100_000, input: 0.10, cacheWrite5m: 0.125, cacheWrite1h: 0.20, cacheRead: 0.01, output: 0.50 },
    { upTo: Infinity, input: 0.50, cacheWrite5m: 0.625, cacheWrite1h: 1.00, cacheRead: 0.05, output: 2.50 },
  ],
  'claude-sonnet-5-5': [{ upTo: Infinity, input: 2.00, cacheWrite5m: 2.50, cacheWrite1h: 4.00, cacheRead: 0.10, output: 10.00 }],
}
/** An unpriced Claude model (env override) is charged like Claude Fable 5.2 — never under-counted. */
export const UNKNOWN_CLAUDE: Rate = { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.20, output: 40 }

export interface TokenUsage { input: number; output: number; cacheWrite5m?: number; cacheWrite1h?: number; cacheRead?: number }

/** cost = Σ tokens × rate / 1e6, at the tier chosen by the request's whole prompt length. */
export function costUsd(provider: 'anthropic' | 'gemini', model: string, u: TokenUsage): number {
  if (provider === 'gemini') return 0
  const prompt = u.input + (u.cacheWrite5m ?? 0) + (u.cacheWrite1h ?? 0) + (u.cacheRead ?? 0)
  const r: Rate = PRICES[model]?.find(t => prompt <= t.upTo) ?? UNKNOWN_CLAUDE
  return (u.input * r.input + (u.cacheWrite5m ?? 0) * r.cacheWrite5m + (u.cacheWrite1h ?? 0) * r.cacheWrite1h
    + (u.cacheRead ?? 0) * r.cacheRead + u.output * r.output) / 1e6
}
