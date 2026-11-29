import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate';
import { authLimiter } from '../middleware/rateLimit';
import { requireAuth, me } from '../middleware/auth';
import { changePassword, loginUser, loginWithGoogle, registerUser, requestPasswordReset, resetPassword } from '../services/auth';
import { revokeRefreshToken, rotateRefreshToken } from '../lib/tokens';
import { prisma, ownUser } from '../lib/prisma';
import { unauthorized } from '../lib/errors';

const router = Router();

const email = z.string().trim().toLowerCase().email('Enter a valid email');

router.post(
  '/register',
  authLimiter,
  validate(
    z.object({
      name: z.string().trim().min(1, 'Name is required').max(80),
      email,
      password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    }),
  ),
  async (req, res) => {
    res.status(201).json(await registerUser(req.body));
  },
);

router.post(
  '/login',
  authLimiter,
  validate(z.object({ email, password: z.string().min(1, 'Password is required').max(128) })),
  async (req, res) => {
    res.json(await loginUser(req.body));
  },
);

router.post(
  '/google',
  authLimiter,
  validate(z.object({ credential: z.string().min(10) })),
  async (req, res) => {
    res.json(await loginWithGoogle(req.body.credential));
  },
);

router.post(
  '/forgot-password',
  authLimiter,
  validate(z.object({ email })),
  async (req, res) => {
    await requestPasswordReset(req.body.email);
    res.json({ message: 'A reset link has been sent to your email.' });
  },
);

router.post(
  '/reset-password',
  authLimiter,
  validate(
    z.object({
      token: z.string().min(10),
      password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    }),
  ),
  async (req, res) => {
    await resetPassword(req.body.token, req.body.password);
    res.json({ message: 'Password updated. You can now sign in.' });
  },
);

router.post(
  '/refresh',
  authLimiter,
  validate(z.object({ refreshToken: z.string().min(10) })),
  async (req, res) => {
    res.json(await rotateRefreshToken(req.body.refreshToken));
  },
);

router.post('/logout', validate(z.object({ refreshToken: z.string().optional() })), async (req, res) => {
  if (req.body.refreshToken) await revokeRefreshToken(req.body.refreshToken);
  res.json({ ok: true });
});

router.post(
  '/change-password',
  authLimiter,
  requireAuth,
  validate(
    z.object({
      currentPassword: z.string().min(1, 'Enter your current password').max(128),
      newPassword: z
        .string()
        .min(8, 'Password must be at least 8 characters')
        .max(128)
        .refine((v) => /[A-Za-z]/.test(v) && /\d/.test(v), 'Password must contain at least one letter and one number'),
      refreshToken: z.string().min(10).optional(),
    }),
  ),
  async (req, res) => {
    await changePassword(me(req).id, req.body);
    res.json({ ok: true });
  },
);

router.get('/me', requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: me(req).id }, ...ownUser });
  if (!user) throw unauthorized('User no longer exists');
  res.json(user);
});

export default router;
