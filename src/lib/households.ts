import { prisma } from "@/lib/db";

/**
 * Household management (A.4). All the operations that create/modify the sharing
 * container, with the invariants the research spells out:
 *  - A user belongs to at most one household (also DB-enforced by a partial
 *    unique index — this layer gives a friendly error before hitting it).
 *  - The owner can't simply leave; they must transfer or delete first (never
 *    orphan other people's access).
 *  - Deleting a household never deletes vehicles — householdId SetNull reverts
 *    each to its private owner.
 *  - ONE GARAGE: a household shares every vehicle its members own. A person's
 *    vehicles join the household when they create or join it, a vehicle added
 *    later joins on creation, and they all revert to private when the person
 *    leaves or is removed. There is no per-vehicle switch: "in the household"
 *    means "everyone in it can see it".
 */

export class HouseholdError extends Error {
  constructor(
    public code:
      | "already_in_household"
      | "not_in_household"
      | "not_owner"
      | "owner_must_transfer"
      | "target_not_member"
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "HouseholdError";
  }
}

/**
 * A database handle that may be the main client or an open transaction, so
 * the helpers below can run inside whatever transaction the caller has.
 */
type Db = Pick<typeof prisma, "vehicle" | "householdMembership">;

/**
 * Put every vehicle this person owns into the household, so the other members
 * can see them. Called when someone creates or joins a household.
 *
 * Until 2026-12-22 nothing did this, so a member who accepted an invite saw an
 * empty garage: access to a shared vehicle is decided by Vehicle.householdId
 * (see lib/access.ts) and no code ever set it.
 *
 * Archived vehicles are included on purpose: they stay hidden (access checks
 * require isActive), and if one is restored it is shared like the rest.
 */
export async function shareVehiclesWithHousehold(
  db: Db,
  householdId: string,
  userId: string,
): Promise<void> {
  await db.vehicle.updateMany({
    where: { userId },
    data: { householdId },
  });
}

/**
 * The household a NEW vehicle should belong to: the creator's household, or
 * null if they are not in one. Vehicle-creating code passes this as
 * `householdId` so a car added after joining is shared like the others.
 */
export async function householdIdForNewVehicle(
  userId: string,
  db: Db = prisma,
): Promise<string | null> {
  const membership = await db.householdMembership.findFirst({
    where: { userId },
    select: { householdId: true },
  });
  return membership?.householdId ?? null;
}

/** Create a household and make the creator its owner. Fails if already in one. */
export async function createHousehold(ownerUserId: string, name: string) {
  const existing = await prisma.householdMembership.findFirst({
    where: { userId: ownerUserId },
    select: { id: true },
  });
  if (existing) {
    throw new HouseholdError(
      "already_in_household",
      "Leave your current household before creating a new one.",
    );
  }

  return prisma.$transaction(async (tx) => {
    const household = await tx.household.create({
      data: { name: name.trim() || "My Household", ownerUserId },
    });
    await tx.householdMembership.create({
      data: { householdId: household.id, userId: ownerUserId, role: "owner" },
    });
    // The owner's vehicles are the household's first vehicles.
    await shareVehiclesWithHousehold(tx, household.id, ownerUserId);
    return household;
  });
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

async function requireOwner(householdId: string, actorId: string) {
  const household = await prisma.household.findUnique({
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
 * Remove a member. Owner-only. The leaver's OWN vehicles revert to private
 * (their history stays with them); vehicles they didn't own, they simply lose.
 * The owner cannot remove themselves this way (that's transfer/delete).
 */
export async function removeMember(
  householdId: string,
  actorId: string,
  targetUserId: string,
) {
  await requireOwner(householdId, actorId);
  if (targetUserId === actorId) {
    throw new HouseholdError(
      "owner_must_transfer",
      "The owner can't remove themselves. Transfer ownership or delete the household.",
    );
  }

  await prisma.$transaction(async (tx) => {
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
  await requireOwner(householdId, actorId);

  const target = await prisma.householdMembership.findFirst({
    where: { householdId, userId: newOwnerUserId },
    select: { id: true },
  });
  if (!target) {
    throw new HouseholdError("target_not_member", "That person isn't in this household.");
  }

  await prisma.$transaction(async (tx) => {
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
  await requireOwner(householdId, actorId);
  await prisma.household.delete({ where: { id: householdId } });
}
