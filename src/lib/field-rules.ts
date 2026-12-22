import { z } from "zod";

/*
 * Field rules shared by the web forms (src/lib/validators.ts) and the phone
 * API (src/lib/api-validators.ts).
 *
 * Before this file the two had drifted: the web accepted 5,000 gallons and
 * odometers too big for the database's 32-bit integer column (a crash, not a
 * message), the API accepted octane 70-120 while the web accepted 50-120, and
 * a cost of $0 was fine on the web but rejected by the API. Now a limit is
 * written ONCE here and both sides build their schemas from it.
 *
 * How it is shared: web form values arrive as strings and must be converted
 * ("coerced"); JSON from the phone already has real numbers and must NOT be
 * (a string where a number belongs is a bug in the caller). So each rule is a
 * function that takes the base number type — `z.coerce.number()` on the web,
 * `z.number()` in the API — and adds the same limits to it.
 *
 * Pure: imports only zod, so scripts/tests can load it directly.
 */

export const LIMITS = {
  /** Largest odometer / mileage. Comfortably inside a 32-bit integer (2.1 billion). */
  maxOdometer: 5_000_000,
  /** Largest single fill-up. A semi truck's twin tanks hold about 300. */
  maxGallons: 500,
  maxPricePerGallon: 100,
  maxFuelCost: 10_000,
  /** Pump octane (AKI). 70 covers low-grade fuel abroad; 120 covers race fuel. */
  minOctane: 70,
  maxOctane: 120,
  /** Largest dollar amount on one service entry. */
  maxServiceCost: 1_000_000,
  /** Most oil one oil change can take, in quarts. A big diesel pickup holds about 15. */
  maxOilQuarts: 50,
  /** How far in the future a date may be: one day, to allow for time zones and clock drift. */
  maxFutureMs: 24 * 60 * 60 * 1000,
} as const;

// -----------------------------------------------------------------------------
// Numbers
// -----------------------------------------------------------------------------

/** Whole miles, 0 to 5,000,000. */
export const odometerRule = (base: z.ZodNumber) => base.int().min(0).max(LIMITS.maxOdometer);

/** Gallons in one fill-up: more than 0, at most 500. */
export const gallonsRule = (base: z.ZodNumber) => base.positive().max(LIMITS.maxGallons);

/** $ per gallon: more than 0 (leave it blank if unknown), at most $100. */
export const pricePerGallonRule = (base: z.ZodNumber) => base.positive().max(LIMITS.maxPricePerGallon);

/**
 * Total paid for a fill-up: more than 0, at most $10,000. Zero is refused on
 * purpose: "$0" almost always means "I didn't type it", and a real zero would
 * make the fuel look free in cost per mile. Unknown cost = leave it blank.
 */
export const fuelCostRule = (base: z.ZodNumber) => base.positive().max(LIMITS.maxFuelCost);

/** Octane rating: whole number, 70 to 120. */
export const octaneRule = (base: z.ZodNumber) => base.int().min(LIMITS.minOctane).max(LIMITS.maxOctane);

/** A service cost: $0 is allowed (warranty work, free inspection), at most $1,000,000. */
export const serviceCostRule = (base: z.ZodNumber) => base.min(0).max(LIMITS.maxServiceCost);

/** Quarts of oil added at an oil change: more than 0 (leave it blank if unknown), at most 50. */
export const oilQuartsRule = (base: z.ZodNumber) => base.positive().max(LIMITS.maxOilQuarts);

/**
 * The oil types the web form offers. The phone API accepts exactly these too,
 * so an entry saved from the phone always shows correctly in the web form's
 * drop-down.
 */
export const OIL_TYPES = ["conventional", "synthetic", "high-mileage", "blend"] as const;
export type OilType = (typeof OIL_TYPES)[number];

// -----------------------------------------------------------------------------
// Dates
// -----------------------------------------------------------------------------

export const FUTURE_DATE_MESSAGE = "That date is in the future.";
export const ZONE_REQUIRED_MESSAGE =
  "Dates with a time must include a time zone, like 2026-03-01T15:04:05Z.";

/** "2026-03-01" — a calendar day with no time. JavaScript reads it as midnight UTC. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** Ends in "Z" or an offset like "+02:00" / "-0500". */
const HAS_ZONE = /T.*(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * True when the string pins down one exact instant on its own. A date-time
 * with no zone ("2026-03-01T15:04") does not: the server would have to guess
 * the zone, and it would guess its own.
 */
export function isUnambiguousDateString(value: string): boolean {
  return DATE_ONLY.test(value) || HAS_ZONE.test(value);
}

/** At most one day ahead of `now`. */
export function isNotFarFuture(date: Date, now: Date = new Date()): boolean {
  return date.getTime() <= now.getTime() + LIMITS.maxFutureMs;
}

/**
 * The date of something that already happened (a fill-up, a service, an
 * odometer reading), sent as an ISO 8601 string.
 *
 *   - Must be a string. Plain z.coerce.date() would turn `null` into
 *     1970-01-01 and `true` into 1 ms past it — never what the caller meant.
 *   - Must carry a time zone if it carries a time (see above).
 *   - Must not be more than a day in the future: a typo like 2062 would
 *     otherwise become the "latest" entry forever and break current mileage
 *     and the MPG chain.
 */
export const eventDate = z
  .string({ required_error: "A date is required.", invalid_type_error: "Dates must be ISO 8601 strings." })
  .trim()
  .min(1, "A date is required.")
  // One transform does all three checks in order and stops at the first
  // failure. (Chained .refine() calls would each still run after an earlier
  // one failed, and the later ones would be handed a value that isn't a date.)
  .transform((value, ctx) => {
    const fail = (message: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      return z.NEVER;
    };
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return fail("Invalid date.");
    if (!isUnambiguousDateString(value)) return fail(ZONE_REQUIRED_MESSAGE);
    if (!isNotFarFuture(date)) return fail(FUTURE_DATE_MESSAGE);
    return date;
  });
