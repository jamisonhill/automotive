import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

import { environmentMayGrantPro, type StoreTransaction } from "./jws";
import { FLEET_SIZES, STORE_PRODUCTS } from "./products";
import { mayMovePurchase, purchaseEnds, sandboxOpenUntil } from "./sandbox-window";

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

export interface RecordOptions {
  /**
   * Set ONLY when Apple itself told us, in a verified REFUND_REVERSED server
   * notification, that it took a refund back. The value is when Apple signed
   * that statement. It lets these transactions clear a refund we recorded
   * before that moment; without it (the app's sync never passes it) a
   * recorded refund can only be replaced by a purchase made after the refund.
   */
  refundReversedAt?: Date;
  /**
   * Set by the app's sync only: the signed-in person is holding this purchase
   * right now, so during the review window a free test purchase may move to
   * them from another account. Apple's notifications never set it.
   */
  mayMoveTestPurchases?: boolean;
}

/** Save what these verified transactions say, then refresh the person's plan. */
export async function recordTransactions(
  userId: string,
  transactions: StoreTransaction[],
  options: RecordOptions = {},
): Promise<RecordResult> {
  let conflicts = 0;
  let unknownProducts = 0;

  // Process oldest first, so that when one request carries several receipts
  // for the same purchase the newest is applied last and wins. "Newest" means:
  // later purchase date; for the same purchase date, the copy Apple signed
  // later (Apple re-signs a transaction when it is refunded); and if even that
  // ties, a refund beats a non-refund. Without this, the order the app happened
  // to list them in decided the outcome.
  const time = (date: Date | null): number => date?.getTime() ?? 0;
  const ordered = [...transactions].sort(
    (a, b) =>
      time(a.purchaseDate) - time(b.purchaseDate) ||
      time(a.signedDate) - time(b.signedDate) ||
      Number(a.revocationDate !== null) - Number(b.revocationDate !== null),
  );

  for (const transaction of ordered) {
    const kind = STORE_PRODUCTS[transaction.productId];
    if (!kind) {
      unknownProducts += 1;
      continue;
    }

    let existing = await prisma.storePurchase.findUnique({
      where: { originalTransactionId: transaction.originalTransactionId },
      select: { id: true, userId: true, purchasedAt: true, environment: true },
    });

    // Apple numbers test and real purchases separately, so one ID could exist
    // in both. They are never the same purchase, and one must not overwrite
    // the other (the notification handler has the same rule).
    if (existing && existing.environment !== transaction.environment) {
      if (transaction.environment !== "Production") {
        conflicts += 1;
        continue;
      }
      // Something was paid for: the test row gives way to it.
      const { id, userId: testOwner } = existing;
      await prisma.storePurchase.deleteMany({ where: { id, environment: { not: "Production" } } });
      if (testOwner !== userId) await refreshPlanFromPurchases(testOwner);
      existing = null;
    }

    // During the review window, a test purchase follows the person using it.
    if (
      existing &&
      existing.userId !== userId &&
      options.mayMoveTestPurchases &&
      mayMovePurchase({ recorded: existing.environment, receipt: transaction.environment, openUntil: sandboxOpenUntil() })
    ) {
      const previousOwner = existing.userId;
      // The old owner is in the WHERE, so two syncs at once can't both move it.
      const moved = await prisma.storePurchase.updateMany({ where: { id: existing.id, userId: previousOwner, environment: "Sandbox" }, data: { userId } });
      if (moved.count === 1) {
        existing.userId = userId;
        // The account it left no longer has it.
        await refreshPlanFromPurchases(previousOwner);
      }
    }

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
    } else {
      // We already have a row for this purchase. Update it only if this
      // receipt is not older than what we recorded, AND it is not an attempt
      // to undo a refund.
      //
      // The refund hole this closes: when Apple refunds a purchase it issues a
      // new copy of the SAME transaction with `revocationDate` set — the
      // purchase date does not change. The phone (or anyone who saved it)
      // still has the earlier copy without a revocation date. The old rule
      // was only "purchaseDate >= what we have", which that earlier copy
      // passes, so sending it again wrote `revokedAt: null` and Pro came back.
      //
      // The rule now: once `revokedAt` is set, a receipt with no revocation
      // date may replace it only if its purchase happened AFTER the refund —
      // that is a genuinely new paid period (the person subscribed again;
      // Apple reuses the original transaction ID within a subscription
      // group). A copy of the refunded transaction always has a purchase date
      // BEFORE the refund, so it can never qualify.
      //
      // The one exception is `options.refundReversedAt`: Apple said, in a
      // signed server notification, that the refund was reversed. Then a
      // receipt with no revocation date may also clear a refund that we
      // recorded BEFORE Apple signed that statement. A refund dated after it
      // is a different, newer refund and stays.
      //
      // All of it is in the WHERE of a single statement so that two requests
      // arriving together (the refund and the stale copy) cannot interleave
      // into the wrong answer.
      const isRefund = transaction.revocationDate !== null;
      await prisma.storePurchase.updateMany({
        where: {
          id: existing.id,
          environment: transaction.environment,
          // An older receipt arriving late can't roll a renewal back.
          purchasedAt: { lte: transaction.purchaseDate },
          ...(isRefund
            ? {}
            : {
                OR: [
                  { revokedAt: null },
                  { revokedAt: { lt: transaction.purchaseDate } },
                  ...(options.refundReversedAt
                    ? [{ revokedAt: { lt: options.refundReversedAt } }]
                    : []),
                ],
              }),
        },
        data: fields,
      });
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
    select: { isFounder: true, plan: true, planSource: true, planExpiresAt: true, isReviewAccount: true },
  });
  if (!user || user.isFounder) return;

  const purchases = await prisma.storePurchase.findMany({
    where: { userId, revokedAt: null },
    select: { expiresAt: true, environment: true },
  });
  // Second line of defense for the Sandbox rule (the sync route already
  // refuses such receipts before they are stored): a Sandbox or Xcode row
  // that is in the table anyway — recorded before the rule existed, say —
  // does not count toward Pro on the production server.
  const account = {
    isProductionServer: process.env.NODE_ENV === "production",
    isReviewAccount: user.isReviewAccount,
  };
  const openUntil = sandboxOpenUntil(now);
  const active = purchases
    .filter((purchase) => environmentMayGrantPro({ environment: purchase.environment, ...account, sandboxOpenUntil: openUntil }))
    // A test purchase that counts only during the review window ends with it.
    .map((purchase) => ({ environment: purchase.environment, expiresAt: purchaseEnds({ ...purchase, ...account, openUntil }) }))
    .filter((purchase) => purchase.expiresAt === null || purchase.expiresAt > now);

  // Pro given by hand is real; a free test purchase must not replace it with
  // something that runs out. (A purchase that was paid for may.)
  const hasManualPro =
    user.planSource === "manual" && user.plan === "pro" && (user.planExpiresAt === null || user.planExpiresAt > now);
  if (hasManualPro && account.isProductionServer && active.every((purchase) => purchase.environment !== "Production")) return;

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

/**
 * Work the plan out again for everyone who has made a test purchase.
 *
 * Run when the server starts (src/instrumentation.ts). Changing the review
 * window needs a restart, so this is what makes closing it early take effect
 * at once, for people who never open the app again too.
 *
 * @returns how many accounts were looked at
 */
export async function refreshTestPurchasePlans(): Promise<number> {
  const buyers = await prisma.storePurchase.findMany({
    where: { environment: "Sandbox" },
    select: { userId: true },
    distinct: ["userId"],
  });
  for (const { userId } of buyers) await refreshPlanFromPurchases(userId);
  return buyers.length;
}

/**
 * The largest Fleet plan this person has running right now: 5, 10, or 0 for
 * none. Read from the purchases each time, not cached on the user, so it is
 * right the moment a subscription lapses or is refunded.
 *
 * The same Sandbox rule as for Pro applies: on the production server a test
 * purchase counts only for a review account or during the review window.
 */
export async function activeFleetSize(
  userId: string,
  db: Prisma.TransactionClient = prisma,
  now: Date = new Date(),
): Promise<number> {
  const purchases = await db.storePurchase.findMany({
    where: { userId, revokedAt: null, productId: { in: Object.keys(FLEET_SIZES) } },
    select: { productId: true, expiresAt: true, environment: true },
  });
  if (purchases.length === 0) return 0;
  const user = await db.user.findUnique({ where: { id: userId }, select: { isReviewAccount: true } });
  const isProductionServer = process.env.NODE_ENV === "production";
  const sizes = purchases
    .filter(
      (purchase) =>
        (purchase.expiresAt === null || purchase.expiresAt > now) &&
        environmentMayGrantPro({ environment: purchase.environment, isProductionServer, isReviewAccount: user?.isReviewAccount ?? false, sandboxOpenUntil: sandboxOpenUntil(now) }),
    )
    .map((purchase) => FLEET_SIZES[purchase.productId] ?? 0);
  return Math.max(0, ...sizes);
}
