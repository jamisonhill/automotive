import { z } from "zod";

import { deleteAccount, verifyUserPassword } from "@/lib/account";
import { apiAuth } from "@/lib/api-auth";
import { rateLimit } from "@/lib/rate-limit";

/**
 * DELETE /api/v1/account   { "password": "<current password>" }
 *
 * Permanently delete the signed-in user and everything they own. Apple
 * 5.1.1(v) REQUIRES account deletion reachable in-app, not just via support.
 *
 * The current password is required in the JSON body, exactly as the web
 * /account page asks for it. A token alone used to be enough, which meant
 * anyone holding an unlocked phone (or a leaked access token, valid for 15
 * minutes) could wipe the account and every vehicle's history for good.
 * Deleting is the one action that cannot be undone, so it asks "is it really
 * you?" once more.
 *
 * The work is in deleteAccount() (src/lib/account.ts), shared with the web
 * /account page: the database rows cascade away AND the person's uploaded
 * photos and receipts are removed from storage. Gated (Bearer or cookie).
 *
 * Responses:
 *   200 { ok: true }
 *   400 { ok: false, code: "password_required", message } — no JSON body, or
 *       no non-empty "password" string in it.
 *   401 { ok: false, message } — not signed in (missing/expired token).
 *   403 { ok: false, code: "wrong_password", message } — the password is not
 *       the account's current password. Nothing was deleted. (403, not 401,
 *       so the app doesn't mistake it for an expired session and sign out.)
 *   409 { ok: false, code: "owns_shared_household", message } — they own a
 *       household other people share; transfer or delete it first.
 *   429 { ok: false, message } with Retry-After — too many wrong passwords
 *       (10 attempts per 15 minutes per account).
 */
const schema = z.object({ password: z.string().min(1).max(1000) });

export async function DELETE(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Could go wrong: no body at all, or not JSON (an app version from before
  // the password was required sends none). Treat both as "password missing".
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { ok: false, code: "password_required", message: "Enter your password to delete your account." },
      { status: 400 },
    );
  }

  // This endpoint checks a password, so it must not become a place to guess
  // one: a stolen access token could otherwise try passwords here with no
  // limit. Keyed on the account, counted before the comparison.
  const limit = rateLimit(`account:delete:${auth.userId}`, 10, 15 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many attempts. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  if (!(await verifyUserPassword(auth.userId, parsed.data.password))) {
    return Response.json(
      { ok: false, code: "wrong_password", message: "That password isn't right. Your account was not deleted." },
      { status: 403 },
    );
  }

  const result = await deleteAccount(auth.userId);
  if (!result.ok) {
    return Response.json(result, { status: 409 });
  }
  return Response.json({ ok: true });
}
