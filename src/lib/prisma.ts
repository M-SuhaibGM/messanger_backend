import { PrismaClient } from '@prisma/client';
import { env } from '../config/env';

export const prisma = new PrismaClient({ log: env.DEBUG_LATENCY ? [{ emit: 'event', level: 'query' }] : [] });

if (env.DEBUG_LATENCY) prisma.$on('query', (e) => console.log(`[prisma] ${e.duration}ms ${e.query}`));

/** What other people may see: never the password hash, never the private phone number. */
export const publicUser = { omit: { password: true, phone: true, conversationIds: true, seenMessagesIds: true } } as const;

/** The signed-in user's own record (adds the private phone number). Only for responses to that same user. */
export const ownUser = { omit: { password: true, conversationIds: true, seenMessagesIds: true } } as const;

/** Include block used everywhere a message is returned or broadcast. */
export const messageInclude = {
  sender: publicUser,
  seen: publicUser,
  // Just enough of the quoted message to render the reply preview.
  replyTo: {
    select: { id: true, body: true, image: true, deletedAt: true, senderId: true, sender: { select: { id: true, name: true } } },
  },
} as const;
