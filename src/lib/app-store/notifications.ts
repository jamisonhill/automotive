import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";

import { environmentMayGrantPro, type StoreNotification, type StoreTransaction } from "./jws";
import type { NotificationAction } from "./notification-types";
import { recordTransactions, refreshPlanFromPurchases } from "./purchases";
import { sandboxOpenUntil } from "./sandbox-window";

/**
 * Acts on a verified App Store Server Notification.
 *
 * By the time anything here runs, the route has already checked that Apple
 * signed both the notification and the transaction inside it. This file
 * decides whose purchase it is and records it through the SAME function the
 * app's sync uses (recordTransactions), so every rule there still holds: one
 * account per purchase, older data never overwrites newer, a refund isn't
 * undone by a replay, Sandbox doesn't grant Pro in production.
 *
 * Apple retries a notification it thinks we missed (up to five more times
 * over several days) and may deliver them out of order. Two things keep that
 * harmless:
 *   1. A ledger of notification IDs (the WebhookEvent table): a notification
 *      we already finished is answered without touching anything.
 *   2. Even without the ledger, the transaction's own dates decide what is
 *      stored, so an old notification arriving late can't move state back.
 */

/** The `provider` value for our rows in the shared WebhookEvent ledger. */
const PROVIDER = "app_store";

/**
 * What happened, for the log and the (tiny) response body:
 *   processed         recorded and the plan recomputed
 *   duplicate         this notification ID was already processed; nothing done
 *   unknown_purchase  no account has this purchase; nothing done
 *   ignored           recognized, but not allowed to change anything here
 */
export type NotificationOutcome = "processed" | "duplicate" | "unknown_purchase" | "ignored";

export async function applyNotification(input: {
  notification: StoreNotification;
  /** The transaction from inside the notification, already verified. */
  transaction: StoreTransaction;
  /** "apply" or "refund-reversed" (see notification-types.ts). */
  action: Exclude<NotificationAction, "none">;
  /** Is this the live server (NODE_ENV === "production")? */
  isProductionServer: boolean;
}): Promise<{ outcome: NotificationOutcome; detail: string }> {
  const { notification, transaction, action, isProductionServer } = input;
  const originalTransactionId = transaction.originalTransactionId;

  // Whose purchase is this? We only know if the app once synced it to an
  // account. If it never did, there is nobody to apply it to: Apple's
  // notification doesn't say which Domelight account bought it, and guessing
  // (or creating an account) would be wrong. The app's next sync records it.
  const purchase = await prisma.storePurchase.findUnique({
    where: { originalTransactionId },
    select: { userId: true, environment: true, user: { select: { isReviewAccount: true } } },
  });
  if (!purchase) {
    return { outcome: "unknown_purchase", detail: "no account has synced this purchase" };
  }

  // Apple numbers transactions separately in Sandbox and Production, so the
  // same ID could exist in both. A Sandbox notification (free to cause) must
  // never touch a row that a real Production purchase created, or vice versa.
  if (purchase.environment !== transaction.environment) {
    return {
      outcome: "unknown_purchase",
      detail: `we have this ID from ${purchase.environment}, the notification is from ${transaction.environment}`,
    };
  }

  // The Sandbox rule, same as the sync route: on the production server, play-
  // money purchases count only for the App Review account, or for everyone
  // while the review window is open.
  if (
    !environmentMayGrantPro({
      environment: transaction.environment,
      isProductionServer,
      isReviewAccount: purchase.user.isReviewAccount,
      sandboxOpenUntil: sandboxOpenUntil(),
    })
  ) {
    return { outcome: "ignored", detail: `${transaction.environment} is not allowed on this server for this account` };
  }

  // Ledger: have we already handled this exact notification?
  const claim = await claimNotification(notification, originalTransactionId);
  if (claim === "already-processed") {
    return { outcome: "duplicate", detail: "already processed" };
  }

  try {
    let detail = "recorded";

    if (action === "refund-reversed") {
      // Apple took a refund back. The enclosed transaction should carry no
      // revocationDate any more; recordTransactions is told it may clear a
      // refund recorded before Apple signed this.
      //
      // Could go wrong: if the transaction somehow STILL has a revocationDate,
      // it is recorded as refunded like any other. The transaction is the
      // truth; the log line below would show it.
      const refundReversedAt = transaction.signedDate ?? notification.signedDate ?? new Date();
      if (transaction.revocationDate !== null) {
        detail = "REFUND_REVERSED but the transaction still has a revocationDate; left refunded";
      }
      await recordTransactions(purchase.userId, [transaction], { refundReversedAt });
    } else if (transaction.revocationDate !== null && (await refundWasAlreadyReversed(transaction))) {
      // A refund that Apple has since reversed, arriving late (the REFUND
      // notification failed to reach us, the reversal got through, and now
      // Apple retries the REFUND). Recording it would take Pro away again.
      detail = "this refund was already reversed; not recorded";
      await refreshPlanFromPurchases(purchase.userId);
    } else {
      const result = await recordTransactions(purchase.userId, [transaction]);
      if (result.unknownProducts > 0) detail = `unknown product ${transaction.productId}; not recorded`;
    }

    await prisma.webhookEvent.update({
      where: { providerEventId: notification.notificationUUID },
      data: { processedAt: new Date(), processingError: null },
    });
    return { outcome: "processed", detail };
  } catch (err) {
    // Could go wrong: the database was busy or unavailable. Note the failure
    // on the ledger row (best effort) and let the route answer 500, so Apple
    // sends the notification again later. The row stays "not finished", so
    // the retry is processed rather than treated as a duplicate.
    await prisma.webhookEvent
      .update({
        where: { providerEventId: notification.notificationUUID },
        data: { processingError: err instanceof Error ? err.message.slice(0, 500) : "unknown error" },
      })
      .catch(() => {});
    throw err;
  }
}

/**
 * Write this notification's ID into the ledger, or find out it's already there.
 *
 *   "new"                first time we see it
 *   "unfinished"         seen before, but processing never completed (the
 *                        server crashed or the database failed): do it again
 *   "already-processed"  seen and finished: do nothing
 *
 * The unique constraint on providerEventId is what makes this safe when two
 * copies arrive at the same moment: only one insert can win. (The loser sees
 * "unfinished" and processes too, which is harmless because recording a
 * transaction twice gives the same rows.)
 */
async function claimNotification(
  notification: StoreNotification,
  originalTransactionId: string,
): Promise<"new" | "unfinished" | "already-processed"> {
  try {
    await prisma.webhookEvent.create({
      data: {
        provider: PROVIDER,
        providerEventId: notification.notificationUUID,
        type: notification.notificationType,
        appUserId: originalTransactionId,
      },
    });
    return "new";
  } catch (err) {
    // P2002 = unique constraint failed: the ID is already in the ledger.
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") throw err;
    const existing = await prisma.webhookEvent.findUnique({
      where: { providerEventId: notification.notificationUUID },
      select: { processedAt: true },
    });
    return existing?.processedAt ? "already-processed" : "unfinished";
  }
}

/**
 * Has Apple already reversed the refund this transaction describes?
 *
 * True when the ledger holds a finished REFUND_REVERSED for the same purchase
 * that reached us AFTER this refund's date. A refund dated after the reversal
 * arrived is a new refund and is not covered.
 *
 * Known imprecision: the ledger stores when the reversal reached us, not when
 * Apple signed it. If a reversal were delivered late AND a second, separate
 * refund happened in that gap, the second refund would be skipped here (the
 * person keeps Pro until the app's next sync reports the refund). That takes
 * three rare events in a few days; the mistake is in the customer's favor.
 */
async function refundWasAlreadyReversed(transaction: StoreTransaction): Promise<boolean> {
  if (transaction.revocationDate === null) return false;
  const reversal = await prisma.webhookEvent.findFirst({
    where: {
      provider: PROVIDER,
      type: "REFUND_REVERSED",
      appUserId: transaction.originalTransactionId,
      processedAt: { not: null },
      receivedAt: { gt: transaction.revocationDate },
    },
    select: { id: true },
  });
  return reversal !== null;
}
