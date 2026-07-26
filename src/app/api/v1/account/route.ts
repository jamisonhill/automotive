import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";

/**
 * DELETE /api/v1/account — permanently delete the signed-in user and everything
 * they own. Apple 5.1.1(v) REQUIRES account deletion reachable in-app, not just
 * via support. Cascade deletes remove vehicles + all history, tokens, devices,
 * households they own, entitlements, etc. (every relation is onDelete: Cascade).
 *
 * The user's uploaded photos on disk/R2 are left for the orphan reaper — the DB
 * rows are gone, so they're unreferenced. Gated (Bearer or cookie).
 */
export async function DELETE(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // If they own a household with other members, block until they transfer or
  // delete it — never silently orphan other people's access (A.4 rule).
  const ownedWithMembers = await prisma.household.findFirst({
    where: {
      ownerUserId: auth.userId,
      memberships: { some: { userId: { not: auth.userId } } },
    },
    select: { id: true, name: true },
  });
  if (ownedWithMembers) {
    return Response.json(
      {
        ok: false,
        code: "owns_shared_household",
        message: `Transfer or delete "${ownedWithMembers.name}" before deleting your account — others share it.`,
      },
      { status: 409 },
    );
  }

  await prisma.user.delete({ where: { id: auth.userId } });
  return Response.json({ ok: true });
}
