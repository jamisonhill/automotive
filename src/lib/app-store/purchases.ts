import { prisma } from "@/lib/db";

import type { StoreTransaction } from "./jws";
import { STORE_PRODUCTS } from "./products";

/**
 * Records verified App Store purchases and works out the plan they give.
 *
 * The rule, in one line: a person is Pro while they have at least one purchase
 * that hasn't been refunded and hasn't run out.
 *
 * Like the rest of the entitlement code, state is computed from what is true
 * now (the rows), never by reacting to "an event happened" — so receipts
 * arriving twice, late, or out of order can't leave the plan wrong.
 */

export interface RecordResult {
  /** Purchases that belong to a different account and were left alone. */
  conflicts: number;
  /** Receipts for products we don't sell (ignored). */
  unknownProducts: number;
}

/** Save what these verified transactions say, then refresh the person's plan. */
export async function recordTransactions(
  userId: string,
  transactions: StoreTransaction[],
): Promise<RecordResult> {
  let conflicts = 0;
  let unknownProducts = 0;

  for (const transaction of transactions) {
    const kind = STORE_PRODUCTS[transaction.productId];
    if (!kind) {
      unknownProducts += 1;
      continue;
    }

    const existing = await prisma.storePurchase.findUnique({
      where: { originalTransactionId: transaction.originalTransactionId },
      select: { id: true, userId: true, purchasedAt: true },
    });

    // The purchase is already attached to someone else's account. One Apple
    // purchase unlocks one Domelight account; leave the original owner alone.
    if (existing && existing.userId !== userId) {
      conflicts += 1;
      continue;
    }

    const fields = {
      productId: transaction.productId,
      environment: transaction.environment,
      purchasedAt: transaction.purchaseDate,
      // A lifetime purchase never expires, whatever the receipt carries.
      expiresAt: kind === "lifetime" ? null : transaction.expiresDate,
      revokedAt: transaction.revocationDate,
    };

    if (!existing) {
      try {
        await prisma.storePurchase.create({
          data: { userId, originalTransactionId: transaction.originalTransactionId, ...fields },
        });
      } catch (err) {
        // Could go wrong: two requests recorded the same purchase at the same
        // moment and the other one won the unique constraint. If it was this
        // same person, that's fine; if not, it's a conflict.
        const winner = await prisma.storePurchase.findUnique({
          where: { originalTransactionId: transaction.originalTransactionId },
          select: { userId: true },
        });
        if (!winner) throw err;
        if (winner.userId !== userId) conflicts += 1;
      }
    } else if (transaction.purchaseDate >= existing.purchasedAt) {
      // Same or newer receipt: take its word. (An older one arriving late is
      // skipped so it can't roll a renewal or a refund back.)
      await prisma.storePurchase.update({ where: { id: existing.id }, data: fields });
    }
  }

  await refreshPlanFromPurchases(userId);
  return { conflicts, unknownProducts };
}

/**
 * Set User.plan from the person's purchases. Safe to call any time.
 *
 *  - Founders are left alone: their Pro is permanent and nothing lowers it.
 *  - A plan set by hand ('manual') is left alone unless a purchase is active.
 *  - Nothing is ever deleted when a plan lapses; access just narrows.
 */
export async function refreshPlanFromPurchases(userId: string, now: Date = new Date()): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isFounder: true, planSource: true },
  });
  if (!user || user.isFounder) return;

  const purchases = await prisma.storePurchase.findMany({
    where: { userId, revokedAt: null },
    select: { expiresAt: true },
  });
  const active = purchases.filter((purchase) => purchase.expiresAt === null || purchase.expiresAt > now);

  if (active.length > 0) {
    // Lifetime (no expiry) beats any dated subscription; otherwise the latest end date.
    const hasLifetime = active.some((purchase) => purchase.expiresAt === null);
    const latest = hasLifetime
      ? null
      : new Date(Math.max(...active.map((purchase) => purchase.expiresAt!.getTime())));
    await prisma.user.update({
      where: { id: userId },
      data: { plan: "pro", planSource: "store", planExpiresAt: latest },
    });
    return;
  }

  // No active purchase. Only step down a plan that the store gave.
  if (user.planSource === "store") {
    await prisma.user.update({
      where: { id: userId },
      data: { plan: "free", planSource: "none", planExpiresAt: null },
    });
  }
}
