import { Router, type Request } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { listMessages } from '../services/messages';
import { getConnections } from '../services/invites';
import { closeConversationRoom, emitToConversation, emitToUsers, joinUsersToConversation } from '../socket/io';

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

router.get('/', async (req, res) => {
  const conversations = await prisma.conversation.findMany({
    where: { userIds: { has: me(req).id } },
    orderBy: { lastMessageAt: 'desc' },
    include: listInclude,
  });
  res.json(
    conversations.map((c) => ({
      ...c,
      messages: c.messages.map((m) => ({ ...m, sender: c.users.find((u) => u.id === m.senderId) })),
    })),
  );
});

const createSchema = z.object({
  isGroup: z.boolean().optional(),
  userId: objectId.optional(), // 1:1 chat
  name: z.string().trim().min(1, 'Group name is required').max(80).optional(), // group
  members: z.array(objectId).max(100).optional(), // group
});

router.post('/', validate(createSchema), async (req, res) => {
  const self = me(req);
  const body = req.body as z.infer<typeof createSchema>;

  if (body.isGroup) {
    if (!body.name) throw badRequest('Group name is required');
    const memberIds = [...new Set([...(body.members ?? []), self.id])];
    if (memberIds.length < 3) throw badRequest('A group needs at least 2 other members');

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
  res.json(await listMessages(id, { before: query.before, limit: query.limit }));
});

router.delete('/:id/messages', async (req, res) => {
  const conversation = await getMemberConversation(req, objectId.parse(req.params.id));
  await prisma.message.deleteMany({ where: { conversationId: conversation.id } });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { lastReaction: null } });
  emitToConversation(conversation.id, 'conversation:clear', { id: conversation.id });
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
