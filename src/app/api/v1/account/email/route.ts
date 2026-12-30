import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { cancelEmailChange, requestEmailChange } from "@/lib/auth/account-changes";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { passwordCheckLimit, refuseCrossSite } from "@/lib/request-guards";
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
 *   403 { ok: false, message } — a browser request from another website
 *   429 with Retry-After — 5 requests an hour per account (and 10 password
 *       checks per 15 minutes, shared with the password route)
 *   503 { ok: false, code: "notice_failed", message } — mail is down; nothing started
 */
const schema = z.object({ newEmail: emailField, password: z.string().min(1).max(1000) }).strict();

export async function POST(req: Request): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Could go wrong: no body, or not JSON.
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { ok: false, code: "invalid", message: "Enter a valid email address and your password." },
      { status: 400 },
    );
  }

  // Each request checks a password and sends mail (some of it to an address
  // the person merely typed): limit both, by account and by network address.
  const tooMany =
    passwordCheckLimit(auth.userId) ??
    (rateLimit(`account:email:${auth.userId}`, 5, 60 * 60 * 1000).ok &&
    rateLimit(`account:email:ip:${getRequestContext(req).ipKey}`, 20, 60 * 60 * 1000).ok
      ? null
      : Response.json({ ok: false, message: "Too many attempts. Try again later." }, { status: 429, headers: { "Retry-After": "3600" } }));
  if (tooMany) return tooMany;

  const result = await requestEmailChange(auth.userId, parsed.data.newEmail, parsed.data.password);
  if (result.ok) return Response.json({ ok: true });
  const status = result.code === "wrong_password" ? 403 : result.code === "notice_failed" ? 503 : 400;
  return Response.json(result, { status });
}

export async function DELETE(req: Request): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  await cancelEmailChange(auth.userId);
  return Response.json({ ok: true });
}
