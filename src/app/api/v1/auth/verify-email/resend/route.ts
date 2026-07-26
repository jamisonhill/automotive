import { sendVerificationEmail } from "@/lib/auth/email-verification";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { apiAuth } from "@/lib/api-auth";

/**
 * POST /api/v1/auth/verify-email/resend
 *
 * Resend the verification email to the CURRENT user's address. Requires a
 * session (NOT in the proxy allowlist), so the user id comes from the trusted
 * x-user-id header the proxy sets after verifying the cookie. No-op if already
 * verified. Rate-limited per user so it can't be used to spam an inbox.
 */
export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;

  const limit = rateLimit(`verify:resend:user:${userId}`, 5, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many requests. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  // ctx unused for the key (we key on userId) but read to keep the signature
  // uniform and available if we later add per-IP limits here.
  void getRequestContext(req);

  try {
    await sendVerificationEmail(userId);
  } catch (err) {
    console.error("[verify-email/resend] failed:", err);
    return Response.json(
      { ok: false, message: "Couldn't send right now. Try again." },
      { status: 500 },
    );
  }

  return Response.json({
    ok: true,
    message: "If your email isn't verified yet, we've sent a new link.",
  });
}
