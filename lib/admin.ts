import 'server-only'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

/**
 * The signed-in user if their DB row says role = admin, else null.
 * Reads the role from the database on every call: the email address, the JWT
 * and the middleware gate are never the authority. Every /admin page and
 * /api/admin route must call this.
 */
export async function requireAdmin(): Promise<{ id: string } | null> {
  const session = await getServerSession(authOptions)
  const id = (session?.user as { id?: string } | undefined)?.id
  if (!id) return null
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true } })
  return user?.role === 'admin' ? { id: user.id } : null
}
