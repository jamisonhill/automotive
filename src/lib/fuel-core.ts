/*
 * Fuel-economy math — the ONE place MPG and fuel cost-per-mile are computed.
 *
 * This file is "pure": it takes plain rows in and returns numbers out. It does
 * not touch the database and imports nothing from the app (no "@/..." paths),
 * which is what lets scripts/tests/fuel-core.test.mjs load it directly with
 * Node's built-in test runner. Keep it that way.
 *
 * Who uses it:
 *   - src/lib/fuel.ts              stores each fill-up's tripMiles / tripMpg
 *   - GET /api/v1/insights         the phone's Insights tab
 *   - /vehicles/[id]/fuel          the web fuel page
 *   - /vehicles/[id]/analytics     the web analytics page
 *
 * -----------------------------------------------------------------------------
 * How a trip is measured ("full-to-full")
 * -----------------------------------------------------------------------------
 * You can only know how much fuel a stretch of driving used if the tank was
 * full at both ends. So a "measured trip" runs from one full fill-up (the
 * ANCHOR) to the next full fill-up (the CLOSING fill):
 *
 *     miles   = closing odometer - anchor odometer
 *     gallons = the closing fill's gallons + every partial fill in between
 *     cost    = the closing fill's cost    + every partial fill's cost in between
 *     MPG     = miles / gallons
 *
 * The anchor fill's own gallons and cost are NOT part of the trip: that fuel
 * replaced what was burned BEFORE the anchor. This is why the very first
 * fill-up never has an MPG, and why its cost is not counted in cost per mile.
 *
 * -----------------------------------------------------------------------------
 * When a trip can NOT be measured (MPG is null)
 * -----------------------------------------------------------------------------
 * Entries are walked in date order.
 *
 * 1. Missed fill-up. If ANY entry since the anchor — partial or full — is
 *    flagged "I missed a previous fill-up", some fuel was never logged, so the
 *    gallons are incomplete. The trip that closes next gets no MPG. The
 *    closing full fill still becomes the new anchor (the tank is full there),
 *    so the trip after it is clean again.
 *
 * 2. Odometer steps backwards. If an entry's odometer is LOWER than the entry
 *    before it by date, something is wrong with it: usually an old receipt
 *    typed in late with today's date, or a typo. That entry is "out of order":
 *    it gets no MPG and can never be an anchor. What happens to the NEXT trip
 *    depends on what the following entry shows:
 *
 *    a. The next entry is back at or above the last good reading. The
 *       out-of-order entry was a one-off. Then:
 *         - If its odometer is ABOVE the current anchor's, its fuel was bought
 *           during this trip no matter whether the date or the odometer is the
 *           wrong part, so its gallons are counted and the trip is measured
 *           from the last valid full fill as usual. No gap is implied.
 *         - If its odometer is AT OR BELOW the anchor's, we cannot tell. An
 *           old receipt means that fuel was burned before the anchor (leave it
 *           out); a typo means it was burned during this trip (count it). The
 *           two answers differ, so the trip gets no MPG rather than a guess.
 *           The closing full fill becomes the new anchor.
 *
 *    b. The next entry carries on upward from the out-of-order one, still
 *       below the old readings. Then the odometer itself was reset (a
 *       replacement instrument cluster) or the older readings were the wrong
 *       ones. We accept the new numbering: the out-of-order entry becomes the
 *       anchor if it was a full fill, and trips are measured from there.
 *       Without this rule a car with a replaced cluster would never show MPG
 *       again.
 *
 * 3. Zero or negative miles, or zero gallons: no MPG.
 *
 * What could go wrong: all of this trusts the DATE order. Two fill-ups saved
 * with the exact same timestamp are kept in the order they were given, so
 * callers should sort by filledAt and then createdAt.
 */

/** The fields of a fill-up that the math needs. Prisma's FuelEntry fits. */
export interface FuelRow {
  filledAt: Date;
  odometer: number;
  gallons: number;
  /** Dollars paid for this fill, or null when the price wasn't recorded. */
  totalCost: number | null;
  partialFill: boolean;
  missedFill: boolean;
}

/** What computeTrips works out for one fill-up. */
export interface TripResult {
  /** Miles since the anchor full fill; null when the trip can't be measured. */
  tripMiles: number | null;
  /** tripMiles / tripGallons; null when the trip can't be measured. */
  tripMpg: number | null;
  /** Gallons burned over the trip (this fill + partials inside it). */
  tripGallons: number | null;
  /**
   * Dollars for those same gallons. Null when the trip isn't measured, or when
   * any fill inside it has no recorded cost (a partial total would understate).
   */
  tripCost: number | null;
}

const NO_TRIP: TripResult = { tripMiles: null, tripMpg: null, tripGallons: null, tripCost: null };

/**
 * Work out the trip for every fill-up of ONE vehicle.
 *
 * Returns an array the same length and order as `entries` AFTER sorting by
 * date; use `sortFuelRows` first (or pass rows already sorted oldest-first) so
 * the indexes line up. See the header comment for the rules.
 */
export function computeTrips(sortedEntries: readonly FuelRow[]): TripResult[] {
  const results: TripResult[] = [];

  // The last full fill we trust — where the current trip started.
  let anchorOdometer: number | null = null;
  // Odometer of the last entry we trust (anchor or a partial after it).
  let lastGoodOdometer: number | null = null;
  // True when something since the anchor makes this trip unmeasurable.
  let tainted = false;
  // Fuel bought since the anchor (not counting the anchor fill itself).
  let gallonsSinceAnchor = 0;
  let costSinceAnchor = 0;
  let costKnown = true;
  // An entry whose odometer stepped backwards, waiting for the next entry to
  // tell us whether it was a one-off (rule 2a) or a new numbering (rule 2b).
  let suspect: FuelRow | null = null;

  const addFuel = (entry: FuelRow) => {
    gallonsSinceAnchor += entry.gallons;
    if (entry.totalCost == null) costKnown = false;
    else costSinceAnchor += entry.totalCost;
    if (entry.missedFill) tainted = true;
  };
  const startTripAt = (odometer: number | null) => {
    anchorOdometer = odometer;
    tainted = false;
    gallonsSinceAnchor = 0;
    costSinceAnchor = 0;
    costKnown = true;
  };

  for (const entry of sortedEntries) {
    // --- Settle a pending out-of-order entry now that we can see what follows.
    if (suspect !== null) {
      const pending: FuelRow = suspect;
      suspect = null;
      if (lastGoodOdometer !== null && entry.odometer >= lastGoodOdometer) {
        // Rule 2a: back to normal, the pending entry was a one-off.
        if (anchorOdometer !== null && pending.odometer > anchorOdometer) {
          addFuel(pending); // clearly bought during this trip
        } else {
          tainted = true; // can't tell which trip its fuel belongs to
        }
      } else if (entry.odometer >= pending.odometer) {
        // Rule 2b: the readings carry on from the pending entry — accept the
        // new numbering. A full fill there is a valid place to start a trip.
        startTripAt(pending.partialFill ? null : pending.odometer);
        lastGoodOdometer = pending.odometer;
      } else {
        // Stepped down AGAIN. Give up on this trip; the check just below
        // makes the current entry the new pending one.
        tainted = true;
      }
    }

    // --- Rule 2: does this entry step backwards?
    if (lastGoodOdometer !== null && entry.odometer < lastGoodOdometer) {
      suspect = entry;
      results.push(NO_TRIP);
      continue;
    }

    // --- A trusted entry. Its fuel belongs to the trip that is under way.
    addFuel(entry);
    lastGoodOdometer = entry.odometer;

    if (entry.partialFill) {
      // The tank wasn't filled, so nothing can be measured here. Its gallons
      // and cost wait in the running totals for the next full fill.
      results.push(NO_TRIP);
      continue;
    }

    // --- A full fill closes the trip (if there is a measurable one).
    const miles = anchorOdometer === null ? null : entry.odometer - anchorOdometer;
    if (miles !== null && miles > 0 && !tainted && gallonsSinceAnchor > 0) {
      results.push({
        tripMiles: miles,
        tripMpg: miles / gallonsSinceAnchor,
        tripGallons: gallonsSinceAnchor,
        tripCost: costKnown ? costSinceAnchor : null,
      });
    } else {
      results.push(NO_TRIP);
    }
    // Full tank here: this fill is where the next trip starts.
    startTripAt(entry.odometer);
  }

  return results;
}

/** Oldest first. A stable sort, so same-timestamp rows keep the given order. */
export function sortFuelRows<Row extends { filledAt: Date }>(entries: readonly Row[]): Row[] {
  return [...entries].sort((a, b) => a.filledAt.getTime() - b.filledAt.getTime());
}

// =============================================================================
// Summary — the numbers shown on the phone and the web
// =============================================================================

export interface FuelSummary {
  /** Miles covered by measured full-to-full trips. 0 when there are none. */
  measuredMiles: number;
  /** Gallons burned over those same trips. */
  measuredGallons: number;
  /**
   * Dollars for fuel burned over measured trips WHERE every fill had a cost.
   * Lines up with `pricedMiles`, not necessarily with `measuredMiles`.
   */
  measuredCost: number;
  /** Miles of the measured trips whose cost is fully known. */
  pricedMiles: number;
  /** measuredMiles / measuredGallons. Null until there is a measured trip. */
  avgMpg: number | null;
  /** measuredCost / pricedMiles. Null until a measured trip has a cost. */
  costPerMile: number | null;
  /** Dollars across ALL fill-ups in range, measured or not. */
  totalSpent: number;
  /** Gallons across ALL fill-ups in range. */
  totalGallons: number;
  /** Number of fill-ups in range (full, partial, everything). */
  fillupCount: number;
  /** MPG of the newest measured trip in range (skips partial fills). */
  lastMpg: number | null;
  /** Date of the newest fill-up in range, measured or not. */
  lastFilledAt: Date | null;
}

/** Optional date window. `from` is inclusive, `to` is exclusive. */
export interface DateRange {
  from?: Date;
  to?: Date;
}

/**
 * Summarize one vehicle's fill-ups.
 *
 * Pass ALL of the vehicle's fill-ups even when you only want a window (for
 * example the last 12 months): a trip that closes inside the window may be
 * anchored on a fill-up from before it. A trip is counted in the window when
 * its CLOSING fill is inside the window.
 *
 * Worked examples (these are the unit tests):
 *   - Two full $50 fills 300 miles apart, 10 gallons each:
 *       1 trip of 300 mi / 10 gal / $50 → 30.0 mpg, $0.167 per mile.
 *       (Not $100 / 300 = $0.33: the first $50 bought fuel burned earlier.)
 *       totalSpent is still $100 — that is "money spent on fuel", a different
 *       question from "what does a mile cost".
 *   - Trips of 300 mi / 10 gal and 100 mi / 5 gal:
 *       400 / 15 = 26.7 mpg. (Not the plain average of 30 and 20 = 25.0,
 *       which would let a short trip count as much as a long one.)
 */
export function fuelSummary(entries: readonly FuelRow[], range: DateRange = {}): FuelSummary {
  const sorted = sortFuelRows(entries);
  const trips = computeTrips(sorted);
  const inRange = (date: Date) =>
    (range.from === undefined || date >= range.from) && (range.to === undefined || date < range.to);

  const summary: FuelSummary = {
    measuredMiles: 0,
    measuredGallons: 0,
    measuredCost: 0,
    pricedMiles: 0,
    avgMpg: null,
    costPerMile: null,
    totalSpent: 0,
    totalGallons: 0,
    fillupCount: 0,
    lastMpg: null,
    lastFilledAt: null,
  };

  sorted.forEach((entry, index) => {
    if (!inRange(entry.filledAt)) return;
    const trip = trips[index];

    summary.fillupCount += 1;
    summary.totalSpent += entry.totalCost ?? 0;
    summary.totalGallons += entry.gallons;
    summary.lastFilledAt = entry.filledAt; // sorted oldest-first, so the last one wins

    if (trip.tripMiles !== null && trip.tripGallons !== null && trip.tripMpg !== null) {
      summary.measuredMiles += trip.tripMiles;
      summary.measuredGallons += trip.tripGallons;
      summary.lastMpg = trip.tripMpg;
      if (trip.tripCost !== null) {
        summary.measuredCost += trip.tripCost;
        summary.pricedMiles += trip.tripMiles;
      }
    }
  });

  if (summary.measuredGallons > 0) summary.avgMpg = summary.measuredMiles / summary.measuredGallons;
  if (summary.pricedMiles > 0) summary.costPerMile = summary.measuredCost / summary.pricedMiles;
  return summary;
}

/**
 * The MPG chart: one point per measured trip, oldest first, capped to the
 * newest `limit` points so a ten-year history doesn't flood a phone chart.
 */
export function mpgSeries(entries: readonly FuelRow[], limit = 40): { at: Date; mpg: number }[] {
  const sorted = sortFuelRows(entries);
  const trips = computeTrips(sorted);
  const points: { at: Date; mpg: number }[] = [];
  sorted.forEach((entry, index) => {
    const mpg = trips[index].tripMpg;
    if (mpg !== null) points.push({ at: entry.filledAt, mpg });
  });
  return points.slice(-limit);
}

// =============================================================================
// Any-two-of-three money math
// =============================================================================

/**
 * Given any two of {gallons, pricePerGallon, totalCost}, fill in the third.
 * Every write path (phone API and web forms) must go through this so the same
 * receipt rounds to the same numbers everywhere: dollars to cents, price and
 * gallons to thousandths.
 *
 * Mirrors @garage/shared's deriveFuelAmounts in the mobile repo — keep the two
 * in sync until the monorepo move.
 */
export function deriveFuelAmounts(input: {
  gallons?: number;
  pricePerGallon?: number;
  totalCost?: number;
}): { gallons?: number; pricePerGallon?: number; totalCost?: number } {
  const { gallons, pricePerGallon, totalCost } = input;
  const known = [gallons, pricePerGallon, totalCost].filter((v) => v != null && v > 0).length;
  if (known !== 2) return { ...input };

  if (gallons != null && pricePerGallon != null && totalCost == null) {
    return { ...input, totalCost: round2(gallons * pricePerGallon) };
  }
  if (gallons != null && totalCost != null && pricePerGallon == null) {
    return { ...input, pricePerGallon: round3(totalCost / gallons) };
  }
  if (pricePerGallon != null && totalCost != null && gallons == null) {
    return { ...input, gallons: round3(totalCost / pricePerGallon) };
  }
  return { ...input };
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
