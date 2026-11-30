// One-off: remove the obsolete `seenMessagesIds` field from every User document.
// Run only after the new backend is deployed (and after a database backup):  npx tsx scripts/unset-seen-ids.ts
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const res = await prisma.$runCommandRaw({
    update: 'User',
    updates: [{ q: {}, u: { $unset: { seenMessagesIds: '' } }, multi: true }],
  });
  console.log('done', res);
}

main().finally(() => prisma.$disconnect());
