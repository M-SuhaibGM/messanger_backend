import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma, publicUser, ownUser } from '../lib/prisma';
import { conflict } from '../lib/errors';
import { searchLimiter } from '../middleware/rateLimit';
import { getConnections, getRelations, getSelf } from '../services/invites';
import { deleteAccount } from '../services/account';
import { hasPassword } from '../services/auth';
import { getIO } from '../socket/io';

const router = Router();
router.use(requireAuth);

// Lower-case letters, digits, "_" and "." ; 3-30 characters; starts and ends with a letter or digit.
const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.]{1,28}[a-z0-9]$/, 'Username must be 3-30 characters: letters, numbers, "_" or "."');

/** Optional text field that can be cleared: an empty string becomes null. */
const clearable = (schema: z.ZodString) =>
  z
    .union([z.literal('').transform(() => null), schema])
    .nullable()
    .optional();

export const BIO_MAX = 140;

/** One short line: control characters and line breaks become spaces, runs of spaces collapse, ends are trimmed. */
const bio = z
  .string()
  .transform((v) => v.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim())
  .refine((v) => [...v].length <= BIO_MAX, `Bio can be at most ${BIO_MAX} characters`)
  .transform((v) => v || null)
  .nullable()
  .optional();

const isUsernameTaken = async (value: string, exceptUserId: string) =>
  !!(await prisma.user.findFirst({ where: { username: value, NOT: { id: exceptUserId } }, select: { id: true } }));

// My invite list: only people whose invite was accepted (used for the People list and group creation).
// `connectedAt` is when that invite was accepted.
router.get('/', async (req, res) => {
  const connections = await getConnections(await getSelf(me(req).id));
  const users = connections.size
    ? await prisma.user.findMany({ where: { id: { in: [...connections.keys()] } }, ...publicUser })
    : [];
  res.json(
    users
      .map((user) => ({ ...user, connectedAt: connections.get(user.id) }))
      .sort((a, b) => (a.name ?? a.email ?? '').localeCompare(b.name ?? b.email ?? '')),
  );
});

// Find people by their unique username (prefix match) to invite them. Only the public card is returned: no email.
router.get('/search', searchLimiter, async (req, res) => {
  const q = String(req.query.q ?? '').trim().toLowerCase().replace(/^@/, '');
  if (q.length < 2 || q.length > 30 || !/^[a-z0-9_.]+$/.test(q)) return res.json([]);

  const self = await getSelf(me(req).id);
  const found = await prisma.user.findMany({
    where: { username: { startsWith: q }, NOT: { id: self.id } },
    select: { id: true, name: true, username: true, image: true, role: true, email: true },
    orderBy: { username: 'asc' },
    take: 8,
  });
  const relations = await getRelations(self, found);

  res.json(found.map(({ email, ...user }) => ({ ...user, relation: relations.get(user.id) ?? 'none' })));
});

// Whether this account signs in with a password (false for Google-only accounts): decides if "Change password" applies.
router.get('/me/security', async (req, res) => {
  res.json({ hasPassword: await hasPassword(me(req).id) });
});

// Live "is this username free?" check for the profile form.
router.get('/username-available', async (req, res) => {
  const parsed = username.safeParse(req.query.username);
  if (!parsed.success) return res.json({ available: false, reason: parsed.error.issues[0]?.message ?? 'Invalid username' });
  const taken = await isUsernameTaken(parsed.data, me(req).id);
  res.json({ available: !taken, reason: taken ? 'This username is already taken' : undefined });
});

router.patch(
  '/me',
  validate(
    z.object({
      name: z.string().trim().min(1).max(80).optional(),
      image: z.string().url().max(2000).startsWith('https://').optional(),
      username: username.optional(),
      role: clearable(z.string().trim().min(1).max(50)),
      bio,
      phone: clearable(
        z.string().trim().regex(/^\+?[0-9][0-9\s\-().]{5,19}$/, 'Enter a valid phone number, e.g. +92 300 1234567'),
      ),
    }),
  ),
  async (req, res) => {
    const id = me(req).id;
    if (req.body.username && (await isUsernameTaken(req.body.username, id))) throw conflict('This username is already taken');

    const user = await prisma.user.update({ where: { id }, data: req.body, ...ownUser });

    // Sockets cache the public profile used as `sender` of new messages: refresh it.
    const { phone: _phone, ...publicProfile } = user;
    for (const s of getIO().sockets.sockets.values()) if (s.data.userId === id) s.data.user = publicProfile;

    res.json(user);
  },
);

// Permanently deletes the signed-in user's account. Irreversible.
router.delete('/me', async (req, res) => {
  await deleteAccount(me(req).id);
  res.json({ ok: true });
});

export default router;
