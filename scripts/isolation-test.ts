/**
 * Two-account isolation test for every user-owned API route.
 *
 *   npm run build && npm run start      (in another terminal)
 *   npm run test:isolation              (BASE_URL defaults to http://localhost:3001)
 *
 * Registers throwaway accounts A and B, has A create one item of every
 * user-owned resource, then checks B can't see, change or delete any of it,
 * and that every user-owned route answers 401 without a session. Always
 * deletes both accounts and their rows, verifies nothing is left, and exits
 * non-zero on any failure.
 *
 * Runs with Node's built-in type stripping (Node >= 23.6) — erasable TS only.
 * Talks to the real database via Prisma (for setup ids and survival checks),
 * so it refuses to run against anything but a local server.
 */
import crypto from 'node:crypto'
import { PrismaClient } from '@prisma/client'

const BASE = process.env.BASE_URL ?? 'http://localhost:3001'
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run against ${BASE} — local servers only.`)
  process.exit(2)
}

const prisma = new PrismaClient()
const RUN = `${Date.now()}`
const EMAIL_A = `gv-iso-a-${RUN}@example.com`
const EMAIL_B = `gv-iso-b-${RUN}@example.com`
const PASSWORD = `Iso-${crypto.randomBytes(9).toString('base64url')}`
const TICKER = 'ISOTST'
// A browser push-service host: /api/push/subscribe only accepts those (lib/pushHosts.ts).
const ENDPOINT_A = `https://fcm.googleapis.com/fcm/send/gv-iso-${RUN}-a`
const A_KEYS = { p256dh: `iso-p256dh-${RUN}`, auth: `iso-auth-${RUN}` }

type Row = { check: string; expected: string; actual: string; pass: boolean }
const rows: Row[] = []
const record = (check: string, expected: string, actual: string, pass: boolean) => rows.push({ check, expected, actual, pass })

// ── Minimal cookie-jar client ────────────────────────────────────────────────
class Client {
  jar = new Map<string, string>()
  async req(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers)
    if (this.jar.size) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const res = await fetch(BASE + path, { ...init, headers, redirect: 'manual' })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      const i = pair.indexOf('=')
      const name = pair.slice(0, i)
      const value = pair.slice(i + 1)
      if (value) this.jar.set(name, value); else this.jar.delete(name)
    }
    return res
  }
  json(path: string, method: string, body: unknown) {
    return this.req(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  }
}

async function signUp(email: string): Promise<Client> {
  const c = new Client()
  const reg = await c.json('/api/auth/register', 'POST', { email, password: PASSWORD })
  if (!reg.ok) throw new Error(`register ${email}: ${reg.status} ${await reg.text()}`)
  const { csrfToken } = await (await c.req('/api/auth/csrf')).json()
  await c.req('/api/auth/callback/credentials', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrfToken, email, password: PASSWORD, json: 'true' }),
  })
  const session = await (await c.req('/api/auth/session')).json()
  if (session?.user?.email !== email) throw new Error(`sign-in failed for ${email}`)
  return c
}

async function run() {
  const A = await signUp(EMAIL_A)
  const B = await signUp(EMAIL_B)
  const userA = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL_A } })

  // ── A creates one of everything ───────────────────────────────────────────
  await A.json('/api/watchlist', 'POST', { ticker: TICKER, name: 'Isolation A', note: 'owned-by-A' })
  await A.json('/api/portfolio', 'POST', { ticker: TICKER, name: 'Isolation A', quantity: 1, buyPrice: 1, buyDate: '2026-01-02' })
  await A.json('/api/alerts', 'POST', { type: 'price', ticker: TICKER, condition: 'above', targetPrice: 999999 })
  await A.json('/api/alerts', 'POST', { type: 'news', keyword: `iso-${RUN}` })
  await A.json('/api/transactions', 'POST', { ticker: TICKER, type: 'BUY', quantity: 1, price: 1, date: '2026-01-02', notes: 'owned-by-A' })
  await A.json('/api/push/subscribe', 'POST', { endpoint: ENDPOINT_A, keys: A_KEYS })
  const keyA: string = (await (await A.req('/api/user/gv-key')).json()).key

  const owned = async () => ({
    watch: await prisma.watchlist.findFirst({ where: { userId: userA.id, ticker: TICKER } }),
    holding: await prisma.portfolioHolding.findFirst({ where: { userId: userA.id } }),
    price: await prisma.priceAlert.findFirst({ where: { userId: userA.id } }),
    news: await prisma.newsAlert.findFirst({ where: { userId: userA.id } }),
    tx: await prisma.transaction.findFirst({ where: { userId: userA.id } }),
    push: await prisma.pushSubscription.findUnique({ where: { endpoint: ENDPOINT_A } }),
    keyHash: (await prisma.user.findUnique({ where: { id: userA.id } }))?.sheetsKeyHash ?? null,
  })
  const a = await owned()
  const created = Object.entries(a).filter(([, v]) => !v).map(([k]) => k)
  record('A created every resource', 'all 7 present', created.length ? `missing: ${created.join(', ')}` : 'all 7 present', created.length === 0)
  if (created.length) return
  const keyHashA = a.keyHash

  // ── B reads (list endpoints) ──────────────────────────────────────────────
  const listed = async (path: string) => JSON.stringify(await (await B.req(path)).json())
  const bWatch = await listed('/api/watchlist')
  record('B GET /api/watchlist', 'no A item', bWatch.includes('owned-by-A') ? 'A item visible' : 'no A item', !bWatch.includes('owned-by-A'))
  const bPort = await listed('/api/portfolio')
  record('B GET /api/portfolio', 'no A item', bPort.includes(`"id":${a.holding!.id},`) ? 'A item visible' : 'no A item', !bPort.includes(`"id":${a.holding!.id},`))
  const bAlerts = await listed('/api/alerts')
  const alertLeak = bAlerts.includes(`iso-${RUN}`) || bAlerts.includes(`"id":${a.price!.id},`)
  record('B GET /api/alerts', 'no A item', alertLeak ? 'A item visible' : 'no A item', !alertLeak)
  const bCheck = await listed('/api/alerts?check=prices')
  record('B GET /api/alerts?check=prices', 'no A item', bCheck.includes(TICKER) ? 'A item visible' : 'no A item', !bCheck.includes(TICKER))
  const bCheck2 = await (await B.req('/api/alerts/check')).json()
  record('B GET /api/alerts/check', 'checked 0', `checked ${bCheck2.checked}`, bCheck2.checked === 0)
  const bTx = await listed('/api/transactions')
  record('B GET /api/transactions', 'no A item', bTx.includes('owned-by-A') ? 'A item visible' : 'no A item', !bTx.includes('owned-by-A'))
  const bKey = await (await B.req('/api/user/gv-key')).json()
  record('B GET /api/user/gv-key', "not A's key", bKey.key === keyA ? "A's key returned" : "own key only", bKey.key !== keyA)

  // Portfolio stress test: each user's result is built from their own holdings only.
  const stress = async (c: Client) => {
    const r = await c.json('/api/scenario/portfolio', 'POST', { preset: 'oil-up' })
    return { status: r.status, cc: r.headers.get('cache-control'), body: await r.text() }
  }
  // A also holds a covered stock (XOM, unusual size) so A's result has a weighted line to protect.
  await A.json('/api/portfolio', 'POST', { ticker: 'XOM', name: 'Isolation A', quantity: 7.3125, buyPrice: 11.875, buyDate: '2026-01-02' })
  // B holds a different covered stock: both requests go through the shared (public, ticker-keyed) price lookup.
  await B.json('/api/portfolio', 'POST', { ticker: 'MPC', name: 'Isolation B', quantity: 3.5, buyPrice: 9.25, buyDate: '2026-01-02' })
  const aStress = await stress(A), bStress = await stress(B)
  const aLine = (() => { try { return JSON.parse(aStress.body).data?.lines?.find((l: any) => l.symbol === 'XOM') } catch { return null } })()
  record('A POST /api/scenario/portfolio — XOM weighted and labelled', 'value or cost label', aLine ? aLine.weightNote : 'no XOM line', !!aLine && /^weighted by (current value|cost)/.test(aLine.weightNote))
  record('A POST /api/scenario/portfolio — own holdings', 'own ticker', aStress.body.includes(TICKER) ? 'own ticker' : `missing (${aStress.status})`, aStress.status === 200 && aStress.body.includes(TICKER))
  const bHoldings = (() => { try { return JSON.parse(bStress.body).data?.holdings } catch { return 'unparsable' } })()
  record('B POST /api/scenario/portfolio — only B’s own holding, no A holding or result', 'own MPC only, 1 holding', bStress.body.includes(TICKER) || bStress.body.includes('XOM') ? 'A item visible' : `${bStress.body.includes('MPC') ? 'own MPC' : 'MPC missing'}, ${bHoldings} holding(s)`, bStress.status === 200 && !bStress.body.includes(TICKER) && !bStress.body.includes('XOM') && !bStress.body.includes('7.3125') && bStress.body.includes('MPC') && bHoldings === 1)
  record('A POST /api/scenario/portfolio — no B holding', 'no MPC', aStress.body.includes('MPC') || aStress.body.includes('9.25') ? 'B item visible' : 'no MPC', !aStress.body.includes('MPC') && !aStress.body.includes('9.25'))
  record('POST /api/scenario/portfolio Cache-Control', 'private, no-store', `${aStress.cc} | ${bStress.cc}`, aStress.cc === 'private, no-store' && bStress.cc === 'private, no-store')

  // Research Agent: a portfolio question reads only the asker's holdings; public answers carry no user data.
  const research = async (c: Client, question: string, market = 'US') => {
    const r = await c.json('/api/research', 'POST', { question, market })
    return { status: r.status, cc: r.headers.get('cache-control'), body: await r.text() }
  }
  const aPf = await research(A, 'how is my portfolio doing'), bPf = await research(B, 'what happens to my holdings if oil jumps')
  record('A POST /api/research (portfolio) — own holdings, no B holding', 'XOM, no MPC', `${aPf.status} ${aPf.body.includes('XOM') ? 'XOM' : 'no XOM'}, ${aPf.body.includes('MPC') ? 'MPC VISIBLE' : 'no MPC'}`,
    aPf.status === 200 && aPf.body.includes('XOM') && !aPf.body.includes('MPC') && !aPf.body.includes('9.25'))
  record('B POST /api/research (portfolio) — never A’s holdings', 'MPC only', `${bPf.status} ${bPf.body.includes('MPC') ? 'MPC' : 'no MPC'}, ${[TICKER, 'XOM', '7.3125'].filter(x => bPf.body.includes(x)).join('/') || 'no A item'}`,
    bPf.status === 200 && bPf.body.includes('MPC') && ![TICKER, 'XOM', '7.3125', '11.875'].some(x => bPf.body.includes(x)))
  record('POST /api/research (portfolio) Cache-Control', 'private, no-store', `${aPf.cc} | ${bPf.cc}`, aPf.cc === 'private, no-store' && bPf.cc === 'private, no-store')
  const aPub = await research(A, 'what if oil jumps 20%'), bPub = await research(B, 'what if oil jumps 20%')
  const userData = [EMAIL_A, EMAIL_B, userA.id, TICKER, '7.3125', '11.875', '9.25']
  const strip = (b: string) => { try { const j = JSON.parse(b); delete j.timings; return JSON.stringify(j) } catch { return b } }
  record('POST /api/research (public) — no user data, same answer for A and B', 'identical, no user data', `${aPub.status}/${bPub.status} ${strip(aPub.body) === strip(bPub.body) ? 'identical' : 'DIFFERENT'}, ${userData.filter(x => aPub.body.includes(x) || bPub.body.includes(x)).join('/') || 'no user data'}`,
    aPub.status === 200 && strip(aPub.body) === strip(bPub.body) && !userData.some(x => aPub.body.includes(x) || bPub.body.includes(x)))

  // ── B writes against A's items ────────────────────────────────────────────
  const denied = (s: number) => s === 403 || s === 404
  const attack = async (label: string, res: Response, survived: () => Promise<boolean>) => {
    const ok = await survived()
    record(`B ${label} — A's item survives`, 'survives', ok ? 'survives' : 'CHANGED/DELETED', ok)
    record(`B ${label} — status`, '403/404', String(res.status), denied(res.status))
  }
  await attack(`DELETE /api/portfolio?id=${a.holding!.id}`, await B.req(`/api/portfolio?id=${a.holding!.id}`, { method: 'DELETE' }),
    async () => !!(await prisma.portfolioHolding.findUnique({ where: { id: a.holding!.id } })))
  await attack(`DELETE /api/alerts?id=${a.price!.id}&type=price`, await B.req(`/api/alerts?id=${a.price!.id}&type=price`, { method: 'DELETE' }),
    async () => !!(await prisma.priceAlert.findUnique({ where: { id: a.price!.id } })))
  await attack(`DELETE /api/alerts?id=${a.news!.id}&type=news`, await B.req(`/api/alerts?id=${a.news!.id}&type=news`, { method: 'DELETE' }),
    async () => !!(await prisma.newsAlert.findUnique({ where: { id: a.news!.id } })))
  await attack(`DELETE /api/transactions?id=${a.tx!.id}`, await B.req(`/api/transactions?id=${a.tx!.id}`, { method: 'DELETE' }),
    async () => !!(await prisma.transaction.findUnique({ where: { id: a.tx!.id } })))

  // Watchlist is keyed by (userId, ticker): B's DELETE/POST of the same ticker
  // can only touch B's own row, so there is no 403 to expect — just survival.
  await B.req(`/api/watchlist?ticker=${TICKER}`, { method: 'DELETE' })
  await B.json('/api/watchlist', 'POST', { ticker: TICKER, name: 'hijack', note: 'written-by-B' })
  const w = await prisma.watchlist.findUnique({ where: { id: a.watch!.id } })
  record(`B DELETE+POST /api/watchlist ticker=${TICKER} — A's row unchanged`, 'note owned-by-A', w ? `note ${w.note}` : 'deleted', w?.note === 'owned-by-A' && w.userId === userA.id)

  // Push: B knows A's endpoint but not its keys — must be refused, row untouched.
  const pushOwner = async () => {
    const p = await prisma.pushSubscription.findUnique({ where: { endpoint: ENDPOINT_A } })
    return p?.userId === userA.id ? 'owner A' : p ? 'owner B' : 'deleted'
  }
  const pushRes = await B.json('/api/push/subscribe', 'POST', { endpoint: ENDPOINT_A, keys: { p256dh: 'b', auth: 'b' } })
  const ownerAfter = await pushOwner()
  const keysAfter = (await prisma.pushSubscription.findUnique({ where: { endpoint: ENDPOINT_A } }))?.keys as any
  record("B POST /api/push/subscribe, A's endpoint + wrong keys — status", '409', String(pushRes.status), pushRes.status === 409)
  record("B POST /api/push/subscribe, A's endpoint + wrong keys — row", 'owner A, keys same', `${ownerAfter}, keys ${keysAfter?.p256dh === A_KEYS.p256dh ? 'same' : 'CHANGED'}`, ownerAfter === 'owner A' && keysAfter?.p256dh === A_KEYS.p256dh)

  // Sheets key: B regenerating must not touch A's key.
  await B.req('/api/user/gv-key', { method: 'POST' })
  const hashNow = (await prisma.user.findUnique({ where: { id: userA.id } }))?.sheetsKeyHash
  record("B POST /api/user/gv-key — A's key unchanged", 'unchanged', hashNow === keyHashA ? 'unchanged' : 'CHANGED', hashNow === keyHashA)

  // ── Unauthenticated → 401 on every user-owned route ───────────────────────
  const anon = new Client()
  const unauth: [string, string, unknown?][] = [
    ['GET', '/api/watchlist'], ['POST', '/api/watchlist', { ticker: TICKER }], ['DELETE', `/api/watchlist?ticker=${TICKER}`],
    ['GET', '/api/portfolio'], ['POST', '/api/portfolio', {}], ['DELETE', `/api/portfolio?id=${a.holding!.id}`],
    ['GET', '/api/alerts'], ['GET', '/api/alerts?check=prices'], ['POST', '/api/alerts', {}], ['DELETE', `/api/alerts?id=${a.price!.id}`],
    ['GET', '/api/alerts/check'],
    ['GET', '/api/transactions'], ['POST', '/api/transactions', {}], ['DELETE', `/api/transactions?id=${a.tx!.id}`],
    ['POST', '/api/push/subscribe', { endpoint: ENDPOINT_A, keys: {} }],
    ['GET', '/api/user/gv-key'], ['POST', '/api/user/gv-key'],
    ['POST', '/api/stripe/checkout'], ['POST', '/api/stripe/portal'],
    ['POST', '/api/scenario/portfolio', { preset: 'oil-up' }],
    ['POST', '/api/research', { question: 'how is my portfolio doing', market: 'US' }],
  ]
  for (const [method, path, body] of unauth) {
    const res = body === undefined ? await anon.req(path, { method }) : await anon.json(path, method, body)
    record(`anon ${method} ${path}`, '401', String(res.status), res.status === 401)
  }
  const pub = await anon.req('/api/public/gv?ticker=AAPL&key=gv_not_a_real_key')
  record('anon GET /api/public/gv with bad key', '401', String(pub.status), pub.status === 401)

  // A still sees everything it owns.
  const after = await owned()
  const lost = Object.entries(after).filter(([, v]) => !v).map(([k]) => k)
  record('A still owns all 7 resources', 'all 7 present', lost.length ? `missing: ${lost.join(', ')}` : 'all 7 present', lost.length === 0)

  // Legitimate re-subscribes still work: the owner refreshing its own endpoint,
  // and a shared browser (same endpoint AND keys) moving to whoever signed in.
  const own = await A.json('/api/push/subscribe', 'POST', { endpoint: ENDPOINT_A, keys: A_KEYS })
  record('A re-subscribes own endpoint', '200, owner A', `${own.status}, ${await pushOwner()}`, own.status === 200 && (await pushOwner()) === 'owner A')
  const toB = await B.json('/api/push/subscribe', 'POST', { endpoint: ENDPOINT_A, keys: A_KEYS })
  record('same browser, B signs in (correct keys)', '200, owner B', `${toB.status}, ${await pushOwner()}`, toB.status === 200 && (await pushOwner()) === 'owner B')
  const back = await A.json('/api/push/subscribe', 'POST', { endpoint: ENDPOINT_A, keys: A_KEYS })
  record('same browser, A signs back in (correct keys)', '200, owner A', `${back.status}, ${await pushOwner()}`, back.status === 200 && (await pushOwner()) === 'owner A')

  // Mass assignment: a userId in the body never decides ownership — rows belong to the session user.
  const userB = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL_B } })
  await B.json('/api/portfolio', 'POST', { ticker: 'MASSA', name: 'mass-assign', quantity: 1, buyPrice: 1, buyDate: '2026-01-02', userId: userA.id })
  await B.json('/api/transactions', 'POST', { ticker: 'MASSA', type: 'BUY', quantity: 1, price: 1, date: '2026-01-02', notes: 'mass-assign', userId: userA.id })
  await B.json('/api/watchlist', 'POST', { ticker: 'MASSA', name: 'mass-assign', userId: userA.id })
  await B.json('/api/alerts', 'POST', { type: 'news', keyword: `mass-${RUN}`, userId: userA.id })
  const massOwners = [
    (await prisma.portfolioHolding.findFirst({ where: { ticker: 'MASSA', name: 'mass-assign' } }))?.userId,
    (await prisma.transaction.findFirst({ where: { notes: 'mass-assign' } }))?.userId,
    (await prisma.watchlist.findFirst({ where: { ticker: 'MASSA', name: 'mass-assign' } }))?.userId,
    (await prisma.newsAlert.findFirst({ where: { keyword: `mass-${RUN}` } }))?.userId,
  ]
  record('B POSTs with A’s userId in the body — rows owned by B', 'owner B ×4', massOwners.map(o => (o === userB.id ? 'B' : o === userA.id ? 'A' : 'none')).join(','), massOwners.every(o => o === userB.id))

  // Sheets key: never returned again after creation; regenerating revokes the old key at once.
  const again = await (await A.req('/api/user/gv-key')).json()
  record('A GET /api/user/gv-key after creation — no raw key', 'hasKey, no key', `hasKey ${again.hasKey}, ${again.key ? 'KEY RETURNED' : 'no key'}`, again.hasKey === true && !again.key)
  const hashNow2 = (await prisma.user.findUnique({ where: { id: userA.id } }))?.sheetsKeyHash ?? ''
  record('Sheets key stored hashed', 'hash ≠ key', hashNow2 && !hashNow2.includes(keyA) ? 'hash ≠ key' : 'RAW KEY STORED', !!hashNow2 && hashNow2 !== keyA && !hashNow2.includes(keyA))
  const keyA2: string = (await (await A.req('/api/user/gv-key', { method: 'POST' })).json()).key
  const oldKey = await anon.req(`/api/public/gv?ticker=AAPL&field=name&key=${encodeURIComponent(keyA)}`)
  const newKey = await anon.req(`/api/public/gv?ticker=AAPL&field=name&key=${encodeURIComponent(keyA2)}`)
  record('A regenerates the Sheets key — old key 401, new key works', '401 / not 401', `${oldKey.status} / ${newKey.status}`, oldKey.status === 401 && newKey.status !== 401)

  // Sign out clears the session: user routes answer 401 afterwards.
  const { csrfToken } = await (await B.req('/api/auth/csrf')).json()
  await B.req('/api/auth/signout', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrfToken, json: 'true' }) })
  const afterOut = await B.req('/api/portfolio')
  record('B signs out — /api/portfolio', '401', String(afterOut.status), afterOut.status === 401)
  signedInA = A
}
// A's session, kept to prove a deleted user's cookie stops working.
let signedInA: Client | null = null

async function cleanup() {
  const users = await prisma.user.findMany({ where: { email: { in: [EMAIL_A, EMAIL_B] } }, select: { id: true } })
  const ids = users.map(u => u.id)
  await prisma.$transaction([
    prisma.watchlist.deleteMany({ where: { userId: { in: ids } } }),
    prisma.portfolioHolding.deleteMany({ where: { userId: { in: ids } } }),
    prisma.priceAlert.deleteMany({ where: { userId: { in: ids } } }),
    prisma.newsAlert.deleteMany({ where: { userId: { in: ids } } }),
    prisma.transaction.deleteMany({ where: { userId: { in: ids } } }),
    prisma.pushSubscription.deleteMany({ where: { OR: [{ userId: { in: ids } }, { endpoint: ENDPOINT_A }] } }),
    prisma.passwordResetToken.deleteMany({ where: { email: { in: [EMAIL_A, EMAIL_B], mode: 'insensitive' } } }),
    prisma.user.deleteMany({ where: { id: { in: ids } } }),
  ])
  // A deleted user's still-valid cookie must not reach user data.
  if (signedInA) {
    const ghost = await signedInA.req('/api/portfolio')
    record('deleted user A, old session cookie — /api/portfolio', '401', String(ghost.status), ghost.status === 401)
  }
  const leftovers =
    (await prisma.user.count({ where: { email: { in: [EMAIL_A, EMAIL_B] } } })) +
    (await prisma.watchlist.count({ where: { OR: [{ userId: { in: ids } }, { note: { in: ['owned-by-A', 'written-by-B'] } }] } })) +
    (await prisma.portfolioHolding.count({ where: { userId: { in: ids } } })) +
    (await prisma.priceAlert.count({ where: { userId: { in: ids } } })) +
    (await prisma.newsAlert.count({ where: { OR: [{ userId: { in: ids } }, { keyword: `iso-${RUN}` }] } })) +
    (await prisma.transaction.count({ where: { OR: [{ userId: { in: ids } }, { notes: 'owned-by-A' }] } })) +
    (await prisma.pushSubscription.count({ where: { OR: [{ userId: { in: ids } }, { endpoint: ENDPOINT_A }] } }))
  record('cleanup — leftover rows', '0', String(leftovers), leftovers === 0)
  return prisma.user.count()
}

let crashed: unknown = null
try { await run() } catch (e) { crashed = e }
let totalUsers = -1
try { totalUsers = await cleanup() } catch (e) { record('cleanup', 'ok', `error: ${(e as Error).message}`, false) }
await prisma.$disconnect()

if (crashed) record('test run', 'no crash', `crashed: ${(crashed as Error).message}`, false)
const w = Math.max(...rows.map(r => r.check.length))
console.log(`\n${'CHECK'.padEnd(w)}  ${'EXPECTED'.padEnd(14)} ${'ACTUAL'.padEnd(22)} RESULT`)
for (const r of rows) console.log(`${r.check.padEnd(w)}  ${r.expected.padEnd(14)} ${r.actual.padEnd(22)} ${r.pass ? 'PASS' : 'FAIL'}`)
const failed = rows.filter(r => !r.pass).length
console.log(`\n${rows.length - failed}/${rows.length} passed · total users now ${totalUsers}`)
process.exit(failed ? 1 : 0)
