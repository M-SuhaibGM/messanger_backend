import { prisma } from '../lib/prisma';
import { notFound } from '../lib/errors';
import { emitToUsers, getIO, userRoom } from '../socket/io';
import { getConnections, getSelf } from './invites';

/**
 * Permanently deletes an account and everything that only makes sense with it.
 *
 *  - 1:1 chats (and groups that would be left with one member) are deleted with all their messages
 *  - bigger groups just lose this member (their own messages go with the account)
 *  - invites sent/received, sessions (refresh tokens) are removed
 *  - the id is pulled out of every "seen by" list, because MongoDB has no referential cleanup for id arrays
 */
export async function deleteAccount(userId: string) {
  const self = await getSelf(userId).catch(() => {
    throw notFound('User not found');
  });
  const contacts = [...(await getConnections(self)).keys()];

  const conversations = await prisma.conversation.findMany({
    where: { userIds: { has: userId } },
    select: { id: true, isGroup: true, userIds: true },
  });
  const doomed = conversations.filter((c) => !c.isGroup || c.userIds.length <= 2);
  const staying = conversations.filter((c) => c.isGroup && c.userIds.length > 2);

  if (doomed.length) await prisma.conversation.deleteMany({ where: { id: { in: doomed.map((c) => c.id) } } });
  for (const c of staying) {
    await prisma.conversation.update({ where: { id: c.id }, data: { users: { disconnect: { id: userId } } } });
  }

  await prisma.$runCommandRaw({
    update: 'Message',
    updates: [{ q: { seenIds: { $oid: userId } }, u: { $pull: { seenIds: { $oid: userId } } }, multi: true }],
  });

  await prisma.invite.deleteMany({ where: { toEmail: self.email } });
  // Cascades: messages, sent invites and refresh tokens.
  await prisma.user.delete({ where: { id: userId } });

  // Tell the other side (best effort: the account is already gone).
  for (const c of doomed) emitToUsers(c.userIds.filter((id) => id !== userId), 'conversation:remove', { id: c.id });
  emitToUsers(contacts, 'invite:removed', { id: userId });
  getIO().in(userRoom(userId)).disconnectSockets(true);
}
