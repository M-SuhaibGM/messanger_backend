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
export async function getConnections(self: Self): Promise<Map<string, Date>> {
  const rows = await prisma.invite.findMany({
    where: { status: 'ACCEPTED', OR: [{ fromId: self.id }, { toEmail: self.email }] },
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
