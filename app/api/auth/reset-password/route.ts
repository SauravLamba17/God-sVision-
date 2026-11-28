import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import bcrypt from 'bcryptjs';
import { hashResetToken } from '@/lib/resetToken';
import { z } from 'zod';
import { parseBody } from '@/lib/validation';
import { checkLimits, LIMITS, clientIp, tooManyRequests } from '@/lib/rateLimit';

const Body = z.object({
  token: z.string().min(1, 'Token and new password required').max(200, 'Invalid or expired reset link'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters'),
});

export async function POST(req: NextRequest) {
  try {
    // Tokens are 256-bit, so this is not about guessing: it caps the bcrypt work one client can cause.
    const rl = await checkLimits([LIMITS.resetIp(clientIp(req))]);
    if (!rl.ok) return tooManyRequests(rl.retryAfter, 'password reset attempts');

    const parsed = await parseBody(req, Body);
    if (parsed.error) return parsed.error;
    const { token, newPassword } = parsed.data;
    // The DB holds only SHA-256(token); hash the submitted raw token to look it up.
    const tokenHash = hashResetToken(token);
    const resetToken = await prisma.passwordResetToken.findUnique({ where: { token: tokenHash } });

    if (!resetToken) {
      return NextResponse.json({ error: 'Invalid or expired reset link' }, { status: 400 });
    }
    if (resetToken.used) {
      return NextResponse.json({ error: 'This reset link has already been used' }, { status: 400 });
    }
    if (resetToken.expiresAt < new Date()) {
      return NextResponse.json({ error: 'This reset link has expired' }, { status: 400 });
    }

    // Claim the token atomically before changing anything: two requests racing with the same
    // link could both pass the checks above, so only the one that flips `used` may continue.
    const claimed = await prisma.passwordResetToken.updateMany({
      where: { token: tokenHash, used: false, expiresAt: { gt: new Date() } },
      data: { used: true },
    });
    if (claimed.count !== 1) {
      return NextResponse.json({ error: 'This reset link has already been used' }, { status: 400 });
    }

    // Same cost factor as registration (app/api/auth/register/route.ts).
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    // Rows for unknown emails exist only as rate-limit records (their raw token
    // was never sent), so there may be no matching user.
    const updated = await prisma.user.updateMany({
      where: { email: resetToken.email },
      // Bumping sessionVersion signs out every existing session for this account
      // (lib/auth.ts jwt callback) — a stolen cookie dies with the old password.
      data: { password: hashedPassword, sessionVersion: { increment: 1 } },
    });
    if (updated.count !== 1) {
      return NextResponse.json({ error: 'Invalid or expired reset link' }, { status: 400 });
    }

    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error('[Reset Password] Error:', e);
    return NextResponse.json({ error: 'Something went wrong' }, { status: 500 });
  }
}
