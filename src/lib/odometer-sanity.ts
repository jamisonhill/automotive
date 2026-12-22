/*
 * Odometer sanity math — pure functions, no database, no "@/..." imports, so
 * scripts/tests/odometer-sanity.test.mjs can load this file directly.
 *
 * Two jobs:
 *   1. checkOdometerReading — before SAVING a reading, compare it with its
 *      neighbors by date and say whether it looks wrong (lower than an earlier
 *      reading, higher than a later one, or an impossible jump).
 *   2. trustedReadings / odometerAt — when READING history for analytics,
 *      ignore readings that break the "odometers only go up" rule, and
 *      estimate the odometer on a given date.
 *
 * (Unrelated to src/lib/odometer.ts, which estimates today's mileage.)
 */

/** One odometer reading as stored in the OdometerReading table. */
export interface Reading {
  miles: number;
  recordedAt: Date;
  /**
   * Where the reading came from: "fuel", "manual", "service", "tire_install",
   * ... Used only to know how precise the timestamp is (see DAY_PRECISION).
   */
  source?: string;
}

const MS_PER_DAY = 86_400_000;

/** The most a car could plausibly cover in a day (about 28 hours at 70 mph). */
export const MAX_MILES_PER_DAY = 2_000;
/** Always allow at least this much, even between readings minutes apart. */
export const MIN_JUMP_ALLOWANCE = 2_000;

/**
 * Sources whose timestamp is only good to the DAY. The web service and tire
 * forms ask for a date with no time, so "service at 85,480" and "fuel at 9 am,
 * 85,500" on the same day can land in either order. For these we don't call
 * two readings out of order unless they are at least a day apart.
 */
const DAY_PRECISION = new Set(["service", "tire_install", "tire_remove", "baseline"]);

export type OdometerSuspectReason = "lower_than_previous" | "higher_than_next" | "jump_too_large";

export interface OdometerSuspect {
  reason: OdometerSuspectReason;
  /** A sentence that can be shown to the person as is. */
  message: string;
  /** The reading just before the new one by date, if any. */
  previous: Reading | null;
  /** The reading just after the new one by date, if any. */
  next: Reading | null;
}

const withCommas = (miles: number) => miles.toLocaleString("en-US");

/** True when the two readings are too close in time to put in order. */
function sameDayBlur(a: Reading, b: Reading): boolean {
  const eitherIsDayOnly =
    (a.source !== undefined && DAY_PRECISION.has(a.source)) ||
    (b.source !== undefined && DAY_PRECISION.has(b.source));
  return eitherIsDayOnly && Math.abs(a.recordedAt.getTime() - b.recordedAt.getTime()) < MS_PER_DAY;
}

/**
 * Does `candidate` fit between the readings on either side of it?
 *
 * Returns null when it looks fine, or a description of the problem. The caller
 * decides what to do with it — the API and web forms refuse the save unless
 * the person explicitly confirms (a replaced instrument cluster really does
 * make the odometer go down, and people do correct old mistakes).
 *
 * Rules:
 *   - lower than the previous reading (by date)            → lower_than_previous
 *   - higher than the next reading (a back-dated entry)    → higher_than_next
 *   - more than 2,000 miles per day above the previous
 *     reading, with a floor of 2,000 miles                 → jump_too_large
 *
 * Examples:
 *   previous 85,540 on Dec 1, new 58,540 on Dec 8  → lower_than_previous
 *   previous 85,540 on Dec 1, new 95,540 on Dec 3  → jump_too_large
 *     (2 days allows 4,000 miles; this is 10,000)
 *   previous 85,540 on Dec 1, new 87,000 one hour later → fine (floor of 2,000)
 */
export function checkOdometerReading(
  candidate: Reading,
  previous: Reading | null,
  next: Reading | null,
): OdometerSuspect | null {
  if (previous && candidate.miles < previous.miles && !sameDayBlur(candidate, previous)) {
    return {
      reason: "lower_than_previous",
      message: `That's lower than your last reading (${withCommas(previous.miles)}).`,
      previous,
      next,
    };
  }
  if (next && candidate.miles > next.miles && !sameDayBlur(candidate, next)) {
    return {
      reason: "higher_than_next",
      message: `That's higher than a later reading (${withCommas(next.miles)}).`,
      previous,
      next,
    };
  }
  if (previous && candidate.miles > previous.miles) {
    const days = Math.max(0, (candidate.recordedAt.getTime() - previous.recordedAt.getTime()) / MS_PER_DAY);
    const allowance = Math.max(MIN_JUMP_ALLOWANCE, Math.ceil(days * MAX_MILES_PER_DAY));
    const jump = candidate.miles - previous.miles;
    if (jump > allowance) {
      return {
        reason: "jump_too_large",
        message: `That's ${withCommas(jump)} miles more than your last reading (${withCommas(previous.miles)}).`,
        previous,
        next,
      };
    }
  }
  return null;
}

// =============================================================================
// Reading history for analytics
// =============================================================================

/**
 * Put readings in date order and drop the ones that break "odometers only go
 * up", dropping as FEW as possible.
 *
 * Why not just take the highest reading as "current"? Because one typo
 * (950,000 instead of 95,000) would then be the car's mileage forever. And why
 * not simply skip any reading lower than the one before? Because that same
 * typo would make every later, correct reading look "too low" and throw them
 * all away. Keeping the longest run of readings that never goes down throws
 * out the one bad reading instead.
 *
 *   90,000 → 950,000 → 95,500 → 96,000   keeps 90,000, 95,500, 96,000
 *   90,000 → 9,500   → 95,500            keeps 90,000, 95,500
 *
 * When two different sets of the same size could be kept (90,000 → 9,500 →
 * 95,500: is the first reading wrong, or the second?) the set covering the
 * FEWEST miles wins, so analytics never claims more miles than it can back up.
 *
 * What could go wrong: after a replacement instrument cluster the readings
 * form two runs (…150,000 then 20, 320, …). Only the longer run is kept, so
 * analytics miles cover only that part of the car's history.
 */
export function trustedReadings<R extends Reading>(readings: readonly R[]): R[] {
  const sorted = [...readings].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  if (sorted.length <= 1) return sorted;

  // Classic "longest non-decreasing run" by dynamic programming. For each
  // reading we remember the best run that ENDS there: how long it is, which
  // reading it started from, and which reading came just before.
  // This compares every pair of readings — fine for the few thousand rows a
  // car collects in its lifetime (2,000 readings = 2 million comparisons).
  const length: number[] = [];
  const firstMiles: number[] = [];
  const cameFrom: number[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    length[i] = 1;
    firstMiles[i] = sorted[i].miles;
    cameFrom[i] = -1;
    for (let j = 0; j < i; j += 1) {
      if (sorted[j].miles > sorted[i].miles) continue; // would go down
      const longer = length[j] + 1 > length[i];
      // Same length: prefer the run that starts higher (covers fewer miles).
      const tieButTighter = length[j] + 1 === length[i] && firstMiles[j] > firstMiles[i];
      if (longer || tieButTighter) {
        length[i] = length[j] + 1;
        firstMiles[i] = firstMiles[j];
        cameFrom[i] = j;
      }
    }
  }

  // Pick the end of the longest run; on a tie, the one covering fewer miles.
  let best = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const span = sorted[i].miles - firstMiles[i];
    const bestSpan = sorted[best].miles - firstMiles[best];
    if (length[i] > length[best] || (length[i] === length[best] && span < bestSpan)) best = i;
  }

  // Walk the links backwards from there.
  const kept: R[] = [];
  for (let index = best; index !== -1; index = cameFrom[index]) kept.push(sorted[index]);
  return kept.reverse();
}

/**
 * Estimate the odometer at `when` by drawing a straight line between the
 * trusted reading before it and the one after it.
 *
 * Returns null when `when` is outside the logged history — with a reading on
 * only one side there is nothing to draw the line to, and guessing would
 * invent miles. Pass readings that already went through trustedReadings().
 *
 *   10,000 on Nov 1 and 11,000 on Mar 1 (120 days apart):
 *   Jan 1 is 61 days in → 10,000 + 1,000 × 61/120 ≈ 10,508
 */
export function odometerAt(trusted: readonly Reading[], when: Date): number | null {
  const target = when.getTime();
  let before: Reading | null = null;
  let after: Reading | null = null;
  for (const reading of trusted) {
    if (reading.recordedAt.getTime() <= target) before = reading;
    else {
      after = reading;
      break;
    }
  }
  if (!before) return null;
  if (before.recordedAt.getTime() === target) return before.miles;
  if (!after) return null;
  const span = after.recordedAt.getTime() - before.recordedAt.getTime();
  const fraction = (target - before.recordedAt.getTime()) / span;
  return before.miles + (after.miles - before.miles) * fraction;
}
