import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { changePassword } from "@/lib/auth/account-changes";
import { passwordCheckLimit, refuseCrossSite } from "@/lib/request-guards";
import { passwordField } from "@/lib/validators";

/**
 * POST /api/v1/account/password
 *   { "currentPassword": "...", "newPassword": "..." }
 *
 * Change the signed-in account's password. Every other session is signed out;
 * the reply carries a fresh token pair so this device stays signed in. (A
 * browser calling this with its cookie is signed out too, and signs in again
 * with the new password.)
 *
 * Responses:
 *   200 { ok: true, accessToken, refreshToken }
 *   400 { ok: false, code: "invalid", message }   new password breaks the rules
 *   403 { ok: false, code: "wrong_password", message }
 *   403 { ok: false, message } — a browser request from another website
 *   429 with Retry-After — 10 password checks per 15 minutes per account,
 *       shared with the email route
 */
const schema = z
  .object({ currentPassword: z.string().min(1).max(1000), newPassword: passwordField })
  .strict();

export async function POST(req: Request): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const message = parsed.error.issues.find((issue) => issue.path[0] === "newPassword")?.message;
    return Response.json(
      { ok: false, code: "invalid", message: message ?? "Enter your current password and a new one." },
      { status: 400 },
    );
  }

  // This checks a password, so it must not become a place to guess one.
  // Counted after the form is known to be valid, so junk can't use it up.
  const tooMany = passwordCheckLimit(auth.userId);
  if (tooMany) return tooMany;

  const result = await changePassword(auth.userId, parsed.data.currentPassword, parsed.data.newPassword);
  if (!result.ok) return Response.json(result, { status: 403 });
  return Response.json({ ok: true, ...result.tokens });
}
