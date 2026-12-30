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

/**
 * Like accessibleVehicleWhere, but only vehicles the actor may LOG on: their
 * own, or shared with them at "can view and log". Used by the website's
 * "add" and "edit" pages, so someone with view-only access gets "not found"
 * there, exactly as the actions behind those pages would answer.
 */
export function loggableVehicleWhere(actorId: string) {
  const canLog = { in: ["owner", "member"] };
  return {
    isActive: true,
    OR: [
      { userId: actorId },
      { household: { memberships: { some: { userId: actorId, role: canLog } } } },
      { shares: { some: { userId: actorId, role: canLog } } },
    ],
  };
}

export function roleAtLeast(role: VehicleRole, min: VehicleRole): boolean {
  return RANK[role] >= RANK[min];
}

/** The relations `roleOnVehicle` needs, for an `include` or `select`. */
export function roleRelations(actorId: string) {
  return {
    household: {
      select: { memberships: { where: { userId: actorId }, select: { role: true } } },
    },
    shares: { where: { userId: actorId }, select: { role: true } },
  };
}

/**
 * The actor's strongest role on a vehicle they already have access to.
 *
 * Only the person who added the vehicle is its "owner". Running the HOUSEHOLD
 * doesn't make someone the owner of other people's cars: until 2026-12-29 it
 * did, which let them edit or remove a car that wasn't theirs. In a household
 * the owner counts as a "member" here, so they can view and log like anyone.
 */
export function roleOnVehicle(
  vehicle: {
    userId: string;
    household: { memberships: { role: string }[] } | null;
    shares: { role: string }[];
  },
  actorId: string,
): VehicleRole {
  if (vehicle.userId === actorId) return "owner";
  const granted = [vehicle.household?.memberships[0]?.role, vehicle.shares[0]?.role];
  return granted.some((role) => role === "owner" || role === "member") ? "member" : "viewer";
}

/**
 * Resolve the actor's effective role on a vehicle, or null if they have no
 * path to it (or it's archived / nonexistent).
 */
export async function resolveVehicleAccess(
  actorId: string,
  vehicleId: string,
): Promise<{ vehicle: Vehicle; role: VehicleRole } | null> {
  const found = await prisma.vehicle.findFirst({
    where: { id: vehicleId, ...accessibleVehicleWhere(actorId) },
    include: roleRelations(actorId),
  });
  if (!found) return null;

  // Strip the include-only relations before returning a clean Vehicle.
  const { household, shares, ...vehicle } = found;
  return { vehicle, role: roleOnVehicle({ userId: vehicle.userId, household, shares }, actorId) };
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

/**
 * For a web action that changes or deletes one record: the actor must be able
 * to log on the vehicle, and the record must be theirs (or they own the
 * vehicle). Anything else is "not found".
 */
export async function requireEntryChange(vehicleId: string, entryCreatedByUserId: string | null): Promise<void> {
  const { role, actorId } = await requireVehicleAccess(vehicleId, "member");
  if (!canMutateEntry(role, entryCreatedByUserId, actorId)) notFound();
}
