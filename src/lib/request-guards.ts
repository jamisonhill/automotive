import { rateLimit } from "@/lib/rate-limit";

/*
 * Two small guards for routes that change an account or store files.
 */

/**
 * Refuse a request that a browser says came from another website.
 *
 * The phone app signs requests with a Bearer token, which no other site can
 * forge. A browser signs them with a cookie it attaches by itself, so a page
 * elsewhere (including another site under obedworks.com) could try to post
 * here on a signed-in person's behalf. Every current browser labels each
 * request with where it came from (Sec-Fetch-Site); anything other than our
 * own pages is turned away. Requests with no label (the app, scripts) can't
 * be that kind of attack, and pass.
 *
 * @returns a 403 to send back, or null when the request may go on.
 */
export function refuseCrossSite(req: Request): Response | null {
  if (req.headers.get("authorization")?.toLowerCase().startsWith("bearer ")) return null;
  const site = req.headers.get("sec-fetch-site");
  if (site === null || site === "same-origin" || site === "none") return null;
  return Response.json({ ok: false, message: "This request came from another site." }, { status: 403 });
}

/**
 * One shared allowance for every place that checks the account's password
 * (changing email, changing password): 10 tries per 15 minutes. Shared, so
 * the routes together are no better a place to guess a password than one.
 *
 * @returns a 429 to send back, or null when the request may go on.
 */
export function passwordCheckLimit(userId: string): Response | null {
  const limit = rateLimit(`account:pwcheck:${userId}`, 10, 15 * 60 * 1000);
  if (limit.ok) return null;
  return Response.json(
    { ok: false, message: "Too many attempts. Try again later." },
    { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
  );
}
