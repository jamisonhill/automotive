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
  miles: number | null;
  asOf: Date | null;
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

/**
 * Estimate the current odometer from reading history.
 *
 * Uses the first/last pair over the window rather than a regression: odometer
 * is monotonic, so two points are sufficient and immune to a single
 * fat-fingered entry in the middle (which a regression would smear). Rate is
 * clamped to [MIN, MAX] mi/day.
 *
 * @param readings unsorted list of {miles, recordedAt}
 * @param now      injectable clock
 */
export function estimateCurrentMiles(
  readings: { miles: number; recordedAt: Date }[],
  now: Date,
): OdometerEstimate {
  if (readings.length === 0) {
    return {
      miles: null,
      asOf: null,
      confidence: "stale",
      milesPerDay: null,
      daysSinceReading: null,
    };
  }

  // Sort ascending by time so [0] is oldest, [last] is newest.
  const sorted = [...readings].sort(
    (a, b) => a.recordedAt.getTime() - b.recordedAt.getTime(),
  );
  const newest = sorted[sorted.length - 1]!;
  const daysSinceReading = (now.getTime() - newest.recordedAt.getTime()) / MS_PER_DAY;

  // Fresh reading → trust it directly.
  if (daysSinceReading <= OBSERVED_WINDOW_DAYS) {
    return {
      miles: newest.miles,
      asOf: newest.recordedAt,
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
      confidence: "stale",
      milesPerDay: null,
      daysSinceReading,
    };
  }

  const projected = Math.round(newest.miles + rate * daysSinceReading);
  return {
    miles: projected,
    asOf: newest.recordedAt,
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
