/* Unit tests for work vehicles: field rules and the trip and fuel arithmetic (src/lib/work-rules.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { defBodySchema, fuelByState, jurisdiction, reportYear, summarizeTrips, tripBodySchema, workVehicleFields, yearRange } from "../../src/lib/work-rules.ts";

const trip = (start, end, purpose = "business", isLoaded = null, revenue = null) => ({ startOdometer: start, endOdometer: end, purpose, isLoaded, revenue });
const body = (extra = {}) => ({ startedAt: "2026-06-01T12:00:00.000Z", startOdometer: 1000, endOdometer: 1100, purpose: "business", ...extra });

test("a year of trips: miles by purpose and the business share", () => {
  const summary = summarizeTrips([trip(0, 300), trip(300, 400, "personal"), trip(400, 500, "commute")]);
  assert.equal(summary.totalMiles, 500);
  assert.equal(summary.businessMiles, 300);
  assert.equal(summary.businessShare, 60);
  assert.deepEqual(summary.byPurpose, { business: 300, personal: 100, commute: 100, other: 0 });
  assert.equal(summary.load, null, "no load figures until a trip records one");
});

test("no trips gives no made-up percentages", () => {
  const summary = summarizeTrips([]);
  assert.equal(summary.totalMiles, 0);
  assert.equal(summary.businessShare, null);
});

test("loads: empty share and revenue per mile count empty miles too", () => {
  const summary = summarizeTrips([trip(0, 400, "business", true, 1200), trip(400, 500, "business", false), trip(500, 900, "business")]);
  assert.deepEqual(summary.load, { loadedMiles: 400, emptyMiles: 100, emptyShare: 20, revenue: 1200, revenuePerMile: 2.4 });
  // Loaded or empty recorded, but no revenue anywhere: no revenue figures.
  assert.equal(summarizeTrips([trip(0, 10, "business", true)]).load.revenuePerMile, null);
});

test("trip bodies: odometer order, huge trips, future dates, unknown fields", () => {
  const ok = (extra) => tripBodySchema.safeParse(body(extra)).success;
  assert.equal(ok(), true);
  assert.equal(ok({ endOdometer: 999 }), false);
  assert.equal(ok({ endOdometer: 1000 }), true, "a zero-mile trip is allowed");
  assert.equal(ok({ endOdometer: 20_000 }), false);
  assert.equal(ok({ startedAt: new Date(Date.now() + 5 * 86_400_000).toISOString() }), false);
  assert.equal(ok({ purpose: "smuggling" }), false);
  assert.equal(ok({ vehicleId: "someone-elses" }), false, "unknown fields are refused");
  assert.equal(ok({ revenue: -5 }), false);
  assert.equal(tripBodySchema.parse(body({ destination: "  ", reason: " Delivery " })).destination, null);
  assert.equal(tripBodySchema.parse(body({ reason: " Delivery " })).reason, "Delivery");
});

test("states and provinces: upper-cased, only from the list, blank clears", () => {
  assert.equal(jurisdiction.parse(" tn "), "TN");
  assert.equal(jurisdiction.parse("on"), "ON");
  assert.equal(jurisdiction.parse(""), null);
  assert.equal(jurisdiction.safeParse("ZZ").success, false);
  assert.equal(defBodySchema.safeParse({ filledAt: "2026-06-01", gallons: 2.5, state: "ky" }).success, true);
  assert.equal(defBodySchema.safeParse({ filledAt: "2026-06-01", gallons: 0 }).success, false);
});

test("work fields: all optional, absent means untouched", () => {
  const schema = z.object(workVehicleFields);
  assert.deepEqual(schema.parse({}), {});
  assert.deepEqual(schema.parse({ unitNumber: " 12 ", dotNumber: "" }), { unitNumber: "12", dotNumber: null });
  assert.equal(schema.safeParse({ axleCount: 0 }).success, false);
  assert.equal(schema.safeParse({ fuelType: "coal" }).success, false);
});

test("fuel by state: quarters, DEF apart, purchases with no state listed last", () => {
  const at = (month) => new Date(Date.UTC(2026, month - 1, 15));
  const rows = fuelByState(
    [{ at: at(1), state: "TN", gallons: 100, cost: 350 }, { at: at(2), state: "TN", gallons: 50.5, cost: null }, { at: at(2), state: "KY", gallons: 80, cost: 300 }, { at: at(3), state: null, gallons: 10, cost: 40 }, { at: at(7), state: "TN", gallons: 20, cost: 70 }],
    [{ at: at(1), state: "TN", gallons: 2.5, cost: 12 }],
  );
  assert.deepEqual(rows.map((row) => `${row.quarter}${row.state || "-"}`), ["1KY", "1TN", "1-", "3TN"]);
  assert.deepEqual(rows[1], { quarter: 1, state: "TN", gallons: 150.5, cost: 350, defGallons: 2.5, defCost: 12 });
});

test("report year: the query's year, or this year on junk; ranges are whole UTC years", () => {
  const now = new Date("2026-12-30T00:00:00Z");
  assert.equal(reportYear(new URL("http://x/?year=2025"), now), 2025);
  assert.equal(reportYear(new URL("http://x/?year=banana"), now), 2026);
  assert.equal(reportYear(new URL("http://x/"), now), 2026);
  assert.equal(yearRange(2026).gte.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(yearRange(2026).lt.toISOString(), "2027-01-01T00:00:00.000Z");
});
