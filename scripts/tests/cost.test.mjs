/* Unit tests for total cost and cost per mile (src/lib/cost-core.ts) and the other-cost body. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { costSummary, expenseTotal, milesDriven, occurrencesIn, serviceCostOf } from "../../src/lib/cost-core.ts";
import { expenseBodySchema } from "../../src/lib/expense-rules.ts";

const day = (iso) => new Date(`${iso}T12:00:00.000Z`);
const NOW = day("2026-12-30");
const once = (amount, iso) => ({ amount, incurredAt: day(iso), repeatsMonthly: false, endedAt: null });
const monthly = (amount, iso, ended = null) => ({ amount, incurredAt: day(iso), repeatsMonthly: true, endedAt: ended ? day(ended) : null });

test("a one-time cost counts once, when its date is in the period", () => {
  assert.equal(occurrencesIn(once(50, "2026-06-01"), {}, NOW), 1);
  assert.equal(occurrencesIn(once(50, "2026-06-01"), { from: day("2026-07-01") }, NOW), 0);
  assert.equal(occurrencesIn(once(50, "2026-06-01"), { from: day("2026-06-01"), to: day("2026-06-01") }, NOW), 1);
});

test("a monthly cost counts each month from its first payment up to today", () => {
  // Jan 15 through Dec 15: twelve payments by Dec 30.
  assert.equal(occurrencesIn(monthly(100, "2026-01-15"), {}, NOW), 12);
  // The 31st falls on the last day of shorter months, and isn't skipped.
  assert.equal(occurrencesIn(monthly(100, "2026-01-31"), {}, day("2026-04-30")), 4);
  // Ended in March: January, February, March.
  assert.equal(occurrencesIn(monthly(100, "2026-01-15", "2026-03-20"), {}, NOW), 3);
  // Only the payments inside the window.
  assert.equal(occurrencesIn(monthly(100, "2025-01-15"), { from: day("2026-10-01") }, NOW), 3);
  // Starts next month: nothing paid yet.
  assert.equal(occurrencesIn(monthly(100, "2027-01-15"), {}, NOW), 0);
});

test("other costs add up, one-time and monthly together", () => {
  assert.equal(expenseTotal([once(600, "2026-03-01"), monthly(125.5, "2026-10-01")], {}, NOW), 600 + 3 * 125.5);
  assert.equal(expenseTotal([], {}, NOW), 0);
});

test("miles driven is the spread of odometer readings in the period", () => {
  const readings = [{ miles: 10000, recordedAt: day("2026-01-01") }, { miles: 14000, recordedAt: day("2026-06-01") }, { miles: 19000, recordedAt: day("2026-12-01") }];
  assert.equal(milesDriven(readings, {}), 9000);
  assert.equal(milesDriven(readings, { from: day("2026-05-01") }), 5000);
  assert.equal(milesDriven(readings.slice(0, 1), {}), null, "one reading isn't a distance");
  assert.equal(milesDriven([readings[0], { ...readings[0] }], {}), null, "no movement isn't a distance");
});

test("cost per mile: a worked example, and nothing made up without miles", () => {
  // $1,200 fuel + $450 service + $24 DEF + $1,326 other over 9,000 miles = $3,000 / 9,000.
  const summary = costSummary({ fuel: 1200, service: 450, def: 24, other: 1326, miles: 9000 });
  assert.equal(summary.total, 3000);
  assert.equal(summary.perMile, 0.333);
  assert.equal(costSummary({ fuel: 50, service: 0, def: 0, other: 0, miles: null }).perMile, null);
  assert.equal(costSummary({ fuel: 50.129, service: 0, def: 0, other: 0, miles: null }).fuel, 50.13);
});

test("a service entry costs its total, or parts plus labor when there is none", () => {
  assert.equal(serviceCostOf({ totalCost: 90, partsCost: 40, laborCost: 60 }), 90);
  assert.equal(serviceCostOf({ totalCost: null, partsCost: 40, laborCost: 60 }), 100);
  assert.equal(serviceCostOf({ totalCost: null, partsCost: null, laborCost: null }), 0);
});

test("other-cost bodies: amounts, dates, and an end date only on a monthly cost", () => {
  const body = (extra = {}) => ({ category: "insurance", amount: 120, incurredAt: "2026-06-01T12:00:00.000Z", ...extra });
  const ok = (extra) => expenseBodySchema.safeParse(body(extra)).success;
  assert.equal(ok(), true);
  assert.equal(ok({ amount: 0 }), false);
  assert.equal(ok({ category: "bribes" }), false);
  assert.equal(ok({ vehicleId: "x" }), false, "unknown fields are refused");
  assert.equal(ok({ endedAt: "2026-07-01T12:00:00.000Z" }), false, "a one-time cost has no end");
  assert.equal(ok({ repeatsMonthly: true, endedAt: "2026-07-01T12:00:00.000Z" }), true);
  assert.equal(ok({ repeatsMonthly: true, endedAt: "2026-05-01T12:00:00.000Z" }), false, "ends before it starts");
  assert.equal(ok({ incurredAt: new Date(Date.now() + 10 * 86_400_000).toISOString() }), false);
  assert.equal(expenseBodySchema.parse(body({ label: "  " })).label, null);
});

test("counting monthly payments by arithmetic matches walking them one by one", () => {
  // The slow, obviously-right way: step a month at a time and count.
  const walk = (expense, period, now) => {
    const from = period.from?.getTime() ?? -Infinity;
    const to = Math.min(period.to?.getTime() ?? Infinity, now.getTime());
    const last = Math.min(expense.endedAt?.getTime() ?? Infinity, to);
    let count = 0;
    for (let month = 0; month < 1200; month += 1) {
      const due = new Date(expense.incurredAt);
      const dayOfMonth = due.getUTCDate();
      due.setUTCDate(1);
      due.setUTCMonth(due.getUTCMonth() + month);
      due.setUTCDate(Math.min(dayOfMonth, new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 0)).getUTCDate()));
      if (due.getTime() > last) break;
      if (due.getTime() >= from) count += 1;
    }
    return count;
  };
  // A fixed pseudo-random sequence, so a failure can be reproduced.
  let seed = 12345;
  const random = (max) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
  const date = () => new Date(Date.UTC(1990 + random(40), random(12), 1 + random(31), random(24)));
  for (let round = 0; round < 3000; round += 1) {
    const start = date();
    const expense = { amount: 1, incurredAt: start, repeatsMonthly: true, endedAt: random(3) === 0 ? date() : null };
    const period = { from: random(2) ? date() : undefined, to: random(2) ? date() : undefined };
    const now = date();
    assert.equal(occurrencesIn(expense, period, now), walk(expense, period, now), JSON.stringify({ expense, period, now }));
  }
});

test("a cost dated decades back is counted at once, not month by month", () => {
  const old = Array.from({ length: 5000 }, () => monthly(1, "1990-01-01"));
  const started = performance.now();
  assert.equal(expenseTotal(old, {}, NOW), 5000 * 444);
  assert.ok(performance.now() - started < 500, "5,000 old monthly costs should add up in well under half a second");
});

test("cost per mile is never below the measured fuel figure", () => {
  // 1,000 miles driven but only one 300-mile trip was logged in full: $36 of fuel, 12 cents a mile.
  const summary = costSummary({ fuel: 36, service: 50, def: 0, other: 0, miles: 1000, fuelPerMile: 0.12 });
  assert.equal(summary.perMile, 0.17); // 12 cents of fuel + 5 cents of service
  // Fuel only: the total is the fuel figure.
  assert.equal(costSummary({ fuel: 36, service: 0, def: 0, other: 0, miles: 1000, fuelPerMile: 0.12 }).perMile, 0.12);
  // Other costs with no miles to spread them over: no figure, rather than a wrong one.
  assert.equal(costSummary({ fuel: 36, service: 50, def: 0, other: 0, miles: null, fuelPerMile: 0.12 }).perMile, null);
});
