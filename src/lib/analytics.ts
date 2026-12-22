import type { ServiceEntry, TireSet, Vehicle } from "@prisma/client";

import { odometerAt, trustedReadings } from "./odometer-sanity";

/*
 * Per-vehicle analytics — lifetime totals, cost-per-mile breakdown,
 * total cost of ownership.
 *
 * This file is pure (no database, no "@/..." imports) so the unit tests in
 * scripts/tests/analytics.test.mjs can load it directly.
 *
 * MILES. Cost per mile is only honest when the dollars and the miles cover
 * the same stretch of the car's life. Costs only exist for the period the
 * person has been logging, so the miles must be LOGGED miles too:
 *
 *     logged miles = last trusted odometer reading - first trusted reading
 *
 * "Trusted" means in date order with out-of-order readings ignored (see
 * trustedReadings in odometer-sanity.ts), so one typo can't become the car's
 * mileage. We do NOT use the purchase mileage as the starting point any more:
 * a car bought at 50,000 and first logged at 90,000 has 40,000 miles with no
 * costs recorded, and dividing by them made everything look ten times cheaper
 * ($700 of fuel over 5,000 logged miles is $0.14/mi, not $700 / 45,000 =
 * $0.016/mi).
 *
 * FUEL cost per mile comes from fuelSummary() in fuel-core.ts — the same
 * number the fuel page and the phone show (cost of fuel burned over measured
 * full-to-full trips / those trips' miles). Service and tires are divided by
 * logged miles. The total is the sum of the three per-mile figures, so the
 * breakdown still adds up to the headline.
 *
 * Tire-set cost is simply summed (not amortized over miles-on-set).
 * Known overlap, left as is: a tire set saved with a cost AND a separate
 * "Tires (replacement)" service entry saved with a cost are two rows in two
 * tables, so the same purchase is counted in both Tires and Service.
 */

export interface AnalyticsTotals {
  /**
   * Miles between the first and last trusted odometer readings — the stretch
   * of driving the logged costs belong to. Null with fewer than two readings.
   */
  lifetimeMiles: number | null;
  /** The newest trusted odometer reading. Null when there are none. */
  currentMiles: number | null;
  /** Sum of FuelEntry.totalCost across all fuel entries. */
  fuelTotal: number;
  /** Sum of ServiceEntry total cost (totalCost, falling back to parts+labor). */
  serviceTotal: number;
  /** Sum of TireSet.cost across every tire set with a recorded cost. */
  tireTotal: number;
  /** fuelTotal + serviceTotal + tireTotal — the operating spend. */
  operatingTotal: number;

  /**
   * Fuel: from fuelSummary (measured trips only). Service and tires: cost ÷
   * logged miles. Total: the sum of the three. Total is null when a category
   * has spending but no per-mile figure yet, because a sum that silently
   * leaves a category out would understate the cost.
   */
  costPerMileFuel: number | null;
  costPerMileService: number | null;
  costPerMileTires: number | null;
  costPerMileTotal: number | null;

  /** Vehicle.purchasePrice (passthrough — null when not recorded). */
  purchasePrice: number | null;
  /** purchasePrice + operatingTotal. Null when purchasePrice is missing. */
  totalCostOfOwnership: number | null;
  /** Years between purchaseDate and now. Null when no purchaseDate. */
  yearsOwned: number | null;
  /** TCO ÷ yearsOwned. Null when either piece is missing. */
  costPerYear: number | null;
}

/**
 * Logged miles: last trusted reading minus first trusted reading.
 *
 * Example: bought at 50,000, first reading logged at 90,000, newest reading
 * 95,000 → 5,000 (not 45,000). A stray 950,000 typo in the middle is ignored.
 * Returns null when there are fewer than two usable readings.
 */
export function computeLifetimeMiles(
  odometerReadings: { miles: number; recordedAt: Date }[]
): number | null {
  const trusted = trustedReadings(odometerReadings);
  if (trusted.length < 2) return null;
  const driven = trusted[trusted.length - 1].miles - trusted[0].miles;
  return driven > 0 ? driven : null;
}

/**
 * Sum a service entry's cost. Prefers the explicit totalCost field;
 * falls back to (parts + labor) when only the breakdown is filled in.
 */
function serviceEntryCost(e: Pick<ServiceEntry, "totalCost" | "partsCost" | "laborCost">): number {
  if (e.totalCost != null) return e.totalCost;
  return (e.partsCost ?? 0) + (e.laborCost ?? 0);
}

export function summarizeAnalytics(input: {
  vehicle: Pick<Vehicle, "purchasePrice" | "purchaseDate">;
  odometerReadings: { miles: number; recordedAt: Date }[];
  /** From fuelSummary(allFuelEntries) — the shared fuel math. */
  fuel: { totalSpent: number; costPerMile: number | null };
  serviceEntries: Pick<ServiceEntry, "totalCost" | "partsCost" | "laborCost">[];
  tireSets: Pick<TireSet, "cost">[];
  now?: Date;
}): AnalyticsTotals {
  const now = input.now ?? new Date();

  const trusted = trustedReadings(input.odometerReadings);
  const lifetimeMiles = computeLifetimeMiles(input.odometerReadings);
  const currentMiles = trusted.length > 0 ? trusted[trusted.length - 1].miles : null;

  const fuelTotal = input.fuel.totalSpent;
  const serviceTotal = input.serviceEntries.reduce(
    (s, e) => s + serviceEntryCost(e),
    0
  );
  const tireTotal = input.tireSets.reduce((s, t) => s + (t.cost ?? 0), 0);
  const operatingTotal = fuelTotal + serviceTotal + tireTotal;

  // Service and tires: dollars over logged miles. Null without miles.
  const perLoggedMile = (dollars: number) =>
    lifetimeMiles != null && lifetimeMiles > 0 ? dollars / lifetimeMiles : null;
  const costPerMileFuel = input.fuel.costPerMile;
  const costPerMileService = perLoggedMile(serviceTotal);
  const costPerMileTires = perLoggedMile(tireTotal);

  // Total = sum of the parts. A category with no spending adds 0. A category
  // WITH spending but no per-mile figure (fuel before the first measured
  // trip, or anything before a second odometer reading) makes the total
  // unknown.
  const parts: Array<[number, number | null]> = [
    [fuelTotal, costPerMileFuel],
    [serviceTotal, costPerMileService],
    [tireTotal, costPerMileTires],
  ];
  const missingAPart = parts.some(([dollars, perMile]) => dollars > 0 && perMile == null);
  const costPerMileTotal =
    missingAPart || operatingTotal <= 0
      ? null
      : parts.reduce((sum, [, perMile]) => sum + (perMile ?? 0), 0);

  const purchasePrice = input.vehicle.purchasePrice ?? null;
  const totalCostOfOwnership =
    purchasePrice != null ? purchasePrice + operatingTotal : null;

  // Years owned: fractional, rounded to 1 decimal at the display layer.
  let yearsOwned: number | null = null;
  if (input.vehicle.purchaseDate) {
    const ms = now.getTime() - input.vehicle.purchaseDate.getTime();
    const years = ms / (1000 * 60 * 60 * 24 * 365.25);
    if (years > 0) yearsOwned = years;
  }
  const costPerYear =
    totalCostOfOwnership != null && yearsOwned != null && yearsOwned > 0
      ? totalCostOfOwnership / yearsOwned
      : null;

  return {
    lifetimeMiles,
    currentMiles,
    fuelTotal,
    serviceTotal,
    tireTotal,
    operatingTotal,
    costPerMileFuel,
    costPerMileService,
    costPerMileTires,
    costPerMileTotal,
    purchasePrice,
    totalCostOfOwnership,
    yearsOwned,
    costPerYear,
  };
}

// -----------------------------------------------------------------------------
// Year-over-year breakdown (Phase 7b)
// -----------------------------------------------------------------------------

export interface YearTotals {
  /** Calendar year, e.g., 2026. */
  year: number;
  fuelTotal: number;
  serviceTotal: number;
  tireTotal: number;
  /** fuelTotal + serviceTotal + tireTotal. */
  operatingTotal: number;
  /**
   * Miles driven in this year. For a year with readings on both sides of
   * BOTH of its ends (Jan 1 and the next Jan 1) this is the whole year, using
   * the odometer estimated at each boundary. Otherwise it is only the part of
   * the year that was logged (first to last reading inside the year), or null
   * when even that isn't known. See `coversFullYear`.
   */
  milesDriven: number | null;
  /** True when milesDriven is the whole calendar year. */
  coversFullYear: boolean;
  /**
   * operatingTotal ÷ milesDriven, ONLY for a fully covered year. Null for the
   * first and the current year of logging: their miles cover just part of
   * the year, and a year of costs over a month of miles is nonsense (two
   * readings a month and 900 miles apart with $2,400 of costs used to show
   * $2.67/mi).
   */
  costPerMile: number | null;
}

/**
 * Group every row by calendar year of its event date and emit one row
 * per year that has any activity. Years without activity are omitted
 * (we don't pad gaps — a missing year was likely a partial year of
 * ownership, not a year of zero spend).
 *
 * Tire-set cost is attributed to the year the set was installed; this
 * is a simplification (a $400 set on Dec 30 is allocated entirely to
 * that year even though it'll wear into the next). For monthly trend
 * accuracy we'd need miles-on-set math; for YoY this is good enough.
 *
 * Time zone note: "which year" is decided in the SERVER's time zone (there is
 * no per-user time zone stored). An entry made late on Dec 31 in a zone west
 * of the server can land in the next year's row.
 */
export function summarizeYearOverYear(input: {
  fuelEntries: { totalCost: number | null; filledAt: Date }[];
  serviceEntries: {
    totalCost: number | null;
    partsCost: number | null;
    laborCost: number | null;
    performedAt: Date;
  }[];
  tireSets: { cost: number | null; installedAt: Date }[];
  odometerReadings: { miles: number; recordedAt: Date }[];
}): YearTotals[] {
  // Year -> running totals. Map keys preserve insertion order, but we
  // sort at the end so ordering doesn't depend on which source wrote
  // first.
  const byYear = new Map<
    number,
    { fuel: number; service: number; tires: number }
  >();
  const ensure = (y: number) => {
    let row = byYear.get(y);
    if (!row) {
      row = { fuel: 0, service: 0, tires: 0 };
      byYear.set(y, row);
    }
    return row;
  };

  for (const e of input.fuelEntries) {
    ensure(e.filledAt.getFullYear()).fuel += e.totalCost ?? 0;
  }
  for (const e of input.serviceEntries) {
    const cost = e.totalCost ?? (e.partsCost ?? 0) + (e.laborCost ?? 0);
    ensure(e.performedAt.getFullYear()).service += cost;
  }
  for (const t of input.tireSets) {
    ensure(t.installedAt.getFullYear()).tires += t.cost ?? 0;
  }

  // Trusted readings in date order (typos and out-of-order rows dropped).
  const trusted = trustedReadings(input.odometerReadings);

  const result: YearTotals[] = [];
  for (const [year, totals] of byYear.entries()) {
    const operatingTotal = totals.fuel + totals.service + totals.tires;

    // Odometer at each end of the year, estimated on a straight line between
    // the readings either side. Null when there is no reading on one side.
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year + 1, 0, 1);
    const milesAtStart = odometerAt(trusted, yearStart);
    const milesAtEnd = odometerAt(trusted, yearEnd);
    const coversFullYear = milesAtStart != null && milesAtEnd != null;

    // For a partly logged year fall back to the readings inside the year.
    const inside = trusted.filter(
      (r) => r.recordedAt >= yearStart && r.recordedAt < yearEnd
    );
    const from = milesAtStart ?? inside[0]?.miles ?? null;
    const to = milesAtEnd ?? inside[inside.length - 1]?.miles ?? null;
    const span = from != null && to != null ? Math.round(to - from) : null;
    const milesDriven = span != null && span > 0 ? span : null;

    const costPerMile =
      coversFullYear && milesDriven != null ? operatingTotal / milesDriven : null;
    result.push({
      year,
      fuelTotal: totals.fuel,
      serviceTotal: totals.service,
      tireTotal: totals.tires,
      operatingTotal,
      milesDriven,
      coversFullYear,
      costPerMile,
    });
  }

  // Most recent year first — matches the "headline up top" reading order
  // used elsewhere in the app.
  result.sort((a, b) => b.year - a.year);
  return result;
}
