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
  // Fleet: everything in Pro, plus more work vehicles (see FLEET_SIZES).
  // Proposed at $9.99 / $99.99 and $19.99 / $199.99.
  "com.obedworks.domelight.fleet5.monthly": "subscription",
  "com.obedworks.domelight.fleet5.annual": "subscription",
  "com.obedworks.domelight.fleet10.monthly": "subscription",
  "com.obedworks.domelight.fleet10.annual": "subscription",
};

/** How many work vehicles each Fleet product allows. Products not here allow
 *  what Pro does (src/lib/work-rules.ts WORK_VEHICLE_LIMITS). */
export const FLEET_SIZES: Record<string, number> = {
  "com.obedworks.domelight.fleet5.monthly": 5,
  "com.obedworks.domelight.fleet5.annual": 5,
  "com.obedworks.domelight.fleet10.monthly": 10,
  "com.obedworks.domelight.fleet10.annual": 10,
};
