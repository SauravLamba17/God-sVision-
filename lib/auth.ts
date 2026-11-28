import { NextAuthOptions } from 'next-auth';
import { PrismaAdapter } from '@next-auth/prisma-adapter';
import type { Adapter, AdapterUser } from 'next-auth/adapters';
import CredentialsProvider from 'next-auth/providers/credentials';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';
import { normalizeEmail } from '@/lib/email';

// OAuth sign-ups and lookups go through the adapter: normalise the email there
// too, so a Google address can never create a second, differently-cased account.
const baseAdapter = PrismaAdapter(prisma);
const adapter: Adapter = {
  ...baseAdapter,
  createUser: (user: Omit<AdapterUser, 'id'>) => baseAdapter.createUser!({ ...user, email: normalizeEmail(user.email) }),
  getUserByEmail: (email: string) => baseAdapter.getUserByEmail!(normalizeEmail(email)),
  updateUser: (user: Partial<AdapterUser> & Pick<AdapterUser, 'id'>) =>
    baseAdapter.updateUser!(user.email ? { ...user, email: normalizeEmail(user.email) } : user),
};

export const authOptions: NextAuthOptions = {
  adapter,
  session: { strategy: 'jwt' },
  pages: { signIn: '/auth/signin', error: '/auth/error' },
  providers: [
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          (await import('next-auth/providers/google')).default({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          }),
        ]
      : []),
    CredentialsProvider({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;
        const user = await prisma.user.findUnique({ where: { email: normalizeEmail(credentials.email) } });
        if (!user || !user.password) return null;
        const valid = await bcrypt.compare(credentials.password, user.password);
        if (!valid) return null;
        return { id: user.id, email: user.email, name: user.name, plan: user.plan, role: user.role, sessionVersion: user.sessionVersion } as any;
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        // `user` is the authorize() result or, for OAuth, the adapter's DB row.
        token.id = (user as any).id;
        token.plan = (user as any).plan ?? 'free';
        token.role = (user as any).role ?? 'user';
        token.sv = (user as any).sessionVersion ?? 0;
        return token;
      }
      // Re-read the account on every refresh. Throwing makes NextAuth clear the
      // cookie and getServerSession() return null:
      //  - deleted account → a JWT must not outlive its user;
      //  - sessionVersion changed (password reset) → every older session ends.
      // role is refreshed here too, so the middleware's /admin gate sees a
      // demotion. A DB error fails open — a Neon blip must not sign every user out.
      if (token.id) {
        const row = await prisma.user
          .findUnique({ where: { id: token.id as string }, select: { role: true, sessionVersion: true } })
          .catch(() => undefined);
        if (row === null) throw new Error('Session user no longer exists');
        if (row) {
          // Tokens issued before this field existed carry no sv: they match version 0.
          if (((token.sv as number | undefined) ?? 0) !== row.sessionVersion) throw new Error('Session revoked');
          token.role = row.role;
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        (session.user as any).id = token.id as string;
        (session.user as any).plan = token.plan as string;
      }
      return session;
    },
  },
  secret: process.env.NEXTAUTH_SECRET,
};
