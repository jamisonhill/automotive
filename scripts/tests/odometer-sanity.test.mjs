/*
 * Unit tests for the odometer rules (src/lib/odometer-sanity.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkOdometerReading, odometerAt, trustedReadings } from "../../src/lib/odometer-sanity.ts";

const at = (iso) => new Date(iso);
const reading = (miles, iso, source = "fuel") => ({ miles, recordedAt: at(iso), source });

test("lower than the previous reading is suspect, with the previous reading attached", () => {
  const previous = reading(85_540, "2026-12-01T15:00:00Z");
  const suspect = checkOdometerReading(reading(58_540, "2026-12-08T15:00:00Z"), previous, null);
  assert.equal(suspect.reason, "lower_than_previous");
  assert.equal(suspect.previous.miles, 85_540);
  assert.equal(suspect.message, "That's lower than your last reading (85,540).");
});

test("a normal week of driving is fine", () => {
  const previous = reading(85_540, "2026-12-01T15:00:00Z");
  assert.equal(checkOdometerReading(reading(85_900, "2026-12-08T15:00:00Z"), previous, null), null);
});

test("jump: 10,000 miles in 2 days is suspect (allowance 2 × 2,000 = 4,000)", () => {
  const previous = reading(85_540, "2026-12-01T15:00:00Z");
  const suspect = checkOdometerReading(reading(95_540, "2026-12-03T15:00:00Z"), previous, null);
  assert.equal(suspect.reason, "jump_too_large");
  // 4,000 miles in the same 2 days is exactly at the allowance: fine.
  assert.equal(checkOdometerReading(reading(89_540, "2026-12-03T15:00:00Z"), previous, null), null);
});

test("jump: the allowance never drops below 2,000 miles", () => {
  const previous = reading(85_540, "2026-12-01T15:00:00Z");
  assert.equal(checkOdometerReading(reading(87_000, "2026-12-01T16:00:00Z"), previous, null), null);
  assert.equal(checkOdometerReading(reading(87_541, "2026-12-01T16:00:00Z"), previous, null).reason, "jump_too_large");
});

test("a back-dated reading higher than a later one is suspect", () => {
  const next = reading(50_600, "2026-12-10T15:00:00Z");
  const suspect = checkOdometerReading(reading(51_000, "2026-12-05T15:00:00Z"), null, next);
  assert.equal(suspect.reason, "higher_than_next");
  assert.equal(suspect.next.miles, 50_600);
});

test("day-only sources (service dates) are not called out of order within 24 hours", () => {
  // Fuel at 9 am, 85,500. A service the same day (stored at noon) at 85,480.
  const fuel = reading(85_500, "2026-12-08T14:00:00Z", "fuel");
  assert.equal(checkOdometerReading(reading(85_480, "2026-12-08T17:00:00Z", "service"), fuel, null), null);
  // Two fill-ups carry real times, so the same pair IS suspect.
  assert.equal(
    checkOdometerReading(reading(85_480, "2026-12-08T17:00:00Z", "fuel"), fuel, null).reason,
    "lower_than_previous",
  );
});

test("trustedReadings: one typo doesn't become the car's mileage or erase later readings", () => {
  const readings = [
    reading(90_000, "2026-01-01T00:00:00Z"),
    reading(950_000, "2026-02-01T00:00:00Z"), // typo for 95,000
    reading(95_500, "2026-03-01T00:00:00Z"),
    reading(96_000, "2026-04-01T00:00:00Z"),
  ];
  assert.deepEqual(trustedReadings(readings).map((r) => r.miles), [90_000, 95_500, 96_000]);
});

test("trustedReadings: a too-low typo is dropped; input order doesn't matter", () => {
  const readings = [
    reading(95_500, "2026-03-01T00:00:00Z"),
    reading(9_500, "2026-02-01T00:00:00Z"),
    reading(90_000, "2026-01-01T00:00:00Z"),
  ];
  assert.deepEqual(trustedReadings(readings).map((r) => r.miles), [90_000, 95_500]);
});

test("odometerAt: straight line between the readings either side; null outside the history", () => {
  const trusted = [reading(10_000, "2025-11-01T00:00:00Z"), reading(11_000, "2026-03-01T00:00:00Z")];
  // Nov 1 → Mar 1 is 120 days; Jan 1 is 61 days in: 10,000 + 1,000 × 61/120 = 10,508.3
  assert.equal(Math.round(odometerAt(trusted, at("2026-01-01T00:00:00Z"))), 10_508);
  assert.equal(odometerAt(trusted, at("2025-10-01T00:00:00Z")), null);
  assert.equal(odometerAt(trusted, at("2026-04-01T00:00:00Z")), null);
  assert.equal(odometerAt(trusted, at("2026-03-01T00:00:00Z")), 11_000);
});
