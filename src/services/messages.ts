import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma, messageInclude, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { emitToConversation } from '../socket/io';
import { sendPushToUsers } from '../lib/push';

type PublicUser = Prisma.UserGetPayload<typeof publicUser>;

/** 24-hex ObjectId made here (4-byte timestamp + 8 random bytes), so the insert needs no read-back. */
const newObjectId = () => Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex');

/** Voice messages are Cloudinary "video" uploads in the messenger/voice folder (see signUpload). */
const isVoice = (url?: string | null) => !!url && url.includes('/video/upload/') && url.includes('/messenger/voice/');

/**
 * One raw insert. The payload is built in memory from the input, the new id and createdAt: `sender` is the caller's
 * cached public profile and `replyTo` comes from the single read that also checks the quoted message belongs to this conversation.
 */
export async function createMessage(
  sender: PublicUser,
  input: { conversationId: string; body?: string; image?: string; fileName?: string; fileSize?: number; duration?: number; replyToId?: string },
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
  // The name and size only make sense for a document.
  const isFile = !!image && image.includes('/raw/upload/');
  const fileName = isFile ? input.fileName ?? null : null;
  const fileSize = isFile ? input.fileSize ?? null : null;
  // The length only makes sense for a voice message.
  const duration = isVoice(image) ? input.duration ?? null : null;
  const res = (await prisma.$runCommandRaw({
    insert: 'Message',
    documents: [
      {
        _id: { $oid: id },
        createdAt: { $date: createdAt.toISOString() },
        body,
        image,
        fileName,
        fileSize,
        duration,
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
    fileName,
    fileSize,
    duration,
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
  message: { conversationId: string; senderId: string; body: string | null; image: string | null; fileName: string | null; sender: { name: string | null } },
  conversation: { name?: string | null; isGroup?: boolean | null; userIds?: Oid[] },
) {
  const recipients = (conversation.userIds ?? []).map((o) => o.$oid).filter((id) => id !== message.senderId);
  const sender = message.sender.name || 'Someone';
  const text = message.body?.trim() || (message.image?.includes('/raw/upload/') ? `📄 ${message.fileName || 'Document'}` : isVoice(message.image) ? '🎤 Voice message' : message.image?.includes('/video/upload/') ? '🎥 Video' : '📷 Photo');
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

/** Latest `limit` messages (or the `limit` before `before`), returned oldest-first. `after`: the viewer's "clear chat" time. */
export async function listMessages(conversationId: string, opts: { before?: Date; after?: Date; limit: number }) {
  const rows = await prisma.message.findMany({
    where: { conversationId, ...((opts.before || opts.after) && { createdAt: { ...(opts.before && { lt: opts.before }), ...(opts.after && { gt: opts.after }) } }) },
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    include: messageInclude,
  });
  const hasMore = rows.length > opts.limit;
  return { messages: rows.slice(0, opts.limit).reverse(), hasMore };
}

type RawDate = { $date: string | { $numberLong: string } };
type RawMessage = {
  _id: Oid;
  createdAt: RawDate;
  body?: string | null;
  image?: string | null;
  fileName?: string | null;
  fileSize?: number | null;
  duration?: number | null;
  editedAt?: RawDate | null;
  deletedAt?: RawDate | null;
  reactions?: { userId: Oid; emoji: string }[];
  replyToId?: Oid | null;
  seenIds?: Oid[];
  conversationId: Oid;
  senderId: Oid;
};

const oid = (id: string) => ({ $oid: id });
const toDate = (d?: RawDate | null) => (d ? new Date(typeof d.$date === 'string' ? d.$date : Number(d.$date.$numberLong)) : null);

const withInclude = (id: string) => prisma.message.findUniqueOrThrow({ where: { id }, include: messageInclude });

type Change = {
  update: object | object[];
  /** Extra match conditions. */
  filter?: object;
  /** Only the sender may do this; this text is the error otherwise. */
  own?: string;
  /** Text messages only. */
  text?: boolean;
  /** An already-deleted message is not an error: there is just nothing to do. */
  deletedOk?: boolean;
};

/**
 * One findAndModify on Message that returns the new document. The caller's conversations (their socket rooms) and
 * "not deleted" / "is mine" are part of the query, so the checks cost no extra reads. Returns null when there was
 * nothing to change; otherwise a failed match costs one read to tell the client why.
 */
async function change(me: PublicUser, conversationIds: string[], messageId: string, c: Change) {
  const res = (await prisma.$runCommandRaw({
    findAndModify: 'Message',
    query: {
      _id: oid(messageId),
      conversationId: { $in: conversationIds.map(oid) },
      deletedAt: null,
      ...(c.own ? { senderId: oid(me.id) } : {}),
      ...c.filter,
    },
    update: c.update,
    new: true,
  } as Prisma.InputJsonObject)) as { value: RawMessage | null };
  if (res.value) return res.value;

  const m = await prisma.message.findUnique({ where: { id: messageId }, select: { senderId: true, conversationId: true, deletedAt: true, body: true } });
  if (!m) throw notFound('Message not found');
  if (!conversationIds.includes(m.conversationId)) throw forbidden('Not a member of this conversation');
  if (c.own && m.senderId !== me.id) throw forbidden(c.own);
  if (m.deletedAt && !c.deletedOk) throw badRequest('This message was deleted');
  if (c.text && !m.body) throw badRequest('Only text messages can be edited');
  return null;
}

/** Builds the `message:update` payload (same shape as before) from the returned document, and broadcasts it. */
async function publish(raw: RawMessage, me: PublicUser) {
  // `sender` is me for edit/delete and usually someone else for a reaction; `replyTo` only exists on replies.
  const [sender, replyTo] = await Promise.all([
    raw.senderId.$oid === me.id ? me : prisma.user.findUniqueOrThrow({ where: { id: raw.senderId.$oid }, ...publicUser }),
    raw.replyToId ? prisma.message.findUnique({ where: { id: raw.replyToId.$oid }, ...messageInclude.replyTo }) : null,
  ]);
  const message = {
    id: raw._id.$oid,
    createdAt: toDate(raw.createdAt),
    body: raw.body ?? null,
    image: raw.image ?? null,
    fileName: raw.fileName ?? null,
    fileSize: raw.fileSize ?? null,
    duration: raw.duration ?? null,
    editedAt: toDate(raw.editedAt),
    deletedAt: toDate(raw.deletedAt),
    reactions: (raw.reactions ?? []).map((r) => ({ userId: r.userId.$oid, emoji: r.emoji })),
    replyToId: raw.replyToId?.$oid ?? null,
    seenIds: (raw.seenIds ?? []).map((i) => i.$oid),
    conversationId: raw.conversationId.$oid,
    senderId: raw.senderId.$oid,
    sender,
    replyTo,
  };
  emitToConversation(message.conversationId, 'message:update', message);
  return message;
}

/** One findAndModify on the conversation, in the background; the members are told only if it matched. */
function patchConversation(conversationId: string, match: object, update: object, event: object) {
  prisma
    .$runCommandRaw({ findAndModify: 'Conversation', query: { _id: oid(conversationId), ...match }, update, fields: { _id: 1 } } as Prisma.InputJsonObject)
    .then((r) => (r as { value: unknown }).value && emitToConversation(conversationId, 'conversation:reaction', { conversationId, ...event }))
    .catch((e) => console.error('lastReaction sync failed', e));
}

/**
 * Set, change or remove my reaction. `emoji: null` removes it; sending the emoji I already have also removes it
 * (tap again to undo). The toggle runs inside Mongo as an update pipeline, so it needs no read first.
 */
export async function reactToMessage(me: PublicUser, conversationIds: string[], messageId: string, emoji: string | null) {
  const mine = oid(me.id);
  const filter = (cond: object) => ({ $filter: { input: { $ifNull: ['$reactions', []] }, as: 'r', cond } });
  const others = filter({ $ne: ['$$r.userId', mine] });
  const same = { $gt: [{ $size: filter({ $and: [{ $eq: ['$$r.userId', mine] }, { $eq: ['$$r.emoji', { $literal: emoji }] }] }) }, 0] };
  const reactions =
    emoji === null ? others : { $cond: [same, others, { $concatArrays: [others, [{ userId: mine, emoji: { $literal: emoji } }]] }] };

  // Never null: `change` throws unless it matched (only edit / delete can have "nothing to do").
  const message = await publish((await change(me, conversationIds, messageId, { update: [{ $set: { reactions } }] }))!, me);

  // Keep `Conversation.lastReaction` (the chat-list preview) in step. A new reaction is the latest activity and moves
  // the chat up; removing mine clears the preview only if it is the one shown.
  const next = message.reactions.find((r) => r.userId === me.id)?.emoji ?? null;
  if (next) {
    const at = new Date();
    const lastReaction = { messageId, userId: me.id, emoji: next, at, body: message.body ? message.body.slice(0, 120) : null, image: message.image };
    const stored = { ...lastReaction, messageId: oid(messageId), userId: mine, at: { $date: at.toISOString() } };
    patchConversation(message.conversationId, {}, { $set: { lastReaction: stored, lastMessageAt: stored.at } }, { lastReaction, lastMessageAt: at });
  } else {
    patchConversation(
      message.conversationId,
      { 'lastReaction.messageId': oid(messageId), 'lastReaction.userId': mine },
      { $unset: { lastReaction: '' } },
      { lastReaction: null },
    );
  }
  return message;
}

/** Change the text of one of my own messages (`body` is already trimmed and non-empty by the socket schema). */
export async function editMessage(me: PublicUser, conversationIds: string[], messageId: string, body: string) {
  const raw = await change(me, conversationIds, messageId, {
    own: 'You can only edit your own messages',
    text: true,
    filter: { body: { $nin: [null, body] } }, // same text: nothing to change
    update: { $set: { body, editedAt: { $date: new Date().toISOString() } } },
  });
  return raw ? publish(raw, me) : withInclude(messageId);
}

/** "Delete for everyone": the row stays (so replies to it still make sense) but text, image and reactions are gone. */
export async function deleteMessage(me: PublicUser, conversationIds: string[], messageId: string) {
  const raw = await change(me, conversationIds, messageId, {
    own: 'You can only delete your own messages',
    deletedOk: true,
    update: { $set: { body: null, image: null, fileName: null, fileSize: null, duration: null, deletedAt: { $date: new Date().toISOString() }, reactions: [] } },
  });
  if (!raw) return withInclude(messageId);
  const message = await publish(raw, me);
  // A deleted message must not keep showing a reaction preview in the chat list.
  patchConversation(message.conversationId, { 'lastReaction.messageId': oid(messageId) }, { $unset: { lastReaction: '' } }, { lastReaction: null });
  return message;
}
