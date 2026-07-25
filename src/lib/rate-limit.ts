/**
 * Minimal in-memory fixed-window rate limiter.
 *
 * SCOPE: this is the single-container implementation. It holds counters in
 * process memory, so it is correct for the current NAS deployment (one
 * container) but NOT across multiple instances. When the app moves to a
 * multi-instance cloud host (Phase 7 / research Part E), replace the store
 * with a shared one (Redis / Upstash) behind this same interface — callers
 * won't change.
 *
 * Fixed-window (not sliding) is deliberate: it's cheap and the imprecision at
 * window boundaries doesn't matter for the abuse cases here (reset spam, token
 * brute force). The window resets wholesale.
 */

interface Counter {
  count: number;
  resetAt: number; // epoch ms when this window expires
}

const store = new Map<string, Counter>();

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  /** Seconds until the window resets — use for a Retry-After header. */
  retryAfterSeconds: number;
}

/**
 * Consume one unit against `key`. Returns whether it was allowed.
 *
 * @param key     Namespaced identifier, e.g. `pwreset:req:ip:1.2.3.4`. Hash any
 *                PII (emails) into the key so this map never holds user data.
 * @param limit   Max requests allowed per window.
 * @param windowMs Window length in milliseconds.
 * @param now     Injectable clock for tests. Defaults to Date.now().
 */
export function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): RateLimitResult {
  const existing = store.get(key);

  // No window yet, or the previous one expired → start fresh.
  if (!existing || now >= existing.resetAt) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: limit - 1, retryAfterSeconds: 0 };
  }

  if (existing.count >= limit) {
    return {
      ok: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil((existing.resetAt - now) / 1000),
    };
  }

  existing.count += 1;
  return {
    ok: true,
    remaining: limit - existing.count,
    retryAfterSeconds: 0,
  };
}

/** Test/maintenance helper — clears all counters. */
export function __resetRateLimitStore(): void {
  store.clear();
}
