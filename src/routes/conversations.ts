import { Router, type Request } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { listMessages } from '../services/messages';
import { getConnections } from '../services/invites';
import { closeConversationRoom, emitToUsers, joinUsersToConversation } from '../socket/io';

const router = Router();
router.use(requireAuth);

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** Conversation + members + only its latest message (all the sidebar needs). The sender is filled from `users`. */
const listInclude = {
  users: publicUser,
  messages: { orderBy: { createdAt: 'desc' as const }, take: 1 },
};

async function getMemberConversation(req: Request, conversationId: string) {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { users: publicUser },
  });
  if (!conversation) throw notFound('Conversation not found');
  if (!conversation.userIds.includes(me(req).id)) throw forbidden('You are not part of this conversation');
  return conversation;
}

/** When this user last cleared the chat (messages up to then are hidden from them only). */
const clearedAtOf = (userId: string, conversationId: string) =>
  prisma.chatClear.findUnique({ where: { userId_conversationId: { userId, conversationId } } }).then((c) => c?.at);

router.get('/', async (req, res) => {
  const userId = me(req).id;
  const [conversations, clears] = await Promise.all([
    prisma.conversation.findMany({
      where: { userIds: { has: userId } },
      orderBy: { lastMessageAt: 'desc' },
      include: listInclude,
    }),
    prisma.chatClear.findMany({ where: { userId } }),
  ]);
  const clearedAt = new Map(clears.map((c) => [c.conversationId, c.at]));
  res.json(
    conversations.map((c) => {
      const cleared = clearedAt.get(c.id);
      return {
        ...c,
        lastReaction: cleared && c.lastReaction && c.lastReaction.at <= cleared ? null : c.lastReaction,
        messages: c.messages
          .filter((m) => !cleared || m.createdAt > cleared)
          .map((m) => ({ ...m, sender: c.users.find((u) => u.id === m.senderId) })),
      };
    }),
  );
});

const createSchema = z.object({
  isGroup: z.boolean().optional(),
  userId: objectId.optional(), // 1:1 chat
  name: z.string().trim().min(1, 'Group name is required').max(80).optional(), // group
  description: z.string().trim().max(200).optional(), // group
  members: z.array(objectId).max(100).optional(), // group
});

router.post('/', validate(createSchema), async (req, res) => {
  const self = me(req);
  const body = req.body as z.infer<typeof createSchema>;

  if (body.isGroup) {
    if (!body.name) throw badRequest('Group name is required');
    const memberIds = [...new Set([...(body.members ?? []), self.id])];
    if (memberIds.length < 2) throw badRequest('A group needs at least 1 other member');

    const connections = await getConnections(self);
    if (memberIds.some((id) => id !== self.id && !connections.has(id))) {
      throw forbidden('You can only add people from your invite list');
    }

    const found = await prisma.user.count({ where: { id: { in: memberIds } } });
    if (found !== memberIds.length) throw badRequest('One or more members do not exist');

    const creator = await prisma.user.findUnique({ where: { id: self.id }, select: { name: true } });
    const conversation = await prisma.conversation.create({
      data: {
        name: body.name,
        description: body.description || null,
        isGroup: true,
        Creater: creator?.name ?? self.email,
        users: { connect: memberIds.map((id) => ({ id })) },
      },
      include: { users: publicUser, messages: true },
    });
    joinUsersToConversation(memberIds, conversation.id);
    emitToUsers(memberIds, 'conversation:new', conversation);
    return res.status(201).json(conversation);
  }

  if (!body.userId) throw badRequest('userId is required');
  if (body.userId === self.id) throw badRequest('You cannot start a conversation with yourself');

  const connections = await getConnections(self);
  if (!connections.has(body.userId)) {
    throw forbidden('You can only chat with people in your invite list. Send them an invite first.');
  }

  // isGroup is unset (not false) on 1:1 chats, so filter in JS instead of in the query.
  const candidates = await prisma.conversation.findMany({
    where: {
      OR: [{ userIds: { equals: [self.id, body.userId] } }, { userIds: { equals: [body.userId, self.id] } }],
    },
    include: { users: publicUser },
  });
  const existing = candidates.find((c) => !c.isGroup);
  if (existing) return res.json(existing);

  const other = await prisma.user.findUnique({ where: { id: body.userId }, select: { id: true } });
  if (!other) throw notFound('User not found');

  const conversation = await prisma.conversation.create({
    data: { users: { connect: [{ id: self.id }, { id: body.userId }] } },
    include: { users: publicUser, messages: true },
  });
  joinUsersToConversation([self.id, body.userId], conversation.id);
  emitToUsers([self.id, body.userId], 'conversation:new', conversation);
  res.status(201).json(conversation);
});

router.get('/:id', async (req, res) => {
  res.json(await getMemberConversation(req, objectId.parse(req.params.id)));
});

router.get('/:id/messages', async (req, res) => {
  const id = objectId.parse(req.params.id);
  const query = z
    .object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      before: z.coerce.date().optional(),
    })
    .parse(req.query);

  await getMemberConversation(req, id);
  res.json(await listMessages(id, { before: query.before, after: await clearedAtOf(me(req).id, id), limit: query.limit }));
});

// "Clear chat": hides the history for the caller only (all their devices); the other members keep their messages.
router.delete('/:id/messages', async (req, res) => {
  const userId = me(req).id;
  const conversation = await getMemberConversation(req, objectId.parse(req.params.id));
  const at = new Date();
  await prisma.chatClear.upsert({
    where: { userId_conversationId: { userId, conversationId: conversation.id } },
    create: { userId, conversationId: conversation.id, at },
    update: { at },
  });
  emitToUsers([userId], 'conversation:clear', { id: conversation.id });
  res.json({ ok: true });
});

router.delete('/:id', async (req, res) => {
  const conversation = await getMemberConversation(req, objectId.parse(req.params.id));
  await prisma.conversation.delete({ where: { id: conversation.id } });
  emitToUsers(conversation.userIds, 'conversation:remove', { id: conversation.id });
  closeConversationRoom(conversation.id);
  res.json({ ok: true });
});

export default router;
