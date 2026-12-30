import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { changePassword } from "@/lib/auth/account-changes";
import { rateLimit } from "@/lib/rate-limit";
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
 *   429 with Retry-After — 10 attempts per 15 minutes per account
 */
const schema = z
  .object({ currentPassword: z.string().min(1).max(1000), newPassword: passwordField })
  .strict();

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // This checks a password, so it must not become a place to guess one.
  const limit = rateLimit(`account:password:${auth.userId}`, 10, 15 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many attempts. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const message = parsed.error.issues.find((issue) => issue.path[0] === "newPassword")?.message;
    return Response.json(
      { ok: false, code: "invalid", message: message ?? "Enter your current password and a new one." },
      { status: 400 },
    );
  }

  const result = await changePassword(auth.userId, parsed.data.currentPassword, parsed.data.newPassword);
  if (!result.ok) return Response.json(result, { status: 403 });
  return Response.json({ ok: true, ...result.tokens });
}
