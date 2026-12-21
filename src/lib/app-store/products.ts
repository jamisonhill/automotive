/**
 * What the iPhone app sells. The IDs must match App Store Connect (and the
 * app's local test file, Products.storekit) exactly.
 *
 * Prices live in App Store Connect, not here: $4.99 a month, $24.99 a year
 * (with a 14-day free trial), $59.99 once for lifetime.
 */
export const APP_BUNDLE_ID = "com.obedworks.domelight";

export type ProductKind = "subscription" | "lifetime";

export const STORE_PRODUCTS: Record<string, ProductKind> = {
  "com.obedworks.domelight.pro.monthly": "subscription",
  "com.obedworks.domelight.pro.annual": "subscription",
  "com.obedworks.domelight.pro.lifetime": "lifetime",
};
