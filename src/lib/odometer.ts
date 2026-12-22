/**
 * Odometer estimation with explicit confidence.
 *
 * The reminder engine needs `currentMiles`. It comes from the newest
 * OdometerReading, which is only written when the user logs a fuel-up, service,
 * baseline, or manual reading. Someone who pays cash for gas and doesn't log it
 * has a stale odometer — and every mileage-based reminder silently goes quiet.
 * That is the worst failure mode for this product: it looks like it's working
 * and it isn't.
 *
 * This layer makes the staleness explicit so the sweep can decide NOT to fire
 * mileage alerts on a stale odometer, and the app can prompt for a fresh
 * reading instead. Pure and clock-injectable for tests.
 */

export type OdometerConfidence = "observed" | "projected" | "stale";

export interface OdometerEstimate {
  /**
   * Best guess at the odometer right now. Equal to the last reading when
   * 'observed' or 'stale'; pushed forward at the usual pace when 'projected'.
   */
  miles: number | null;
  /** Date of the last valid reading (see currentOdometerReading). */
  asOf: Date | null;
  /** The last valid reading itself, never projected. Null with no readings. */
  lastReadingMiles: number | null;
  /**
   * 'observed'  — a reading within OBSERVED_WINDOW_DAYS; use as-is.
   * 'projected' — extrapolated from recent driving rate; usable for alerts.
   * 'stale'     — too old / too little data to trust. Do NOT fire mileage
   *               alerts; prompt for a fresh reading.
   */
  confidence: OdometerConfidence;
  milesPerDay: number | null;
  daysSinceReading: number | null;
}

/** A reading within this many days is trusted as the current odometer. */
export const OBSERVED_WINDOW_DAYS = 14;
/** Beyond this, even a projection is untrustworthy → stale. */
export const PROJECTION_MAX_DAYS = 120;
/** Clamp the fitted driving rate so one bad row can't project wildly. */
export const MIN_MILES_PER_DAY = 1;
export const MAX_MILES_PER_DAY = 200;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** One odometer reading, as stored: the mileage and when it was recorded. */
export interface OdometerPoint {
  miles: number;
  recordedAt: Date;
}

/**
 * Drop readings that cannot be right because they break the one rule an
 * odometer always obeys: it never goes down.
 *
 * How: put the readings in date order, then keep the LONGEST run of readings
 * whose mileage never decreases (ties are broken toward the run that ends on
 * the most recent date). Everything outside that run is treated as a typo.
 *
 * Examples (in date order):
 *   50,000  51,000  152,000  52,000  53,000  -> 152,000 is dropped (typo high)
 *   50,000  51,000    5,200  53,000          -> 5,200 is dropped (typo low)
 *   50,000  51,000   52,000   5,300          -> 5,300 is dropped (newest is a typo)
 *   50,000  51,000   50,500                  -> 51,000 is dropped: with nothing
 *       else to go on, two readings disagree and the newer one is believed.
 *
 * What could go wrong: a typo that is HIGHER than everything before it and is
 * also the newest reading (50,000 51,000 152,000) cannot be told apart from a
 * real reading until a later, lower one arrives. Until then it is believed.
 *
 * Returns the kept readings, oldest first. Pure: no database, no clock.
 */
export function validOdometerReadings(readings: OdometerPoint[]): OdometerPoint[] {
  if (readings.length === 0) return [];

  // Oldest first. Two readings at the same instant go lower-mileage first so
  // they can both be kept.
  const sorted = [...readings].sort(
    (a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.miles - b.miles,
  );

  // Classic "longest non-decreasing subsequence", the simple O(n^2) version.
  // Callers pass at most a few hundred readings, so this is cheap.
  //   runLength[i] = how many readings are in the best run ending at i
  //   previous[i]  = the reading before i in that run (-1 = i starts the run)
  const runLength: number[] = new Array(sorted.length).fill(1);
  const previous: number[] = new Array(sorted.length).fill(-1);
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (sorted[j]!.miles > sorted[i]!.miles) continue; // would go backwards
      const candidateLength = runLength[j]! + 1;
      const best = previous[i]!;
      // Take j when it makes a longer run. When it only ties, take it if its
      // mileage is at least as close to reading i as the current choice —
      // so in "50,000  5,200  53,000" the run kept is 50,000 -> 53,000, and
      // the far-off 5,200 is the one dropped.
      const longer = candidateLength > runLength[i]!;
      const tiesButCloser =
        candidateLength === runLength[i]! && best !== -1 && sorted[j]!.miles >= sorted[best]!.miles;
      if (longer || tiesButCloser) {
        runLength[i] = candidateLength;
        previous[i] = j;
      }
    }
  }

  // The best run is the longest one; `>=` prefers the one that ends latest.
  let end = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    if (runLength[i]! >= runLength[end]!) end = i;
  }

  // Walk the run backwards, then flip it so the result is oldest first.
  const kept: OdometerPoint[] = [];
  for (let i = end; i !== -1; i = previous[i]!) kept.push(sorted[i]!);
  return kept.reverse();
}

/**
 * THE definition of "current mileage" as a recorded fact: the most recent
 * reading (by date) that survives validOdometerReadings(). Null when the
 * vehicle has no readings at all.
 *
 * Use this anywhere the app shows or reasons about the last known odometer,
 * so a single mistyped reading does not win just because it is the largest
 * number or the newest row. (For "where is the odometer probably TODAY", use
 * estimateCurrentMiles below, which starts from this reading.)
 */
export function currentOdometerReading(readings: OdometerPoint[]): OdometerPoint | null {
  const valid = validOdometerReadings(readings);
  return valid.length > 0 ? valid[valid.length - 1]! : null;
}

/**
 * Estimate the current odometer from reading history.
 *
 * Uses the first/last pair over the window rather than a regression: odometer
 * is monotonic, so two points are sufficient and immune to a single
 * fat-fingered entry in the middle (which a regression would smear). Rate is
 * clamped to [MIN, MAX] mi/day.
 *
 * Readings that break odometer order (typos) are ignored first — see
 * validOdometerReadings — so one bad row can neither become "the newest
 * reading" nor bend the driving rate.
 *
 * @param readings unsorted list of {miles, recordedAt}
 * @param now      injectable clock
 */
export function estimateCurrentMiles(
  readings: OdometerPoint[],
  now: Date,
): OdometerEstimate {
  // Already sorted oldest -> newest, with out-of-order readings removed.
  const sorted = validOdometerReadings(readings);
  if (sorted.length === 0) {
    return {
      miles: null,
      asOf: null,
      lastReadingMiles: null,
      confidence: "stale",
      milesPerDay: null,
      daysSinceReading: null,
    };
  }

  const newest = sorted[sorted.length - 1]!;
  const daysSinceReading = (now.getTime() - newest.recordedAt.getTime()) / MS_PER_DAY;

  // Fresh reading → trust it directly.
  if (daysSinceReading <= OBSERVED_WINDOW_DAYS) {
    return {
      miles: newest.miles,
      asOf: newest.recordedAt,
      lastReadingMiles: newest.miles,
      confidence: "observed",
      milesPerDay: fitRate(sorted),
      daysSinceReading,
    };
  }

  // Too old to project at all → stale, no mileage alerts.
  if (daysSinceReading > PROJECTION_MAX_DAYS) {
    return {
      miles: newest.miles,
      asOf: newest.recordedAt,
      lastReadingMiles: newest.miles,
      confidence: "stale",
      milesPerDay: fitRate(sorted),
      daysSinceReading,
    };
  }

  // Project from the fitted rate, if we can fit one.
  const rate = fitRate(sorted);
  if (rate == null) {
    return {
      miles: newest.miles,
      asOf: newest.recordedAt,
      lastReadingMiles: newest.miles,
      confidence: "stale",
      milesPerDay: null,
      daysSinceReading,
    };
  }

  const projected = Math.round(newest.miles + rate * daysSinceReading);
  return {
    miles: projected,
    asOf: newest.recordedAt,
    lastReadingMiles: newest.miles,
    confidence: "projected",
    milesPerDay: rate,
    daysSinceReading,
  };
}

/**
 * Fit a driving rate (mi/day) from the first/last pair. Returns null if there's
 * only one reading or no elapsed time. Clamped to the sane range.
 */
function fitRate(sortedAsc: { miles: number; recordedAt: Date }[]): number | null {
  if (sortedAsc.length < 2) return null;
  const first = sortedAsc[0]!;
  const last = sortedAsc[sortedAsc.length - 1]!;
  const days = (last.recordedAt.getTime() - first.recordedAt.getTime()) / MS_PER_DAY;
  if (days <= 0) return null;
  const rate = (last.miles - first.miles) / days;
  if (rate <= 0) return null; // odometer can't go backwards; bad data
  return Math.min(MAX_MILES_PER_DAY, Math.max(MIN_MILES_PER_DAY, rate));
}

/** The odometer fields every API vehicle payload carries. */
export interface OdometerJson {
  /** The last valid odometer READING (a recorded fact, never projected). */
  currentMiles: number | null;
  /** When that reading was taken (ISO-8601), or null with no readings. */
  odometerReadAt: string | null;
  /**
   * The mileage reminder math uses for "today". Same as currentMiles when the
   * reading is recent or too old to project; higher when projected.
   */
  estimatedMiles: number | null;
  /** True when estimatedMiles was projected forward from an older reading. */
  mileageIsEstimate: boolean;
  /**
   * 'observed' = read in the last 14 days; 'projected' = older, projected at
   * the usual pace; 'stale' = too old (or no readings) — ask for a new one.
   */
  odometerConfidence: OdometerConfidence;
}

/**
 * Shape an estimate for the API. One function so the garage list and the
 * vehicle detail screen can never report different mileage for one car.
 */
export function odometerJson(estimate: OdometerEstimate): OdometerJson {
  return {
    currentMiles: estimate.lastReadingMiles,
    odometerReadAt: estimate.asOf?.toISOString() ?? null,
    estimatedMiles: estimate.miles,
    mileageIsEstimate: estimate.confidence === "projected",
    odometerConfidence: estimate.confidence,
  };
}
