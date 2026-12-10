import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { parseBody, shortText } from '@/lib/validation';
import { limiterId, clientIp, tooManyRequests } from '@/lib/rateLimit';
import { aiEnabled, streamText } from '@/lib/ai';
import { reserveUser, usageUserId } from '@/lib/ai/usage';
import { dataBlock } from '@/lib/ai/prompt';

// `ticker` is really the subject: a symbol or a panel name ("Correlation Matrix").
// `data` is the panel's own snapshot — any JSON, but bounded so a caller can't
// stuff an arbitrarily large prompt.
const Body = z.object({
  ticker: shortText(100).min(1, 'ticker required'),
  context: shortText(2000).optional(),
  mode: z.enum(['USA', 'INDIA']).optional(),
  data: z.unknown().optional(),
}).refine(b => b.data === undefined || JSON.stringify(b.data).length <= 20_000, { message: 'data too large (max 20 KB)' });

// Streams Claude (Gemini fallback before the first token); cap a hung stream well under the 300s default.
export const maxDuration = 60

const UNAVAILABLE = 'AI analysis is not available right now.'

export async function POST(req: NextRequest) {
  try {
    if (!aiEnabled()) return NextResponse.json({ error: UNAVAILABLE }, { status: 503 });

    // Validate first: a malformed request must not spend a quota slot.
    const parsed = await parseBody(req, Body);
    if (parsed.error) return parsed.error;
    const { ticker, context, mode, data } = parsed.data;

    // The user's and their IP's daily AI share (AI_USER_DAILY_LIMIT), counted once per request.
    const uid = await limiterId(req);
    const rl = await reserveUser(uid, clientIp(req));
    if (!rl.ok) return tooManyRequests(rl.retryAfter ?? 3600, 'AI requests today (your daily AI share)');

    const market = mode === 'INDIA' ? 'Indian markets (NSE/BSE)' : 'US markets';
    const system = `You are GOD's Vision Analyst. You write a short briefing about one terminal panel's data for a reader following ${market}.
Rules — follow exactly:
- Describe ONLY what the supplied panel data shows. Every number you write must appear in that data; never invent prices, levels, targets, stops, forecasts or statistics.
- No advice and no trade ideas: never tell the reader to buy, sell, enter, exit or hold anything.
- Correlation, not cause: write "moved with", "coincided with", "historically tended to". Never "because", "will", "predict".
- If the data is thin or missing, say what is missing instead of guessing.
- Plain text in these sections: SUMMARY | NOTABLE MOVES | WHAT THE DATA SHOWS | RISKS VISIBLE IN THE DATA. At most 250 words.`;
    const prompt = [
      `Panel: ${JSON.stringify(ticker)}`,
      data !== undefined ? dataBlock('panel', data, 12_000) : 'No panel data was supplied.',
      context ? dataBlock('context', context, 2000) : '',
      'Write the briefing now.',
    ].filter(Boolean).join('\n\n');

    const out = await streamText({ feature: 'brief', system, prompt, maxTokens: 3000, userId: usageUserId(uid), timeoutMs: 15_000 });
    if (!out) return NextResponse.json({ error: UNAVAILABLE }, { status: 503 });

    return new Response(out.stream, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-AI-Provider': out.meta.provider,
        'X-AI-Model': out.meta.model,
        ...(out.meta.fallbackReason ? { 'X-AI-Fallback': '1' } : {}),
      },
    });
  } catch (e) {
    console.error('[AI] /api/ai/analyze:', e);
    return NextResponse.json({ error: UNAVAILABLE }, { status: 500 });
  }
}
