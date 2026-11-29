import { Router } from 'express';
import { z } from 'zod';
import type { Invite } from '@prisma/client';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { inviteLimiter } from '../middleware/rateLimit';
import { prisma, publicUser } from '../lib/prisma';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { frontendUrl } from '../config/env';
import { sendInviteEmail } from '../lib/mailer';
import { emitToUsers } from '../socket/io';
import { RESEND_COOLDOWN_MS, findUserByEmail, getSelf } from '../services/invites';

const router = Router();
router.use(requireAuth);

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

type PublicUser = NonNullable<Awaited<ReturnType<typeof findUserByEmail>>>;

/** What the client sees. `user` is the *other* person (null while the invited email has no account yet). */
const toView = (invite: Invite, user: PublicUser | null) => ({
  id: invite.id,
  status: invite.status,
  email: invite.toEmail,
  createdAt: invite.createdAt,
  acceptedAt: invite.acceptedAt,
  declinedAt: invite.declinedAt,
  user,
});

router.get('/', async (req, res) => {
  const self = await getSelf(me(req).id);

  const [receivedRows, sentRows] = await Promise.all([
    prisma.invite.findMany({
      where: { toEmail: self.email },
      orderBy: { createdAt: 'desc' },
      include: { from: publicUser },
    }),
    prisma.invite.findMany({ where: { fromId: self.id }, orderBy: { createdAt: 'desc' } }),
  ]);

  const invitees = sentRows.length
    ? await prisma.user.findMany({ where: { email: { in: sentRows.map((r) => r.toEmail) } }, ...publicUser })
    : [];
  const userByEmail = new Map(invitees.map((u) => [u.email!.toLowerCase(), u]));

  res.json({
    received: receivedRows.map(({ from, ...invite }) => toView(invite, from)),
    sent: sentRows.map((invite) => toView(invite, userByEmail.get(invite.toEmail) ?? null)),
  });
});

// Invite by email, or by the unique username of someone found through search.
const sendBody = z
  .object({
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(254).optional(),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .transform((v) => v.replace(/^@/, ''))
      .pipe(z.string().regex(/^[a-z0-9][a-z0-9_.]{1,28}[a-z0-9]$/, 'Enter a valid username'))
      .optional(),
  })
  .refine((b) => !!b.email !== !!b.username, { message: 'Provide an email or a username' });

router.post('/', inviteLimiter, validate(sendBody), async (req, res) => {
  const self = await getSelf(me(req).id);
  const body = req.body as { email?: string; username?: string };

  let target = body.email ? await findUserByEmail(body.email) : null;
  if (body.username) {
    target = await prisma.user.findFirst({ where: { username: body.username }, ...publicUser });
    if (!target) throw notFound('No one has that username');
  }
  const email = (body.email ?? target?.email)?.toLowerCase();
  if (!email) throw badRequest('This person cannot be invited');

  if (email === self.email) throw badRequest("You can't invite yourself");

  const already = await prisma.invite.findUnique({ where: { fromId_toEmail: { fromId: self.id, toEmail: email } } });
  if (already && already.status !== 'DECLINED') {
    throw conflict(already.status === 'ACCEPTED' ? 'You are already connected with this person' : 'You have already invited this person');
  }
  if (already?.declinedAt && Date.now() - already.declinedAt.getTime() < RESEND_COOLDOWN_MS) {
    throw conflict('This person declined your invite. You can invite them again after 24 hours.');
  }

  if (target) {
    const reverse = await prisma.invite.findUnique({ where: { fromId_toEmail: { fromId: target.id, toEmail: self.email } } });
    if (reverse && reverse.status !== 'DECLINED') {
      throw conflict(
        reverse.status === 'ACCEPTED'
          ? 'You are already connected with this person'
          : 'This person has already invited you. Accept their invite instead.',
      );
    }
  }

  // Inviting again after a decline reuses the row (it is unique per sender + email) and starts over as pending.
  const invite = already
    ? await prisma.invite.update({ where: { id: already.id }, data: { status: 'PENDING', createdAt: new Date(), declinedAt: null } })
    : await prisma.invite.create({ data: { fromId: self.id, toEmail: email } });

  // Best effort: the invite exists even if the email can't be delivered.
  sendInviteEmail(email, self.name, `${frontendUrl}/invite`).catch((err) => console.error('invite email failed', err));
  if (target) emitToUsers([target.id], 'invite:new', { id: invite.id });

  res.status(201).json(toView(invite, target));
});

router.post('/:id/accept', async (req, res) => {
  const self = await getSelf(me(req).id);
  const invite = await prisma.invite.findUnique({ where: { id: objectId.parse(req.params.id) }, include: { from: publicUser } });
  if (!invite) throw notFound('Invite not found');
  if (invite.toEmail !== self.email) throw forbidden('This invite is not for you');

  const { from, ...row } = invite;
  if (row.status === 'ACCEPTED') return res.json(toView(row, from));

  // Also works on a declined invite: people can change their mind.
  const accepted = await prisma.invite.update({
    where: { id: row.id },
    data: { status: 'ACCEPTED', acceptedAt: new Date(), declinedAt: null },
  });
  emitToUsers([from.id, self.id], 'invite:accepted', { id: accepted.id });
  res.json(toView(accepted, from));
});

/**
 * Recipient: declines a pending invite (kept as DECLINED so both sides see it).
 * Sender: cancels a pending invite (deleted). Accepted and declined invites can't be removed.
 */
router.delete('/:id', async (req, res) => {
  const self = await getSelf(me(req).id);
  const invite = await prisma.invite.findUnique({ where: { id: objectId.parse(req.params.id) } });
  if (!invite) throw notFound('Invite not found');

  const isSender = invite.fromId === self.id;
  if (!isSender && invite.toEmail !== self.email) throw forbidden('This invite is not yours');
  if (invite.status !== 'PENDING') throw badRequest('Only pending invites can be declined or cancelled');

  const recipient = await findUserByEmail(invite.toEmail);
  const people = [invite.fromId, ...(recipient ? [recipient.id] : [])];

  if (isSender) {
    await prisma.invite.delete({ where: { id: invite.id } });
    emitToUsers(people, 'invite:removed', { id: invite.id });
  } else {
    await prisma.invite.update({ where: { id: invite.id }, data: { status: 'DECLINED', declinedAt: new Date() } });
    emitToUsers(people, 'invite:declined', { id: invite.id });
  }
  res.json({ ok: true });
});

export default router;
