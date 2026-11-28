import { NextResponse } from 'next/server';
import { isRedisAvailable } from '@/lib/cache';
import { requireAdmin } from '@/lib/admin';

// Infrastructure detail, so admin-only (lib/admin.ts checks the DB role).
// Was /api/cache-status, readable by any signed-in user.
export const dynamic = 'force-dynamic';

export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(
    {
      redis: isRedisAvailable() ? 'connected' : 'not configured (using in-memory fallback only)',
      timestamp: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
