import type { Prisma } from "@prisma/client";

import { activeFleetSize } from "@/lib/app-store/purchases";
import { WORK_SLOT_HOLD_DAYS, WORK_VEHICLE_LIMITS } from "@/lib/work-rules";

import { prisma } from "@/lib/db";

/**
 * Entitlements — the ONE place access decisions are made. No `user.plan === 'pro'`
 * scattered through the codebase (research/05 Part B principle 3).
 *
 * Principles enforced here:
 *  - Limits gate CREATION only. They never gate reads, never gate exports, and
 *    never delete anything. A lapsed user keeps full read + export access.
 *  - Grandfathered (founder) Pro is a floor no webhook can lower.
 *  - The household owner's plan governs shared vehicles; a member's effective
 *    plan is max(their own, their household owner's).
 *
 * Billing (the RevenueCat webhook + Entitlement/SubscriptionEvent tables) needs
 * Postgres jsonb and lands in Phase 6. Until then the denormalized User.plan
 * fields are the source of truth, written by the grandfather script.
 */

export type Plan = "free" | "pro";

/** Free-tier limits. Central so enforcement and the paywall read the same numbers. */
export const FREE_LIMITS = {
  maxVehicles: 2,
  ocrScansPerMonth: 3,
  householdMembers: 0, // a household needs Pro to have anyone beyond the owner
} as const;

export const PRO_LIMITS = {
  maxVehicles: Infinity,
  ocrScansPerMonth: 200, // abuse guardrail, not a product cap
  householdMembers: 5,
} as const;

/**
 * The user's own plan, ignoring any household. Founders are always pro. A
 * non-founder with an expired store plan falls back to free (never deleted,
 * just downgraded).
 */
export async function getOwnPlan(userId: string, db: Prisma.TransactionClient = prisma): Promise<Plan> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { plan: true, isFounder: true, planExpiresAt: true },
  });
  if (!user) return "free";
  if (user.isFounder) return "pro";
  if (user.plan === "pro") {
    if (user.planExpiresAt && user.planExpiresAt <= new Date()) return "free";
    return "pro";
  }
  return "free";
}

/**
 * The user's EFFECTIVE plan: the stronger of their own plan and the plan of the
 * owner of the household they belong to (if any). A member of a Pro owner's
 * household gets Pro benefits on shared vehicles even on a free personal plan.
 */
export async function getEffectivePlan(userId: string): Promise<Plan> {
  const own = await getOwnPlan(userId);
  if (own === "pro") return "pro";

  const membership = await prisma.householdMembership.findFirst({
    where: { userId },
    select: { household: { select: { ownerUserId: true } } },
  });
  if (membership?.household) {
    const ownerPlan = await getOwnPlan(membership.household.ownerUserId);
    if (ownerPlan === "pro") return "pro";
  }
  return "free";
}

export function limitsFor(plan: Plan) {
  return plan === "pro" ? PRO_LIMITS : FREE_LIMITS;
}

/**
 * Can this user create another vehicle? Counts vehicles they OWN (the billing
 * anchor), across their whole household if they own one — so "invite friends
 * for free vehicles" can't work. Never counts archived vehicles.
 *
 * Returns { allowed, current, max } so the caller can show a precise paywall
 * ("2 of 2 vehicles — upgrade for unlimited") rather than a generic block.
 */
export async function canAddVehicle(userId: string): Promise<{
  allowed: boolean;
  current: number;
  max: number;
}> {
  const plan = await getEffectivePlan(userId);
  const max = limitsFor(plan).maxVehicles;

  // Count active vehicles this user owns. (Household vehicles are owned by their
  // creator; the free cap applies to the owner's own set.)
  // Trailers have their own allowance (trailerAllowance below).
  const current = await prisma.vehicle.count({
    where: { userId, isActive: true, kind: { not: "trailer" } },
  });

  return { allowed: current < max, current, max: max === Infinity ? -1 : max };
}

/** Max additional household members (beyond the owner) this user's plan allows. */
export async function householdMemberCap(
  ownerUserId: string,
  // Pass the open transaction when there is one.
  db: Prisma.TransactionClient = prisma,
): Promise<number> {
  const plan = await getOwnPlan(ownerUserId, db); // the OWNER pays, so their own plan
  return limitsFor(plan).householdMembers;
}

// -----------------------------------------------------------------------------
// Work vehicles
// -----------------------------------------------------------------------------

/**
 * How many vehicles this person may mark as "used for work": 1 on Free, 2 on
 * Pro (Lifetime and founders included, and Pro that comes through a
 * household), 5 or 10 on a Fleet plan of their own. Personal vehicles are
 * never counted.
 */
export async function workVehicleLimit(userId: string, db: Prisma.TransactionClient = prisma): Promise<number> {
  const fleet = await activeFleetSize(userId, db);
  if (fleet > 0) return fleet;
  return (await getEffectivePlan(userId)) === "pro" ? WORK_VEHICLE_LIMITS.pro : WORK_VEHICLE_LIMITS.free;
}

/**
 * How many of this person's work-vehicle places are in use.
 *
 * Counted: every active vehicle they own that is marked as used for work, plus
 * any vehicle (removed ones too) that stopped being one in the last
 * WORK_SLOT_HOLD_DAYS and still holds trips, DEF entries or documents. A
 * vehicle switched on by mistake and off again, with nothing logged, frees its
 * place at once.
 *
 * @param except a vehicle to leave out: the one being switched back on.
 */
export function workVehicleCount(userId: string, db: Prisma.TransactionClient = prisma, except?: string): Promise<number> {
  const heldSince = new Date(Date.now() - WORK_SLOT_HOLD_DAYS * 86_400_000);
  return db.vehicle.count({
    where: {
      userId,
      // A trailer is never a work vehicle in this count.
      kind: { not: "trailer" },
      id: except ? { not: except } : undefined,
      OR: [
        { isActive: true, isWorkVehicle: true },
        {
          workEndedAt: { gt: heldSince },
          OR: [{ trips: { some: {} } }, { defEntries: { some: {} } }, { documents: { some: {} } }],
        },
      ],
    },
  });
}

/**
 * Trailers: one for each work vehicle the plan covers (1 on Free, 2 on Pro,
 * 5 or 10 on Fleet). They are never counted as vehicles or work vehicles.
 */
export async function trailerAllowance(userId: string): Promise<{ current: number; max: number }> {
  const [current, max] = await Promise.all([
    prisma.vehicle.count({ where: { userId, isActive: true, kind: "trailer" } }),
    workVehicleLimit(userId),
  ]);
  return { current, max };
}
