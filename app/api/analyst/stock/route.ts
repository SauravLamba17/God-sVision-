/* eslint-disable @typescript-eslint/no-explicit-any */
import * as z4 from 'zod/v4'
import { aiEnabled, generateJSON, type AIMeta } from '@/lib/ai'
import { reserveUser, usageUserId } from '@/lib/ai/usage'
import { dataBlock } from '@/lib/ai/prompt'
import { cachedAI } from '@/lib/aiCache'
import { NextRequest, NextResponse } from 'next/server'
import { getCache, setCache } from '@/lib/cache'
import { buildStockSnapshot, matchNewsForTicker, generateSyntheticOptionsChain, StockSnapshot } from '@/lib/apis/analyst-data'
import { getQuoteSummary } from '@/lib/apis/yahoo'
import { z } from 'zod'
import { parseQuery, ticker as tickerSchema } from '@/lib/validation'
import { limiterId, clientIp } from '@/lib/rateLimit'
import { connectionsFor } from '@/lib/graph'
import { arrow } from '@/lib/format'

const Query = z.object({ ticker: tickerSchema, market: z.string().trim().toUpperCase().pipe(z.enum(['US', 'IN'])).default('IN') })

// Per-ticker snapshot + AI (Claude Sonnet → Gemini); cold path can run tens of seconds.
export const maxDuration = 60

function simpleScore(s: StockSnapshot): number {
  let score = 0
  if (s.rsi !== null && s.rsi >= 45 && s.rsi <= 65) score += 2
  if (s.sma20 !== null && s.sma50 !== null && s.price > s.sma20 && s.sma20 > s.sma50) score += 2
  if (s.supertrend.trend === 'UP') score += 2
  if (s.supertrend.trend === 'DOWN') score -= 2
  if (s.macd.histogram !== null && s.macd.histogram > 0) score += 1
  if (s.volumeRatio > 1.2) score += 1
  return score
}

function ruleBasedVerdict(s: StockSnapshot, news: { title: string }[]) {
  const score = simpleScore(s)
  const verdict = score >= 3 ? 'BUY' : score <= -2 ? 'SELL' : 'HOLD'
  const confidence = Math.min(95, Math.max(40, 55 + score * 7))
  const newsTxt = news.length ? ` Recent headline: "${news[0].title}".` : ''
  const analysis = `${s.name} (${s.ticker}) trades at ${s.price.toFixed(2)}, ${arrow(s.changePct) === '' ? 'unchanged' : `${s.changePct > 0 ? 'up' : 'down'} ${Math.abs(s.changePct).toFixed(2)}%`} on the session. Supertrend is ${s.supertrend.trend ?? 'undetermined'}, RSI reads ${s.rsi?.toFixed(1) ?? 'N/A'}, and MACD histogram is ${s.macd.histogram !== null && s.macd.histogram > 0 ? 'positive' : 'negative'}. Price sits ${s.price > (s.sma20 ?? 0) ? 'above' : 'below'} its 20-day average with volume running ${s.volumeRatio.toFixed(1)}x the 20-day norm.${newsTxt} Nearest support at ${s.support[0]?.toFixed(2) ?? 'N/A'}, resistance at ${s.resistance[0]?.toFixed(2) ?? 'N/A'}.`
  return { analysis, verdict, confidence }
}

const SYSTEM_PROMPT = `You are GOD's VISION ANALYST, a senior quantitative analyst. You will receive one stock's full technical snapshot and recent headlines.
Respond with JSON: { "analysis": string (150-220 words, data-driven, terminal-style prose, no bullet points), "verdict": "BUY"|"SELL"|"HOLD", "confidence": number (0-100) }.
Quote only numbers that appear in the snapshot.`
const VerdictSchema = z4.object({ analysis: z4.string(), verdict: z4.enum(['BUY', 'SELL', 'HOLD']), confidence: z4.number() })

export async function GET(req: NextRequest) {
  // Validated: the ticker becomes a cache key and an AI-cache key, so free-form
  // strings would mint unbounded cache entries (and Gemini attempts).
  const q = parseQuery(req, Query)
  if (q.error) return q.error
  const { ticker, market } = q.data
  const uid = await limiterId(req)

  const cacheKey = `analyst_stock_${ticker}`
  const cached = await getCache<any>(cacheKey)
  if (cached && !cached.stale) return NextResponse.json({ data: cached.data, source: 'cached' })

  try {
    const snapshot = await buildStockSnapshot(ticker, true)
    if (!snapshot) {
      const fallback = await getCache<any>(cacheKey)
      if (fallback) return NextResponse.json({ data: fallback.data, source: 'stale' })
      return NextResponse.json({ error: `No data available for ${ticker}` }, { status: 404 })
    }

    let news: { title: string; url: string; source: string; publishedAt: string }[] = []
    if (market === 'IN') {
      const newsCache = await getCache<any>('india_news')
      const articles: any[] = newsCache?.data?.articles || []
      news = matchNewsForTicker(articles, ticker, 5)
    }

    const optionsChain = generateSyntheticOptionsChain(snapshot.price, snapshot.atr)

    let fundamentals: any = null
    try {
      fundamentals = await getQuoteSummary(ticker)
    } catch { /* best-effort only */ }

    type Verdict = { analysis: string; verdict: string; confidence: number }
    let ai: Verdict | null = null
    // Was labelled 'live' even when the AI failed and the rule-based verdict
    // was shown. 'ai-stale' = last good AI verdict (budget used up / providers down).
    let source: 'live' | 'ai-stale' | 'rules' = 'rules'
    let aiGeneratedAt: number | null = null
    let aiMeta: AIMeta | null = null

    if (aiEnabled()) {
      // On-demand: per ticker, cached globally for 6h; a cache miss costs the asking user one
      // of their daily AI requests (lib/ai/usage reserveUser), then Claude Sonnet → Gemini.
      const cachedVerdict = await cachedAI<Verdict & { meta: AIMeta }>(`ai:analyst-stock:v2:${market}:${ticker.toUpperCase().slice(0, 20)}`, 6 * 3600, async () => {
        const gate = await reserveUser(uid, clientIp(req))
        if (!gate.ok) throw new Error('Per-user daily AI limit reached')
        const { candles, ...snapshotForPrompt } = snapshot
        const r = await generateJSON({
          feature: 'analyst', system: SYSTEM_PROMPT, maxTokens: 2500, userId: usageUserId(uid),
          prompt: `${dataBlock('stock-snapshot', snapshotForPrompt, 10_000)}\n\n${dataBlock('recent-headlines', news.map(n => n.title), 3000)}\n\nProduce the verdict JSON now.`,
        }, VerdictSchema)
        if (!r) throw new Error('AI verdict unavailable')
        return { ...r.value, confidence: Math.max(0, Math.min(100, Math.round(r.value.confidence))), meta: r.meta }
      })
      if (cachedVerdict) {
        const { meta, ...verdict } = cachedVerdict.data
        ai = verdict
        aiMeta = meta
        source = cachedVerdict.stale ? 'ai-stale' : 'live'
        aiGeneratedAt = cachedVerdict.generatedAt
      }
    }
    if (!ai) ai = ruleBasedVerdict(snapshot, news)

    // Curated Entity Graph links (static reference data, no I/O).
    const connections = connectionsFor(ticker)
    // aiMeta: which provider/model wrote `ai` (null = rule-based). The deep dive itself is unchanged.
    const result = { snapshot, news, optionsChain, fundamentals, ai, aiMeta, connections, generatedAt: Date.now(), aiGeneratedAt, aiStale: source === 'ai-stale' }
    await setCache(cacheKey, result, 300)
    return NextResponse.json({ data: result, source })
  } catch (err) {
    const fallback = await getCache<any>(cacheKey)
    if (fallback) return NextResponse.json({ data: fallback.data, source: 'stale' })
    return NextResponse.json({ error: String(err) })
  }
}
