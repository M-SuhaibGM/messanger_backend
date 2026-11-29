import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma, publicUser } from '../lib/prisma';

const router = Router();
router.use(requireAuth);

// Everyone except me, newest first (used for the People list and group creation).
router.get('/', async (req, res) => {
  const users = await prisma.user.findMany({
    where: { id: { not: me(req).id } },
    orderBy: { createdAt: 'desc' },
    ...publicUser,
  });
  res.json(users);
});

router.patch(
  '/me',
  validate(
    z.object({
      name: z.string().trim().min(1).max(80).optional(),
      image: z.string().url().max(2000).startsWith('https://').optional(),
    }),
  ),
  async (req, res) => {
    const user = await prisma.user.update({
      where: { id: me(req).id },
      data: req.body,
      ...publicUser,
    });
    res.json(user);
  },
);

export default router;
