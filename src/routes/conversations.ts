import { Router, type Request } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma, publicUser } from '../lib/prisma';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { listMessages } from '../services/messages';
import { getConnections } from '../services/invites';
import { closeConversationRoom, emitToUsers, joinUsersToConversation, leaveUsersFromConversation } from '../socket/io';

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

type Group = Awaited<ReturnType<typeof getMemberConversation>>;

/** The group's admins. Older groups have no list yet: the members named `Creater` are the admins (same rule as the client's `groupAdminIds`). */
const adminIdsOf = (c: Pick<Group, 'adminIds' | 'Creater' | 'users'>) =>
  c.adminIds.length ? c.adminIds : c.users.filter((u) => !!c.Creater && u.name === c.Creater).map((u) => u.id);

/** Only a group admin may change the group. */
async function getAdminGroup(req: Request, conversationId: string) {
  const conversation = await getMemberConversation(req, conversationId);
  if (!conversation.isGroup) throw badRequest('This is not a group');
  if (!adminIdsOf(conversation).includes(me(req).id)) throw forbidden('Only a group admin can do this');
  return conversation;
}

/** What members need to refresh after a group changes. */
const groupUpdate = (c: Pick<Group, 'id' | 'name' | 'description' | 'image' | 'users' | 'adminIds' | 'Creater'>) => ({
  id: c.id, name: c.name, description: c.description, image: c.image, users: c.users, adminIds: adminIdsOf(c),
});

/** Saves the admin list and tells every member. */
async function saveAdmins(group: Group, adminIds: string[]) {
  const updated = await prisma.conversation.update({ where: { id: group.id }, data: { adminIds }, include: { users: publicUser } });
  emitToUsers(updated.userIds, 'conversation:update', groupUpdate(updated));
  return groupUpdate(updated);
}

/** Takes one person out of a group (removed by an admin, or leaving). The group never ends up without an admin. */
async function removeFromGroup(group: Group, userId: string) {
  const rest = group.userIds.filter((id) => id !== userId);
  if (!rest.length) {
    await prisma.conversation.delete({ where: { id: group.id } });
    emitToUsers([userId], 'conversation:remove', { id: group.id });
    closeConversationRoom(group.id);
    return { ok: true };
  }
  const admins = adminIdsOf(group).filter((id) => id !== userId);
  const updated = await prisma.conversation.update({
    where: { id: group.id },
    data: { users: { disconnect: [{ id: userId }] }, adminIds: admins.length ? admins : [rest[0]] },
    include: { users: publicUser },
  });
  emitToUsers([userId], 'conversation:remove', { id: group.id });
  leaveUsersFromConversation([userId], group.id);
  emitToUsers(rest, 'conversation:update', groupUpdate(updated));
  return { ok: true };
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
  image: z.string().url().max(2000).startsWith('https://').optional(), // group photo
  members: z.array(objectId).max(100).optional(), // group
});

const updateSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required').max(80).optional(),
  description: z.string().trim().max(200).optional(),
  image: z.string().url().max(2000).startsWith('https://').nullable().optional(), // null removes the photo
});

const addMembersSchema = z.object({ members: z.array(objectId).min(1).max(100) });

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
        image: body.image ?? null,
        isGroup: true,
        Creater: creator?.name ?? self.email,
        adminIds: [self.id],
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
// Search a conversation's messages by text (newest first), skipping what this user cleared.
router.get('/:id/search', async (req, res) => {
  const id = objectId.parse(req.params.id);
  const { q } = z.object({ q: z.string().trim().min(1).max(100) }).parse(req.query);
  await getMemberConversation(req, id);
  const after = await clearedAtOf(me(req).id, id);
  res.json(
    await prisma.message.findMany({
      where: { conversationId: id, deletedAt: null, body: { contains: q, mode: 'insensitive' }, ...(after && { createdAt: { gt: after } }) },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, body: true, createdAt: true, senderId: true },
    }),
  );
});

// Admin: change the group's name, description or photo.
router.patch('/:id', validate(updateSchema), async (req, res) => {
  const group = await getAdminGroup(req, objectId.parse(req.params.id));
  const body = req.body as z.infer<typeof updateSchema>;
  const updated = await prisma.conversation.update({
    where: { id: group.id },
    data: { name: body.name, description: body.description === undefined ? undefined : body.description || null, image: body.image },
    include: { users: publicUser },
  });
  emitToUsers(updated.userIds, 'conversation:update', groupUpdate(updated));
  res.json(groupUpdate(updated));
});

// Admin: add people from the admin's invite list.
router.post('/:id/members', validate(addMembersSchema), async (req, res) => {
  const group = await getAdminGroup(req, objectId.parse(req.params.id));
  const ids = [...new Set((req.body as z.infer<typeof addMembersSchema>).members)].filter((id) => !group.userIds.includes(id));
  if (!ids.length) throw badRequest('They are already in the group');

  const connections = await getConnections(me(req));
  if (ids.some((id) => !connections.has(id))) throw forbidden('You can only add people from your invite list');
  if ((await prisma.user.count({ where: { id: { in: ids } } })) !== ids.length) throw badRequest('One or more members do not exist');

  const updated = await prisma.conversation.update({
    where: { id: group.id },
    data: { users: { connect: ids.map((id) => ({ id })) } },
    include: { ...listInclude },
  });
  joinUsersToConversation(ids, group.id);
  emitToUsers(ids, 'conversation:new', updated); // the new members get the group in their list
  emitToUsers(group.userIds, 'conversation:update', groupUpdate(updated)); // the old members see the new people
  res.json(groupUpdate(updated));
});

const memberParams = z.object({ id: objectId, userId: objectId });

// Admin: remove someone else from the group.
router.delete('/:id/members/:userId', async (req, res) => {
  const { id, userId } = memberParams.parse(req.params);
  const group = await getAdminGroup(req, id);
  if (userId === me(req).id) throw badRequest('Use "leave" to exit the group');
  if (!group.userIds.includes(userId)) throw notFound('They are not in this group');
  res.json(await removeFromGroup(group, userId));
});

// Any member: leave the group.
router.post('/:id/leave', async (req, res) => {
  const group = await getMemberConversation(req, objectId.parse(req.params.id));
  if (!group.isGroup) throw badRequest('This is not a group');
  res.json(await removeFromGroup(group, me(req).id));
});

// Admin: make a member an admin / dismiss an admin (at least one admin stays).
router.post('/:id/admins/:userId', async (req, res) => {
  const { id, userId } = memberParams.parse(req.params);
  const group = await getAdminGroup(req, id);
  if (!group.userIds.includes(userId)) throw notFound('They are not in this group');
  res.json(await saveAdmins(group, [...new Set([...adminIdsOf(group), userId])]));
});
router.delete('/:id/admins/:userId', async (req, res) => {
  const { id, userId } = memberParams.parse(req.params);
  const group = await getAdminGroup(req, id);
  const admins = adminIdsOf(group).filter((adminId) => adminId !== userId);
  if (!admins.length) throw badRequest('A group needs at least one admin');
  res.json(await saveAdmins(group, admins));
});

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
