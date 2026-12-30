import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { cancelEmailChange, requestEmailChange } from "@/lib/auth/account-changes";
import { rateLimit } from "@/lib/rate-limit";
import { emailField } from "@/lib/validators";

/**
 * POST   /api/v1/account/email  { "newEmail": "...", "password": "<current>" }
 * DELETE /api/v1/account/email
 *
 * POST starts an email change: a link goes to the new address and a notice to
 * the current one. The address changes only when that link is opened
 * (/verify-email). Until then GET /api/v1/me reports it as `pendingEmail`.
 * DELETE cancels a pending change.
 *
 * POST responses:
 *   200 { ok: true }  — also when the address belongs to another account, so
 *       this can't be used to find out who has one.
 *   400 { ok: false, code: "invalid" | "same_email", message }
 *   403 { ok: false, code: "wrong_password", message }  (403, not 401, so the
 *       app doesn't take it for an expired session)
 *   429 with Retry-After — 5 requests an hour per account
 */
const schema = z.object({ newEmail: emailField, password: z.string().min(1).max(1000) }).strict();

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Each request sends mail and checks a password: keep both from being abused.
  const limit = rateLimit(`account:email:${auth.userId}`, 5, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many attempts. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  // Could go wrong: no body, or not JSON.
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { ok: false, code: "invalid", message: "Enter a valid email address and your password." },
      { status: 400 },
    );
  }

  const result = await requestEmailChange(auth.userId, parsed.data.newEmail, parsed.data.password);
  if (result.ok) return Response.json({ ok: true });
  return Response.json(result, { status: result.code === "wrong_password" ? 403 : 400 });
}

export async function DELETE(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  await cancelEmailChange(auth.userId);
  return Response.json({ ok: true });
}
