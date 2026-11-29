import jwt from 'jsonwebtoken';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { env } from '../config/env';
import { prisma, ownUser } from './prisma';
import { unauthorized } from './errors';

/**
 * Access token  : short-lived signed JWT (sent as `Authorization: Bearer`, and as the Socket.IO handshake token).
 * Refresh token : long-lived opaque random string. Only its sha256 hash is stored. Rotated on every use.
 */

export interface AuthUser {
  id: string;
  email: string;
}

const REUSE_GRACE_MS = 10_000; // two tabs refreshing at the same instant must not look like token theft

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export function signAccessToken(user: { id: string; email: string | null }) {
  return jwt.sign({ email: user.email }, env.ACCESS_TOKEN_SECRET, {
    subject: user.id,
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
}

export function verifyAccessToken(token: string): AuthUser {
  try {
    const payload = jwt.verify(token, env.ACCESS_TOKEN_SECRET) as jwt.JwtPayload;
    if (!payload.sub) throw unauthorized('Invalid token');
    return { id: payload.sub, email: String(payload.email ?? '') };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw unauthorized('Token expired', 'TOKEN_EXPIRED');
    throw unauthorized('Invalid token', 'TOKEN_INVALID');
  }
}

export async function issueTokens(user: { id: string; email: string | null }, familyId: string = randomUUID()) {
  const refreshToken = randomBytes(48).toString('base64url');
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
    },
  });
  return {
    accessToken: signAccessToken(user),
    refreshToken,
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  };
}

// MongoDB: an optional field that was never written is "unset", which `revokedAt: null` does NOT match.
const notRevoked = { OR: [{ revokedAt: null }, { revokedAt: { isSet: false } }] };

/** Kill every token of a session (logout / theft). Unlike rotation, this is never tolerated afterwards. */
const revokeFamily = (familyId: string) =>
  prisma.refreshToken.updateMany({
    where: { familyId },
    data: { revokedAt: new Date(), revokedReason: 'family' },
  });

/** Sign the user out everywhere except the session that owns `keepRaw` (the device that is changing the password). */
export async function revokeOtherSessions(userId: string, keepRaw?: string) {
  const keep = keepRaw ? await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(keepRaw) } }) : null;
  const keepFamily = keep && keep.userId === userId ? keep.familyId : null;
  await prisma.refreshToken.updateMany({
    where: { userId, ...notRevoked, ...(keepFamily ? { familyId: { not: keepFamily } } : {}) },
    data: { revokedAt: new Date(), revokedReason: 'family' },
  });
}

/** Exchange a refresh token for a new access + refresh token (rotation with reuse detection). */
export async function rotateRefreshToken(raw: string) {
  const record = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (!record) throw unauthorized('Invalid refresh token', 'REFRESH_INVALID');

  if (record.expiresAt.getTime() < Date.now()) {
    throw unauthorized('Refresh token expired', 'REFRESH_EXPIRED');
  }

  if (record.revokedAt) {
    const recentlyRotated =
      record.revokedReason === 'rotated' && Date.now() - record.revokedAt.getTime() <= REUSE_GRACE_MS;
    if (!recentlyRotated) {
      // A revoked/old token was replayed: assume theft and kill the whole session family.
      await revokeFamily(record.familyId);
      throw unauthorized('Refresh token reuse detected', 'REFRESH_REUSED');
    }
  } else {
    // If count is 0, a concurrent request rotated it a moment ago: treat as within the grace window.
    await prisma.refreshToken.updateMany({
      where: { id: record.id, ...notRevoked },
      data: { revokedAt: new Date(), revokedReason: 'rotated' },
    });
  }

  const user = await prisma.user.findUnique({ where: { id: record.userId }, ...ownUser });
  if (!user) throw unauthorized('User no longer exists', 'REFRESH_INVALID');

  const tokens = await issueTokens(user, record.familyId);
  return { user, ...tokens };
}

export async function revokeRefreshToken(raw: string) {
  const record = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (record) await revokeFamily(record.familyId);
}

/** Housekeeping: remove long-expired tokens. Call once on boot. */
export function startTokenCleanup() {
  const run = () =>
    prisma.refreshToken
      .deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } } })
      .catch((e) => console.error('refresh token cleanup failed', e));
  run();
  setInterval(run, 3_600_000).unref();
}
