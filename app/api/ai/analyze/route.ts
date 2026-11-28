import { NextRequest, NextResponse } from 'next/server';
import { geminiFlash, reserveOnDemand } from '@/lib/gemini';
import { z } from 'zod';
import { parseBody, shortText } from '@/lib/validation';
import { limiterId, clientIp, tooManyRequests } from '@/lib/rateLimit';

// `ticker` is really the subject: a symbol or a panel name ("Correlation Matrix").
// `data` is the panel's own snapshot — any JSON, but bounded so a caller can't
// stuff an arbitrarily large prompt.
const Body = z.object({
  ticker: shortText(100).min(1, 'ticker required'),
  context: shortText(2000).optional(),
  mode: z.enum(['USA', 'INDIA']).optional(),
  data: z.unknown().optional(),
}).refine(b => b.data === undefined || JSON.stringify(b.data).length <= 20_000, { message: 'data too large (max 20 KB)' });

// Streams Gemini output; cap a hung stream well under the 300s platform default.
export const maxDuration = 60

export async function POST(req: NextRequest) {
  try {
    if (!geminiFlash) {
      return NextResponse.json(
        { error: 'AI analysis is not available right now.' },
        { status: 503 }
      );
    }

    // Validate first: a malformed request must not spend a quota slot.
    const parsed = await parseBody(req, Body);
    if (parsed.error) return parsed.error;
    const { ticker, context, mode, data } = parsed.data;

    // Per-user and per-IP share of the on-demand budget, then the global budget (lib/gemini.ts).
    const rl = await reserveOnDemand(await limiterId(req), clientIp(req));
    if (!rl.ok && rl.reason === 'user') return tooManyRequests(rl.retryAfter ?? 3600, 'AI requests today (your share of the shared daily AI quota)');
    if (!rl.ok) {
      return NextResponse.json({ error: 'AI daily quota reached — try again after midnight Pacific time.' }, { status: 429 });
    }

    const systemPrompt = `You are GOD's Vision Analyst — a senior quantitative analyst with 20 years of experience at top hedge funds. You specialize in ${mode === 'INDIA' ? 'Indian equity markets (NSE/BSE), Nifty options, RBI policy' : 'US equity markets, Fed policy, S&P 500'}.

Give specific, actionable analysis. Always include:
- Current price assessment (cheap/fair/expensive)
- Key support and resistance levels
- Short-term bias (bullish/bearish/neutral) with reasoning
- Risk factors to watch
- One specific trade idea with entry, target, and stop loss

Be direct and specific. No vague statements. Use ${mode === 'INDIA' ? 'INR (₹)' : 'USD ($)'} for all prices.`;

    const userPrompt = `Analyze ${ticker} and provide a complete trading assessment.
${data ? `Current data: ${JSON.stringify(data)}` : ''}
${context ? `Additional context: ${context}` : ''}

Format your response in clear sections:
ASSESSMENT | LEVELS | BIAS | TRADE IDEA | RISKS`;

    const flash = geminiFlash;
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          const fullPrompt = `${systemPrompt}\n\n${userPrompt}`;
          const result = await flash.generateContentStream(fullPrompt);
          for await (const chunk of result.stream) {
            const text = chunk.text();
            if (text) {
              controller.enqueue(encoder.encode(text));
            }
          }
          controller.close();
        } catch (e: any) {
          controller.enqueue(encoder.encode(`\n\nError: ${e.message}`));
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Transfer-Encoding': 'chunked',
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
