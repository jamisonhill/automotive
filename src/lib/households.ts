import type { Prisma } from "@prisma/client";

import { accessibleVehicleWhere } from "@/lib/access";
import { prisma } from "@/lib/db";
import { parseHiddenVehicles } from "@/lib/hidden-vehicles";

/**
 * Household management (A.4). All the operations that create/modify the sharing
 * container, with the invariants the research spells out:
 *  - A user belongs to at most one household (also DB-enforced by a partial
 *    unique index — this layer gives a friendly error before hitting it).
 *  - The owner can't simply leave; they must transfer or delete first (never
 *    orphan other people's access).
 *  - Deleting a household never deletes vehicles — householdId SetNull reverts
 *    each to its private owner.
 *  - EACH PERSON CHOOSES what they share. Vehicle.householdId is the switch:
 *    set = everyone in the household can see it, null = private. Only the
 *    person who added the vehicle may flip it, never the household owner. New
 *    vehicles are private until shared, and a person's vehicles all become
 *    private again when they leave or are removed.
 */

export class HouseholdError extends Error {
  constructor(
    public code:
      | "already_in_household"
      | "not_in_household"
      | "not_owner"
      | "owner_must_transfer"
      | "target_not_member"
      | "vehicle_not_yours"
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "HouseholdError";
  }
}

/** An open transaction. The helpers that take one must run inside it. */
type Tx = Prisma.TransactionClient;

/**
 * Share this person's chosen vehicles with the household they are in.
 *
 * `vehicleIds` undefined means every active vehicle (what the app's build 4
 * asks for, see lib/sharing-schemas.ts); an empty list means none.
 *
 * All or nothing: if any id isn't an active vehicle of theirs, it throws and
 * the caller's transaction undoes everything. The membership is part of the
 * update's own condition, so a person removed at the same moment can't leave a
 * vehicle behind in the household.
 */
export async function shareVehicles(
  tx: Tx,
  householdId: string,
  userId: string,
  vehicleIds?: string[],
): Promise<void> {
  const wanted = vehicleIds && [...new Set(vehicleIds)];
  if (wanted?.length === 0) return;
  const { count } = await tx.vehicle.updateMany({
    where: {
      userId,
      isActive: true,
      user: { memberships: { some: { householdId } } },
      ...(wanted ? { id: { in: wanted } } : {}),
    },
    data: { householdId },
  });
  if (wanted && count !== wanted.length) {
    throw new HouseholdError("vehicle_not_yours", "You can only share your own vehicles.");
  }
}

/** Share one of your own vehicles with your household, or make it private. */
export async function setVehicleShared(userId: string, vehicleId: string, shared: boolean): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const vehicle = await tx.vehicle.findFirst({
      where: { id: vehicleId, userId, isActive: true },
      select: { id: true },
    });
    // Same answer for "not yours" and "doesn't exist": don't reveal which.
    if (!vehicle) throw new HouseholdError("not_found", "Vehicle not found.");
    if (!shared) {
      await tx.vehicle.update({ where: { id: vehicleId }, data: { householdId: null } });
      return;
    }
    const membership = await tx.householdMembership.findFirst({ where: { userId }, select: { householdId: true } });
    if (!membership) throw new HouseholdError("not_in_household", "You're not in a household.");
    await shareVehicles(tx, membership.householdId, userId, [vehicleId]);
  });
}

/**
 * Create a household and make the creator its owner. Fails if already in one.
 * See `shareVehicles` for what `vehicleIds` means.
 */
export async function createHousehold(ownerUserId: string, name: string, vehicleIds?: string[]) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.householdMembership.findFirst({
      where: { userId: ownerUserId },
      select: { id: true },
    });
    if (existing) {
      throw new HouseholdError(
        "already_in_household",
        "Leave your current household before creating a new one.",
      );
    }
    const household = await tx.household.create({
      data: { name: name.trim() || "My Household", ownerUserId },
    });
    await tx.householdMembership.create({
      data: { householdId: household.id, userId: ownerUserId, role: "owner" },
    });
    await shareVehicles(tx, household.id, ownerUserId, vehicleIds);
    return household;
  });
}

/** How a vehicle is named in sharing lists. */
const vehicleName = (v: { nickname: string | null; year: number; make: string; model: string }) =>
  v.nickname ?? `${v.year} ${v.make} ${v.model}`;

/** What to call a person: their name, or their email if they haven't set one. */
export const personName = (user: { displayName: string | null; email: string }) => user.displayName ?? user.email;

/**
 * The vehicle side of the household screen: which of my vehicles I share, and
 * what others share with me (including any I've hidden, so they can be found
 * again). Works without a household too, for choosing what to share when
 * creating or joining one.
 */
export async function getSharing(userId: string) {
  const select = { id: true, nickname: true, year: true, make: true, model: true } as const;
  const [mine, others, user] = await Promise.all([
    prisma.vehicle.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: "asc" },
      select: { ...select, householdId: true },
    }),
    prisma.vehicle.findMany({
      where: { ...accessibleVehicleWhere(userId), userId: { not: userId } },
      orderBy: { createdAt: "asc" },
      select: { ...select, user: { select: { displayName: true, email: true } } },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { hiddenVehicles: true } }),
  ]);
  const hidden = new Set(parseHiddenVehicles(user?.hiddenVehicles));
  return {
    myVehicles: mine.map((v) => ({ id: v.id, name: vehicleName(v), isShared: v.householdId != null })),
    sharedWithMe: others.map((v) => ({
      id: v.id,
      name: vehicleName(v),
      ownerName: personName(v.user),
      isHidden: hidden.has(v.id),
    })),
  };
}

/** The household the user belongs to, with its members. Null if none. */
export async function getMyHousehold(userId: string) {
  const membership = await prisma.householdMembership.findFirst({
    where: { userId },
    select: { householdId: true },
  });
  if (!membership) return null;

  return prisma.household.findUnique({
    where: { id: membership.householdId },
    include: {
      memberships: {
        include: {
          user: { select: { id: true, email: true, displayName: true } },
        },
        orderBy: { joinedAt: "asc" },
      },
    },
  });
}

/** Runs inside the caller's transaction, so ownership can't change in between. */
async function requireOwner(tx: Tx, householdId: string, actorId: string) {
  const household = await tx.household.findUnique({
    where: { id: householdId },
    select: { id: true, ownerUserId: true },
  });
  if (!household) throw new HouseholdError("not_found", "Household not found.");
  if (household.ownerUserId !== actorId) {
    throw new HouseholdError("not_owner", "Only the household owner can do that.");
  }
  return household;
}

/**
 * Cancel every unused invite link for a household. Done whenever someone is
 * removed or the household changes hands: links don't name a person, so any of
 * them could be the way back in for someone who was just removed.
 */
async function revokeAllInvites(tx: Tx, householdId: string) {
  await tx.invite.updateMany({
    where: { householdId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Change what a member may do. Household owner only. "owner" can't be given
 * this way (that's a transfer), and the owner's own role can't be changed.
 * Roles are read from the database on every request, so it applies at once.
 */
export async function setMemberRole(
  householdId: string,
  actorId: string,
  targetUserId: string,
  role: "member" | "viewer",
) {
  await prisma.$transaction(async (tx) => {
    await requireOwner(tx, householdId, actorId);
    const { count } = await tx.householdMembership.updateMany({
      where: { householdId, userId: targetUserId, role: { not: "owner" }, NOT: { userId: actorId } },
      data: { role },
    });
    if (count === 0) throw new HouseholdError("target_not_member", "That person isn't in this household.");
  });
}

/**
 * Remove a member. Owner-only. The leaver's OWN vehicles revert to private
 * (their history stays with them); vehicles they didn't own, they simply lose.
 * The owner cannot remove themselves this way (that's transfer/delete).
 */
export async function removeMember(
  householdId: string,
  actorId: string,
  targetUserId: string,
) {
  if (targetUserId === actorId) {
    throw new HouseholdError(
      "owner_must_transfer",
      "The owner can't remove themselves. Transfer ownership or delete the household.",
    );
  }

  await prisma.$transaction(async (tx) => {
    await requireOwner(tx, householdId, actorId);
    await revokeAllInvites(tx, householdId);
    // Un-share the leaver's OWN vehicles back to private.
    await tx.vehicle.updateMany({
      where: { householdId, userId: targetUserId },
      data: { householdId: null },
    });
    await tx.householdMembership.deleteMany({
      where: { householdId, userId: targetUserId },
    });
  });
}

/**
 * Leave voluntarily. Always allowed for non-owners (trapping someone is a dark
 * pattern and an App Review risk). The owner is blocked — must transfer/delete.
 */
export async function leaveHousehold(userId: string) {
  const membership = await prisma.householdMembership.findFirst({
    where: { userId },
    select: { householdId: true, role: true, household: { select: { ownerUserId: true } } },
  });
  if (!membership) throw new HouseholdError("not_in_household", "You're not in a household.");

  if (membership.household.ownerUserId === userId) {
    throw new HouseholdError(
      "owner_must_transfer",
      "Transfer ownership or delete the household before leaving.",
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.vehicle.updateMany({
      where: { householdId: membership.householdId, userId },
      data: { householdId: null },
    });
    await tx.householdMembership.deleteMany({
      where: { householdId: membership.householdId, userId },
    });
  });
}

/** Transfer ownership to an existing member. Owner-only. */
export async function transferOwnership(
  householdId: string,
  actorId: string,
  newOwnerUserId: string,
) {
  await prisma.$transaction(async (tx) => {
    await requireOwner(tx, householdId, actorId);
    const target = await tx.householdMembership.findFirst({
      where: { householdId, userId: newOwnerUserId },
      select: { id: true },
    });
    if (!target) {
      throw new HouseholdError("target_not_member", "That person isn't in this household.");
    }
    await revokeAllInvites(tx, householdId);
    await tx.household.update({
      where: { id: householdId },
      data: { ownerUserId: newOwnerUserId },
    });
    // Roles: new owner → 'owner', old owner → 'member'.
    await tx.householdMembership.updateMany({
      where: { householdId, userId: newOwnerUserId },
      data: { role: "owner" },
    });
    await tx.householdMembership.updateMany({
      where: { householdId, userId: actorId },
      data: { role: "member" },
    });
  });
}

/**
 * Delete the household. Owner-only. Vehicles revert to private via SetNull;
 * memberships cascade. No maintenance data is deleted.
 */
export async function deleteHousehold(householdId: string, actorId: string) {
  await prisma.$transaction(async (tx) => {
    await requireOwner(tx, householdId, actorId);
    await tx.household.delete({ where: { id: householdId } });
  });
}
