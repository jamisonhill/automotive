/*
 * Unit tests for the shared fuel math (src/lib/fuel-core.ts).
 * Run with `npm test`. Each test is a worked example with real numbers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { computeTrips, deriveFuelAmounts, fuelSummary, mpgSeries } from "../../src/lib/fuel-core.ts";

/** Build a fill-up. `day` is the day of December 2026. */
function fill(day, odometer, gallons, extra = {}) {
  return {
    filledAt: new Date(Date.UTC(2026, 11, day, 15, 0, 0)),
    odometer,
    gallons,
    totalCost: null,
    partialFill: false,
    missedFill: false,
    ...extra,
  };
}
const mpgs = (entries) => computeTrips(entries).map((trip) => trip.tripMpg);
const near = (actual, expected, digits = 3) =>
  assert.equal(Number(actual.toFixed(digits)), Number(expected.toFixed(digits)), `${actual} vs ${expected}`);

// ---------------------------------------------------------------------------
// Item 1 — fuel cost per mile
// ---------------------------------------------------------------------------
test("cost per mile: two full $50 fills 300 miles apart is $0.167, not $0.33", () => {
  const summary = fuelSummary([
    fill(1, 10_000, 10, { totalCost: 50 }),
    fill(8, 10_300, 10, { totalCost: 50 }),
  ]);
  // Only the second fill's fuel was burned over the measured 300 miles.
  assert.equal(summary.measuredMiles, 300);
  assert.equal(summary.measuredCost, 50);
  near(summary.costPerMile, 50 / 300); // 0.1667
  // "Total spent" is still every fill-up.
  assert.equal(summary.totalSpent, 100);
  assert.equal(summary.fillupCount, 2);
});

test("cost per mile: nothing is shown until there is a measured trip", () => {
  const summary = fuelSummary([fill(1, 10_000, 10, { totalCost: 50 })]);
  assert.equal(summary.costPerMile, null);
  assert.equal(summary.avgMpg, null);
  assert.equal(summary.totalSpent, 50);
});

test("cost per mile: a partial fill inside a trip counts, with its cost", () => {
  const summary = fuelSummary([
    fill(1, 10_000, 10, { totalCost: 40 }),
    fill(4, 10_150, 4, { totalCost: 16, partialFill: true }),
    fill(8, 10_300, 6, { totalCost: 24 }),
  ]);
  // 300 miles on 4 + 6 = 10 gallons costing 16 + 24 = $40.
  assert.equal(summary.measuredGallons, 10);
  assert.equal(summary.measuredCost, 40);
  near(summary.avgMpg, 30);
  near(summary.costPerMile, 40 / 300);
});

test("cost per mile: a trip with a missing price is left out of BOTH dollars and miles", () => {
  const summary = fuelSummary([
    fill(1, 10_000, 10, { totalCost: 40 }),
    fill(8, 10_300, 10, { totalCost: null }), // 300 mi, cost unknown
    fill(15, 10_600, 10, { totalCost: 45 }), // 300 mi, $45
  ]);
  assert.equal(summary.measuredMiles, 600); // MPG still uses both trips
  assert.equal(summary.pricedMiles, 300); // cost uses only the priced one
  near(summary.costPerMile, 45 / 300); // 0.15 — not 45 / 600
});

// ---------------------------------------------------------------------------
// Item 2 — one formula for average MPG
// ---------------------------------------------------------------------------
test("average MPG: 300 mi / 10 gal and 100 mi / 5 gal is 26.7, not 25.0", () => {
  const summary = fuelSummary([fill(1, 10_000, 12), fill(8, 10_300, 10), fill(15, 10_400, 5)]);
  assert.deepEqual(mpgs([fill(1, 10_000, 12), fill(8, 10_300, 10), fill(15, 10_400, 5)]), [null, 30, 20]);
  assert.equal(summary.measuredMiles, 400);
  assert.equal(summary.measuredGallons, 15);
  near(summary.avgMpg, 400 / 15, 1); // 26.7; the plain mean of 30 and 20 would be 25.0
});

test("lastMpg is the newest measured trip, even after a partial fill", () => {
  const summary = fuelSummary([
    fill(1, 10_000, 10),
    fill(8, 10_300, 10),
    fill(12, 10_450, 3, { partialFill: true }),
  ]);
  assert.equal(summary.lastMpg, 30);
});

// ---------------------------------------------------------------------------
// Item 3 — windows (trailing 12 months)
// ---------------------------------------------------------------------------
test("range: a trip counts where its closing fill lands; totals count fills in range", () => {
  const entries = [
    fill(1, 10_000, 10, { totalCost: 50 }),
    fill(8, 10_300, 10, { totalCost: 50 }),
    fill(15, 10_500, 10, { totalCost: 60 }),
  ];
  const from = new Date(Date.UTC(2026, 11, 10));
  const windowed = fuelSummary(entries, { from });
  // Only the Dec 15 fill is in the window; its trip (200 mi) is anchored on
  // the Dec 8 fill from BEFORE the window.
  assert.equal(windowed.fillupCount, 1);
  assert.equal(windowed.totalSpent, 60);
  assert.equal(windowed.measuredMiles, 200);
  near(windowed.avgMpg, 20);
  near(windowed.costPerMile, 0.3);
  // All time: 500 miles on 20 gallons, $110 of burned fuel, $160 spent.
  const allTime = fuelSummary(entries);
  near(allTime.avgMpg, 25);
  near(allTime.costPerMile, 110 / 500);
  assert.equal(allTime.totalSpent, 160);
});

test("mpgSeries keeps only the newest N points, oldest first", () => {
  const entries = Array.from({ length: 6 }, (_, i) => fill(i + 1, 10_000 + i * 300, 10));
  const series = mpgSeries(entries, 3);
  assert.equal(series.length, 3);
  assert.deepEqual(series.map((point) => point.at.getUTCDate()), [4, 5, 6]);
});

// ---------------------------------------------------------------------------
// Item 4a — a missed fill-up anywhere in the trip
// ---------------------------------------------------------------------------
test("missed fill on a PARTIAL fill breaks the trip (was 900 / 15 = 60 mpg)", () => {
  const entries = [
    fill(1, 1_000, 10),
    // (an unlogged fill-up happened here)
    fill(8, 1_600, 5, { partialFill: true, missedFill: true }),
    fill(15, 1_900, 10),
    fill(22, 2_200, 10),
  ];
  // The trip closing at 1,900 is unmeasurable. The NEXT trip is clean: 30 mpg.
  assert.deepEqual(mpgs(entries), [null, null, null, 30]);
});

test("missed fill on a FULL fill: no MPG there, but it anchors the next trip", () => {
  assert.deepEqual(mpgs([fill(1, 1_000, 10), fill(8, 1_700, 10, { missedFill: true }), fill(15, 2_000, 10)]), [
    null,
    null,
    30,
  ]);
});

// ---------------------------------------------------------------------------
// Item 4b — odometer out of order
// ---------------------------------------------------------------------------
test("old receipt entered late: C at 9,700 cannot anchor D (was 900 / 10 = 90 mpg)", () => {
  const entries = [
    fill(1, 10_000, 10), // A
    fill(8, 10_300, 10), // B → 30 mpg
    fill(9, 9_700, 8), // C: lower than B — an old receipt dated today
    fill(16, 10_600, 10), // D
    fill(23, 10_900, 10), // E
  ];
  const result = mpgs(entries);
  assert.equal(result[1], 30);
  assert.equal(result[2], null, "the out-of-order entry gets no MPG");
  // D: C's odometer is below the anchor (B), so we can't tell whether C's 8
  // gallons were burned before B (old receipt → 300 / 10 = 30) or during
  // B→D (typo → 300 / 18 = 16.7). No guess: null. Certainly not 90.
  assert.equal(result[3], null);
  // D is a good full fill, so E is measured normally.
  assert.equal(result[4], 30);
});

test("out-of-order entry ABOVE the anchor: its gallons belong to this trip, no gap", () => {
  const entries = [
    fill(1, 10_000, 10), // anchor
    fill(5, 10_200, 4, { partialFill: true }),
    fill(6, 10_100, 3, { partialFill: true }), // lower than the entry before it, above the anchor
    fill(8, 10_340, 10),
  ];
  // Either way it is read, the 3 gallons were bought between 10,000 and
  // 10,340: 340 miles / (4 + 3 + 10) gallons = 20 mpg.
  assert.deepEqual(mpgs(entries), [null, null, null, 20]);
});

test("replacement instrument cluster: readings restart low and MPG resumes", () => {
  const entries = [
    fill(1, 150_000, 10),
    fill(8, 150_300, 10), // 30 mpg
    fill(15, 20, 10), // new cluster — steps down
    fill(22, 320, 10), // carries on from 20 → 300 / 10 = 30 mpg
    fill(29, 620, 12), // 25 mpg
  ];
  assert.deepEqual(mpgs(entries), [null, 30, null, 30, 25]);
});

test("zero miles between two full fills gives no MPG (no divide-by-nothing)", () => {
  assert.deepEqual(mpgs([fill(1, 10_000, 10), fill(2, 10_000, 1)]), [null, null]);
});

// ---------------------------------------------------------------------------
// Item 7 — one rounding rule for the money fields
// ---------------------------------------------------------------------------
test("deriveFuelAmounts rounds: $40.00 / 13.3 gal is 3.008 per gallon, not 3.0075187…", () => {
  assert.deepEqual(deriveFuelAmounts({ gallons: 13.3, totalCost: 40 }), {
    gallons: 13.3,
    totalCost: 40,
    pricePerGallon: 3.008,
  });
  // 13.3 gal × $3.459 = 46.0047 → $46.00
  assert.equal(deriveFuelAmounts({ gallons: 13.3, pricePerGallon: 3.459 }).totalCost, 46);
  // All three given: nothing is changed.
  assert.deepEqual(deriveFuelAmounts({ gallons: 10, pricePerGallon: 3, totalCost: 31 }), {
    gallons: 10,
    pricePerGallon: 3,
    totalCost: 31,
  });
});
