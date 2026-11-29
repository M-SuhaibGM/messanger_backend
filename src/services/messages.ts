import { prisma, messageInclude } from '../lib/prisma';
import { emitToConversation } from '../socket/io';

export async function createMessage(
  senderId: string,
  input: { conversationId: string; body?: string; image?: string },
) {
  const message = await prisma.message.create({
    data: {
      body: input.body || null,
      image: input.image || null,
      Conversation: { connect: { id: input.conversationId } },
      sender: { connect: { id: senderId } },
      seen: { connect: { id: senderId } },
    },
    include: messageInclude,
  });

  // Broadcast first, then do the bookkeeping: receivers shouldn't wait for it.
  emitToConversation(input.conversationId, 'message:new', message);

  prisma.conversation
    .update({
      where: { id: input.conversationId },
      data: { lastMessageAt: message.createdAt },
      select: { id: true },
    })
    .catch((e) => console.error('lastMessageAt update failed', e));

  return message;
}

/** Mark the newest message of a conversation as seen by `userId`. No-op (and no broadcast) if already seen. */
export async function markConversationSeen(userId: string, conversationId: string) {
  const last = await prisma.message.findFirst({
    where: { conversationId },
    orderBy: { createdAt: 'desc' },
    include: messageInclude,
  });
  if (!last || last.seenIds.includes(userId)) return last;

  const updated = await prisma.message.update({
    where: { id: last.id },
    data: { seen: { connect: { id: userId } } },
    include: messageInclude,
  });
  emitToConversation(conversationId, 'message:update', updated);
  return updated;
}

/** Latest `limit` messages (or the `limit` before `before`), returned oldest-first. */
export async function listMessages(conversationId: string, opts: { before?: Date; limit: number }) {
  const rows = await prisma.message.findMany({
    where: { conversationId, ...(opts.before && { createdAt: { lt: opts.before } }) },
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    include: messageInclude,
  });
  const hasMore = rows.length > opts.limit;
  return { messages: rows.slice(0, opts.limit).reverse(), hasMore };
}
