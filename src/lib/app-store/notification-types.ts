/**
 * What to do for each kind of App Store Server Notification (version 2).
 *
 * The guiding idea, the same as in purchases.ts: we never react to "an event
 * happened". Every notification that matters carries the transaction it is
 * about, signed by Apple, and that transaction's own dates (when it was
 * bought, when it runs out, whether it was refunded) are what get recorded.
 * The plan is then recomputed from the stored rows. So the notification TYPE
 * decides only one of three things:
 *
 *   "apply"            record the enclosed transaction the normal way, then
 *                      recompute the plan.
 *   "refund-reversed"  the same, plus permission to clear a refund we had
 *                      recorded (nothing else is allowed to do that).
 *   "none"             answer 200 and change nothing.
 *
 * | notificationType          | action          | what it means for the plan                                   |
 * |---------------------------|-----------------|--------------------------------------------------------------|
 * | SUBSCRIBED                | apply           | New or restarted subscription: Pro until its expiresDate.    |
 * | DID_RENEW                 | apply           | A new paid period: planExpiresAt moves forward. Subtype      |
 * |                           |                 | BILLING_RECOVERY (paid after a failed charge) is the same.   |
 * | OFFER_REDEEMED            | apply           | Still subscribed, maybe on another product or new dates.     |
 * | DID_CHANGE_RENEWAL_PREF   | apply           | An UPGRADE starts a new period at once (new dates); a        |
 * |                           |                 | DOWNGRADE waits for the next renewal, so applying the        |
 * |                           |                 | transaction changes nothing yet.                             |
 * | RENEWAL_EXTENDED          | apply           | We (the developer) extended one subscription's end date.     |
 * | ONE_TIME_CHARGE           | apply           | The lifetime purchase: Pro with no end date.                 |
 * | EXPIRED                   | apply           | expiresDate is in the past, so the recompute gives Free.     |
 * | GRACE_PERIOD_EXPIRED      | apply           | Same: the transaction's expiresDate has passed -> Free.      |
 * | DID_FAIL_TO_RENEW         | apply           | The charge failed. NO special handling, with or without the  |
 * |                           |                 | GRACE_PERIOD subtype: Pro ends at the transaction's          |
 * |                           |                 | expiresDate (see "Grace period" below).                      |
 * | REFUND                    | apply           | The transaction carries revocationDate -> not Pro any more   |
 * |                           |                 | (unless another purchase is still active).                   |
 * | REVOKE                    | apply           | Lost access (Family Sharing ended, or the buyer was          |
 * |                           |                 | refunded): carries revocationDate, handled like a refund.    |
 * | REFUND_REVERSED           | refund-reversed | Apple took the refund back: clear our revokedAt so the       |
 * |                           |                 | purchase counts again.                                       |
 * | DID_CHANGE_RENEWAL_STATUS | none            | Auto-renew was switched on or off. NO PLAN CHANGE: a person  |
 * |                           |                 | who cancels keeps what they paid for until expiresDate, and  |
 * |                           |                 | EXPIRED arrives then.                                        |
 * | TEST                      | none            | Sent on request to prove the URL works. Carries no           |
 * |                           |                 | transaction.                                                 |
 * | PRICE_INCREASE,           | none            | Informational, or for features this app doesn't use          |
 * | REFUND_DECLINED,          |                 | (consumables, bulk extensions, external purchases, Advanced  |
 * | CONSUMPTION_REQUEST,      |                 | Commerce, group seats, parental consent). Known, ignored on  |
 * | RENEWAL_EXTENSION,        |                 | purpose.                                                     |
 * | EXTERNAL_PURCHASE_TOKEN,  |                 |                                                              |
 * | METADATA_UPDATE,          |                 |                                                              |
 * | MIGRATION, PRICE_CHANGE,  |                 |                                                              |
 * | RESCIND_CONSENT,          |                 |                                                              |
 * | UNCLAIM_SEATS             |                 |                                                              |
 * | anything else             | none            | A type Apple added after this was written. Logged so we      |
 * |                           |                 | notice; nothing changes until someone decides what it means. |
 *
 * Grace period. If "Billing Grace Period" is switched on in App Store Connect,
 * Apple asks apps to keep serving a subscriber for a few more days after a
 * failed charge (DID_FAIL_TO_RENEW with subtype GRACE_PERIOD; the end of the
 * grace period is `gracePeriodExpiresDate` inside `signedRenewalInfo`, not in
 * the transaction). We deliberately do NOT extend Pro for it: the
 * transaction's expiresDate is the single source of truth everywhere else
 * (the app's sync sends only transactions), so an extension written here
 * would be overwritten the next time the app synced, and the plan would flap.
 * The cost: a subscriber in a grace period shows as Free on the server until
 * the charge goes through, at which point DID_RENEW (BILLING_RECOVERY) makes
 * them Pro again. If grace periods are ever turned on and that matters, the
 * place to change is here plus the sync route, together.
 *
 * This file imports nothing, so tests can load it directly.
 */
export type NotificationAction = "apply" | "refund-reversed" | "none";

const ACTIONS: Record<string, NotificationAction> = {
  SUBSCRIBED: "apply",
  DID_RENEW: "apply",
  OFFER_REDEEMED: "apply",
  DID_CHANGE_RENEWAL_PREF: "apply",
  RENEWAL_EXTENDED: "apply",
  ONE_TIME_CHARGE: "apply",
  EXPIRED: "apply",
  GRACE_PERIOD_EXPIRED: "apply",
  DID_FAIL_TO_RENEW: "apply",
  REFUND: "apply",
  REVOKE: "apply",
  REFUND_REVERSED: "refund-reversed",
  DID_CHANGE_RENEWAL_STATUS: "none",
  TEST: "none",
  PRICE_INCREASE: "none",
  REFUND_DECLINED: "none",
  CONSUMPTION_REQUEST: "none",
  RENEWAL_EXTENSION: "none",
  EXTERNAL_PURCHASE_TOKEN: "none",
  METADATA_UPDATE: "none",
  MIGRATION: "none",
  PRICE_CHANGE: "none",
  RESCIND_CONSENT: "none",
  UNCLAIM_SEATS: "none",
};

/**
 * Look up what to do for a notification type.
 * `known` is false for a type that isn't in the table (the caller logs it).
 */
export function notificationAction(notificationType: string): {
  action: NotificationAction;
  known: boolean;
} {
  // Object.hasOwn, not a plain lookup: a type named "constructor" or
  // "toString" must not find something inherited from Object.
  if (Object.hasOwn(ACTIONS, notificationType)) {
    return { action: ACTIONS[notificationType], known: true };
  }
  return { action: "none", known: false };
}
