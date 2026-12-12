// One-off: mark all seeded @example.test users as ACCEPTED connections of your real account.
// Add:     npx tsx scripts/seed-invites.ts
// Remove:  npx tsx scripts/seed-invites.ts --remove
import 'dotenv/config';
import { PrismaClient, InviteStatus } from '@prisma/client';

const prisma = new PrismaClient();

const MY_USER_ID = '6b0f769172964a60527cd4c6';

async function main() {
  if (process.argv.includes('--remove')) {
    const res = await prisma.invite.deleteMany({
      where: { fromId: MY_USER_ID, toEmail: { endsWith: '@example.test' } },
    });
    return console.log('removed invites', res.count);
  }

  const me = await prisma.user.findUnique({ where: { id: MY_USER_ID }, select: { id: true, email: true } });
  if (!me) throw new Error('MY_USER_ID not found — check the id from Step 1');

  // All mock users by email
  const mockUsers = await prisma.user.findMany({
    where: { email: { endsWith: '@example.test' } },
    select: { email: true },
  });

  // Existing invites from me to those emails (so the script is safe to re-run)
  const existing = await prisma.invite.findMany({
    where: { fromId: me.id, toEmail: { in: mockUsers.map(u => u.email!) } },
    select: { toEmail: true },
  });
  const taken = new Set(existing.map(i => i.toEmail));

  const toCreate = mockUsers
    .filter(u => u.email && !taken.has(u.email))
    .map(u => ({
      fromId: me.id,
      toEmail: u.email!,
      status: InviteStatus.ACCEPTED,
      acceptedAt: new Date(),
    }));

  if (toCreate.length === 0) {
    console.log('created 0 (all invites already exist)');
  } else {
    const res = await prisma.invite.createMany({ data: toCreate });
    console.log('created', res.count, 'ACCEPTED invites');
  }
}

main().finally(() => prisma.$disconnect());