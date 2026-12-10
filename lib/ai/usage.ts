// AI spend and quota, in Postgres so it survives restarts and is shared by every
// Vercel instance:
//   AiUsage rows      one per AI request (provider, model, tokens, cost, fallback reason);
//                     the Claude daily USD budget is the SUM of today's anthropic rows.
//   CachedData "gemini_budget:<day>:all"   atomic Gemini call counter (free-tier cap).
//   rl:ai-user / rl:ai-ip (lib/rateLimit)  per-user and per-IP on-demand requests per day.
import { prisma } from '@/lib/prisma'
import { checkLimits, LIMITS } from '@/lib/rateLimit'

export interface UsageRow {
  day: string; feature: string; userId: string | null
  provider: 'anthropic' | 'gemini' | 'none'; model: string
  inputTokens: number; outputTokens: number; costUsd: number
  fallbackReason?: string; error?: string
}

export interface UsageStore {
  /** Claude dollars recorded for this budget day. */
  spentTodayUsd(day: string): Promise<number>
  /** Counts one Gemini call; false once the day's cap is used. Fails closed. */
  reserveGemini(day: string, limit: number): Promise<boolean>
  record(row: UsageRow): Promise<void>
}

export const dbStore: UsageStore = {
  async spentTodayUsd(day) {
    // ponytail: read-then-call, so concurrent calls can overshoot by their own cost (≈ cents at
    // these max_tokens). An atomic reserve-then-settle counter is the upgrade if traffic grows.
    const r = await prisma.aiUsage.aggregate({ _sum: { costUsd: true }, where: { day, provider: 'anthropic' } })
    return r._sum.costUsd ?? 0
  },
  async reserveGemini(day, limit) {
    if (limit <= 0) return false
    const key = `gemini_budget:${day}:all`
    try {
      const rows = await prisma.$queryRaw<{ value: string }[]>`
        INSERT INTO "CachedData" ("key", "value", "updatedAt", "expiresAt")
        VALUES (${key}, '1', now(), now() + interval '2 days')
        ON CONFLICT ("key") DO UPDATE
          SET "value" = (("CachedData"."value")::int + 1)::text, "updatedAt" = now()
        RETURNING "value"`
      return Number(rows[0]?.value) <= limit
    } catch (e) {
      console.error('[AI] Gemini budget check failed — refusing call:', (e as Error).message)
      return false
    }
  },
  async record(row) {
    await prisma.aiUsage.create({ data: row }).catch(e => console.error('[AI] usage record failed:', (e as Error).message))
  },
}

export type UserGate = { ok: true } | { ok: false; reason: 'user'; retryAfter?: number }

/**
 * The ONE gate for on-demand AI (⚡ brief, per-stock analyst, research prose): the user's
 * daily share and their IP's daily share (AI_USER_DAILY_LIMIT each), counted once per
 * request whichever provider serves it. Background narration never calls this.
 * `user` may be 'user:<id>' or the raw id (LIMITS.aiUser treats both the same).
 */
export async function reserveUser(user: string, ip?: string): Promise<UserGate> {
  const rl = await checkLimits([LIMITS.aiUser(user), ...(ip ? [LIMITS.aiIp(ip)] : [])])
  return rl.ok ? { ok: true } : { ok: false, reason: 'user', retryAfter: rl.retryAfter }
}

/** 'user:<id>' or a raw account id → '<id>'; anonymous ('ip:…') callers are not stored. */
export const usageUserId = (id?: string | null) => !id || id.startsWith('ip:') ? null : id.replace(/^user:/, '')
