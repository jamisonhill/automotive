/*
 * Unit tests for the web analytics math (src/lib/analytics.ts).
 * TZ is pinned so "which calendar year" doesn't depend on the machine.
 */
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import { test } from "node:test";

const { computeLifetimeMiles, summarizeAnalytics, summarizeYearOverYear } = await import("../../src/lib/analytics.ts");
const { fuelSummary } = await import("../../src/lib/fuel-core.ts");

const at = (iso) => new Date(iso);
const near = (actual, expected, digits = 3) => assert.equal(Number(actual.toFixed(digits)), Number(expected.toFixed(digits)));

test("lifetime cost per mile uses LOGGED miles: $700 over 5,000 mi is $0.14, not $0.016", () => {
  // Bought at 50,000. Logging started at 90,000; now at 95,000.
  const odometerReadings = [
    { miles: 90_000, recordedAt: at("2026-01-10T12:00:00Z") },
    { miles: 92_500, recordedAt: at("2026-06-10T12:00:00Z") },
    { miles: 95_000, recordedAt: at("2026-12-10T12:00:00Z") },
  ];
  assert.equal(computeLifetimeMiles(odometerReadings), 5_000);

  const totals = summarizeAnalytics({
    vehicle: { purchasePrice: null, purchaseDate: null },
    odometerReadings,
    fuel: { totalSpent: 0, costPerMile: null },
    serviceEntries: [{ totalCost: 700, partsCost: null, laborCost: null }],
    tireSets: [],
  });
  assert.equal(totals.lifetimeMiles, 5_000);
  near(totals.costPerMileService, 0.14); // 700 / 5,000 — the old code divided by 45,000
  near(totals.costPerMileTotal, 0.14);
  assert.equal(totals.currentMiles, 95_000);
});

test("one odometer typo doesn't corrupt current mileage or logged miles", () => {
  const odometerReadings = [
    { miles: 90_000, recordedAt: at("2026-01-10T12:00:00Z") },
    { miles: 925_000, recordedAt: at("2026-06-10T12:00:00Z") }, // typo
    { miles: 95_000, recordedAt: at("2026-12-10T12:00:00Z") },
  ];
  const totals = summarizeAnalytics({
    vehicle: { purchasePrice: null, purchaseDate: null },
    odometerReadings,
    fuel: { totalSpent: 0, costPerMile: null },
    serviceEntries: [],
    tireSets: [],
  });
  assert.equal(totals.currentMiles, 95_000); // was 925,000
  assert.equal(totals.lifetimeMiles, 5_000); // was 835,000
});

test("fuel line is the shared fuelSummary number and the total is the sum of the parts", () => {
  const fuel = fuelSummary([
    { filledAt: at("2026-12-01T15:00:00Z"), odometer: 90_000, gallons: 10, totalCost: 50, partialFill: false, missedFill: false },
    { filledAt: at("2026-12-08T15:00:00Z"), odometer: 90_300, gallons: 10, totalCost: 50, partialFill: false, missedFill: false },
  ]);
  const totals = summarizeAnalytics({
    vehicle: { purchasePrice: null, purchaseDate: null },
    odometerReadings: [
      { miles: 90_000, recordedAt: at("2026-12-01T15:00:00Z") },
      { miles: 90_300, recordedAt: at("2026-12-08T15:00:00Z") },
    ],
    fuel,
    serviceEntries: [{ totalCost: 30, partsCost: null, laborCost: null }],
    tireSets: [],
  });
  near(totals.costPerMileFuel, 50 / 300); // same $0.167 the fuel page shows
  near(totals.costPerMileService, 30 / 300);
  near(totals.costPerMileTotal, 50 / 300 + 30 / 300);
  assert.equal(totals.fuelTotal, 100); // dollars spent is still every fill
});

test("total cost per mile is withheld while fuel has spending but no measured trip", () => {
  const totals = summarizeAnalytics({
    vehicle: { purchasePrice: null, purchaseDate: null },
    odometerReadings: [
      { miles: 90_000, recordedAt: at("2026-12-01T15:00:00Z") },
      { miles: 90_300, recordedAt: at("2026-12-08T15:00:00Z") },
    ],
    fuel: { totalSpent: 50, costPerMile: null },
    serviceEntries: [{ totalCost: 30, partsCost: null, laborCost: null }],
    tireSets: [],
  });
  assert.equal(totals.costPerMileTotal, null);
});

test("year over year: no $/mi from two readings a month apart (was $2,400 / 900 = $2.67/mi)", () => {
  const rows = summarizeYearOverYear({
    fuelEntries: [],
    serviceEntries: [{ totalCost: 2_400, partsCost: null, laborCost: null, performedAt: at("2026-03-15T12:00:00Z") }],
    tireSets: [],
    odometerReadings: [
      { miles: 40_000, recordedAt: at("2026-11-01T12:00:00Z") },
      { miles: 40_900, recordedAt: at("2026-12-01T12:00:00Z") },
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].operatingTotal, 2_400);
  assert.equal(rows[0].milesDriven, 900); // what was logged
  assert.equal(rows[0].coversFullYear, false);
  assert.equal(rows[0].costPerMile, null); // not 2.67
});

test("year over year: a year with readings on both sides of both ends uses interpolated miles", () => {
  const rows = summarizeYearOverYear({
    fuelEntries: [],
    serviceEntries: [{ totalCost: 1_200, partsCost: null, laborCost: null, performedAt: at("2025-06-15T12:00:00Z") }],
    tireSets: [],
    odometerReadings: [
      // 10 miles a day throughout: Dec 22 2024 = 9,900 → Jan 1 2025 = 10,000
      { miles: 9_900, recordedAt: at("2024-12-22T00:00:00Z") },
      { miles: 10_100, recordedAt: at("2025-01-11T00:00:00Z") },
      // Dec 22 2025 = 13,550 → Jan 1 2026 = 13,650 → Jan 11 2026 = 13,750
      { miles: 13_550, recordedAt: at("2025-12-22T00:00:00Z") },
      { miles: 13_750, recordedAt: at("2026-01-11T00:00:00Z") },
    ],
  });
  const year2025 = rows.find((row) => row.year === 2025);
  assert.equal(year2025.coversFullYear, true);
  assert.equal(year2025.milesDriven, 3_650); // 13,650 - 10,000
  near(year2025.costPerMile, 1_200 / 3_650);
});
