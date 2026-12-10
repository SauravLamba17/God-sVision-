import 'server-only'
import { prisma } from '@/lib/prisma'
import { budgetDay } from './config'

// Per-feature daily call cap for background narration (Pacific day), in CachedData
// counters. Sits in front of the provider layer's USD budget and Gemini cap. Only touched when an
// AI call is about to happen — never on ordinary requests.
export async function reserveFeature(feature: string, limit: number): Promise<boolean> {
  if (limit <= 0) return false
  const key = `ai_feature:${budgetDay()}:${feature}`
  try {
    const rows = await prisma.$queryRaw<{ value: string }[]>`
      INSERT INTO "CachedData" ("key", "value", "updatedAt", "expiresAt")
      VALUES (${key}, '1', now(), now() + interval '2 days')
      ON CONFLICT ("key") DO UPDATE
        SET "value" = (("CachedData"."value")::int + 1)::text, "updatedAt" = now()
      RETURNING "value"`
    return Number(rows[0]?.value) <= limit
  } catch {
    return false // fail closed: an unknown count must not spend quota
  }
}
