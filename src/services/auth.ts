import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../config/env';
import { prisma, publicUser } from '../lib/prisma';
import { HttpError, conflict, unauthorized } from '../lib/errors';
import { issueTokens } from '../lib/tokens';

const googleClient = new OAuth2Client();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // equalises timing for unknown emails

/** Emails are stored lower-cased; fall back to a case-insensitive scan for older mixed-case rows. */
async function findUserByEmail(email: string) {
  const exact = await prisma.user.findUnique({ where: { email } });
  if (exact) return exact;
  return prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
}

async function sessionFor(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, ...publicUser });
  return { user, ...(await issueTokens(user)) };
}

export async function registerUser(input: { name: string; email: string; password: string }) {
  if (await findUserByEmail(input.email)) throw conflict('Email already exists');
  const user = await prisma.user.create({
    data: { name: input.name, email: input.email, password: await bcrypt.hash(input.password, 10) },
  });
  return sessionFor(user.id);
}

export async function loginUser(input: { email: string; password: string }) {
  const user = await findUserByEmail(input.email);
  // Always run bcrypt so response time doesn't reveal whether the email exists.
  const ok = await bcrypt.compare(input.password, user?.password ?? DUMMY_HASH);
  if (!user || !user.password || !ok) throw unauthorized('Invalid email or password');
  return sessionFor(user.id);
}

/** Verify a Google ID token (from Google Identity Services) and sign the user in, creating them if needed. */
export async function loginWithGoogle(idToken: string) {
  if (!env.GOOGLE_CLIENT_ID) throw new HttpError(503, 'Google sign-in is not configured');

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch {
    throw unauthorized('Invalid Google credential');
  }
  if (!payload?.email || !payload.email_verified) throw unauthorized('Google email is not verified');

  const email = payload.email.toLowerCase();
  const existing = await findUserByEmail(email);

  if (existing) {
    // Verified Google email matches an existing account: sign in, and fill in blanks.
    if (!existing.image || !existing.name || !existing.emailVerified) {
      await prisma.user.update({
        where: { id: existing.id },
        data: {
          image: existing.image ?? payload.picture ?? null,
          name: existing.name ?? payload.name ?? null,
          emailVerified: existing.emailVerified ?? new Date(),
        },
      });
    }
    return sessionFor(existing.id);
  }

  const created = await prisma.user.create({
    data: { email, name: payload.name ?? email.split('@')[0], image: payload.picture, emailVerified: new Date() },
  });
  return sessionFor(created.id);
}
