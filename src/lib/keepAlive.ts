import { env } from '../config/env';

/**
 * Render's free plan puts a web service to sleep after ~15 min without inbound traffic.
 * While the service is awake, ping our own *public* URL on a timer: the request goes out and
 * comes back in through Render's proxy, which counts as traffic and resets the idle timer.
 *
 * Limits: this only prevents sleeping. It cannot wake a service that is already asleep
 * (e.g. after a long outage), so an external pinger is a good second line of defence.
 */
export function startKeepAlive() {
  if (!env.KEEP_ALIVE_ENABLED) return;

  // RENDER_EXTERNAL_URL is injected by Render; KEEP_ALIVE_URL overrides it (or enables it elsewhere).
  const base = (env.KEEP_ALIVE_URL ?? process.env.RENDER_EXTERNAL_URL)?.replace(/\/$/, '');
  if (!base) return; // local dev / not on Render: nothing to keep alive

  const url = `${base}/health`;
  const everyMs = Math.max(env.KEEP_ALIVE_INTERVAL_MINUTES, 0.05) * 60_000;

  const ping = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      console.log(`[keep-alive] ${url} -> ${res.status}`);
    } catch (err) {
      console.warn(`[keep-alive] ping failed: ${(err as Error).message}`);
    }
  };

  setInterval(ping, everyMs).unref(); // unref: never blocks a graceful shutdown
  console.log(`[keep-alive] pinging ${url} every ${env.KEEP_ALIVE_INTERVAL_MINUTES} min`);
}
