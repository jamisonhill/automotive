import { deleteAccount } from "@/lib/account";
import { apiAuth } from "@/lib/api-auth";

/**
 * DELETE /api/v1/account — permanently delete the signed-in user and everything
 * they own. Apple 5.1.1(v) REQUIRES account deletion reachable in-app, not just
 * via support.
 *
 * The work is in deleteAccount() (src/lib/account.ts), shared with the web
 * /account page: the database rows cascade away AND the person's uploaded
 * photos and receipts are removed from storage. Gated (Bearer or cookie).
 *
 * Responses:
 *   200 { ok: true }
 *   409 { ok: false, code: "owns_shared_household", message } — they own a
 *       household other people share; transfer or delete it first.
 */
export async function DELETE(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const result = await deleteAccount(auth.userId);
  if (!result.ok) {
    return Response.json(result, { status: 409 });
  }
  return Response.json({ ok: true });
}
