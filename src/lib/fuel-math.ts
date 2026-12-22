/**
 * Any-two-of-three fill-up math now lives in fuel-core.ts with the rest of the
 * shared fuel math. This file only re-exports it so existing imports of
 * "@/lib/fuel-math" keep working.
 */
export { deriveFuelAmounts } from "./fuel-core";
