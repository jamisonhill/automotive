import { createHash } from "node:crypto";

import { requestPasswordReset } from "@/lib/auth/password-reset";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { requestPasswordResetSchema } from "@/lib/validators";

/**
 * POST /api/v1/auth/password-reset/request  { email }
 *
 * Always returns the same generic success, whether or not the account exists,
 * so this endpoint can't be used to enumerate registered emails. Rate limited
 * per-email (hashed) and per-IP. Public — no session required (added to the
 * proxy allowlist).
 */
const GENERIC = {
  ok: true,
  message: "If that email has an account, we've sent a reset link.",
};

export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);

  // Per-IP hard limit → 429. Per-email limit is silent (still returns success)
  // so a limited request doesn't reveal anything.
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const ipLimit = rateLimit(`pwreset:req:ip:${ctx.ipKey}`, 10, 60 * 60 * 1000);
  if (!ipLimit.ok) {
    return Response.json(GENERIC, {
      status: 429,
      headers: { "Retry-After": String(ipLimit.retryAfterSeconds) },
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    // Malformed JSON still gets the generic response — don't leak parser detail.
    return Response.json(GENERIC);
  }

  const parsed = requestPasswordResetSchema.safeParse(body);
  if (!parsed.success) return Response.json(GENERIC);

  const { email } = parsed.data;

  // Hash the email into the rate-limit key so the limiter store never holds a
  // list of user addresses.
  const emailKey = createHash("sha256").update(email).digest("hex");
  const emailLimit = rateLimit(`pwreset:req:email:${emailKey}`, 3, 60 * 60 * 1000);
  if (!emailLimit.ok) {
    // Silently drop — do not send, but still look successful.
    return Response.json(GENERIC);
  }

  // Never let a delivery hiccup turn into an error the caller can distinguish
  // from success. Log server-side; return generic either way.
  try {
    await requestPasswordReset(email, ctx);
  } catch (err) {
    console.error("[password-reset/request] send failed:", err);
  }

  return Response.json(GENERIC);
}
