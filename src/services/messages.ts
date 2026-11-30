import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma, messageInclude, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { emitToConversation } from '../socket/io';
import { sendPushToUsers } from '../lib/push';

type PublicUser = Prisma.UserGetPayload<typeof publicUser>;

/** 24-hex ObjectId made here (4-byte timestamp + 8 random bytes), so the insert needs no read-back. */
const newObjectId = () => Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex');

/**
 * One raw insert. The payload is built in memory from the input, the new id and createdAt: `sender` is the caller's
 * cached public profile and `replyTo` comes from the single read that also checks the quoted message belongs to this conversation.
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
  const id = newObjectId();
  const createdAt = new Date();
  const body = input.body || null;
  const image = input.image || null;
  const res = (await prisma.$runCommandRaw({
    insert: 'Message',
    documents: [
      {
        _id: { $oid: id },
        createdAt: { $date: createdAt.toISOString() },
        body,
        image,
        reactions: [],
        replyToId: input.replyToId ? { $oid: input.replyToId } : null,
        seenIds: [{ $oid: sender.id }],
        conversationId: { $oid: input.conversationId },
        senderId: { $oid: sender.id },
      },
    ],
  })) as { writeErrors?: unknown[] };
  // The command returns ok:1 even when the write itself failed.
  if (res.writeErrors?.length) throw new Error(`message insert failed: ${JSON.stringify(res.writeErrors)}`);

  const message = {
    id,
    createdAt,
    body,
    image,
    editedAt: null,
    deletedAt: null,
    reactions: [],
    replyToId: input.replyToId ?? null,
    seenIds: [sender.id],
    conversationId: input.conversationId,
    senderId: sender.id,
    sender,
    replyTo,
  };

  // Broadcast first, then do the bookkeeping: receivers shouldn't wait for it.
  const t1 = performance.now();
  emitToConversation(input.conversationId, 'message:new', message);
  if (timing) {
    timing.create = t1 - t0;
    timing.emit = performance.now() - t1;
  }

  // One round trip: bump lastMessageAt and get back what the push needs (name, isGroup, members).
  prisma
    .$runCommandRaw({
      findAndModify: 'Conversation',
      query: { _id: { $oid: input.conversationId } },
      update: { $set: { lastMessageAt: { $date: createdAt.toISOString() } } },
      fields: { name: 1, isGroup: 1, userIds: 1 },
    })
    .then((r) => {
      const conversation = (r as { value: { name?: string | null; isGroup?: boolean | null; userIds?: Oid[] } | null }).value;
      return conversation && notifyOthers(message, conversation);
    })
    .catch((e) => console.error('conversation bump / push notify failed', e));

  return message;
}

/** Web Push to the other members, so their phone / desktop shows it even when the site is closed. */
async function notifyOthers(
  message: { conversationId: string; senderId: string; body: string | null; image: string | null; sender: { name: string | null } },
  conversation: { name?: string | null; isGroup?: boolean | null; userIds?: Oid[] },
) {
  const recipients = (conversation.userIds ?? []).map((o) => o.$oid).filter((id) => id !== message.senderId);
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
