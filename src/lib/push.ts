import webpush = require('web-push');
import { env } from '../config/env';
import { prisma } from './prisma';

/**
 * Web Push: lets the browser show a notification (with the OS sound) even when the site is closed.
 * Needs a VAPID key pair in the environment; without it everything here is a no-op and the
 * frontend hides the "when the app is closed" switch.
 */
export const pushEnabled = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
export const vapidPublicKey = env.VAPID_PUBLIC_KEY ?? null;

if (pushEnabled) {
  webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
}

export interface PushPayload {
  title: string;
  /** Shown when the device turned message previews off. */
  hiddenBody: string;
  body: string;
  /** Path inside the app that opens when the notification is clicked. */
  url: string;
  /** Same tag = the newer notification of a conversation replaces the older one. */
  tag: string;
}

/** Sends `payload` to every device of `userIds`. Expired subscriptions are removed. Never throws. */
export async function sendPushToUsers(userIds: string[], payload: PushPayload) {
  if (!pushEnabled || !userIds.length) return;

  try {
    const subs = await prisma.pushSubscription.findMany({ where: { userId: { in: userIds } } });

    await Promise.all(
      subs.map(async (sub) => {
        const message = JSON.stringify({
          title: payload.title,
          body: sub.preview ? payload.body : payload.hiddenBody,
          url: payload.url,
          tag: payload.tag,
        });
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            message,
            { TTL: 60 * 60 * 24, urgency: 'high' },
          );
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          // 404 / 410: the user revoked permission or the browser dropped the subscription.
          if (status === 404 || status === 410) {
            await prisma.pushSubscription.deleteMany({ where: { endpoint: sub.endpoint } });
          } else {
            console.error('web push failed', status ?? err);
          }
        }
      }),
    );
  } catch (err) {
    console.error('web push error', err);
  }
}
