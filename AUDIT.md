# GOD's Vision — Phase 0 audit (2026-11-28)

**Scope:** read-only audit. The only things written were this file and the TEST_PROGRESS.md entry. No code, config, package, or schema changes. Throwaway `gv-*@example.com` accounts were created in the Neon DB with your approval and then deleted. The user count is back to its baseline of 17.

**Baseline:** local HEAD `486924e3`. `origin/main` is 11 commits ahead, but those are only the bot's `data/camera-health.json` updates.

**How it was checked:**
- `npm ci`, `tsc`, `next lint`, and `npm run build`.
- All 9 suites, offline and then against a local prod server using the "God's Vision (prod, no AI)" launch config. The Gemini key was blanked, so no paid AI calls were made.
- A signed-in sweep of 60 API routes.
- Headless-Chrome sweeps:
  - `/dashboard`, `/cameras`, `/settings` (signed in), plus `/` and 4 auth pages (signed out): 4 looks × 1440/1024/768.
  - 32 other pages at 1440 in Saffron Dark.
- Sign-up, sign-in and sign-out through the real UI.
- A git-history secret scan and `npm audit`.
- Two read-only code reviews (API security; code health and data). Their key claims were spot-checked against the cited lines.

---

## 1. Health summary

| Check | Result |
|---|---|
| `npm ci` | ✅ 646 packages, 3m15s. 10 deprecation warnings: `yahoo-finance2@2` is EOL, `@vercel/postgres` is deprecated, `recharts@2` is inactive, `eslint@8` is unsupported. |
| `tsc --noEmit` | ✅ 0 errors (26s). Note that `next.config.js` sets `typescript.ignoreBuildErrors: true`, so the build would not catch errors anyway. |
| `next lint` | ❌ **10 errors**, exit 1. 6 × "rule `@typescript-eslint/no-explicit-any` not found": a file-level `eslint-disable` for a plugin that isn't configured (app/api/analyst/route.ts:1, app/api/analyst/stock/route.ts:1, lib/apis/analyst-data.ts:1, lib/apis/india.ts:1, lib/apis/yahoo.ts:1, lib/utils/technicals.ts:1). 4 × `react/no-unescaped-entities` (app/glossary/page.tsx:67, :208; components/panels/AnalystPanel.tsx:177; components/terminal/AIPanel.tsx:145). The build ignores lint (`eslint.ignoreDuringBuilds: true`). |
| `npm run build` | ✅ Compiled, 3m22s. First-load JS shared is 88.5 kB; the largest page is /weather at 234 kB. |
| `npm audit` | ❌ **15 vulnerabilities: 1 critical, 6 high, 8 moderate.** Details in §4. |
| Test suites, offline (no server) | All unit parts pass. The live parts report "FAIL — skipped: no server": graph 29/30, evidence 57/58, brain 34/35. sentiment 6/6, redirect 17/17, research 36/36, ticker 21/21, scenario `--offline` 43/43. |
| **Test suites, live (local prod server)** | ✅ **All 9 pass**: redirect 23/23, isolation 62/62, graph 31/31, sentiment 6/6, ticker 53/53, evidence 59/59, brain 38/38, scenario 50/50, research `--api` 45/45, research `--live` 88/88. |
| UI sweep | 156 loads. **12 issues, all at 768 px** (top-bar overflow). 0 console errors except the expected 404 on /admin/health for a non-admin. 0 broken images. Minimum text contrast: Saffron Dark 5.35, Saffron Light 5.02, Pure Black 7.34, Pure White 7.34. All pass AA, and the high-contrast looks pass AAA. |
| Auth via UI | ✅ Register → auto sign-in → /dashboard. ✅ Sign out → `/`, session empty, /dashboard redirects, APIs return 401. |

---

## 2. App map

### Pages (39)
- **Public:** `/` (landing) and `/auth/{signin, forgot-password, reset-password, error}`.
- **Behind login** (middleware.ts is deny-by-default):
  - Overview: `/dashboard`
  - Markets: `/markets`, `/crypto`, `/forex`, `/macro`, `/commodities`, `/bonds`, `/yield-curve`, `/heatmap`, `/screener`, `/options`, `/earnings`, `/insiders`, `/correlation`, `/financials`, `/centralbanks`
  - News and world: `/news`, `/calendar`, `/map`, `/cameras`, `/flights`, `/weather`, `/sports`, `/disease`, `/godmode`
  - Your data and tools: `/portfolio`, `/alerts`, `/backtest`, `/scenarios`, `/research`, `/sheets`
  - Other: `/pricing`, `/glossary`, `/settings`
  - Admin: `/admin/health` (gated by ADMIN_EMAILS)

### API routes (71)
- **ai:** `ai/analyze`, `analyst`, `analyst/stock`
- **auth:** `auth/[...nextauth]`, `auth/register`, `auth/forgot-password`, `auth/reset-password`
- **user data (session-scoped):** `watchlist`, `portfolio`, `alerts`, `alerts/check`, `transactions`, `push/subscribe`, `user/gv-key`, `research`, `scenario/portfolio`
- **markets:** `stocks`, `stocks/live`, `sparkline`, `crypto`, `forex`, `macro`, `commodities`, `bonds`, `yield-curve`, `heatmap`, `screener`, `options`, `earnings`, `insiders`, `correlation`, `financials`, `technicals`, `search`, `centralbanks`, `calendar`, `dashboard/overview`, `fear-radar`, `backtest`
- **engines:** `brain/[market]`, `why/[market]`, `why/recompute`, `scenario`
- **world:** `news`, `news/sentiment`, `reddit`, `earthquakes`, `flights`, `weather`, `iss`, `disease`, `health/air-quality`, `health/outbreaks`, `sports`, `cameras`
- **india:** `indices`, `stocks`, `stocks/movers`, `forex`, `crypto`, `commodities`, `fii-dii`, `macro`, `news`
- **public (no session):** `public/ticker`, `public/gv`, `public/gv-history` (Sheets key)
- **billing:** `stripe/checkout`, `stripe/portal`, `stripe/webhook`
- **ops:** `cache-status`

### Background jobs
| Job | Schedule | Status |
|---|---|---|
| `.github/workflows/camera-health.yml` | daily | ✅ The last 5 runs succeeded (latest 2026-11-28). It commits only when the hidden set changes. YouTube checks are still **inconclusive**: no repo secrets exist (`gh secret list` is empty), so `YOUTUBE_API_KEY` was **not added**. |
| `.github/workflows/refresh-sensitivities.yml` | monthly | ❌ **The 2026-11-01 run failed** at the oil-sanity GATE (`FAIL GATE: oil (XOM, CVX, … IndiGo, BPCL −)…`). `data/scenario/sensitivities.json` is from 2026-10-15 (44 days old); /admin/health flags it as stale at 45 days. |
| `.github/workflows/secret-scan.yml` | on push | ✅ It scans the working tree only, not history. |
| Price/news alert checks | **none server-side** | Alerts are checked by the client polling `/api/alerts/check` every 60 s (AlertChecker), so **alerts, emails and pushes only fire while the user has the app open.** There are no Vercel crons. |

### Env vars (names only)
**There is no `.env.example` file.** ENV_CHECKLIST.md is the nearest thing, and it is out of date. So every var the code references is "missing from .env.example".

- **Referenced in code (37):** ADMIN_EMAILS, AI_BRAIN_DAILY_LIMIT, AI_BRAIN_TTL_SECONDS, AI_NARRATION_BATCH, AI_NARRATION_DAILY_LIMIT, AI_NARRATION_TTL_SECONDS, AI_PROVIDER, ALPACA_API_KEY, ALPACA_SECRET_KEY, BASE_URL, COMPARE_SYMBOLS, FRED_API_KEY, GEMINI_API_KEY, GITHUB_STEP_SUMMARY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GV_SHEETS_API_KEY, NEWS_API_KEY, NEXTAUTH_SECRET, NEXTAUTH_URL, NEXT_PHASE, NEXT_PUBLIC_VAPID_PUBLIC_KEY, NODE_ENV, OPENSKY_CLIENT_ID, OPENSKY_CLIENT_SECRET, OPENWEATHER_KEY, RESEND_API_KEY, RETRY_MS, STRIPE_PRO_PRICE_ID, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, UPSTASH_REDIS_REST_TOKEN, UPSTASH_REDIS_REST_URL, VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY, VAPID_SUBJECT, YOUTUBE_API_KEY. The Prisma schema adds POSTGRES_PRISMA_URL and POSTGRES_URL_NON_POOLING.
- **Referenced but not set locally:** ADMIN_EMAILS, AI_PROVIDER and the AI_* limits (defaults apply), GOOGLE_CLIENT_ID/SECRET (Google sign-in is off locally), STRIPE_* (Stripe is off), YOUTUBE_API_KEY.
- **Set locally but placeholders**, so the feature is effectively off:
  - `FRED_API_KEY` (`your…`): falls back to the keyless CSV.
  - `NEWS_API_KEY` (`your…`): NewsAPI is skipped.
  - `RESEND_API_KEY` (`get_…`): no email.
  - `UPSTASH_REDIS_REST_URL/TOKEN` (`past…`): `/api/cache-status` reports "not configured".
  - `ANTHROPIC_API_KEY` (`your…`).
- **Set locally but never read by code:**
  - `NEWSAPI_KEY` holds a real value, but the code reads `NEWS_API_KEY`, which is a placeholder. **NewsAPI is silently off because of this name mismatch.**
  - `NEXT_PUBLIC_ALPACA_API_KEY` and `NEXT_PUBLIC_ALPACA_SECRET_KEY`: never bundled because no code references them. They are still a footgun; delete them.
  - `ALPHA_VANTAGE_KEY`, `EIA_API_KEY`, `AISSTREAM_KEY`, `WINDY_WEBCAM_KEY` (**still present — remove it, as planned**), `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_PORT`, `PORT`, and `DATABASE_URL` (in .env; Prisma uses POSTGRES_PRISMA_URL).
- **Production values in Vercel:** not verified, because the Vercel MCP needs `/mcp` auth.

---

## 3. Feature table

Status key: **Working**, **Partly**, **Broken**, **Fake data** (shown without a label, or labelled wrong).

| Feature | Status | Evidence |
|---|---|---|
| Landing ticker (`/api/public/ticker`) | Working | test:ticker 53/53 compares it with the dashboard and Yahoo. The rows carry closed/delayed tags. |
| Landing page copy | Partly | "Real-time tick refresh" (components/landing/LandingHero.tsx:9), but the stock data is delayed. "Thousands of aircraft tracked live" (LandingWorld.tsx:7) depends on OpenSky. Sample figures are labelled "example". |
| Dashboard hero cards and global market monitor | Working | SPY/QQQ/BTC/GLD/DXY, indices, commodities, sectors and market clock all render with live or closed data. 0 issues at 1440/1024. |
| Dashboard at 768 px | Partly | The top bar overflows: the ET/IST clock, the "High contrast" toggle and the CLOSED badge are pushed past the right edge (all 4 looks, also on /cameras and /settings). The Bitcoin price `$59,485.00` is clipped in its hero card. |
| Charts (candlestick/RSI/MACD, sparklines, recharts) | Working | `/api/technicals?ticker=AAPL` returned 200 with 28 KB. Sparklines are live. |
| Search / Cmd+K | Working | `/api/search?q=apple` returned 200 in 466 ms. |
| Watchlists, portfolio, transactions, alerts CRUD | Working | test:isolation 62/62: create, read and delete as user A; user B is denied everything; 401 without a session. |
| Price alerts firing | Partly | Client-polled only (see Background jobs). Email can't send: the local Resend key is a placeholder, and the sender `alerts@resend.dev` (app/api/auth/forgot-password/route.ts:109) only delivers to the Resend account owner until a domain is verified. |
| News (`/news`, dashboard) | Working | 343 KB payload; publishers are attributed. NewsAPI is off (env name mismatch, §2). |
| Reddit sentiment | **Broken** | `/api/reddit` → `source: "unavailable"`. reddit.com `.json` now returns 403 to unauthenticated clients. The UI shows "Reddit sentiment unavailable", so it is at least honest. |
| Market Brain / Why-it-moved (US + India) | Working | brain 38/38, evidence 59/59. `/api/brain/us` 3.2 s, `/api/why/us` 0.3 s. |
| Scenarios | Partly | scenario 50/50, but the monthly refresh failed its gate (data is 44 days old). |
| Research agent | Working (deterministic) | research 45/45 `--api` and 88/88 `--live`. AI prose is off. |
| AI: analyze panel, analyst stock AI, daily brief | **Not verified** | Gemini was off on purpose (no paid calls). The code allows a global budget of 8 calls/day (lib/gemini.ts:38), so one user can use it all up (§4 M4). |
| Analyst panel / stock deep dive | Working (rules) | `/api/analyst` source "estimate", `/api/analyst/stock` source "rules". Off-limits for edits by your rule. |
| Crypto (+ Binance live) | Working | top100 is live, and "BINANCE LIVE · 314 PAIRS" is shown. top100 is a 412 KB payload. |
| Forex, macro, yield curve, bonds, commodities, heatmap, screener, earnings, correlation, centralbanks, calendar | Working | All returned 200 with data. FRED uses the keyless CSV fallback. |
| Heatmap sector weights | Fake data | Hard-coded weights (XLK 29.3%, …) with no as-of date (app/api/heatmap/route.ts:10-19), shown as "XLK · 29.3%". |
| **Options chain** | **Broken** | `/api/options?ticker=AAPL` → "Live options chain unavailable — Yahoo Finance auth required". The page shows "⚠ DATA UNAVAILABLE". |
| **Financials** | **Broken** | `/api/financials?ticker=AAPL` → 429 after 12.9 s, and MSFT → 429 too. Yahoo `quoteSummary` needs a crumb. |
| Insiders | Partly | SEC EDGAR Atom only. The rows show name and date, but shares, price and value are "—". |
| India mode (indices, stocks, movers, forex, crypto, commodities, news) | Working | All 200 and live or cached. |
| India FII/DII | Partly | It served **`lastUpdated: 30-Oct-2026` labelled `source: "live"`**, while NSE already returned 27-Nov in the same request. See bug H3. |
| India macro and RBI panel | Fake data (labelled static, values stale) | `repoRate 6.50`, `crr 4.50` (lib/apis/india.ts:61-66). RBI cut the repo rate to 5.50% in June 2025 and may have moved it again since; check rbi.org.in. The MPC schedule ends 2026-06-03 (india.ts:105-112), so "next MPC" is always empty. The G-Sec curve is hard-coded with no date (india.ts:82-91). |
| Cameras | Working | 25 cameras (5 YouTube, 20 official images), 1 hidden (hk-tst). It renders well in all looks at 1440/1024. Daily health runs, but YouTube checks are inconclusive without the key. |
| Map | Working | Earthquakes and flights load. The weather layer is honestly shown as disabled "(unavailable)" (app/map/page.tsx:188-195). |
| Flights | Working | 699 KB payload, 2.5 s. |
| Weather, ISS, disease, air quality, WHO outbreaks, earthquakes | Working | All 200 and live or cached. |
| **Sports** | **Broken** | Every football league returns `events: []`. TheSportsDB says the free key `3` (app/api/sports/route.ts:13) "is permanently disabled — use the new test key 123". ESPN and OpenF1 parts not verified individually. |
| Backtest, Sheets, glossary, godmode | Working (render) | Pages load with no errors. Backtest was not run end to end. |
| Status bar (6/6 FEEDS UP) | Partly | The dots start green before any check (components/terminal/StatusBar.tsx:11-18), and "live" means HTTP ok even when the data is stale. |
| Auth: register / sign in / sign out | Working | Checked through the UI (above). |
| Auth: forgot / reset password | Partly, delivery not verified | The token logic is sound (32 random bytes, SHA-256, 1 h, single use). Email delivery depends on Resend plus a verified domain (see Price alerts firing). Old sessions are not revoked after a reset. |
| Email verification | **Not built** | `emailVerified` is null for all 17 users. Register never verifies. |
| Google sign-in | Not verified | No Google client env vars locally. |
| Pricing / Pro plan / Stripe | Fake data | The sign-in page advertises "PRO — $29/mo" with a feature split. `isPro()` always returns `true` (lib/stripe.ts:34), `requirePro` is stubbed (lib/planGate.ts), and /pricing only links to /dashboard. Checkout and portal routes exist but nothing calls them. |
| Settings (4 looks) | Working | All 4 looks apply. Contrast results are in §1. |
| /admin/health | Working (gated) | Returns 404 to non-admins. See H1 for the bypass. |

---

## 4. Bugs, ranked

### Critical
1. **Leaked secrets in public git history are still the live local values.** The repo `SauravLamba17/God-sVision-` is **public**. Commit `d2b32a3c` (2026-07-05, FEATURES_BUILT.md) and commit `d88cacc3` (2026-07-16) added secrets; `18770993` removed them from the tree, but none of them were rotated. Details in §5.
2. **Next.js 14.2.35 has critical and high advisories**, including unauthenticated RCE in the Image Optimization API (AVIF/SVG), RSC DoS, SSRF in Server Actions/rewrites, and cache poisoning. The fix needs a major upgrade (npm suggests next@16). Mitigating factors: `images.unoptimized: true` (next.config.js:50) disables the optimizer, and the app runs on Vercel rather than self-hosted Windows. Still the top dependency risk.

### High
- **H1. Anyone can get into /admin/health.** Emails are stored case-sensitively (app/api/auth/register/route.ts:8 "validate, don't normalize"; schema `email @unique`), but `isAdmin` lowercases (app/admin/health/page.tsx:25), and nothing is verified. Registering `ADMIN@domain` (or the admin address itself, if never registered) grants admin. It exposes the AI budget, cache keys, rate-limit buckets and feed errors.
- **H2. Alerts only work while the app is open.** There is no server-side scheduler (Background jobs table). Users will expect alerts to fire when they are away.
- **H3. Stale data can be labelled "live" for a month.** Twelve modules mix Next's fetch data cache (`next: { revalidate }`) with the app cache: lib/apis/{airQuality, calendar, centralBanks, disease, earnings, fearRadar, fiiDii, indiaNews, insiders, reddit, whoOutbreaks}.ts and app/api/india/crypto/route.ts. On the first request, Next serves its stale-while-revalidate copy, which can be weeks old, and the app then pins it in its own cache for the TTL. Observed: FII/DII 30-Oct served as "live". If the upstream blocks Vercel's IPs, the refresh never succeeds and stale data is served indefinitely. Fix: `cache: 'no-store'` wherever the app cache already handles TTL. Your earlier note already says to do this for time-sensitive fetches.
- **H4. Financials and Options are broken** (Yahoo crumb/429). These are core Bloomberg-style pages.
- **H5. Sports is broken** (retired TheSportsDB key `3`). This is a one-line fix to key `123`, within its terms.
- **H6. The monthly scenario refresh failed its oil gate** on 2026-11-01. The data goes stale tomorrow.

### Medium
- **M1. Accounts can be pre-hijacked.** Without email verification, someone can register `victim@gmail.com`; the real owner's Google sign-in then fails with OAuthAccountNotLinked.
- **M2. A password reset doesn't revoke existing JWT sessions.** They live 30 days (lib/auth.ts:9, :47-52).
- **M3. `javascript:` URLs from RSS can reach `href`.** `item.link` is not scheme-checked (lib/apis/news.ts:177, marketNews.ts:98) and is rendered in NewsPanel.tsx:68, app/news/page.tsx:307, app/dashboard/page.tsx:483 and MarketBrain.tsx:52. The script CSP is report-only.
- **M4. AI quota mismatch.** research keys the per-user AI limit by raw `userId` (lib/research/narrate.ts:25), while the others use `user:<id>` (rateLimit.ts:109). One user gets 8 calls, which is the whole global daily budget.
- **M5. Blind SSRF via push subscribe.** Any https endpoint is accepted (app/api/push/subscribe/route.ts:11), and web-push later POSTs to it.
- **M6. The Stripe webhook updates users by email**, not customer ID. It also ignores `payment_status` and has no idempotency (webhook/route.ts:24-60). Moot while Stripe is unwired.
- **M7. Layout at 768 px.** The top bar overflows (§3), and the dashboard hero row is 5 fixed cards, so the BTC price is clipped.
- **M8. Lint fails (10 errors)**, and the build skips both type and lint checks (next.config.js:38-42).
- **M9. Stale static India macro data** and an exhausted MPC calendar (§3).
- **M10. Weather cache poisoning.** The cache key is built from `city`, but the data comes from `lat`/`lon` (app/api/weather/route.ts:22-26).
- **M11. NewsAPI is silently off** because of the env-name mismatch (`NEWSAPI_KEY` vs `NEWS_API_KEY`).

### Low
- **Error text reaches clients.** About 35 routes return `error.message` or `String(err)`, e.g. india/commodities:29 and push/subscribe:59.
- **Email enumeration.** Register returns 409 for an existing email, and credentials sign-in skips bcrypt for unknown users. Both are rate-limited.
- **Rate limiter fails open on a DB error** (lib/rateLimit.ts:87-90). There is no rate limit on why/recompute or on analyst/stock's non-AI path, so both can be used to hammer Yahoo.
- **Unbounded in-process Maps and cache keys:** public/gv:44, gv-history:129, screener `sector`, flights `bounds`.
- **Loose middleware prefixes.** `startsWith('/auth' | '/api/public')` would also make a future `/authors` or `/api/publicX` route public (middleware.ts:26-31).
- **Stripe redirect URLs come from the `Origin` header** (checkout:91, portal:123).
- **`GET /api/user/gv-key` creates a key** (a GET with side effects). The legacy shared `GV_SHEETS_API_KEY` is still accepted.
- **No `server-only` import** in lib/auth.ts, lib/stripe.ts, lib/prisma.ts or lib/sheetsKey.ts.
- **No `app/not-found.tsx`, `robots.txt` or sitemap.**
- **No route-level `loading.tsx` or `error.tsx`** files.
- **Pages that swallow fetch errors** silently: alerts, calendar, correlation, crypto, earnings, forex, heatmap, map, markets, news, portfolio, sports, weather. **Pages with no empty state:** commodities, crypto, forex, godmode, heatmap, map, screener, weather.
- **Local `main` is 11 bot commits behind `origin`.** Pull before Phase 1.
- **Six pre-existing `@example.com` users in the production DB:** 4 × `veri…` and 1 × `audi…` (created 2026-08-30 to 09-06), plus `you@example.com` (2026-10-30). None were created by this audit. Left untouched; your call.

### Code health (for Phase 3)
- **Dead files:** components/panels/MarketPanel.tsx, components/terminal/AlertBanner.tsx, components/ui/ProGate.tsx, components/weather/TempToggle.tsx (the weather page defines its own), lib/alertChecker.ts (219 lines, all 6 exports unused), lib/planGate.ts (stub).
- **Unused exports:** `getBinanceAllTickers`, `FRED_SERIES`, `computeGroundTrack`, `withYahooRetry`, `CACHE_KEYS`/`CACHE_TTL`, `geminiStream`, `calmarRatio`, plus about 25 exports used only inside their own file.
- **Unused dependencies:** all 10 `@radix-ui/*`, `@stripe/stripe-js`, `@tailwindcss/forms`, `@vercel/postgres` (deprecated), `date-fns`, `lucide-react`.
- **Junk in the repo root (tracked):** clip3-tmp.cjs, dev-error-log.txt (118 KB), devserver*.log, "Design updates_ stats, pricing, backtest.zip", the technical PDF, about 14 old report .md files, and 24 untracked PNGs in docs/design.
- **Duplicated logic:**
  - Yahoo headers are defined 6 times, and there are about 9 separate Yahoo v8 chart fetchers.
  - Market-hours logic is in 8 places.
  - Ad-hoc Map caches bypass lib/cache in 5 places.
  - RSS is parsed two ways (rss-parser and hand-written regex).
  - USD/INR is fetched 3 ways, including directly from the browser in ModeContext.
  - There are about 6 formatting helpers.
  - The Gemini model string is repeated 4 times.
- **Type holes:** 270 `any` across 93 files. The top offenders are lib/apis/yahoo.ts (23), app/api/financials (18) and lib/evidence/context.ts (17). There is no `@ts-ignore`. There are 6 file-level eslint-disables, and `exhaustive-deps` is turned off globally.
- **TODO/FIXME:** none found in app/, lib/, components/ or scripts/.
- **Slow or heavy endpoints** (local server to Neon):
  - User-data routes take about 2.8–3.0 s each (watchlist, portfolio, alerts, transactions). These are DB round trips plus the Postgres rate-limit counter.
  - `/api/financials` takes 12.9 s and then returns 429; it sleeps 4 s×(i+1) between retries.
  - `/api/stocks?type=movers` 2.6 s, `/api/flights` 2.5 s / 699 KB, `/api/crypto?type=top100` 412 KB, `/api/news` 343 KB.
  - The heatmap fans out about 66 Yahoo calls on a cache miss.
  - `getQuotes` has no cache, and the watchlist and alerts pollers hit it every 60 s.
  - StatusBar fetches 6 full payloads every 5 minutes on every page.
- **Redis is not configured locally** (`/api/cache-status`), so only the in-memory cache is used. Production not verified.

---

## 5. Security findings

### Secret scan of git history
Every commit (`git log -p --all`, 14.9 MB) was compared against the current local `.env` and `.env.local` values, then scanned with key-format and `*_KEY|SECRET|TOKEN|PASSWORD=` patterns. Only the first 4 characters are shown.

| Secret | First 4 | Added in | Still the current local value? | Risk if production uses it |
|---|---|---|---|---|
| NEXTAUTH_SECRET | `tDvf` | d2b32a3c | **Yes** | **Critical**: anyone can forge a session JWT for any user. Whether production uses this value is not verified (needs the Vercel env). |
| ALPACA_API_KEY / ALPACA_SECRET_KEY (and the NEXT_PUBLIC_ copies) | `PK6N` / `4DEU` | d2b32a3c | **Yes** | High: market-data account abuse. Check whether it is a paper or live account. |
| VAPID_PRIVATE_KEY (+ public) | `_x3z` / `BAge` | d88cacc3 | **Yes** | Medium: someone could send push messages to your subscribers. |
| GV_SHEETS_API_KEY (legacy shared key) | `9b20` | d88cacc3 | **Yes**, and still accepted (lib/sheetsKey.ts:21-24) | Medium: anyone can use the /api/public/gv quota. |
| RESEND_API_KEY | `get_` | d88cacc3 | Placeholder, not a real key | None |

- **Not found in history:** the Gemini, OpenWeather, OpenSky, AISStream, Windy and NewsAPI values, and the Postgres URL. There were no AWS, Google AIza, Stripe, GitHub, Slack, private-key or Resend `re_` pattern hits.
- `.env` and `.env.local` are git-ignored and untracked.
- Gitleaks itself was not run: it isn't installed, and I didn't download it without asking. The scan above covers the same ground with explicit patterns plus exact-value matching.
- **Action:** rotate NEXTAUTH_SECRET (this signs everyone out), regenerate both Alpaca keys, regenerate the VAPID pair (subscribers must re-subscribe), and drop the legacy Sheets key. Then decide whether to purge history with git-filter-repo plus a force-push. Rotation is what actually fixes it; a purge is optional.

### Auth on every API route
- **Middleware:** deny-by-default (middleware.ts). All 71 routes need a session except `/api/auth/*`, `/api/public/*` (Sheets key; the ticker is public by design) and `/api/stripe/webhook` (signature-verified on the raw body).
- **User-owned routes:** these are session-scoped with a userId where-clause (watchlist, portfolio, alerts, alerts/check, transactions, push/subscribe, user/gv-key, research, scenario/portfolio, stripe/checkout, stripe/portal). Verified live by test:isolation 62/62.
- **Input validation:** zod via lib/validation.ts on nearly every route with parameters, and tickers must match `TICKER_RE`. Routes with no validation take no meaningful input.
- **Rate limiting:** Postgres counters (lib/rateLimit.ts):
  - auth: 20 per 15 min per IP; 10 per 15 min per email.
  - register: 10/h per IP.
  - forgot-password: 10/h per IP and 3/h per email.
  - writes: 120/h.
  - backtest 30/h, research 30/h, scenario/portfolio 60/h.
  - AI: 4 per user per day, 8 globally per day.
  - Sheets: 5000/h per IP, 2000/h per key.
  - Gaps: market-data GET routes and why/recompute have no limit.
- **CORS:** `Access-Control-Allow-Origin: *` appears only on the key-authenticated Sheets routes.
- **Headers:** security headers are set. The CSP is report-only except `frame-ancestors 'none'` (next.config.js:26-28).
- **Passwords:** bcrypt cost 12. **SQL:** no raw unsafe SQL. **`dangerouslySetInnerHTML`:** only the static theme script (app/layout.tsx:34).
- **Ranked issues:** H1, M1–M6, and the Low items in §4.

### npm audit (15)

| Package | Severity | Direct? | Fix |
|---|---|---|---|
| next 14.2.35 | **critical**: 25 advisories, incl. 3 RCE (Image Optimizer AVIF/SVG, Windows self-host), SSRF, DoS, cache poisoning | direct | major upgrade (next ≥15.5.29 / 16.x) |
| follow-redirects 1.16.0 (via axios 1.20.0) | high: credential headers can leak across redirects | transitive | `npm audit fix`, no major bump |
| zod 3.25.76 | high: memory exhaustion on oversized collections | direct | zod 4 (major) |
| postcss (via next) | high: XSS in stringify, file read | transitive | follows the next upgrade |
| glob, minimatch, @next/eslint-plugin-next, eslint-config-next | high/moderate | dev | eslint-config-next 16 |
| @typescript-eslint/*, fast-uri, postcss-selector-parser | moderate | dev / transitive | `npm audit fix` |

---

## 6. Data sources

Terms are summarised from my knowledge and are **not legal advice**. Rows marked ⚠ are unofficial endpoints or scraping, where the provider's terms forbid or don't cover this use.

| Provider | Key? | Limits | Terms OK for a public app? |
|---|---|---|---|
| Yahoo Finance (query1/query2 + yahoo-finance2) | keyless, spoofed UA | Undocumented. 429s and crumb walls happen now (financials, options). | ⚠ **No.** Unofficial API; Yahoo's terms prohibit automated access and redistribution. It is the backbone of quotes, charts, heatmap, screener and scenarios, and the biggest legal and reliability risk. |
| Alpaca Market Data (IEX) | key | Free plan: 200 req/min, IEX feed only | ✅ With attribution; redistributing raw data publicly is restricted, so check your plan. |
| CoinGecko | keyless (public) | ~5–30 calls/min keyless; Demo key 30/min, 10k/month | ✅ With "Powered by CoinGecko" attribution; a free Demo key is recommended. |
| Binance (WebSocket, REST) | keyless | generous | ⚠ The terms cover personal and non-commercial display. Region restrictions apply (US users get blocked). |
| alternative.me Fear & Greed | keyless | — | ✅ With attribution. |
| DefiLlama | keyless | generous | ✅ Open. |
| ExchangeRate-API (open endpoint) | keyless | daily updates | ✅ Attribution required on the open endpoint. |
| FRED (API + fredgraph CSV) | key (placeholder locally, so the CSV is used) | 120 req/min | ✅ Mostly public domain. A few series are third-party copyrighted (check per series). |
| Nasdaq api.nasdaq.com (earnings) | keyless, spoofed UA | undocumented | ⚠ Unofficial. |
| ForexFactory / faireconomy JSON (calendar) | keyless | undocumented | ⚠ Unofficial feed. |
| NSE India `api/fiidiiTradeReact` | keyless, spoofed UA + Referer | Blocks bots and cloud IPs | ⚠ NSE terms forbid automated access and redistribution. |
| SEC EDGAR | keyless, User-Agent with contact | 10 req/s | ✅ Public domain; the UA rule is followed (insiders.ts:104). |
| Reddit `.json` | keyless | **403 now** | ⚠ Reddit requires OAuth and its Data API terms. |
| Google News RSS | keyless | soft limits | ⚠ For personal use. Headlines plus a link are common practice but not licensed. |
| Publisher RSS (CNBC, BBC, Guardian, ET, Livemint, Investing.com, etc.) | keyless | — | ⚠/✅ Headline plus link plus attribution is the norm. Investing.com forbids scraping; its RSS is for personal use. |
| Hacker News API | keyless | — | ✅ |
| NewsAPI | key (env mismatch, currently off) | Developer plan: 100 req/day, **localhost only** | ❌ The free plan is not allowed in production. Keep it off, or pay. |
| Central-bank RSS (Fed, ECB, BoE, BoC) | keyless | — | ✅ Official. |
| OpenSky | OAuth client | 4000 credits/day | ✅ Non-commercial and research use with attribution. |
| Open-Meteo (weather, air quality) | keyless | 10k/day non-commercial | ✅ CC BY 4.0, non-commercial on the free tier. |
| OpenWeather | key | 1k/day free | ✅ With attribution. |
| weather.gov | keyless, UA | — | ✅ Public domain. |
| USGS earthquakes | keyless | — | ✅ Public domain. |
| wheretheiss.at, open-notify (http://), corquaid ISS | keyless | ~1 req/s | ✅ (open-notify is plain http). |
| disease.sh, WHO DON API | keyless | — | ✅ / ✅ (WHO with attribution). |
| ESPN site.api | keyless | undocumented | ⚠ Unofficial. |
| TheSportsDB | test key `3` (**dead**) → `123` | free tier limited | ✅ With the new free key. |
| OpenF1 | keyless | — | ✅ Unofficial F1 data but openly licensed. Check the F1 trademark note. |
| Cameras: TfL JamCams, Digitraffic (CC BY 4.0), data.gov.sg LTA, HK TD / DATA.GOV.HK, Caltrans | keyless | — | ✅ Verified last session. Windy has already been removed. |
| YouTube embeds (+ optional Data API) | YOUTUBE_API_KEY (not set) | 10k units/day | ✅ Embedding is allowed; the watch-page scrape is ⚠ (script only). |
| Gemini | key | AI Studio free tier | ✅ The free tier lets Google use the data; paid tier for privacy. |
| Stripe, Resend, web-push, Google OAuth | keys | — | ✅ |

**Made-up or stale numbers still shown without a correct label:**
- Heatmap sector weights.
- India repo rate, CRR, MPC calendar and G-Sec curve: labelled "static reference", but the values are out of date.
- The FII/DII date drifting under a "live" label (H3).
- StatusBar dots green before any check.
- Pro plan pricing on the sign-in page with no paywall behind it.
- The "real-time" landing claim.

**Already properly labelled:** landing examples, synthetic options note, scenario build date, RBI "STATIC REFERENCE" heading. No `Math.random` market data anywhere.

---

## 7. Feature ideas (real, free, legally usable data only)

| Feature | Value | Free data source and terms | Effort | Depends on |
|---|---|---|---|---|
| **Financial statements from SEC XBRL** (replaces broken /financials for US) | High: fixes a broken core page and is official | SEC EDGAR `companyfacts`/`companyconcept` JSON: public domain, 10 req/s, UA with contact | M | Ticker→CIK map (SEC `company_tickers.json`) |
| **Insider detail from Form 4 XML** (shares, price, value) | High: fills the "—" columns | SEC EDGAR Form 4 XML: public domain | M | Existing insiders feed |
| **13F institutional holdings / "who owns this"** | Medium | SEC EDGAR 13F-HR: public domain | M | CIK map |
| **Server-side alert engine** (alerts fire with the app closed) | High: makes alerts real | Existing quotes plus Vercel Schedules (cron) | M | Resend verified domain; push endpoint allowlist (M5) |
| **Email verification + working reset emails** | High: unblocks H1/M1 | Resend free 3k/month (needs your own domain) | S–M | A domain |
| **Economic calendar from official sources** (replaces ForexFactory) | High: Bloomberg "ECO" | FRED `releases/dates` API (free key); BLS/BEA release schedules (public domain) | M | FRED key (the local one is a placeholder) |
| **US Treasury par yield curve** (official daily) | Medium: complements FRED | home.treasury.gov daily XML/CSV: public domain | S | — |
| **Energy: EIA weekly crude/gasoline inventories + natgas storage** | Medium: the /commodities "EIA note" becomes real data | EIA API v2: free key (**already in .env.local, unused**), public domain | S–M | — |
| **Global policy-rate tracker** (replaces stale RBI static data; adds 40+ central banks) | High for India mode | BIS policy-rate dataset (free, reuse with attribution); RBI press releases RSS | M | — |
| **India macro: CPI, IIP, GDP** | Medium | MOSPI / data.gov.in APIs (GODL-India licence, free key) | M | data.gov.in key |
| **FX from ECB reference rates** | Medium: licensed and official | ECB SDW / Frankfurter (ECB data, free reuse with attribution) | S | — |
| **Country macro dashboard (WEI-style)** | Medium | World Bank, IMF DataMapper, OECD APIs (CC BY 4.0) | M | — |
| **Global event monitor + news tone** | Medium | GDELT 2.0 (free, unlimited with citation) | M | — |
| **Bloomberg-style command bar mnemonics** (`AAPL DES`, `GP`, `WEI`, `ECO`, `FA`) | High UX | Internal routing on the existing Cmd+K (fuse.js) | S | — |
| **Multi-ticker compare charts + drawing tools** | Medium | Existing chart data (lightweight-charts) | M | — |
| **Portfolio: benchmark comparison, CSV import, P&L attribution** | Medium | Existing data | M | — |
| **"News for my holdings" feed + keyword news alerts** | Medium | Existing tickerNews / Google News RSS (⚠ terms) | S | Alert engine |
| **Crypto: Demo key + attribution; Coinbase/Kraken public tickers as fallback** | Medium: reliability | CoinGecko Demo (free), Coinbase Exchange/Kraken public REST (free market data) | S | — |
| **Sports fix** | Low–medium | TheSportsDB free key `123` | S | — |
| **Data-freshness badges on every panel** (as-of timestamps, honest StatusBar) | High trust | Internal | S | H3 fix |
| **Options chain** | High but **no free legal source found** | CBOE delayed quotes carry personal-use terms ⚠; no free licensed option chain known | — | Recommend hiding /options until there is a licensed source |
| **Replace Yahoo for quotes/charts** | High: removes the biggest legal risk | Alpaca IEX free (already integrated; display rules apply), Stooq EOD CSV (⚠ terms unclear), SEC for fundamentals | L | Your decision on acceptable sources |

---

## 8. Recommended order

**Phase 1 — Security (do first, mostly S):**
1. Rotate NEXTAUTH_SECRET, the Alpaca keys and the VAPID pair; revoke the legacy GV_SHEETS_API_KEY; delete `NEXT_PUBLIC_ALPACA_*` and `WINDY_WEBCAM_KEY`. Optionally purge history afterwards.
2. Normalise emails to lowercase in register, sign-in and forgot-password, migrate existing rows, and fix `isAdmin` (H1).
3. Upgrade Next.js to a patched release (major). Bump axios/follow-redirects and zod. Re-run the 9 suites and the UI sweep.
4. Allow only `http(s):` feed links (M3); restrict push endpoints to known push-service hosts (M5); fix the research AI quota key (M4); add a session `tokenVersion` so a password reset revokes sessions (M2).
5. Add a `.env.example` with all the names in §2.

**Phase 2 — Broken and misleading features:**
1. Sports key `123` (H5).
2. The `no-store` cache fix across the 12 modules (H3).
3. The weather cache key (M10).
4. Fix the NEWS_API_KEY name, or leave NewsAPI off because of its terms.
5. Financials via SEC XBRL (H4).
6. Hide or relabel /options; drop or OAuth Reddit.
7. India macro: live RBI/BIS data, or an updated dataset with an as-of date and a current MPC calendar.
8. Date-label or derive the heatmap weights; make the StatusBar honest.
9. Investigate the scenario refresh gate failure (H6).
10. Fix the 768 px top bar and hero layout (M7).
11. Fix the 10 lint errors, then turn off `ignoreBuildErrors` and `ignoreDuringBuilds` (M8).
12. Add `YOUTUBE_API_KEY` as a repo secret.

**Phase 3 — Accounts and alerts:** email verification and working reset emails (Resend plus your domain); the server-side alert engine on Vercel Schedules; a decision on Stripe (wire it, or remove the Pro/$29 marketing and the dead routes).

**Phase 4 — Code health:**
- Remove the dead files and the 15 unused deps, and clean up the root junk.
- Consolidate the Yahoo fetchers, market-hours logic and formatters.
- Add the missing error and empty states, `not-found.tsx`, and route `loading`/`error` files.
- Cache `getQuotes`, and trim the payloads for crypto, flights and news.

**Phase 5+ — Features, in value-per-effort order:**
1. Command-bar mnemonics.
2. Data-freshness badges.
3. EIA energy data.
4. Treasury curve.
5. Official economic calendar.
6. Form 4 insider detail.
7. Global policy rates.
8. ECB FX.
9. 13F holdings.
10. Country macro.
11. GDELT.
12. Portfolio upgrades.
13. Compare charts.
14. Moving quotes off Yahoo (needs your decision on sources).

---

## Not verified
- **Production (Vercel) env values**, including whether the leaked NEXTAUTH_SECRET is live there. The Vercel MCP needs `/mcp` auth.
- **AI features**: Gemini was deliberately off.
- **Google sign-in**: no client env locally.
- **Email delivery**: the Resend key is a placeholder.
- **Stripe**: not wired.
- **Backtest end-to-end run.**
- **ESPN and OpenF1 sports subsections.**
- **Each YouTube camera's live state at request time**: the API reports them as video entries; the daily check is inconclusive without the key.
- **Pages other than dashboard/cameras/settings/landing/auth at 1024 and 768**: only swept at 1440 in Saffron Dark this time. The last full 4-look sweep was 2026-10-30.
- **Production Redis configuration.**
