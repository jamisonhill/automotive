import { z } from "zod";

/*
 * Work vehicles: the rules that need nothing but the values in front of them
 * (which fields are allowed, the trip and fuel-by-state arithmetic). Kept
 * apart from the database so they can be unit-tested on their own.
 *
 * Wording rule for everything built on this (research/10-commercial.md §4 in
 * garage-mobile): these are records and totals. Never call them "compliant"
 * with anything, never show a tax amount, never anything like a duty log.
 */

/** US states, DC and Canadian provinces: the places fuel tax is reported for. */
export const JURISDICTIONS = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA",
  "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR",
  "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
  "AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT",
] as const;

export const TRIP_PURPOSES = ["business", "personal", "commute", "other"] as const;
export type TripPurpose = (typeof TRIP_PURPOSES)[number];

export const FUEL_TYPES = ["gasoline", "diesel", "electric", "hybrid", "cng", "propane", "other"] as const;

/**
 * A vehicle that stops being a work vehicle while it still holds work records
 * (trips, DEF, documents) keeps its place for this many days. Without this,
 * one place could be passed from vehicle to vehicle to use the work features
 * on all of them.
 */
export const WORK_SLOT_HOLD_DAYS = 14;
/** The most trips one vehicle can hold. Far beyond real use; stops a script. */
export const MAX_TRIPS_PER_VEHICLE = 20_000;
/** The most trips one request lists. A year of several trips a day fits. */
export const MAX_TRIPS_LISTED = 2_000;

/** How many vehicles each plan may mark as used for work. */
export const WORK_VEHICLE_LIMITS = { free: 1, pro: 2 } as const;

/** A blank string or null means "clear it"; undefined means "leave it alone". */
const text = (max: number) =>
  z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? null : value), z.string().trim().max(max).nullable()).optional();
const wholeNumber = (max: number) => z.number().int().min(0).max(max).nullable().optional();

/** Upper case, and only a code from the list. Blank or null clears it. */
export const jurisdiction = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toUpperCase() || null : value),
  z.enum(JURISDICTIONS, { errorMap: () => ({ message: "Choose a state or province from the list." }) }).nullable(),
);

/**
 * The work part of a vehicle edit. Every field is optional: a request from an
 * older app build carries none of them, and then nothing here is touched.
 */
export const workVehicleFields = {
  isWorkVehicle: z.boolean().optional(),
  unitNumber: text(30),
  gvwrLbs: wholeNumber(200_000),
  payloadLbs: wholeNumber(200_000),
  axleCount: z.number().int().min(1).max(12).nullable().optional(),
  fuelType: z.enum(FUEL_TYPES).nullable().optional(),
  tireSize: text(30),
  dotNumber: text(20),
  plateState: jurisdiction.optional(),
};

const odometer = z.number().int().min(0).max(5_000_000);
/** A day something happened: not before 1990, and not in the future (with a
 *  day of slack for time zones). Keeps a slipped key from putting an entry
 *  at the top of everyone's history, or in a year no report can show. */
const date = z
  .string()
  .trim()
  .min(1, "A date is required.")
  .pipe(z.coerce.date({ errorMap: () => ({ message: "Invalid date." }) }))
  .refine((value) => value.getTime() >= Date.UTC(1990, 0, 1), "That date is too far in the past.")
  .refine((value) => value.getTime() <= Date.now() + 86_400_000, "That date is in the future.");
/** The longest single trip accepted. Catches a slipped digit in the odometer. */
export const MAX_TRIP_MILES = 10_000;

export const tripBodySchema = z
  .object({
    startedAt: date,
    startOdometer: odometer,
    endOdometer: odometer,
    origin: text(120),
    destination: text(120),
    purpose: z.enum(TRIP_PURPOSES),
    reason: text(200),
    notes: text(1000),
    isLoaded: z.boolean().nullable().optional(),
    cargoWeightLbs: wholeNumber(200_000),
    revenue: z.number().min(0).max(1_000_000).nullable().optional(),
    customer: text(120),
    clientId: z.string().min(1).max(200).nullable().optional(),
  })
  .strict()
  .superRefine((trip, context) => {
    if (trip.endOdometer < trip.startOdometer) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["endOdometer"], message: "The ending odometer is lower than the starting one." });
    } else if (trip.endOdometer - trip.startOdometer > MAX_TRIP_MILES) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["endOdometer"], message: `That's more than ${MAX_TRIP_MILES.toLocaleString("en-US")} miles in one trip. Check the odometer readings.` });
    }
  });
export type TripBody = z.infer<typeof tripBodySchema>;

export const defBodySchema = z
  .object({
    filledAt: date,
    gallons: z.number().positive().max(500),
    totalCost: z.number().min(0).max(10_000).nullable().optional(),
    state: jurisdiction.optional(),
    notes: text(1000),
  })
  .strict();

/** The year a report is for: ?year=2026, or this year when missing or junk. */
export function reportYear(url: URL, now: Date = new Date()): number {
  const year = Number(url.searchParams.get("year"));
  return Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : now.getUTCFullYear();
}

/** The first instant of a year and of the next, in UTC, for a date-range query. */
export function yearRange(year: number): { gte: Date; lt: Date } {
  return { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) };
}

export interface TripForSummary {
  startOdometer: number;
  endOdometer: number;
  purpose: string;
  isLoaded: boolean | null;
  revenue: number | null;
}

/**
 * A year of trips in figures: miles by purpose, and for trips that say whether
 * they were loaded, how the miles split and what a mile earned.
 *
 * Shares are whole percentages, and null when there is nothing to divide by
 * (never a made-up 0%).
 */
export function summarizeTrips(trips: TripForSummary[]) {
  const milesOf = (trip: TripForSummary) => trip.endOdometer - trip.startOdometer;
  const sum = (list: TripForSummary[]) => list.reduce((total, trip) => total + milesOf(trip), 0);
  const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : null);

  const totalMiles = sum(trips);
  const byPurpose = Object.fromEntries(TRIP_PURPOSES.map((purpose) => [purpose, sum(trips.filter((trip) => trip.purpose === purpose))])) as Record<TripPurpose, number>;

  const withLoad = trips.filter((trip) => trip.isLoaded !== null);
  const loadedMiles = sum(withLoad.filter((trip) => trip.isLoaded === true));
  const emptyMiles = sum(withLoad.filter((trip) => trip.isLoaded === false));
  const revenue = trips.reduce((total, trip) => total + (trip.revenue ?? 0), 0);
  const hasRevenue = trips.some((trip) => trip.revenue !== null);

  return {
    tripCount: trips.length,
    totalMiles,
    byPurpose,
    businessMiles: byPurpose.business,
    businessShare: share(byPurpose.business, totalMiles),
    // Null until at least one trip says loaded or empty.
    load:
      withLoad.length > 0
        ? {
            loadedMiles,
            emptyMiles,
            // "Deadhead": the share of those miles driven empty.
            emptyShare: share(emptyMiles, loadedMiles + emptyMiles),
            revenue: hasRevenue ? Math.round(revenue * 100) / 100 : null,
            // Per mile over loaded AND empty miles: empty miles cost money too.
            revenuePerMile: hasRevenue && loadedMiles + emptyMiles > 0 ? Math.round((revenue / (loadedMiles + emptyMiles)) * 100) / 100 : null,
          }
        : null,
  };
}

export interface PurchaseForFuelReport {
  at: Date;
  state: string | null;
  gallons: number;
  cost: number | null;
}

/**
 * Fuel and DEF bought, by calendar quarter and state. Totals only: these are
 * the figures someone copies onto their own return, not a tax calculation.
 * Purchases with no state are listed under "" so nothing is silently left out.
 */
export function fuelByState(fuel: PurchaseForFuelReport[], def: PurchaseForFuelReport[]) {
  type Row = { quarter: number; state: string; gallons: number; cost: number; defGallons: number; defCost: number };
  const rows = new Map<string, Row>();
  const add = (purchase: PurchaseForFuelReport, isDef: boolean) => {
    const quarter = Math.floor(purchase.at.getUTCMonth() / 3) + 1;
    const state = purchase.state ?? "";
    const key = `${quarter}|${state}`;
    const row = rows.get(key) ?? { quarter, state, gallons: 0, cost: 0, defGallons: 0, defCost: 0 };
    if (isDef) {
      row.defGallons += purchase.gallons;
      row.defCost += purchase.cost ?? 0;
    } else {
      row.gallons += purchase.gallons;
      row.cost += purchase.cost ?? 0;
    }
    rows.set(key, row);
  };
  fuel.forEach((purchase) => add(purchase, false));
  def.forEach((purchase) => add(purchase, true));

  const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
  return [...rows.values()]
    .map((row) => ({ ...row, gallons: round(row.gallons, 3), cost: round(row.cost, 2), defGallons: round(row.defGallons, 3), defCost: round(row.defCost, 2) }))
    // By quarter, then state, with "no state" last.
    .sort((a, b) => a.quarter - b.quarter || Number(a.state === "") - Number(b.state === "") || a.state.localeCompare(b.state));
}
