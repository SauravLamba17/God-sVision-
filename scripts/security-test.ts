/**
 * Phase 1 security checks.   npm run test:security
 *
 *  1. Units: email normalisation, feed-link sanitising, push-host allowlist,
 *     AI limit keys, sign-up limit value, pre-commit secret scanner.
 *  2. DB: the lowercase-email CHECK constraint; the AI quota (per user, per IP,
 *     global cap) against throwaway counters that are deleted afterwards.
 *  3. Live, LOCAL server only (npm run build && npm run start):
 *     throwaway sign-up via the API (mixed case → stored lowercase, role user),
 *     admin bypass closed (uppercase admin address, new "ADMIN@" accounts, demotion),
 *     password reset ends old sessions, rate limits (and that the sign-up limit
 *     doesn't block normal throwaway creation), push allowlist on the route,
 *     every live feed link is http(s), public-prefix middleware.
 *  Every account is gv-sec-test-<run>-*@example.com and is deleted at the end
 *  (verified). Each rate-limit check uses its own TEST-NET-2 x-forwarded-for
 *  address, so the shared localhost buckets other suites use are never touched.
 */
import crypto from 'node:crypto'
import { PrismaClient } from '@prisma/client'
await import('./serverModules.ts')
const { normalizeEmail } = await import('../lib/email.ts')
const { safeHttpUrl } = await import('../lib/safeUrl.ts')
const { isKnownPushEndpoint } = await import('../lib/pushHosts.ts')
const { LIMITS, hashId } = await import('../lib/rateLimit.ts')
const { reserveOnDemand, DAILY_CAP } = await import('../lib/gemini.ts')
const { hashResetToken } = await import('../lib/resetToken.ts')
const { scanText, envValues, blockedPath } = await import('./secret-scan-staged.mjs')

const BASE = process.env.BASE_URL ?? 'http://localhost:3001'
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) { console.error(`Refusing to run against ${BASE} — local servers only.`); process.exit(2) }

const prisma = new PrismaClient()
const RUN = `${Date.now()}`
const PREFIX = `gv-sec-test-${RUN}`
const PASSWORD = `Sec-${crypto.randomBytes(9).toString('base64url')}`
let total = 0, failed = 0
const check = (ok: boolean, label: string, detail = '') => { total++; if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `  — ${detail}` : ''}`) }
const section = (t: string) => console.log(`\n── ${t}`)
let ipSeq = Math.floor(Math.random() * 200)
const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}` // TEST-NET-2: never a real client

// ── Minimal cookie-jar client ────────────────────────────────────────────────
class Client {
  jar = new Map<string, string>()
  ip = freshIp()
  async req(path: string, init: RequestInit = {}) {
    const res = await fetch(BASE + path, {
      ...init, redirect: 'manual',
      headers: { ...(init.headers as Record<string, string> ?? {}), cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': this.ip },
    })
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const v = kv.slice(i + 1); if (v) this.jar.set(kv.slice(0, i), v); else this.jar.delete(kv.slice(0, i)) }
    return res
  }
  json = (path: string, method: string, body: unknown) => this.req(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  async signIn(email: string, password: string) {
    const { csrfToken } = await (await this.req('/api/auth/csrf')).json()
    const r = await this.req('/api/auth/callback/credentials', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrfToken, email, password, json: 'true' }) })
    return { status: r.status, user: (await this.session())?.user as { email?: string } | undefined }
  }
  session = async () => (await this.req('/api/auth/session')).json().catch(() => null)
}
const register = (c: Client, email: string, password = PASSWORD) => c.json('/api/auth/register', 'POST', { email, password })

// ═══ 1. Units ════════════════════════════════════════════════════════════════
section('1. units')
check(normalizeEmail('  Foo.Bar@EXAMPLE.Com ') === 'foo.bar@example.com', 'normalizeEmail trims and lowercases')

const bad = ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', '/relative/path', '//evil.example/x', '', null, 42]
check(bad.every(u => safeHttpUrl(u) === ''), 'safeHttpUrl rejects javascript:/data:/vbscript:/file:/relative/protocol-relative/non-strings', bad.filter(u => safeHttpUrl(u) !== '').join(' | '))
check(safeHttpUrl(' https://www.reuters.com/a?b=1 ') === 'https://www.reuters.com/a?b=1' && safeHttpUrl('http://example.com/x') === 'http://example.com/x', 'safeHttpUrl keeps http(s) links')

const okHosts = ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://web.push.apple.com/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc', 'https://android.googleapis.com/gcm/send/abc']
const badHosts = ['https://evil.example.com/x', 'https://fcm.googleapis.com.evil.com/x', 'http://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://notify.windows.com.evil.io/x', 'https://evilpush.apple.com/x', 'not a url']
check(okHosts.every(isKnownPushEndpoint), 'push allowlist accepts FCM, Mozilla, Apple, Windows', okHosts.filter(h => !isKnownPushEndpoint(h)).join(' | '))
check(badHosts.every(h => !isKnownPushEndpoint(h)), 'push allowlist rejects other hosts, http, ports, userinfo, look-alikes', badHosts.filter(isKnownPushEndpoint).join(' | '))

check(LIMITS.aiUser('user:abc').id === LIMITS.aiUser('abc').id, "AI per-user limit: 'user:<id>' and '<id>' are one bucket")
check(LIMITS.registerIp('x').max === 20 && LIMITS.registerIp('x').windowSec === 3600, 'sign-up limit is 20 per hour per IP')
check(LIMITS.signInEmail(' A@B.COM ').id === 'a@b.com', 'sign-in email limit keys on the normalised email')

// Fake secrets are assembled at runtime so this file itself never trips gitleaks / the hook.
const fakeAws = 'AKIA' + 'ABCDEFGHIJKLMNOP'
const fakeTok = crypto.randomBytes(18).toString('base64url')
const fakeVal = 'v-' + crypto.randomBytes(12).toString('hex')
check(scanText(`const k = '${fakeAws}'`).length === 1, 'secret scanner: catches an AWS-format key')
check(scanText(`API_TOKEN=${fakeTok}`).length === 1, 'secret scanner: catches a high-entropy TOKEN= value')
check(scanText('const k = process.env.GEMINI_API_KEY\nGEMINI_API_KEY=\nNEXTAUTH_URL=http://localhost:3001').length === 0, 'secret scanner: ignores env reads and empty placeholders')
check(scanText(`x = "${fakeVal}"`, envValues(`MY_SECRET=${fakeVal}`)).some(f => f.startsWith('value of MY_SECRET')), 'secret scanner: catches an exact local env value')
check(blockedPath('.env') && blockedPath('.env.local') && blockedPath('sub/.env.production') && !blockedPath('.env.example') && !blockedPath('lib/env.ts'), 'secret scanner: blocks .env* files except .env.example')

// ═══ 2. DB ═══════════════════════════════════════════════════════════════════
section('2. database')
const upper = await prisma.user.create({ data: { email: `${PREFIX}-UPPER@example.com` } }).then(() => 'stored', e => (e as Error).message)
check(upper !== 'stored' && /User_email_lowercase|check constraint/i.test(upper), 'DB CHECK rejects a non-lowercase email (even bypassing the app)', upper.slice(0, 120))

// AI quota against throwaway counters: test-only global key prefix, unique users/IPs.
const budgetPrefix = `gv_test_budget_${RUN}`
const u1 = `${PREFIX}-ai-u1`, u2 = `${PREFIX}-ai-u2`, u3 = `${PREFIX}-ai-u3`, u4 = `${PREFIX}-ai-u4`
const ipA = `ai-${RUN}-a`, ipB = `ai-${RUN}-b`, ipC = `ai-${RUN}-c`, ipD = `ai-${RUN}-d`
const results: string[] = []
const take = async (u: string, ip: string) => { const r = await reserveOnDemand(u, ip, budgetPrefix); results.push(r.ok ? 'ok' : r.reason); return r }
try {
  for (let i = 0; i < 4; i++) await take(i % 2 ? `user:${u1}` : u1, ipA)            // 4 for u1 (both id spellings)
  const fifth = await take(u1, ipB)                                                    // u1's 5th, other IP
  check(!fifth.ok && fifth.reason === 'user', 'AI quota: a 5th call for the same user is refused (per-user share 4/day)', JSON.stringify(fifth))
  const sameIp = await take(u2, ipA)                                                   // new user, same IP
  check(!sameIp.ok && sameIp.reason === 'user', 'AI quota: a new account from the same IP is refused (per-IP share 4/day)', JSON.stringify(sameIp))
  for (let i = 0; i < 4; i++) await take(u3, ipC)                                       // global: 4 + 4 = 8
  const ninth = await take(u4, ipD)
  check(!ninth.ok && ninth.reason === 'global', `AI quota: the global cap (${DAILY_CAP.ondemand}/day) stops a fresh user once spent`, JSON.stringify(ninth))
  check(results.filter(r => r === 'ok').length === DAILY_CAP.ondemand, `AI quota: exactly ${DAILY_CAP.ondemand} calls granted in total`, results.join(','))
} finally {
  const ids = [u1, u2, u3, u4, ipA, ipB, ipC, ipD].map(hashId)
  await prisma.cachedData.deleteMany({ where: { OR: [{ key: { startsWith: budgetPrefix } }, ...ids.map(h => ({ key: { contains: `:${h}:` } }))] } })
}
check((await prisma.cachedData.count({ where: { key: { startsWith: budgetPrefix } } })) === 0, 'AI quota test counters cleaned up (real budget untouched)')

// ═══ 3. Live ═════════════════════════════════════════════════════════════════
section('3. live (local server)')
let live = true
try { await fetch(BASE + '/auth/signin') } catch { live = false }
if (!live) { check(false, `live checks`, `no server at ${BASE}`) } else {
  // 3a. Throwaway sign-up via the API still works; email normalised; role user.
  const c1 = new Client()
  const mixed = `  ${PREFIX}-Signup@Example.COM `
  const r1 = await register(c1, mixed)
  const row1 = await prisma.user.findUnique({ where: { email: `${PREFIX}-signup@example.com` }, select: { role: true, sessionVersion: true } })
  check(r1.status === 200 && !!row1, 'throwaway sign-up via the API (mixed case + spaces) succeeds', `status ${r1.status}`)
  check(row1?.role === 'user', 'new account is role user')
  check((await register(new Client(), `${PREFIX}-signup@example.com`)).status === 409, 'same address in other casing is the same account (409)')
  const s1 = await c1.signIn(`${PREFIX}-SIGNUP@EXAMPLE.com`, PASSWORD)
  check(s1.user?.email === `${PREFIX}-signup@example.com`, 'sign-in works with any casing of the email', JSON.stringify(s1))

  // 3b. Sign-up limit doesn't block normal throwaway creation: 5 more from one fresh IP.
  const burst = new Client()
  const codes = []
  for (let i = 0; i < 5; i++) codes.push((await register(burst, `${PREFIX}-burst${i}@example.com`)).status)
  check(codes.every(s => s === 200), '5 throwaway sign-ups in a row from one IP all succeed', codes.join(','))

  // 3c. Admin bypass is closed.
  const admin = await prisma.user.findFirst({ where: { role: 'admin' }, select: { email: true } })
  if (admin?.email) {
    const r = await register(new Client(), admin.email.toUpperCase())
    check(r.status === 409, 'signing up as the UPPERCASE admin address is refused (same account)', `status ${r.status}`)
  } else check(false, 'an admin account exists to test against')
  const fake = new Client()
  const fakeEmail = `ADMIN.${PREFIX}@Example.com`
  await register(fake, fakeEmail)
  await fake.signIn(fakeEmail, PASSWORD)
  const fakeRow = await prisma.user.findUnique({ where: { email: normalizeEmail(fakeEmail) }, select: { role: true } })
  check(fakeRow?.role === 'user', 'an "ADMIN.…" sign-up is still role user')
  check((await fake.req('/admin/health')).status === 404, 'non-admin gets 404 on /admin/health')
  check((await fake.req('/api/admin/cache-status')).status === 404, 'non-admin gets 404 on /api/admin/cache-status')
  check((await fake.req('/api/cache-status')).status === 404, 'old /api/cache-status is gone')
  const anon = new Client()
  const anonPage = await anon.req('/admin/health')
  check(anonPage.status === 307 && (anonPage.headers.get('location') ?? '').includes('/auth/signin'), 'signed-out /admin/health redirects to sign-in')
  check((await anon.req('/api/admin/cache-status')).status === 401, 'signed-out /api/admin/cache-status is 401')
  // Promote a throwaway in the DB (fixture), sign in fresh: admin pages open; demote: closed again.
  await prisma.user.update({ where: { email: normalizeEmail(fakeEmail) }, data: { role: 'admin' } })
  const adm = new Client()
  await adm.signIn(fakeEmail, PASSWORD)
  check((await adm.req('/admin/health')).status === 200 && (await adm.req('/api/admin/cache-status')).status === 200, 'a DB role=admin account reaches /admin/health and /api/admin/*')
  await prisma.user.update({ where: { email: normalizeEmail(fakeEmail) }, data: { role: 'user' } })
  check((await adm.req('/admin/health')).status === 404 && (await adm.req('/api/admin/cache-status')).status === 404, 'demoted in the DB → admin pages closed at once (stale cookie role ignored)')

  // 3d. Password reset ends every existing session.
  const victim = new Client(), thief = new Client()
  const vEmail = `${PREFIX}-reset@example.com`
  await register(victim, vEmail)
  await victim.signIn(vEmail, PASSWORD); await thief.signIn(vEmail, PASSWORD)
  check((await thief.req('/api/watchlist')).status === 200, 'second session works before the reset')
  const raw = crypto.randomBytes(32).toString('hex')
  await prisma.passwordResetToken.create({ data: { email: vEmail, token: hashResetToken(raw), expiresAt: new Date(Date.now() + 3600_000) } })
  const NEW_PW = `New-${crypto.randomBytes(9).toString('base64url')}`
  const rr = await victim.json('/api/auth/reset-password', 'POST', { token: raw, newPassword: NEW_PW })
  check(rr.status === 200, 'reset with a valid token succeeds', `status ${rr.status}`)
  check((await thief.req('/api/watchlist')).status === 401, 'old session is rejected after the reset (401)')
  check(!(await thief.session())?.user, 'old session no longer resolves to a user')
  check(!(await new Client().signIn(vEmail, PASSWORD)).user, 'old password no longer signs in')
  check((await new Client().signIn(vEmail, NEW_PW)).user?.email === vEmail, 'new password signs in')

  // 3e. Rate limits (each on its own fresh IP; bad bodies so nothing is created).
  const spam = async (n: number, fn: (c: Client) => Promise<Response>) => { const c = new Client(); const s: number[] = []; for (let i = 0; i < n; i++) s.push((await fn(c)).status); return s }
  const reg = await spam(21, c => c.json('/api/auth/register', 'POST', { email: 'not-an-email', password: 'x' }))
  check(reg.slice(0, 20).every(s => s === 400) && reg[20] === 429, 'sign-up: 20/hour per IP, the 21st is 429', reg.join(','))
  const rst = await spam(21, c => c.json('/api/auth/reset-password', 'POST', { token: '', newPassword: '' }))
  check(rst.slice(0, 20).every(s => s === 400) && rst[20] === 429, 'reset-password: 20/hour per IP, the 21st is 429', rst.join(','))
  const fgt = await spam(11, c => c.json('/api/auth/forgot-password', 'POST', { email: 'not-an-email' }))
  check(fgt.slice(0, 10).every(s => s === 400) && fgt[10] === 429, 'forgot-password: 10/hour per IP, the 11th is 429', fgt.join(','))
  const sgn = await spam(21, async c => { const { csrfToken } = await (await c.req('/api/auth/csrf')).json(); return c.req('/api/auth/callback/credentials', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrfToken, email: `${PREFIX}-nobody${Math.random()}@example.com`, password: 'wrong-password', json: 'true' }) }) })
  check(sgn.slice(0, 20).every(s => s !== 429) && sgn[20] === 429, 'sign-in: 20 per 15 min per IP, the 21st is 429', sgn.join(','))

  // 3f. Push allowlist on the route.
  const keys = { p256dh: `sec-p256dh-${RUN}`, auth: `sec-auth-${RUN}` }
  check((await c1.json('/api/push/subscribe', 'POST', { endpoint: 'https://evil.example.com/collect', keys })).status === 400, 'push subscribe rejects a non-push-service endpoint (400)')
  check((await c1.json('/api/push/subscribe', 'POST', { endpoint: 'https://169.254.169.254/latest/meta-data', keys })).status === 400, 'push subscribe rejects a metadata-IP endpoint (400)')
  check((await c1.json('/api/push/subscribe', 'POST', { endpoint: `https://fcm.googleapis.com/fcm/send/${PREFIX}`, keys })).status === 200, 'push subscribe accepts an FCM endpoint')

  // 3g. Every link the live feeds hand to the page is http(s) (or empty).
  const links: string[] = []
  for (const p of ['/api/news', '/api/india/news', '/api/centralbanks', '/api/insiders', '/api/earthquakes']) {
    const j = await (await c1.req(p)).json().catch(() => null)
    JSON.stringify(j, (k, v) => { if ((k === 'url' || k === 'link') && typeof v === 'string') links.push(v); return v })
  }
  const unsafe = links.filter(u => u !== '' && !/^https?:\/\//i.test(u))
  check(links.length > 20 && unsafe.length === 0, `all ${links.length} live feed links are http(s)`, unsafe.slice(0, 3).join(' | '))

  // 3h. Public prefixes only match whole path segments.
  check((await anon.req('/api/publicx')).status === 401, '/api/publicx is not public (401)')
  const authors = await anon.req('/authors')
  check(authors.status === 307 && (authors.headers.get('location') ?? '').includes('/auth/signin'), '/authors is not public (redirects to sign-in)')
  check((await anon.req('/favicon.svg')).status === 200 && (await anon.req('/auth/signin')).status === 200, 'real public paths still open (favicon, sign-in)')
}

// ═══ Cleanup ═════════════════════════════════════════════════════════════════
section('cleanup')
const del = await prisma.user.deleteMany({ where: { email: { startsWith: PREFIX.toLowerCase() } } })
await prisma.user.deleteMany({ where: { email: { startsWith: `admin.${PREFIX}` } } })
await prisma.passwordResetToken.deleteMany({ where: { email: { startsWith: PREFIX.toLowerCase() } } })
const left = await prisma.user.count({ where: { OR: [{ email: { startsWith: PREFIX.toLowerCase() } }, { email: { startsWith: `admin.${PREFIX}` } }] } })
check(left === 0, `throwaway accounts deleted (${del.count} + admin fixture), none left`)
await prisma.$disconnect()
console.log(`\n${total - failed}/${total} checks passed`)
process.exit(failed ? 1 : 0)
