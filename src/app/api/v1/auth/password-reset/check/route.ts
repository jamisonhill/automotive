import { checkResetToken } from "@/lib/auth/password-reset";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";

/**
 * GET /api/v1/auth/password-reset/check?token=...
 *
 * Non-consuming validity check so the reset screen can show "this link
 * expired" before the user types a password. This is the token brute-force
 * surface, so it's rate-limited hard per IP. Public.
 */
export async function GET(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`pwreset:check:ip:${ctx.ipKey}`, 30, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { valid: false },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  const token = new URL(req.url).searchParams.get("token");
  if (!token) return Response.json({ valid: false });

  const result = await checkResetToken(token);
  return Response.json(result);
}
