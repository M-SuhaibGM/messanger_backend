import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import jwt from 'jsonwebtoken';
import type { User } from '@prisma/client';
import { env, frontendUrl } from '../config/env';
import { sendPasswordResetEmail } from '../lib/mailer';
import { prisma } from '../lib/prisma';
import { HttpError, badRequest, conflict, notFound, unauthorized } from '../lib/errors';

import { issueTokens, revokeOtherSessions } from '../lib/tokens';

// Accounts created through Google have no password. Machine-readable so the UI can react to it.
export const GOOGLE_ACCOUNT_CODE = 'GOOGLE_ACCOUNT';
const googleOnly = (user: { password: string | null }) => !user.password;

const googleClient = new OAuth2Client();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // equalises timing for unknown emails

/** Emails are stored lower-cased; fall back to a case-insensitive scan for older mixed-case rows. */
async function findUserByEmail(email: string) {
  const exact = await prisma.user.findUnique({ where: { email } });
  if (exact) return exact;
  return prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
}

/** Takes the already-loaded user and drops what must never leave the server (same fields `ownUser` omits). */
async function sessionFor({ password: _password, conversationIds: _conversationIds, ...user }: User) {
  return { user, ...(await issueTokens(user)) };
}

export async function registerUser(input: { name: string; email: string; password: string }) {
  const existing = await findUserByEmail(input.email);
  if (existing) {
    if (googleOnly(existing)) {
      throw new HttpError(409, 'This email is already registered with Google. Please use "Sign in with Google" instead.', GOOGLE_ACCOUNT_CODE);
    }
    throw conflict('Email already exists');
  }
  const user = await prisma.user.create({
    data: { name: input.name, email: input.email, password: await bcrypt.hash(input.password, 10) },
  });
  return sessionFor(user);
}

export async function loginUser(input: { email: string; password: string }) {
  const user = await findUserByEmail(input.email);
  if (!user) throw notFound('No account found with this email. Please register first.');
  if (googleOnly(user)) {
    await bcrypt.compare(input.password, DUMMY_HASH); // keep timing similar to a real check
    throw new HttpError(400, 'You signed up with Google using this email. Please use "Sign in with Google" to log in.', GOOGLE_ACCOUNT_CODE);
  }
  const ok = await bcrypt.compare(input.password, user.password!);
  if (!ok) throw unauthorized('Invalid email or password');
  return sessionFor(user);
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
    // The email is verified by Google. If the existing account has a password but its email was never verified,
    // whoever registered it may not own the address (pre-registration takeover), so that password is discarded
    // and every session of the account is revoked. The real owner now signs in with Google.
    const unverifiedPassword = !!existing.password && !existing.emailVerified;
    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: {
        image: existing.image ?? payload.picture ?? null,
        name: existing.name ?? payload.name ?? null,
        emailVerified: existing.emailVerified ?? new Date(),
        ...(unverifiedPassword ? { password: null } : {}),
      },
    });
    if (unverifiedPassword) {
      await prisma.refreshToken.updateMany({
        where: { userId: existing.id },
        data: { revokedAt: new Date(), revokedReason: 'family' },
      });
    }
    return sessionFor(updated);
  }

  const created = await prisma.user.create({
    data: { email, name: payload.name ?? email.split('@')[0], image: payload.picture, emailVerified: new Date() },
  });
  return sessionFor(created);
}

// ---------- password reset ----------
// Stateless token: signed with a secret that includes the user's *current* password hash, so it stops working
// the moment the password changes (single use) and needs no extra database table.
const resetSecret = (passwordHash: string | null) => `${env.ACCESS_TOKEN_SECRET}:reset:${passwordHash ?? ''}`;

/** Always resolves the same way, so the response never reveals whether an email is registered. */
export async function requestPasswordReset(email: string) {
  const user = await findUserByEmail(email);
  if (!user?.email) throw notFound('Account does not exist');
  if (googleOnly(user)) {
    throw new HttpError(400, 'You signed in with Google using this email, so it has no password to reset. Please use "Sign in with Google".', GOOGLE_ACCOUNT_CODE);
  }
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
  if (!user || googleOnly(user)) throw invalid;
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

export const hasPassword = async (userId: string) =>
  !googleOnly((await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { password: true } })));

/** Signed-in password change. Other devices are signed out; the device that made the change stays signed in. */
export async function changePassword(userId: string, input: { currentPassword: string; newPassword: string; refreshToken?: string }) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound('User not found');
  if (googleOnly(user)) {
    throw new HttpError(400, 'Your account uses Google sign-in, so it has no password to change.', GOOGLE_ACCOUNT_CODE);
  }
  if (!(await bcrypt.compare(input.currentPassword, user.password!))) throw badRequest('Your current password is incorrect');
  if (input.currentPassword === input.newPassword) throw badRequest('Choose a new password that is different from the current one');

  await prisma.user.update({ where: { id: userId }, data: { password: await bcrypt.hash(input.newPassword, 10) } });
  await revokeOtherSessions(userId, input.refreshToken);
}
