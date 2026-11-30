const window: Record<string, number[]> = {};
let messages = 0;

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const ms = (n: number) => n.toFixed(1);

/** DEBUG_LATENCY only: log one message:send's stage timings (ms); every 20 messages also print p50/p95 per stage. */
export function logLatency(stages: Record<string, number>) {
  console.log(`[latency] message:send ${Object.entries(stages).map(([k, v]) => `${k}=${ms(v)}`).join(' ')} ms`);
  for (const [k, v] of Object.entries(stages)) (window[k] ??= []).push(v);
  if (++messages % 20) return;
  for (const [k, xs] of Object.entries(window)) console.log(`[latency] last 20 ${k}: p50=${ms(pct(xs, 0.5))} p95=${ms(pct(xs, 0.95))} ms`);
  for (const k of Object.keys(window)) delete window[k];
}
