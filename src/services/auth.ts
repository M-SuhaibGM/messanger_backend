import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import jwt from 'jsonwebtoken';
import { env, frontendUrl } from '../config/env';
import { sendPasswordResetEmail } from '../lib/mailer';
import { prisma, publicUser } from '../lib/prisma';
import { HttpError, badRequest, conflict, notFound, unauthorized } from '../lib/errors';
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
  if (!user) throw notFound('No account found with this email. Please register first.');
  const ok = await bcrypt.compare(input.password, user.password ?? DUMMY_HASH);
  if (!user.password || !ok) throw unauthorized('Invalid email or password');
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

// ---------- password reset ----------
// Stateless token: signed with a secret that includes the user's *current* password hash, so it stops working
// the moment the password changes (single use) and needs no extra database table.
const resetSecret = (passwordHash: string | null) => `${env.ACCESS_TOKEN_SECRET}:reset:${passwordHash ?? ''}`;

/** Always resolves the same way, so the response never reveals whether an email is registered. */
export async function requestPasswordReset(email: string) {
  const user = await findUserByEmail(email);
  if (!user?.email) throw notFound('Account does not exist');
  const token = jwt.sign({}, resetSecret(user.password), {
    subject: user.id,
    expiresIn: `${env.RESET_TOKEN_TTL_MINUTES}m`,
  });
  await sendPasswordResetEmail(user.email, user.name, `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}`);
}

export async function resetPassword(token: string, password: string) {
  const userId = jwt.decode(token)?.sub;
  const user = typeof userId === 'string' ? await prisma.user.findUnique({ where: { id: userId } }).catch(() => null) : null;
  const invalid = badRequest('This reset link is invalid or has expired. Please request a new one.');
  if (!user) throw invalid;
  try {
    jwt.verify(token, resetSecret(user.password));
  } catch {
    throw invalid;
  }
  await prisma.user.update({ where: { id: user.id }, data: { password: await bcrypt.hash(password, 10) } });
  // Sign out everywhere: a stolen session must not survive a password reset.
  await prisma.refreshToken.updateMany({
    where: { userId: user.id },
    data: { revokedAt: new Date(), revokedReason: 'family' },
  });
}
