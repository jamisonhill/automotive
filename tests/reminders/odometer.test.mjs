/*
 * Unit tests for the odometer rules in src/lib/odometer.ts (items 3 and 4).
 *
 * Run all reminder tests with:  npm run test:reminders
 *
 * These load the TypeScript source directly (Node strips the types), which
 * only works for files with no runtime imports — keep the pure rules in such
 * files. No database, no server, no network. Every test uses fixed dates so
 * the result never depends on the day it runs.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  currentOdometerReading,
  estimateCurrentMiles,
  odometerJson,
  validOdometerReadings,
} from "../../src/lib/odometer.ts";

// ---------------------------------------------------------------------------
// Small builders so each test reads like the example it checks.
// ---------------------------------------------------------------------------
const day = (iso) => new Date(`${iso}T12:00:00.000Z`);
const NOW = day("2026-12-22");

/** A reminder row with sensible blanks; override what the test cares about. */
function reminder(overrides = {}) {
  return {
    id: "r1",
    vehicleId: "v1",
    label: "Oil change",
    serviceType: "oil_change",
    intervalMiles: 5000,
    intervalMonths: null,
    lastDoneMiles: null,
    lastDoneAt: null,
    isActive: true,
    notes: null,
    notifyEnabled: true,
    snoozedUntil: null,
    ...overrides,
  };
}
const entry = (odometer, iso) => ({ odometer, performedAt: day(iso) });
const reading = (miles, iso) => ({ miles, recordedAt: day(iso) });
const observed = (miles) => ({ miles, confidence: "observed" });

// ===========================================================================
// Item 3 — one definition of "current mileage"
// ===========================================================================
describe("item 3: current mileage = latest valid reading by date", () => {
  test("a typo HIGH in the middle does not win (max would say 152,000)", () => {
    const readings = [
      reading(50000, "2026-01-01"),
      reading(51000, "2026-02-01"),
      reading(152000, "2026-03-01"),
      reading(52000, "2026-04-01"),
      reading(53000, "2026-05-01"),
    ];
    assert.equal(currentOdometerReading(readings).miles, 53000);
    assert.deepEqual(validOdometerReadings(readings).map((r) => r.miles), [50000, 51000, 52000, 53000]);
  });

  test("a typo LOW as the newest reading does not win (latest-by-date would say 5,300)", () => {
    const readings = [
      reading(50000, "2026-01-01"),
      reading(51000, "2026-02-01"),
      reading(52000, "2026-03-01"),
      reading(5300, "2026-04-01"),
    ];
    const current = currentOdometerReading(readings);
    assert.equal(current.miles, 52000);
    assert.equal(current.recordedAt.toISOString(), "2026-03-01T12:00:00.000Z");
  });

  test("a typo LOW in the middle is skipped", () => {
    const readings = [reading(50000, "2026-01-01"), reading(5200, "2026-02-01"), reading(53000, "2026-03-01")];
    assert.deepEqual(validOdometerReadings(readings).map((r) => r.miles), [50000, 53000]);
  });

  test("a back-dated reading never becomes current, whatever its mileage", () => {
    const readings = [reading(52345, "2026-12-20"), reading(60000, "2026-06-01"), reading(50000, "2026-01-01")];
    assert.equal(currentOdometerReading(readings).miles, 52345);
  });

  test("two readings that disagree: the newer one is believed", () => {
    assert.equal(currentOdometerReading([reading(51000, "2026-02-01"), reading(50500, "2026-03-01")]).miles, 50500);
  });

  test("order of input does not matter; no readings -> null", () => {
    assert.equal(currentOdometerReading([reading(53000, "2026-05-01"), reading(50000, "2026-01-01")]).miles, 53000);
    assert.equal(currentOdometerReading([]), null);
  });

  test("the estimate starts from the valid reading, not the typo", () => {
    const estimate = estimateCurrentMiles(
      [reading(50000, "2026-11-01"), reading(152000, "2026-12-01"), reading(51500, "2026-12-20")],
      NOW,
    );
    assert.equal(estimate.miles, 51500);
    assert.equal(estimate.lastReadingMiles, 51500);
    assert.equal(estimate.confidence, "observed");
  });
});

// ===========================================================================
// Item 4 (odometer half) — how old a reading may be before it is projected,
// and when even a projection is not trusted
// ===========================================================================
describe("item 4: the odometer estimate and what the API says about it", () => {
  test("a reading from last week is 'observed' and not an estimate", () => {
    const estimate = estimateCurrentMiles([reading(53000, "2026-12-15")], NOW);
    assert.deepEqual(odometerJson(estimate), {
      currentMiles: 53000,
      odometerReadAt: "2026-12-15T12:00:00.000Z",
      estimatedMiles: 53000,
      mileageIsEstimate: false,
      odometerConfidence: "observed",
    });
  });

  test("83 days old: projected at the car's pace (50 mi/day -> +4,150)", () => {
    // 50,000 on Aug 1 and 53,000 on Sep 30 = 3,000 mi in 60 days.
    const estimate = estimateCurrentMiles([reading(50000, "2026-08-01"), reading(53000, "2026-09-30")], NOW);
    assert.deepEqual(odometerJson(estimate), {
      currentMiles: 53000,
      odometerReadAt: "2026-09-30T12:00:00.000Z",
      estimatedMiles: 57150,
      mileageIsEstimate: true,
      odometerConfidence: "projected",
    });
  });

  test("older than 120 days: stale, not projected", () => {
    const estimate = estimateCurrentMiles([reading(50000, "2026-01-01"), reading(53000, "2026-06-01")], NOW);
    assert.equal(estimate.confidence, "stale");
    assert.equal(odometerJson(estimate).estimatedMiles, 53000);
    assert.equal(odometerJson(estimate).mileageIsEstimate, false);
  });

  test("a single old reading cannot be projected (no pace to go on): stale", () => {
    assert.equal(estimateCurrentMiles([reading(53000, "2026-10-01")], NOW).confidence, "stale");
  });

  test("no readings at all", () => {
    assert.deepEqual(odometerJson(estimateCurrentMiles([], NOW)), {
      currentMiles: null,
      odometerReadAt: null,
      estimatedMiles: null,
      mileageIsEstimate: false,
      odometerConfidence: "stale",
    });
  });
});
