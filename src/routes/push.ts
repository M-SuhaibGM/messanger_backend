import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, me } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { prisma } from '../lib/prisma';
import { pushEnabled, vapidPublicKey } from '../lib/push';

const router = Router();
router.use(requireAuth);

// The public key the browser needs to subscribe. `null` = this server has push switched off.
router.get('/key', (_req, res) => {
  res.json({ enabled: pushEnabled, publicKey: vapidPublicKey });
});

const subscribeSchema = z.object({
  endpoint: z.string().url().max(2000).startsWith('https://'),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  preview: z.boolean().default(true),
});

// Save (or update) this browser's subscription. One browser = one row, even if another account used it before.
router.post('/subscribe', validate(subscribeSchema), async (req, res) => {
  const { endpoint, keys, preview } = req.body as z.infer<typeof subscribeSchema>;
  const userId = me(req).id;
  await prisma.pushSubscription.upsert({
    where: { endpoint },
    create: { userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, preview },
    update: { userId, p256dh: keys.p256dh, auth: keys.auth, preview },
  });
  res.json({ ok: true });
});

// Forget this browser (switch turned off, or the user signed out).
router.post('/unsubscribe', validate(z.object({ endpoint: z.string().url().max(2000) })), async (req, res) => {
  await prisma.pushSubscription.deleteMany({ where: { endpoint: req.body.endpoint, userId: me(req).id } });
  res.json({ ok: true });
});

export default router;
