import { createServer } from 'http';
import { env } from './config/env';
import { createApp } from './app';
import { initSocket } from './socket';
import { prisma } from './lib/prisma';
import { startTokenCleanup } from './lib/tokens';
import { startKeepAlive } from './lib/keepAlive';

async function main() {
  const app = createApp();
  const server = createServer(app);
  initSocket(server);

  await prisma.$connect();
  startTokenCleanup();

  server.listen(env.PORT, () => {
    console.log(`API + Socket.IO listening on :${env.PORT} (${env.NODE_ENV})`);
    console.log(`Allowed origins: ${env.clientOrigins.join(', ')}`);
    startKeepAlive();
  });

  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});
