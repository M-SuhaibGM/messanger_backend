import type { Prisma } from '@prisma/client';
import { prisma, messageInclude, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { emitToConversation } from '../socket/io';
import { sendPushToUsers } from '../lib/push';

type PublicUser = Prisma.UserGetPayload<typeof publicUser>;

/**
 * One insert. The payload is built in memory: `sender` is the caller's cached public profile and `replyTo` comes from
 * the single read that also checks the quoted message belongs to this conversation.
 */
export async function createMessage(
  sender: PublicUser,
  input: { conversationId: string; body?: string; image?: string; replyToId?: string },
  timing?: Record<string, number>,
) {
  let replyTo = null;
  if (input.replyToId) {
    const quoted = await prisma.message.findUnique({
      where: { id: input.replyToId },
      select: { id: true, body: true, image: true, deletedAt: true, senderId: true, conversationId: true },
    });
    // You can only quote a message of the same conversation.
    if (!quoted || quoted.conversationId !== input.conversationId) throw badRequest('The message you are replying to no longer exists');
    const { conversationId: _same, ...preview } = quoted;
    replyTo = preview;
  }

  const t0 = performance.now();
  const row = await prisma.message.create({
    data: {
      body: input.body || null,
      image: input.image || null,
      conversationId: input.conversationId,
      senderId: sender.id,
      seenIds: [sender.id],
      replyToId: input.replyToId ?? null,
    },
  });
  const message = { ...row, sender, replyTo };

  // Broadcast first, then do the bookkeeping: receivers shouldn't wait for it.
  const t1 = performance.now();
  emitToConversation(input.conversationId, 'message:new', message);
  if (timing) {
    timing.create = t1 - t0;
    timing.emit = performance.now() - t1;
  }

  prisma.conversation
    .update({
      where: { id: input.conversationId },
      data: { lastMessageAt: message.createdAt },
      select: { id: true },
    })
    .catch((e) => console.error('lastMessageAt update failed', e));

  notifyOthers(message).catch((e) => console.error('push notify failed', e));

  return message;
}

/** Web Push to the other members, so their phone / desktop shows it even when the site is closed. */
async function notifyOthers(message: { conversationId: string; senderId: string; body: string | null; image: string | null; sender: { name: string | null } }) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: message.conversationId },
    select: { name: true, isGroup: true, userIds: true },
  });
  if (!conversation) return;

  const recipients = conversation.userIds.filter((id) => id !== message.senderId);
  const sender = message.sender.name || 'Someone';
  const text = message.body?.trim() || '📷 Photo';
  const clip = (s: string) => (s.length > 140 ? `${s.slice(0, 137)}…` : s);

  await sendPushToUsers(recipients, {
    title: conversation.isGroup ? conversation.name || 'Group' : sender,
    body: clip(conversation.isGroup ? `${sender}: ${text}` : text),
    hiddenBody: 'New message',
    url: `/${conversation.isGroup ? 'groups' : 'conversations'}/${message.conversationId}`,
    tag: `conv-${message.conversationId}`,
  });
}

type Oid = { $oid: string };

/**
 * Add `userId` to the `seenIds` of the newest message: a single round trip, and `$addToSet` makes concurrent calls
 * (two tabs) safe. Returns the pre-update document, so nothing is broadcast when the user had already seen it.
 */
export async function markConversationSeen(userId: string, conversationId: string) {
  const res = (await prisma.$runCommandRaw({
    findAndModify: 'Message',
    query: { conversationId: { $oid: conversationId } },
    sort: { createdAt: -1 },
    update: { $addToSet: { seenIds: { $oid: userId } } },
    new: false,
    fields: { seenIds: 1 },
  })) as { value: { _id: Oid; seenIds?: Oid[] } | null };

  const last = res.value;
  if (!last || last.seenIds?.some((id) => id.$oid === userId)) return;
  emitToConversation(conversationId, 'message:seen', { conversationId, messageId: last._id.$oid, userId });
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
  await syncLastReaction(userId, message, next);
  return updated;
}

/**
 * Keep `Conversation.lastReaction` in step with the reaction that just changed, and tell the members so their chat
 * list can show it. A new reaction becomes the latest activity (and moves the chat up); removing the one that is
 * currently shown clears it. Never lets a failure here break the reaction itself.
 */
async function syncLastReaction(
  userId: string,
  message: { id: string; conversationId: string; body: string | null; image: string | null },
  emoji: string | null,
) {
  try {
    if (emoji) {
      const at = new Date();
      const lastReaction = {
        messageId: message.id,
        userId,
        emoji,
        at,
        body: message.body ? message.body.slice(0, 120) : null,
        image: message.image,
      };
      await prisma.conversation.update({
        where: { id: message.conversationId },
        data: { lastReaction, lastMessageAt: at },
        select: { id: true },
      });
      emitToConversation(message.conversationId, 'conversation:reaction', { conversationId: message.conversationId, lastReaction, lastMessageAt: at });
      return;
    }

    const conversation = await prisma.conversation.findUnique({
      where: { id: message.conversationId },
      select: { lastReaction: true },
    });
    const shown = conversation?.lastReaction;
    if (shown && shown.messageId === message.id && shown.userId === userId) {
      await prisma.conversation.update({ where: { id: message.conversationId }, data: { lastReaction: { unset: true } }, select: { id: true } });
      emitToConversation(message.conversationId, 'conversation:reaction', { conversationId: message.conversationId, lastReaction: null });
    }
  } catch (e) {
    console.error('lastReaction sync failed', e);
  }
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

/** A deleted message must not keep showing a reaction preview in the chat list. */
async function clearLastReactionOf(conversationId: string, messageId: string) {
  try {
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { lastReaction: true } });
    if (conversation?.lastReaction?.messageId !== messageId) return;
    await prisma.conversation.update({ where: { id: conversationId }, data: { lastReaction: { unset: true } }, select: { id: true } });
    emitToConversation(conversationId, 'conversation:reaction', { conversationId, lastReaction: null });
  } catch (e) {
    console.error('lastReaction clear failed', e);
  }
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
  await clearLastReactionOf(message.conversationId, messageId);
  return updated;
}
