import { prisma, messageInclude } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { emitToConversation } from '../socket/io';

export async function createMessage(
  senderId: string,
  input: { conversationId: string; body?: string; image?: string; replyToId?: string },
) {
  if (input.replyToId) {
    // You can only quote a message of the same conversation.
    const quoted = await prisma.message.findFirst({
      where: { id: input.replyToId, conversationId: input.conversationId },
      select: { id: true },
    });
    if (!quoted) throw badRequest('The message you are replying to no longer exists');
  }

  const message = await prisma.message.create({
    data: {
      body: input.body || null,
      image: input.image || null,
      Conversation: { connect: { id: input.conversationId } },
      sender: { connect: { id: senderId } },
      seen: { connect: { id: senderId } },
      ...(input.replyToId && { replyTo: { connect: { id: input.replyToId } } }),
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

/** Loads a message and makes sure `userId` belongs to its conversation. */
async function getMessageForMember(userId: string, messageId: string) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { id: true, senderId: true, conversationId: true, body: true, image: true, deletedAt: true, reactions: true },
  });
  if (!message) throw notFound('Message not found');
  const member = await prisma.conversation.count({ where: { id: message.conversationId, userIds: { has: userId } } });
  if (!member) throw forbidden('Not a member of this conversation');
  return message;
}

const withInclude = (id: string) => prisma.message.findUniqueOrThrow({ where: { id }, include: messageInclude });

/**
 * Set, change or remove my reaction. `emoji: null` removes it; sending the emoji I already have also removes it
 * (tap again to undo). Everyone in the conversation gets the updated message.
 */
export async function reactToMessage(userId: string, messageId: string, emoji: string | null) {
  const message = await getMessageForMember(userId, messageId);
  if (message.deletedAt) throw badRequest('This message was deleted');

  const mine = (message.reactions ?? []).find((r) => r.userId === userId);
  const next = emoji && mine?.emoji !== emoji ? emoji : null;

  if (mine) {
    await prisma.message.update({ where: { id: messageId }, data: { reactions: { deleteMany: { where: { userId } } } } });
  }
  if (next) {
    await prisma.message.update({ where: { id: messageId }, data: { reactions: { push: { userId, emoji: next } } } });
  }

  const updated = await withInclude(messageId);
  emitToConversation(message.conversationId, 'message:update', updated);
  return updated;
}

/** Change the text of one of my own messages. */
export async function editMessage(userId: string, messageId: string, body: string) {
  const message = await getMessageForMember(userId, messageId);
  if (message.senderId !== userId) throw forbidden('You can only edit your own messages');
  if (message.deletedAt) throw badRequest('This message was deleted');
  if (!message.body) throw badRequest('Only text messages can be edited');

  const text = body.trim();
  if (!text) throw badRequest('Message is empty');
  if (text === message.body) return withInclude(messageId);

  const updated = await prisma.message.update({
    where: { id: messageId },
    data: { body: text, editedAt: new Date() },
    include: messageInclude,
  });
  emitToConversation(message.conversationId, 'message:update', updated);
  return updated;
}

/** "Delete for everyone": the row stays (so replies to it still make sense) but text, image and reactions are gone. */
export async function deleteMessage(userId: string, messageId: string) {
  const message = await getMessageForMember(userId, messageId);
  if (message.senderId !== userId) throw forbidden('You can only delete your own messages');
  if (message.deletedAt) return withInclude(messageId);

  const updated = await prisma.message.update({
    where: { id: messageId },
    data: { body: null, image: null, deletedAt: new Date(), reactions: { set: [] } },
    include: messageInclude,
  });
  emitToConversation(message.conversationId, 'message:update', updated);
  return updated;
}
