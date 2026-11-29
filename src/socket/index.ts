import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { verifyAccessToken } from '../lib/tokens';
import { HttpError } from '../lib/errors';
import { createMessage, markConversationSeen } from '../services/messages';
import { convRoom, setIO, userRoom } from './io';

const sendSchema = z
  .object({
    conversationId: z.string().regex(/^[a-f\d]{24}$/i),
    body: z.string().trim().max(5000).optional(),
    image: z.string().url().max(2000).startsWith('https://').optional(),
  })
  .refine((v) => v.body || v.image, 'Message is empty');

const seenSchema = z.object({ conversationId: z.string().regex(/^[a-f\d]{24}$/i) });

type Ack = (res: { ok: true; message?: unknown } | { ok: false; error: string }) => void;

/** userId -> number of open sockets (a user may have several tabs/devices). */
const online = new Map<string, number>();

/** Allow ~15 messages per 10s per socket. */
function makeLimiter(max = 15, windowMs = 10_000) {
  let hits: number[] = [];
  return () => {
    const now = Date.now();
    hits = hits.filter((t) => now - t < windowMs);
    if (hits.length >= max) return false;
    hits.push(now);
    return true;
  };
}

/** Wrap an ack-based handler so validation / auth errors become `{ ok:false }` instead of crashing. */
function handle<T>(fn: (payload: T) => Promise<unknown>, parse: (raw: unknown) => T) {
  return async (raw: unknown, ack?: Ack) => {
    const reply = typeof ack === 'function' ? ack : () => undefined;
    try {
      const result = await fn(parse(raw));
      reply({ ok: true, message: result });
    } catch (err) {
      const error =
        err instanceof z.ZodError ? err.issues[0]?.message ?? 'Invalid data'
        : err instanceof HttpError ? err.message
        : 'Something went wrong';
      if (!(err instanceof z.ZodError) && !(err instanceof HttpError)) console.error('socket handler error', err);
      reply({ ok: false, error });
    }
  };
}

export function initSocket(httpServer: HttpServer) {
  const io = new Server(httpServer, {
    cors: { origin: env.clientOrigins },
    maxHttpBufferSize: 1e5, // messages are small; uploads go through REST
    pingInterval: 25_000,
    pingTimeout: 20_000,
  });
  setIO(io);

  // 1) Authenticate the handshake with the access token and join rooms *before* "connection" fires,
  //    so no event can be missed between connect and join.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || !token) return next(new Error('UNAUTHORIZED'));

      const user = verifyAccessToken(token);
      socket.data.userId = user.id;

      const conversations = await prisma.conversation.findMany({
        where: { userIds: { has: user.id } },
        select: { id: true },
      });
      await socket.join([userRoom(user.id), ...conversations.map((c) => convRoom(c.id))]);
      next();
    } catch (err) {
      // Client refreshes its token on TOKEN_EXPIRED and reconnects.
      next(new Error(err instanceof HttpError && err.code === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const userId: string = socket.data.userId;
    const allowSend = makeLimiter();

    // ---- presence ----
    const count = (online.get(userId) ?? 0) + 1;
    online.set(userId, count);
    socket.emit('presence:list', [...online.keys()]);
    if (count === 1) socket.broadcast.emit('presence:online', userId);

    // ---- messaging ----
    socket.on(
      'message:send',
      handle(
        async (input: z.infer<typeof sendSchema>) => {
          if (!allowSend()) throw new HttpError(429, 'You are sending messages too fast');
          // Membership is tracked by room membership (set at connect / on conversation creation).
          if (!socket.rooms.has(convRoom(input.conversationId))) throw new HttpError(403, 'Not a member of this conversation');
          return createMessage(userId, input);
        },
        (raw) => sendSchema.parse(raw),
      ),
    );

    socket.on(
      'conversation:seen',
      handle(
        async ({ conversationId }: z.infer<typeof seenSchema>) => {
          if (!socket.rooms.has(convRoom(conversationId))) throw new HttpError(403, 'Not a member of this conversation');
          return markConversationSeen(userId, conversationId);
        },
        (raw) => seenSchema.parse(raw),
      ),
    );

    socket.on('disconnect', () => {
      const left = (online.get(userId) ?? 1) - 1;
      if (left <= 0) {
        online.delete(userId);
        socket.broadcast.emit('presence:offline', userId);
      } else {
        online.set(userId, left);
      }
    });
  });

  return io;
}
