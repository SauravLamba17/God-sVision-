/**
 * One-off, idempotent email + role migration (Phase 1 security).
 *
 *   npm run db:migrate-email-role                       report only (no writes)
 *   npm run db:migrate-email-role -- --apply            lowercase emails + add the CHECK constraint
 *   npm run db:migrate-email-role -- --admin <email>    set role = admin for exactly that account
 *
 * Run `npx prisma db push` first (adds User.role / User.sessionVersion).
 * 1. Lists every group of accounts whose emails collide after trim+lowercase.
 *    If there are any, it stops (exit 1) and writes NOTHING — resolve them by hand.
 * 2. --apply: lowercases User.email and PasswordResetToken.email, then adds
 *    CHECK "User_email_lowercase" so a non-normalised email can never be stored again.
 * Prints email prefixes only (first 4 chars), never full addresses.
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')
const adminArg = process.argv.indexOf('--admin')
const ADMIN = adminArg > -1 ? process.argv[adminArg + 1]?.trim().toLowerCase() : undefined
const mask = (e: string | null) => { const [l, d] = (e ?? '?@?').split('@'); return `${l.slice(0, 4)}…@${d}` }

try {
  const users = await prisma.user.findMany({ select: { id: true, email: true, createdAt: true }, orderBy: { createdAt: 'asc' } })
  const groups = new Map<string, typeof users>()
  for (const u of users) if (u.email) { const k = u.email.trim().toLowerCase(); groups.set(k, [...(groups.get(k) ?? []), u]) }
  const collisions = [...groups.values()].filter(g => g.length > 1)
  const pending = users.filter(u => u.email && u.email !== u.email.trim().toLowerCase())
  console.log(`users ${users.length} | need lowercasing ${pending.length} | collision groups ${collisions.length}`)
  for (const g of collisions) console.log('  COLLISION:', g.map(u => `${mask(u.email)} (${u.createdAt.toISOString().slice(0, 10)}, ${u.id.slice(0, 6)}…)`).join('  vs  '))
  if (collisions.length) { console.log('Stopping: resolve the collisions first. Nothing was written.'); process.exit(1) }

  if (APPLY) {
    const u = await prisma.$executeRaw`UPDATE "User" SET "email" = lower(btrim("email")) WHERE "email" <> lower(btrim("email"))`
    const t = await prisma.$executeRaw`UPDATE "PasswordResetToken" SET "email" = lower(btrim("email")) WHERE "email" <> lower(btrim("email"))`
    const has = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_constraint WHERE conname = 'User_email_lowercase'`
    if (!Number(has[0].n)) await prisma.$executeRaw`ALTER TABLE "User" ADD CONSTRAINT "User_email_lowercase" CHECK ("email" IS NULL OR "email" = lower(btrim("email")))`
    console.log(`lowercased: users ${u}, reset tokens ${t} | CHECK User_email_lowercase ${Number(has[0].n) ? 'already present' : 'added'}`)
  }

  if (ADMIN) {
    const r = await prisma.user.updateMany({ where: { email: ADMIN }, data: { role: 'admin' } })
    if (r.count !== 1) { console.log(`--admin: no account ${mask(ADMIN)} (nothing changed)`); process.exit(1) }
    console.log(`--admin: ${mask(ADMIN)} is now admin`)
  }

  const admins = await prisma.user.findMany({ where: { role: 'admin' }, select: { email: true } })
  console.log(`admins now: ${admins.map(a => mask(a.email)).join(', ') || 'none'}`)
} finally {
  await prisma.$disconnect()
}
