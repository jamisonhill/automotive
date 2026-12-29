import { apiAuth } from "@/lib/api-auth";
import { revokeInvite } from "@/lib/invites";

// DELETE /api/v1/households/invites/:inviteId → cancel an unused invite link.
// The household's current owner only; anyone else gets the same 404 as for an
// invite that doesn't exist.
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ inviteId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { inviteId } = await params;
  const revoked = await revokeInvite(inviteId, auth.userId);
  return revoked ? Response.json({ ok: true }) : new Response("Not found", { status: 404 });
}
