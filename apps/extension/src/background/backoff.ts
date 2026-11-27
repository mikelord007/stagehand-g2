/**
 * Exponential backoff with jitter.
 * attempt 1 → ~1 s, 2 → ~2 s, 3 → ~4 s … capped at `maxMs` (default 60 s).
 * Jitter keeps the delay in [50 %, 100 %] of the exponential value so many extensions
 * reconnecting at once don't stampede the server.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random, baseMs = 1000, maxMs = 60_000): number {
  const n = Math.max(1, Math.floor(attempt));
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(n - 1, 30));
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(exp * (0.5 + 0.5 * r));
}

/** Cap for "server is up but has no active session" (409) — poll at least every 30 s. */
export const NO_SESSION_MAX_MS = 30_000;
