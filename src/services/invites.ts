import { prisma, publicUser } from '../lib/prisma';
import { notFound } from '../lib/errors';

export interface Self {
  id: string;
  email: string;
  name: string | null;
}

/** The signed-in user as stored in the DB (the token's email claim could be stale). */
export async function getSelf(userId: string): Promise<Self> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, name: true } });
  if (!user?.email) throw notFound('User not found');
  return { id: user.id, email: user.email.toLowerCase(), name: user.name };
}

/** Case-insensitive lookup (older rows may not be lower-cased). */
export const findUserByEmail = (email: string) =>
  prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, ...publicUser });

/** userId -> when the invite was accepted, for everyone in my invite list. */
export async function getConnections(self: Pick<Self, 'id' | 'email'>): Promise<Map<string, Date>> {
  const email = self.email.toLowerCase();
  const rows = await prisma.invite.findMany({
    where: { status: 'ACCEPTED', OR: [{ fromId: self.id }, { toEmail: email }] },
  });

  // For invites I sent, the other person is identified by the invited email address.
  const sentEmails = rows.filter((r) => r.fromId === self.id).map((r) => r.toEmail);
  const invitees = sentEmails.length
    ? await prisma.user.findMany({ where: { email: { in: sentEmails } }, select: { id: true, email: true } })
    : [];
  const idByEmail = new Map(invitees.map((u) => [u.email!.toLowerCase(), u.id]));

  const connections = new Map<string, Date>();
  for (const row of rows) {
    const otherId = row.fromId === self.id ? idByEmail.get(row.toEmail) : row.fromId;
    if (otherId && otherId !== self.id && row.acceptedAt) connections.set(otherId, row.acceptedAt);
  }
  return connections;
}

/** A declined invite can only be sent again after this long (stops people pestering someone who said no). */
export const RESEND_COOLDOWN_MS = 24 * 60 * 60_000;

export type Relation = 'none' | 'connected' | 'invited' | 'invited_you' | 'declined_you' | 'declined_by_them';

/**
 * How `self` stands with each of the given users, for the username search:
 *  connected · invited (I sent, pending) · invited_you (they sent, pending)
 *  declined_you (I declined theirs) · declined_by_them (they declined mine) · none
 */
export async function getRelations(self: Self, others: { id: string; email: string | null }[]): Promise<Map<string, Relation>> {
  const result = new Map<string, Relation>(others.map((u) => [u.id, 'none']));
  const withEmail = others.filter((u) => u.email);
  if (!withEmail.length) return result;

  const rows = await prisma.invite.findMany({
    where: {
      OR: [
        { fromId: self.id, toEmail: { in: withEmail.map((u) => u.email!.toLowerCase()) } },
        { fromId: { in: withEmail.map((u) => u.id) }, toEmail: self.email },
      ],
    },
  });
  const idByEmail = new Map(withEmail.map((u) => [u.email!.toLowerCase(), u.id]));

  for (const row of rows) {
    const mine = row.fromId === self.id;
    const otherId = mine ? idByEmail.get(row.toEmail) : row.fromId;
    if (!otherId) continue;
    if (row.status === 'ACCEPTED') result.set(otherId, 'connected');
    else if (row.status === 'PENDING') result.set(otherId, mine ? 'invited' : 'invited_you');
    else if (result.get(otherId) === 'none') result.set(otherId, mine ? 'declined_by_them' : 'declined_you');
  }
  return result;
}
