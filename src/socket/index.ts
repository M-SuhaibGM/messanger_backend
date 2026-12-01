import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import { z } from 'zod';
import { env } from '../config/env';
import { prisma, publicUser } from '../lib/prisma';
import { verifyAccessToken } from '../lib/tokens';
import { HttpError } from '../lib/errors';
import { createMessage, deleteMessage, editMessage, markConversationSeen, reactToMessage } from '../services/messages';
import { convRoom, setIO, userRoom } from './io';
import { logLatency } from '../lib/latency';

// Only media uploaded to our own Cloudinary account and `messenger/` folder can be attached to a message.
const isOwnMediaUrl = (url: string) => {
  const prefix = `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/`;
  return !!env.CLOUDINARY_CLOUD_NAME && url.startsWith(prefix) && /^(image|video|raw)\/upload\/(v\d+\/)?messenger\//.test(url.slice(prefix.length));
};

const sendSchema = z
  .object({
    conversationId: z.string().regex(/^[a-f\d]{24}$/i),
    body: z.string().trim().max(5000, 'MESSAGE_TOO_LONG').optional(),
    image: z.string().url().max(2000).refine(isOwnMediaUrl, 'Invalid media URL').optional(),
    // Only for documents: the original file name and size.
    fileName: z.string().trim().min(1).max(255).optional(),
    fileSize: z.number().int().min(0).max(100 * 1024 * 1024).optional(),
    // Only for voice messages: length in seconds.
    duration: z.number().int().min(0).max(3600).optional(),
    replyToId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  })
  .refine((v) => v.body || v.image, 'Message is empty');

const messageId = z.string().regex(/^[a-f\d]{24}$/i);
const reactSchema = z.object({ messageId, emoji: z.string().trim().min(1).max(16).nullable() });
const editSchema = z.object({ messageId, body: z.string().trim().min(1, 'Message is empty').max(5000, 'MESSAGE_TOO_LONG') });
const deleteSchema = z.object({ messageId });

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

      // Both reads run at once. The profile is cached on the socket and used as `sender` of every message sent from it.
      const [conversations, profile] = await Promise.all([
        prisma.conversation.findMany({ where: { userIds: { has: user.id } }, select: { id: true } }),
        prisma.user.findUnique({ where: { id: user.id }, ...publicUser }),
      ]);
      if (!profile) return next(new Error('UNAUTHORIZED'));
      socket.data.user = profile;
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
    const allowChange = makeLimiter(40);
    const allowSeen = makeLimiter(20);

    // ---- presence ----
    const count = (online.get(userId) ?? 0) + 1;
    online.set(userId, count);
    socket.emit('presence:list', [...online.keys()]);
    if (count === 1) socket.broadcast.emit('presence:online', userId);

    // ---- messaging ----
    socket.on(
      'message:send',
      handle(
        async ({ t0, validate, ...input }: z.infer<typeof sendSchema> & { t0: number; validate: number }) => {
          if (!allowSend()) throw new HttpError(429, 'You are sending messages too fast');
          // Membership is tracked by room membership (set at connect / on conversation creation).
          if (!socket.rooms.has(convRoom(input.conversationId))) throw new HttpError(403, 'Not a member of this conversation');
          const timing: Record<string, number> | undefined = env.DEBUG_LATENCY ? {} : undefined;
          const message = await createMessage(socket.data.user, input, timing);
          if (timing) logLatency({ validate, ...timing, total: performance.now() - t0 });
          return message;
        },
        (raw) => {
          const t0 = performance.now();
          const input = sendSchema.parse(raw);
          return { ...input, t0, validate: performance.now() - t0 };
        },
      ),
    );

    // Reactions / edits / deletes only know a message id, so membership is "the message belongs to one of the conv: rooms
    // this socket joined" (same source of truth as send / seen). The services put that list in their query.
    const roomPrefix = convRoom('');
    const myConversations = () => [...socket.rooms].filter((r) => r.startsWith(roomPrefix)).map((r) => r.slice(roomPrefix.length));

    socket.on(
      'message:react',
      handle(
        async ({ messageId, emoji }: z.infer<typeof reactSchema>) => {
          if (!allowChange()) throw new HttpError(429, 'You are doing that too fast');
          return reactToMessage(socket.data.user, myConversations(), messageId, emoji);
        },
        (raw) => reactSchema.parse(raw),
      ),
    );

    socket.on(
      'message:edit',
      handle(
        async ({ messageId, body }: z.infer<typeof editSchema>) => {
          if (!allowChange()) throw new HttpError(429, 'You are doing that too fast');
          return editMessage(socket.data.user, myConversations(), messageId, body);
        },
        (raw) => editSchema.parse(raw),
      ),
    );

    socket.on(
      'message:delete',
      handle(
        async ({ messageId }: z.infer<typeof deleteSchema>) => {
          if (!allowChange()) throw new HttpError(429, 'You are doing that too fast');
          return deleteMessage(socket.data.user, myConversations(), messageId);
        },
        (raw) => deleteSchema.parse(raw),
      ),
    );

    socket.on(
      'conversation:seen',
      handle(
        async ({ conversationId }: z.infer<typeof seenSchema>) => {
          if (!allowSeen()) throw new HttpError(429, 'You are doing that too fast');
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
