// One-off: add 20 mock users (all @example.test, password "Password123!"). Safe to re-run: existing emails are skipped.
// Add:     npx tsx scripts/seed-users.ts
// Remove:  npx tsx scripts/seed-users.ts --remove
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const people: [string, string, string][] = [
  ['Ayesha Khan', 'Designer', 'Coffee first, pixels second.'],
  ['Ali Raza', 'Backend Engineer', 'I break things in staging.'],
  ['Fatima Noor', 'Product Manager', 'Shipping beats perfect.'],
  ['Hassan Ahmed', 'Frontend Developer', 'Tailwind enthusiast.'],
  ['Zainab Malik', 'Data Analyst', 'Numbers tell stories.'],
  ['Usman Tariq', 'DevOps Engineer', 'It works on my cluster.'],
  ['Maryam Siddiqui', 'QA Engineer', 'Found a bug in your bug fix.'],
  ['Bilal Hussain', 'Student', 'Learning something new every day.'],
  ['Sana Iqbal', 'Teacher', 'Books, tea and good company.'],
  ['Omar Farooq', 'Photographer', 'Chasing golden hour.'],
  ['Hira Aslam', 'Doctor', 'On call, probably.'],
  ['Daniyal Shah', 'Entrepreneur', 'Building in public.'],
  ['Noor Fatima', 'Writer', 'Words are my superpower.'],
  ['Hamza Butt', 'Mobile Developer', 'Flutter and chai.'],
  ['Iqra Javed', 'UX Researcher', 'Ask why five times.'],
  ['Talha Mehmood', 'Accountant', 'Balanced books, balanced life.'],
  ['Mahnoor Ali', 'Marketing Lead', 'Stories that sell.'],
  ['Saad Anwar', 'Game Developer', 'Press start.'],
  ['Laiba Rehman', 'Architect', 'Designing spaces, not just rooms.'],
  ['Faisal Qureshi', 'Freelancer', 'Available for coffee, not meetings.'],
];

const email = (name: string) => `${name.toLowerCase().replace(/\s+/g, '.')}@example.test`;

async function main() {
  if (process.argv.includes('--remove')) {
    const res = await prisma.user.deleteMany({ where: { email: { endsWith: '@example.test' } } });
    return console.log('removed', res.count);
  }
  const password = await bcrypt.hash('Password123!', 10);
  const data = people.map(([name, role, bio], i) => ({
    name,
    email: email(name),
    username: name.toLowerCase().replace(/\s+/g, '_'),
    role,
    bio,
    phone: `+92300${String(1000000 + i * 7919)}`,
    image: `https://i.pravatar.cc/300?img=${i + 1}`,
    password,
  }));
  const existing = await prisma.user.findMany({ where: { email: { in: data.map((u) => u.email) } }, select: { email: true } });
  const taken = new Set(existing.map((u) => u.email));
  const toInsert = data.filter((u) => !taken.has(u.email));

  if (toInsert.length === 0) {
    console.log('created 0 (all users already exist)');
  } else {
    const res = await prisma.user.createMany({ data: toInsert });
    console.log('created', res.count);
  }
}

main().finally(() => prisma.$disconnect());
