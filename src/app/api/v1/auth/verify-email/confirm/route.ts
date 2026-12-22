import {
  confirmEmailVerification,
  InvalidVerificationTokenError,
} from "@/lib/auth/email-verification";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { confirmEmailVerificationSchema } from "@/lib/validators";

/**
 * POST /api/v1/auth/verify-email/confirm  { token }
 *
 * Consumes an email-verification token and marks the address verified. Public
 * (the user may not have an active session when they click the link).
 */
export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`verify:confirm:ip:${ctx.ipKey}`, 30, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many attempts. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }

  const parsed = confirmEmailVerificationSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Invalid token." }, { status: 400 });
  }

  try {
    await confirmEmailVerification(parsed.data.token);
  } catch (err) {
    if (err instanceof InvalidVerificationTokenError) {
      return Response.json({ ok: false, message: err.message }, { status: 400 });
    }
    console.error("[verify-email/confirm] failed:", err);
    return Response.json(
      { ok: false, message: "Something went wrong. Try again." },
      { status: 500 },
    );
  }

  return Response.json({ ok: true, message: "Your email is verified. Thanks." });
}
