import {
  confirmPasswordReset,
  InvalidResetTokenError,
} from "@/lib/auth/password-reset";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { confirmPasswordResetSchema } from "@/lib/validators";

/**
 * POST /api/v1/auth/password-reset/confirm  { token, password }
 *
 * Consumes the token (atomic single-use), sets the new password, and revokes
 * all existing sessions via the epoch bump. On success returns 200; the mobile
 * client then signs in fresh (Phase 3 will return tokens directly here). Public.
 */
export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`pwreset:confirm:ip:${ctx.ipKey}`, 10, 60 * 60 * 1000);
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

  const parsed = confirmPasswordResetSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid input." },
      { status: 400 },
    );
  }

  try {
    await confirmPasswordReset(parsed.data.token, parsed.data.password);
  } catch (err) {
    if (err instanceof InvalidResetTokenError) {
      return Response.json({ ok: false, message: err.message }, { status: 400 });
    }
    console.error("[password-reset/confirm] failed:", err);
    return Response.json(
      { ok: false, message: "Something went wrong. Try again." },
      { status: 500 },
    );
  }

  return Response.json({
    ok: true,
    message: "Your password has been reset. You can sign in with it now.",
  });
}
