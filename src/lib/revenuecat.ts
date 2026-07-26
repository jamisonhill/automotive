import { prisma } from "@/lib/db";

/**
 * RevenueCat entitlement sync (Phase 5).
 *
 * The store is the source of truth for money; our DB is the source of truth for
 * access. RevenueCat webhooks tell us when that state changes, and we refresh
 * the denormalized User.plan cache (built in Part B) accordingly.
 *
 * Two principles from research/05 B:
 *  - We do NOT switch on event.type to mutate state — events aren't ordered and
 *    a missed one must not corrupt access. Instead each event carries the
 *    current entitlement snapshot, and we set state from that snapshot.
 *  - Founders (grandfathered Pro) are a floor no webhook can lower.
 *
 * The full reconciliation-from-REST design (fetching the subscriber from the
 * RevenueCat API) lands with the Entitlement table in Phase 6; here we trust
 * the entitlement fields RevenueCat includes on the event, which is correct for
 * the common lifecycle events.
 */

/** The subset of a RevenueCat webhook event we rely on. */
export interface RcEvent {
  id: string;
  type: string;
  app_user_id: string;
  environment?: string;
  // Present on subscription lifecycle events; ms epoch.
  expiration_at_ms?: number | null;
  // The product that was purchased/renewed, if any.
  product_id?: string | null;
  // RevenueCat's own entitlement snapshot, when included.
  entitlement_ids?: string[] | null;
}

const PRO_ENTITLEMENT = "pro";

/**
 * Apply an event's entitlement snapshot to the user's plan cache. Idempotent
 * and order-independent: computes the resulting plan from the event's own
 * fields, never from a diff against prior state.
 */
export async function syncEntitlementFromEvent(event: RcEvent): Promise<void> {
  // app_user_id is the opaque id we set on the client (= our User.id, or a
  // rotatable revenueCatId). Resolve the user either way.
  const user = await prisma.user.findFirst({
    where: { OR: [{ id: event.app_user_id }, { revenueCatId: event.app_user_id }] },
    select: { id: true, isFounder: true },
  });
  if (!user) {
    // Unmatched event — a reconciliation sweep (Phase 6) would retry. Nothing
    // to do here without a user; don't throw (RevenueCat would just retry).
    return;
  }

  // Founders keep Pro forever — no webhook can lower them.
  if (user.isFounder) {
    await ensureRevenueCatId(user.id, event.app_user_id);
    return;
  }

  const hasPro =
    (event.entitlement_ids?.includes(PRO_ENTITLEMENT) ?? false) ||
    // Some event shapes only carry an expiry; treat a future expiry as active.
    (event.expiration_at_ms != null && event.expiration_at_ms > Date.now());

  const expiresAt =
    event.expiration_at_ms != null ? new Date(event.expiration_at_ms) : null;

  await prisma.user.update({
    where: { id: user.id },
    data: hasPro
      ? { plan: "pro", planSource: "store", planExpiresAt: expiresAt, revenueCatId: event.app_user_id }
      : // Lapsed → back to free. Data is NEVER deleted; access just narrows
        // (enforced by the entitlement middleware). Keep revenueCatId for
        // future re-subscribes.
        { plan: "free", planSource: "none", planExpiresAt: null, revenueCatId: event.app_user_id },
  });
}

async function ensureRevenueCatId(userId: string, appUserId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId, revenueCatId: null },
    data: { revenueCatId: appUserId },
  });
}
