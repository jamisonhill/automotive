/**
 * Work out the client's IP address from request headers, for rate-limit keys
 * and abuse forensics.
 *
 * Production sits behind Cloudflare Tunnel. Cloudflare puts the real client
 * address in `cf-connecting-ip` and OVERWRITES any value the client sent under
 * that name, so behind Cloudflare this header cannot be faked. The fallbacks
 * are weaker:
 *   - `x-real-ip` is only meaningful if a reverse proxy we run sets it;
 *     Cloudflare does not, so a client could send its own.
 *   - `x-forwarded-for`: Cloudflare APPENDS to whatever the client sent, so
 *     the first entry is whatever the client typed. When no proxy sent the
 *     header at all, Next.js fills it with the TCP connection's address.
 * Because `cf-connecting-ip` is checked first, the weak ones only matter when
 * the app is reached WITHOUT Cloudflare in front (local dev, or a deployment
 * that exposes the container's port). In that situation every one of these
 * headers is client-controlled and per-IP limits can be dodged — which is why
 * the sensitive endpoints also limit per email address, a key the client
 * cannot vary without changing the target.
 */
export function clientIpFromHeaders(h: Headers): string | null {
  const ip =
    h.get("cf-connecting-ip") ??
    h.get("x-real-ip") ??
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;
  // Treat an empty header the same as a missing one, and bound the length so
  // a giant made-up value can't bloat the in-memory limiter's keys.
  if (!ip) return null;
  return ip.slice(0, 64);
}

/**
 * The value to put in a per-IP rate-limit key.
 *
 * FAIL SAFE: when the address is unknown, every such request shares ONE
 * bucket ("unknown") instead of skipping the limit. Callers used to write
 * `if (ctx.ip) { rateLimit(...) }`, which meant a request that arrived with no
 * IP header was not limited at all. Sharing a bucket can make address-less
 * requests throttle each other, but real traffic always has an address, and
 * "too strict for an odd request" is the safe way to be wrong.
 */
export function ipRateLimitKey(ip: string | null): string {
  return ip ?? "unknown";
}

/**
 * Client IP + user agent for a route handler.
 *   - `ip` may be null: use it for storage/forensics only.
 *   - `ipKey` is never empty: use it in rate-limit keys (see ipRateLimitKey).
 */
export function getRequestContext(req: Request): {
  ip: string | null;
  ipKey: string;
  userAgent: string | null;
} {
  const ip = clientIpFromHeaders(req.headers);
  return { ip, ipKey: ipRateLimitKey(ip), userAgent: req.headers.get("user-agent") };
}
