import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/admin'
import { prisma } from '@/lib/prisma'
import { feedSnapshot, instanceStartedAt, instanceId, mergeFeeds, type FeedStats, type InstanceSummary } from '@/lib/feedHealth'
import { aiConfig, budgetDay } from '@/lib/ai/config'
import { MARKET_FEEDS, healthName } from '@/lib/apis/marketNews'
import { SENSITIVITIES, sensitivityAgeDays } from '@/lib/scenario/data'

// Admin-only data health page. Access is checked here, server-side, against the
// user's DB role (lib/admin.ts) — never the email address. The middleware also
// 404s /admin for non-admin tokens, but this check is the authority. Signed-out
// visitors are sent to sign-in by the middleware before reaching this page.
export const dynamic = 'force-dynamic'
export const metadata = { title: 'Data health', robots: { index: false, follow: false } }

// Feeds the app uses, so ones not yet called on this instance still appear.
const EXPECTED = [
  'Yahoo Finance', 'Yahoo Finance (yahoo-finance2)', 'Alpaca (IEX)', 'CoinGecko', 'NSE India', 'FRED', 'OpenSky',
  'USGS', 'WHO', 'Open-Meteo', 'OpenWeather', 'NewsAPI', 'Nasdaq', 'disease.sh', 'ISS position', 'ISS crew',
  'Reddit', 'TheSportsDB', 'Claude', 'Gemini', ...MARKET_FEEDS.map(healthName),
]


const ago = (t: number | null) => {
  if (!t) return '—'
  const s = Math.round((Date.now() - t) / 1000)
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}
const fmt = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' ET'

function statusOf(f?: FeedStats): { label: string; color: string } {
  if (!f) return { label: 'NO CALLS YET', color: 'var(--text-muted)' }
  if (f.lastErrorAt && (!f.lastOkAt || f.lastErrorAt > f.lastOkAt)) return { label: 'FAILING', color: 'var(--text-negative)' }
  if (f.failures > 0) return { label: 'OK (RECENT ERRORS)', color: 'var(--text-warning)' }
  return { label: 'OK', color: 'var(--text-positive)' }
}

const cell: React.CSSProperties = { padding: '5px 8px', borderBottom: '1px solid var(--border-color)', textAlign: 'left', verticalAlign: 'top' }
const head: React.CSSProperties = { ...cell, color: 'var(--text-muted)', fontWeight: 700, fontSize: 10, letterSpacing: '0.06em' }
const section: React.CSSProperties = { border: '1px solid var(--border-color)', background: 'var(--bg-panel)', marginBottom: 10, overflowX: 'auto' }
const title: React.CSSProperties = { padding: '8px 10px', borderBottom: '1px solid var(--border-color)', color: 'var(--text-accent)', fontWeight: 700, fontSize: 12, letterSpacing: '0.06em' }

export default async function HealthPage() {
  if (!(await requireAdmin())) notFound()

  // Existing rows only — this page adds reads, never writes.
  const day = budgetDay()
  const cfg = aiConfig()
  const monthStart = `${day.slice(0, 8)}01`
  const [geminiCounter, byModel, fallbacks, topUsers, monthSpend, aiRows, rlRows, healthRows] = await Promise.all([
    prisma.cachedData.findUnique({ where: { key: `gemini_budget:${day}:all` } }),
    prisma.aiUsage.groupBy({ by: ['provider', 'model'], where: { day }, _count: { _all: true }, _sum: { costUsd: true, inputTokens: true, outputTokens: true }, orderBy: { provider: 'asc' } }),
    prisma.aiUsage.groupBy({ by: ['fallbackReason'], where: { day, fallbackReason: { not: null } }, _count: { _all: true } }),
    prisma.aiUsage.groupBy({ by: ['userId'], where: { day: { gte: monthStart }, userId: { not: null } }, _sum: { costUsd: true }, _count: { _all: true }, orderBy: { _sum: { costUsd: 'desc' } }, take: 5 }),
    prisma.aiUsage.aggregate({ where: { day: { gte: monthStart }, provider: 'anthropic' }, _sum: { costUsd: true } }),
    prisma.cachedData.findMany({ where: { key: { startsWith: 'ai:' } }, orderBy: { key: 'asc' } }),
    prisma.cachedData.findMany({ where: { key: { startsWith: 'rl:' }, expiresAt: { gt: new Date() } }, select: { key: true, value: true } }),
    prisma.cachedData.findMany({ where: { key: { startsWith: 'health:' }, expiresAt: { gt: new Date() } } }),
  ])
  // AI usage (AiUsage rows; Gemini's counter also counts refused attempts once its cap is hit).
  const spentToday = byModel.filter(r => r.provider === 'anthropic').reduce((t, r) => t + (r._sum.costUsd ?? 0), 0)
  const geminiCalls = Number(geminiCounter?.value ?? 0)
  const fallbackCount = fallbacks.reduce((t, f) => t + f._count._all, 0)
  const emails = new Map((await prisma.user.findMany({ where: { id: { in: topUsers.map(u => u.userId!) } }, select: { id: true, email: true } })).map(u => [u.id, u.email]))
  // Email prefix only: the first 4 characters of the local part.
  const who = (id: string) => { const e = emails.get(id); return e ? `${e.split('@')[0].slice(0, 4)}…` : '(deleted account)' }
  const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`

  // Other instances' last reported summaries + this instance's live numbers
  // (its own stored summary is skipped — the live view is newer).
  const instances: InstanceSummary[] = healthRows
    .map(r => { try { return JSON.parse(r.value) as InstanceSummary } catch { return null } })
    .filter((s): s is InstanceSummary => !!s && s.instanceId !== instanceId)
  const seen = new Map(mergeFeeds([feedSnapshot(), ...instances.map(i => i.feeds)]).map(f => [f.feed, f]))
  const names = [...new Set([...EXPECTED, ...seen.keys()])].sort((a, b) => a.localeCompare(b))

  // Rate-limit counters, summarised per bucket (no per-user/IP detail shown).
  const buckets = new Map<string, { counters: number; hits: number }>()
  for (const r of rlRows) {
    const b = r.key.split(':')[1]
    const e = buckets.get(b) ?? { counters: 0, hits: 0 }
    e.counters++; e.hits += Number(r.value)
    buckets.set(b, e)
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-terminal)', color: 'var(--text-primary)', padding: 12, fontSize: 11 }}>
      <h1 style={{ fontSize: 'var(--fs-lg)', color: 'var(--text)', margin: '0 0 4px' }}>DATA HEALTH</h1>
      <p style={{ color: 'var(--text-muted)', margin: '0 0 12px', lineHeight: 1.6, maxWidth: 900 }}>
        Feed results are recorded passively from calls the app already makes. This view merges <b>this instance</b> (live, started {ago(instanceStartedAt)})
        with <b>{instances.length} other instance{instances.length === 1 ? '' : 's'}</b> that reported in the last hour
        {instances.length > 0 && <> (last reports: {instances.map(i => ago(i.reportedAt)).join(', ')})</>}.
        Instances report at most every 5 minutes, and only while serving write/auth/AI/Sheets requests — an instance serving only cached reads
        does not report. A feed served from cache shows its last successful call, not a fresh upstream contact.
      </p>

      <div style={section}>
        <div style={title}>AI USAGE — TODAY ({day}, Pacific)</div>
        <div style={{ padding: '8px 10px', lineHeight: 1.7 }}>
          <div>Claude spend today <b style={{ color: spentToday >= cfg.dailyBudgetUsd ? 'var(--text-negative)' : 'var(--text-positive)' }}>{usd(spentToday)}</b> of {usd(cfg.dailyBudgetUsd)} budget
            {spentToday >= cfg.dailyBudgetUsd && ' — budget reached, Gemini is serving'} · month to date <b>{usd(monthSpend._sum.costUsd ?? 0)}</b></div>
          <div style={{ color: 'var(--text-muted)' }}>Gemini calls today {Math.min(geminiCalls, cfg.geminiDailyLimit)} of {cfg.geminiDailyLimit}{geminiCalls > cfg.geminiDailyLimit ? ` (${geminiCalls - cfg.geminiDailyLimit} refused over cap)` : ''} · per user and per IP {cfg.userDailyLimit} AI requests/day · provider {cfg.provider}, fallback {cfg.fallback}</div>
        </div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={head}>PROVIDER</th><th style={head}>MODEL</th><th style={head}>CALLS</th><th style={head}>TOKENS IN / OUT</th><th style={head}>COST</th></tr></thead>
          <tbody>
            {byModel.length === 0 && <tr><td style={cell} colSpan={5}>No AI requests today.</td></tr>}
            {byModel.map(r => (
              <tr key={`${r.provider}:${r.model}`}>
                <td style={cell}>{r.provider === 'none' ? 'none (plain summary shown)' : r.provider}</td><td style={cell}>{r.model}</td><td style={cell}>{r._count._all}</td>
                <td style={cell}>{(r._sum.inputTokens ?? 0).toLocaleString('en-US')} / {(r._sum.outputTokens ?? 0).toLocaleString('en-US')}</td><td style={cell}>{usd(r._sum.costUsd ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={head}>FALLBACKS TODAY ({fallbackCount})</th><th style={head}>COUNT</th></tr></thead>
          <tbody>
            {fallbacks.length === 0 && <tr><td style={cell} colSpan={2}>No fallbacks today.</td></tr>}
            {fallbacks.map(f => <tr key={f.fallbackReason}><td style={cell}>{f.fallbackReason}</td><td style={cell}>{f._count._all}</td></tr>)}
          </tbody>
        </table>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={head}>TOP USERS BY SPEND — MONTH TO DATE</th><th style={head}>REQUESTS</th><th style={head}>COST</th></tr></thead>
          <tbody>
            {topUsers.length === 0 && <tr><td style={cell} colSpan={3}>No on-demand AI requests this month.</td></tr>}
            {topUsers.map(u => <tr key={u.userId}><td style={cell}>{who(u.userId!)}</td><td style={cell}>{u._count._all}</td><td style={cell}>{usd(u._sum.costUsd ?? 0)}</td></tr>)}
          </tbody>
        </table>
      </div>

      <div style={section}>
        <div style={title}>EXTERNAL FEEDS — {instances.length + 1} INSTANCE{instances.length ? 'S' : ''} MERGED</div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr>
            <th style={head}>FEED</th><th style={head}>STATUS</th><th style={head}>LAST SUCCESS</th><th style={head}>LAST ERROR</th>
            <th style={head}>LAST RESPONSE</th><th style={head}>ITEMS</th><th style={head}>CALLS / FAILED</th>
          </tr></thead>
          <tbody>
            {names.map(n => {
              const f = seen.get(n), s = statusOf(f)
              return (
                <tr key={n}>
                  <td style={cell}>{n}</td>
                  <td style={{ ...cell, color: s.color, fontWeight: 700 }}>{s.label}</td>
                  <td style={cell}>{ago(f?.lastOkAt ?? null)}</td>
                  <td style={{ ...cell, color: f?.lastError ? 'var(--text-negative)' : undefined, maxWidth: 360, wordBreak: 'break-word' }}>
                    {f?.lastErrorAt ? `${ago(f.lastErrorAt)} — ${f.lastError}` : '—'}
                  </td>
                  <td style={cell}>{f?.lastMs != null ? `${f.lastMs} ms${f.lastStatus ? ` · HTTP ${f.lastStatus}` : ''}` : '—'}</td>
                  <td style={cell}>{f?.lastItems != null ? f.lastItems : '—'}</td>
                  <td style={cell}>{f ? `${f.calls} / ${f.failures}` : '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div style={section}>
        <div style={title}>SCENARIO SENSITIVITY DATA</div>
        {(() => {
          const age = sensitivityAgeDays(), stale = age > 45, m = SENSITIVITIES.meta
          return (
            <div style={{ padding: '8px 10px', lineHeight: 1.7 }}>
              <div>Built {fmt(new Date(m.generatedAt))} — <b style={{ color: stale ? 'var(--text-negative)' : 'var(--text-positive)' }}>{Math.floor(age)} days old{stale ? ' (older than 45 days — refresh)' : ''}</b></div>
              <div style={{ color: 'var(--text-muted)' }}>Daily window {m.window.daily.start} to {m.window.daily.end} · weekly (USD/INR) {m.window.weekly.start} to {m.window.weekly.end} · rule: {m.reliableRule}</div>
              <div style={{ color: 'var(--text-muted)' }}>Refresh monthly: <code>npm run build:sensitivities</code>, then commit data/scenario/sensitivities.json and deploy.</div>
            </div>
          )
        })()}
      </div>

      <div style={section}>
        <div style={title}>AI CACHE (Postgres, shared by all instances)</div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={head}>KEY</th><th style={head}>GENERATED</th><th style={head}>NEXT REGENERATION AFTER</th></tr></thead>
          <tbody>
            {aiRows.length === 0 && <tr><td style={cell} colSpan={3}>No AI outputs cached yet.</td></tr>}
            {aiRows.map(r => (
              <tr key={r.key}><td style={cell}>{r.key}</td><td style={cell}>{fmt(r.updatedAt)}</td><td style={cell}>{fmt(r.expiresAt)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={section}>
        <div style={title}>RATE LIMITS — ACTIVE WINDOWS</div>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={head}>BUCKET</th><th style={head}>ACTIVE COUNTERS</th><th style={head}>REQUESTS COUNTED</th></tr></thead>
          <tbody>
            {buckets.size === 0 && <tr><td style={cell} colSpan={3}>No active rate-limit windows.</td></tr>}
            {[...buckets].sort().map(([b, e]) => (
              <tr key={b}><td style={cell}>{b}</td><td style={cell}>{e.counters}</td><td style={cell}>{e.hits}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
