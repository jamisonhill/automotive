/**
 * Extract client IP + user agent from a request, for rate-limit keys and abuse
 * forensics. Behind Cloudflare Tunnel the real client IP arrives in
 * `cf-connecting-ip`; fall back to the standard proxy headers, then to
 * `x-forwarded-for`'s first hop.
 */
export function getRequestContext(req: Request): {
  ip: string | null;
  userAgent: string | null;
} {
  const h = req.headers;
  const ip =
    h.get("cf-connecting-ip") ??
    h.get("x-real-ip") ??
    h.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;
  return { ip, userAgent: h.get("user-agent") };
}
