import type { Vehicle } from "@prisma/client";
import { notFound } from "next/navigation";

import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";

/**
 * Vehicle access resolver (A.4 household sharing).
 *
 * Replaces the single-owner `requireVehicleOwnership()` gate. A user can reach
 * a vehicle three ways — they created it, they're in the household it's shared
 * to, or it was shared to them directly — and the STRONGEST role wins. Access
 * is resolved exactly once so lists and notifications never double-count.
 *
 * A miss returns null → callers turn it into notFound(), never 403, preserving
 * the existing no-cross-tenant-existence-leak posture: a stranger can't tell a
 * vehicle they can't see from one that doesn't exist.
 *
 * NOTE: This is added alongside the old gate. The migration of the ~36 call
 * sites from requireVehicleOwnership → requireVehicleAccess is a separate,
 * test-guarded step — see access.test and the cutover commit.
 */

export type VehicleRole = "owner" | "member" | "viewer";

const RANK: Record<VehicleRole, number> = { viewer: 1, member: 2, owner: 3 };

/**
 * A Prisma `where` fragment matching every vehicle the actor can reach by any
 * path — owner, household member, or direct share. Use it in read queries
 * (list/detail) so shared vehicles appear alongside owned ones.
 *
 * Safety property: for a vehicle with no household and no shares, the only
 * branch that can match is `userId: actorId`. So before any household exists —
 * i.e. everywhere in production today — this resolves to exactly the same set
 * as `{ userId: actorId }`. The cutover is behavior-preserving until sharing is
 * actually used, then it just starts including shared vehicles.
 */
export function accessibleVehicleWhere(actorId: string) {
  return {
    isActive: true,
    OR: [
      { userId: actorId },
      { household: { memberships: { some: { userId: actorId } } } },
      { shares: { some: { userId: actorId } } },
    ],
  };
}

export function roleAtLeast(role: VehicleRole, min: VehicleRole): boolean {
  return RANK[role] >= RANK[min];
}

/**
 * Resolve the actor's effective role on a vehicle, or null if they have no
 * path to it (or it's archived / nonexistent).
 */
export async function resolveVehicleAccess(
  actorId: string,
  vehicleId: string,
): Promise<{ vehicle: Vehicle; role: VehicleRole } | null> {
  const vehicle = await prisma.vehicle.findFirst({
    where: {
      id: vehicleId,
      isActive: true,
      OR: [
        { userId: actorId },
        { household: { memberships: { some: { userId: actorId } } } },
        { shares: { some: { userId: actorId } } },
      ],
    },
    include: {
      household: {
        select: {
          memberships: { where: { userId: actorId }, select: { role: true } },
        },
      },
      shares: { where: { userId: actorId }, select: { role: true } },
    },
  });
  if (!vehicle) return null;

  let role: VehicleRole = "viewer";
  const bump = (r: VehicleRole) => {
    if (RANK[r] > RANK[role]) role = r;
  };

  // Creator/owner is always owner.
  if (vehicle.userId === actorId) bump("owner");
  // Household membership role (owner/member/viewer).
  const m = vehicle.household?.memberships[0]?.role as VehicleRole | undefined;
  if (m) bump(m);
  // Direct per-vehicle share (member/viewer only).
  const s = vehicle.shares[0]?.role as VehicleRole | undefined;
  if (s) bump(s);

  // Strip the include-only relations before returning a clean Vehicle.
  const { household: _h, shares: _s, ...clean } = vehicle as Vehicle & {
    household?: unknown;
    shares?: unknown;
  };
  return { vehicle: clean as Vehicle, role };
}

/**
 * Drop-in replacement for requireVehicleOwnership(), with a minimum role.
 * Defaults to 'member' — the level needed to log/edit. Read-only pages pass
 * 'viewer'; owner-only actions (edit vehicle, archive, share, manage members)
 * pass 'owner'. A miss or insufficient role → notFound().
 */
export async function requireVehicleAccess(
  vehicleId: string,
  min: VehicleRole = "member",
): Promise<{ vehicle: Vehicle; role: VehicleRole; actorId: string }> {
  const actorId = await requireUserId();
  const access = await resolveVehicleAccess(actorId, vehicleId);
  if (!access || !roleAtLeast(access.role, min)) notFound();
  return { ...access, actorId };
}

/**
 * Can the actor edit/delete THIS specific entry? Owners can edit anything;
 * members can edit only entries they created. Entries with a null
 * createdByUserId (pre-sharing rows) are owner-only. Viewers never.
 */
export function canMutateEntry(
  role: VehicleRole,
  entryCreatedByUserId: string | null,
  actorId: string,
): boolean {
  if (role === "owner") return true;
  if (role === "viewer") return false;
  // member: only their own entries.
  return entryCreatedByUserId != null && entryCreatedByUserId === actorId;
}
