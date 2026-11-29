import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient();

/** Never select the password hash for anything that leaves the server. */
export const publicUser = { omit: { password: true } } as const;

/** Include block used everywhere a message is returned or broadcast. */
export const messageInclude = {
  sender: publicUser,
  seen: publicUser,
} as const;
