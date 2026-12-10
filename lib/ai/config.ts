// AI configuration — all from env (see .env.example), with defaults.
//   AI_PROVIDER                 anthropic | gemini | none (default none → deterministic text only, no AI anywhere)
//   AI_FALLBACK                 gemini | none            (default none) — used when the primary can't serve
//   ANTHROPIC_MODEL_FAST        default claude-haiku-5-5  — ⚡ brief, why-it-moved, Market Brain, research
//   ANTHROPIC_MODEL_SMART       default claude-sonnet-5-5 — per-stock analyst only
//   GEMINI_MODEL                default gemini-2.5-flash-lite
//   AI_DAILY_BUDGET_USD         Claude spend per Pacific day, all users + background (default 3.00 ≈ $90/month)
//   AI_USER_DAILY_LIMIT         on-demand AI requests per user AND per IP per Pacific day, both providers (default 20)
//   GEMINI_DAILY_LIMIT          Gemini calls per Pacific day, all features (default 18; free tier is 20)
//   AI_NARRATION_DAILY_LIMIT    why-line narration calls per Pacific day (default 24 = 12 two-hour windows × 2 markets)
//   AI_NARRATION_TTL_SECONDS    how long one narration batch is reused (default 7200)
//   AI_NARRATION_BATCH          movers per call, max 5             (default 5)
//   AI_BRAIN_DAILY_LIMIT        Market Brain prose calls per market per Pacific day (default 6 = one per 4h window)
//   AI_BRAIN_TTL_SECONDS        how long one Market Brain prose is reused          (default 14400 = 4h)
const int = (v: string | undefined, d: number, min: number, max: number) => {
  const n = parseInt(v ?? '', 10)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d
}
const num = (v: string | undefined, d: number, min: number, max: number) => {
  const n = Number(v)
  return v?.trim() && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d
}
const str = (v: string | undefined, d: string) => v?.trim() || d

export const aiConfig = () => ({
  provider: str(process.env.AI_PROVIDER, 'none').toLowerCase(),
  fallback: str(process.env.AI_FALLBACK, 'none').toLowerCase(),
  modelFast: str(process.env.ANTHROPIC_MODEL_FAST, 'claude-haiku-5-5'),
  modelSmart: str(process.env.ANTHROPIC_MODEL_SMART, 'claude-sonnet-5-5'),
  geminiModel: str(process.env.GEMINI_MODEL, 'gemini-2.5-flash-lite'),
  dailyBudgetUsd: num(process.env.AI_DAILY_BUDGET_USD, 3, 0, 1000),
  userDailyLimit: int(process.env.AI_USER_DAILY_LIMIT, 20, 0, 10_000),
  geminiDailyLimit: int(process.env.GEMINI_DAILY_LIMIT, 18, 0, 10_000),
  narrationDailyLimit: int(process.env.AI_NARRATION_DAILY_LIMIT, 24, 0, 10_000),
  narrationTtlSeconds: int(process.env.AI_NARRATION_TTL_SECONDS, 7200, 300, 86_400),
  narrationBatch: int(process.env.AI_NARRATION_BATCH, 5, 1, 5),
  brainDailyLimit: int(process.env.AI_BRAIN_DAILY_LIMIT, 6, 0, 1_000),
  brainTtlSeconds: int(process.env.AI_BRAIN_TTL_SECONDS, 14_400, 900, 86_400),
})

/** The budget day: Pacific, like the rate-limit windows and Gemini's quota reset. */
export const budgetDay = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
