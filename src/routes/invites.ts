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
import { findUserByEmail, getSelf } from '../services/invites';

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

router.post(
  '/',
  inviteLimiter,
  validate(z.object({ email: z.string().trim().toLowerCase().email('Enter a valid email').max(254) })),
  async (req, res) => {
    const self = await getSelf(me(req).id);
    const { email } = req.body as { email: string };

    if (email === self.email) throw badRequest("You can't invite yourself");

    const already = await prisma.invite.findUnique({ where: { fromId_toEmail: { fromId: self.id, toEmail: email } } });
    if (already) {
      throw conflict(already.status === 'ACCEPTED' ? 'You are already connected with this person' : 'You have already invited this email');
    }

    const target = await findUserByEmail(email);
    if (target) {
      const reverse = await prisma.invite.findUnique({ where: { fromId_toEmail: { fromId: target.id, toEmail: self.email } } });
      if (reverse) {
        throw conflict(
          reverse.status === 'ACCEPTED'
            ? 'You are already connected with this person'
            : 'This person has already invited you. Accept their invite instead.',
        );
      }
    }

    const invite = await prisma.invite.create({ data: { fromId: self.id, toEmail: email } });

    // Best effort: the invite exists even if the email can't be delivered.
    sendInviteEmail(email, self.name, `${frontendUrl}/invite`).catch((err) => console.error('invite email failed', err));
    if (target) emitToUsers([target.id], 'invite:new', { id: invite.id });

    res.status(201).json(toView(invite, target));
  },
);

router.post('/:id/accept', async (req, res) => {
  const self = await getSelf(me(req).id);
  const invite = await prisma.invite.findUnique({ where: { id: objectId.parse(req.params.id) }, include: { from: publicUser } });
  if (!invite) throw notFound('Invite not found');
  if (invite.toEmail !== self.email) throw forbidden('This invite is not for you');

  const { from, ...row } = invite;
  if (row.status === 'ACCEPTED') return res.json(toView(row, from));

  const accepted = await prisma.invite.update({
    where: { id: row.id },
    data: { status: 'ACCEPTED', acceptedAt: new Date() },
  });
  emitToUsers([from.id, self.id], 'invite:accepted', { id: accepted.id });
  res.json(toView(accepted, from));
});

/** Decline (recipient) or cancel (sender) a pending invite. Accepted invites can't be removed. */
router.delete('/:id', async (req, res) => {
  const self = await getSelf(me(req).id);
  const invite = await prisma.invite.findUnique({ where: { id: objectId.parse(req.params.id) } });
  if (!invite) throw notFound('Invite not found');
  if (invite.fromId !== self.id && invite.toEmail !== self.email) throw forbidden('This invite is not yours');
  if (invite.status !== 'PENDING') throw badRequest('Accepted invites cannot be removed');

  await prisma.invite.delete({ where: { id: invite.id } });

  const recipient = await findUserByEmail(invite.toEmail);
  emitToUsers([invite.fromId, ...(recipient ? [recipient.id] : [])], 'invite:removed', { id: invite.id });
  res.json({ ok: true });
});

export default router;
