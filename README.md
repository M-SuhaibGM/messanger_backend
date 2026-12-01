# Messenger backend

Express + Socket.IO + Prisma (MongoDB). Deployed as a Docker web service on Render; the Next.js frontend lives on Vercel.

```
Browser (Vercel)  ──HTTPS──▶  /api/*      REST: auth, users, conversations, uploads
                  ──WSS────▶  Socket.IO   realtime: messages, seen, presence, conversation events
```

## Auth (access + refresh tokens)

| Token   | What                                                     | Lifetime | Where the client keeps it |
| ------- | -------------------------------------------------------- | -------- | ------------------------- |
| access  | signed JWT, `Authorization: Bearer …` and socket handshake | 15 min   | memory only               |
| refresh | opaque random string, only its SHA-256 hash is stored     | 30 days  | `localStorage`            |

* Refresh tokens **rotate** on every use. Replaying an old one (after a 10 s grace window for two tabs refreshing at once) revokes the whole session.
* Email/password: `POST /api/auth/register`, `POST /api/auth/login`.
* Google: the frontend gets a Google **ID token** (Google Identity Services button) and posts it to `POST /api/auth/google`; the server verifies it against `GOOGLE_CLIENT_ID`. An existing account with the same verified email is signed in.
* `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/me`.

## REST API (all under `/api`, Bearer token required except `/auth/*`)

| Method & path                          | Purpose                                              |
| -------------------------------------- | ---------------------------------------------------- |
| `GET /users/search?q=` | find people by unique username (prefix, ≥ 2 chars): `{ id, name, username, image, role, relation }[]`, no email |
| `GET /users` · `PATCH /users/me`       | my invite list (accepted invites only, each with `connectedAt`) · update my name / image URL |
| `GET /invites`                         | `{ received, sent }` invites (invitee matched by email) |
| `POST /invites`                        | `{ email }` or `{ username }` invite someone (emails them; rate limited). Re-inviting a declined person is allowed after 24 h |
| `POST /invites/:id/accept`             | recipient accepts → both appear in each other's People |
| `DELETE /invites/:id`                  | decline (recipient: status becomes `DECLINED`, can still be accepted later) / cancel (sender: deleted) a **pending** invite |
| `GET /conversations`                   | my conversations (latest message only)               |
| `POST /conversations`                  | `{ userId }` 1:1, or `{ isGroup:true, name, description?, image?, members }`; everyone must be in your invite list (403 otherwise) |
| `GET /conversations/:id`               | details + members                                    |
| `PATCH /conversations/:id`             | group admin only: `{ name?, description?, image? }` (`image: null` removes the photo) |
| `POST /conversations/:id/members`      | group admin only: `{ members: [id] }`, from the admin's invite list |
| `DELETE /conversations/:id/members/:userId` | group admin only: remove someone else from the group |
| `POST /conversations/:id/leave`        | leave the group (another member becomes admin if you were the only admin) |
| `POST` / `DELETE /conversations/:id/admins/:userId` | group admin only: make a member admin / dismiss an admin (one admin always stays) |
| `GET /conversations/:id/search`        | `?q=text` → matching messages (newest first, max 50) |
| `GET /conversations/:id/messages`      | `?limit=50&before=<ISO date>` → `{ messages, hasMore }` |
| `DELETE /conversations/:id/messages`   | clear the chat for you only (members only); others keep their messages |
| `DELETE /conversations/:id`            | delete (members only)                                |
| `GET /upload/sign?kind=image\|video\|audio`   | signed params for a direct browser → Cloudinary upload: `{ cloudName, apiKey, timestamp, signature, folder, allowed_formats, eager, eager_async }` (the client may cache it for ~10 min). `audio` (voice messages) has no `eager` and uploads into `messenger/voice`; it is posted to the `video` endpoint. POST everything except `cloudName` as form fields (`apiKey` as `api_key`) with `file` to `https://api.cloudinary.com/v1_1/<cloudName>/<kind>/upload`. `message:send` only accepts media URLs from our Cloudinary account and `messenger/` folder |
| `POST /upload`                         | multipart field `file` (image ≤ 10 MB, MP4/WebM/MOV video ≤ 100 MB, or PDF/Word/Excel/PowerPoint/TXT/CSV/ZIP/RAR ≤ 10 MB: the Cloudinary free plan limits) → `{ url, width, height, type: 'image' \| 'video' \| 'file' }`; videos have `/video/upload/` in the URL, documents `/raw/upload/` |
| `GET /health`                          | health check (no auth)                               |

## Socket.IO events

Handshake: `io(API_URL, { auth: { token: accessToken } })`. Rejected with `UNAUTHORIZED` / `TOKEN_EXPIRED` (client refreshes and reconnects).

| Direction        | Event                | Payload                                   |
| ---------------- | -------------------- | ----------------------------------------- |
| client → server  | `message:send`       | `{ conversationId, body?, image?, fileName?, fileSize?, duration?, replyToId? }` (`duration`: seconds, voice messages only) → ack `{ ok, message \| error }` |
| client → server  | `conversation:seen`  | `{ conversationId }`                      |
| server → client  | `message:new`        | message with `sender` and a `replyTo` preview, `seenIds` only (to everyone in the conversation, sender included) |
| server → client  | `message:update`     | edited / reacted / deleted message (same shape) |
| server → client  | `message:seen`       | `{ conversationId, messageId, userId }`: `userId` has seen that message (the newest one) |
| server → client  | `conversation:new` / `conversation:remove` | conversation / `{ id }` |
| server → client  | `conversation:update` | `{ id, name, description, image, users, adminIds }`: a group changed, got new members or new admins; removed / leaving members get `conversation:remove` |
| server → client  | `conversation:clear` | `{ id }`: you cleared that conversation (sent to your own devices only) |
| server → client  | `invite:new` / `invite:accepted` / `invite:declined` / `invite:removed` | `{ id }` (client reloads its invite list) |
| server → client  | `presence:list` / `presence:online` / `presence:offline` | `string[]` / `userId` |

## Run locally

```bash
cd backend
cp .env.example .env        # fill DATABASE_URL, ACCESS_TOKEN_SECRET (+ Google / Cloudinary)
npm install
npm run db:push             # creates indexes (unique refresh-token hash, unique invite per sender+email, …)
npm run dev                 # http://localhost:4000
```

Prisma + MongoDB needs a replica set: Atlas works out of the box. For local Mongo run it with `--replSet rs0`.

## Deploy on Render (Docker)

1. Push this `backend/` folder as its own repo.
2. Render → **New → Web Service** → connect the repo → **Runtime: Docker** (or use `render.yaml` as a Blueprint).
3. Health check path: `/health`.
4. Environment variables:

| Variable                    | Value                                                          |
| --------------------------- | -------------------------------------------------------------- |
| `DATABASE_URL`              | MongoDB Atlas connection string (allow Render's IPs in Atlas Network Access) |
| `ACCESS_TOKEN_SECRET`       | `openssl rand -base64 48`                                      |
| `CLIENT_URLS`               | your Vercel URL(s), comma separated, no trailing slash, e.g. `https://my-app.vercel.app` |
| `GOOGLE_CLIENT_ID`          | same Web client ID as the frontend                             |
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET` | from the Cloudinary dashboard      |

`PORT` is injected by Render. The container runs `prisma db push` (idempotent, only adds missing indexes) and then starts the API.

> **Free plan & sleeping.** Render sleeps free services after ~15 min without traffic (the next request / socket connection then takes ~30-60 s). The API pings its own public `/health` every 10 min (`src/lib/keepAlive.ts`, uses Render's automatic `RENDER_EXTERNAL_URL`) so it stays awake. Tune with `KEEP_ALIVE_INTERVAL_MINUTES`, or set `KEEP_ALIVE_ENABLED=false` on a paid plan.
> This only *prevents* sleeping; it can't wake a service that is already asleep. For that, add a free external monitor (UptimeRobot / cron-job.org) hitting `https://<service>.onrender.com/health` every 5-10 min. A free instance has ~750 h/month, enough for one always-on service.

## Frontend (Vercel) environment

| Variable                       | Value                                      |
| ------------------------------ | ------------------------------------------ |
| `NEXT_PUBLIC_API_URL`          | `https://<your-service>.onrender.com`      |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` | Google OAuth Web client ID                 |

Google Cloud Console → Credentials → your OAuth client → **Authorised JavaScript origins**: add `http://localhost:3000` and your Vercel URL. No redirect URI is needed.

## Scaling note

Presence and rooms live in memory, so run **one instance**. To scale horizontally add the Socket.IO Redis adapter (`@socket.io/redis-adapter`) and move the presence map to Redis.
