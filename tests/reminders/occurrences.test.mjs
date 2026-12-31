/*
 * Unit tests for the sweep's per-occurrence dedupe and roll-up (item 6).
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
  buildRollup,
  legacyOccurrenceKey,
  occurrenceKey,
  splitLegacyKeys,
} from "../../src/lib/notifications/reminder-occurrences.ts";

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
// Item 6 — one notification per occurrence
// ===========================================================================
describe("item 6: per-occurrence dedupe keys and roll-ups", () => {
  const occurrence = (id, label, level, detail) => ({
    reminderId: id,
    label,
    level,
    detail,
    key: occurrenceKey(id, level, 85540, day("2026-06-01")),
    legacyKey: legacyOccurrenceKey(id, level, 90540, null),
  });

  test("the key is reminder + level + the last-done it counts from", () => {
    assert.equal(
      occurrenceKey("r1", "overdue", 85540, day("2026-06-01")),
      "reminder:r1:overdue:from:m85540:d2026-06-01",
    );
    assert.equal(occurrenceKey("r1", "due_soon", null, null), "reminder:r1:due_soon:from:m-:d-");
  });

  test("same occurrence -> same key, so it is announced once", () => {
    assert.equal(
      occurrenceKey("r1", "overdue", 85540, new Date("2026-06-01T08:00:00Z")),
      occurrenceKey("r1", "overdue", 85540, new Date("2026-06-01T20:00:00Z")),
    );
  });

  test("the key does NOT depend on what else is due (the old bug)", () => {
    // Completing reminder r3 changes nothing about r1's and r2's keys.
    const before = ["r1", "r2", "r3"].map((id) => occurrenceKey(id, "overdue", 85540, day("2026-06-01")));
    const after = ["r1", "r2"].map((id) => occurrenceKey(id, "overdue", 85540, day("2026-06-01")));
    assert.deepEqual(after, before.slice(0, 2));
  });

  test("due-soon -> overdue is a new occurrence; so is doing the work", () => {
    const dueSoon = occurrenceKey("r1", "due_soon", 85540, day("2026-06-01"));
    const overdue = occurrenceKey("r1", "overdue", 85540, day("2026-06-01"));
    const nextCycle = occurrenceKey("r1", "due_soon", 90600, day("2026-12-01"));
    assert.equal(new Set([dueSoon, overdue, nextCycle]).size, 3);
  });

  test("roll-up lists only the occurrences it is given", () => {
    const three = [
      occurrence("r1", "Oil change", "overdue", "overdue by 1,200 mi"),
      occurrence("r2", "Tire rotation", "due_soon", "in 300 mi"),
      occurrence("r3", "State inspection", "due_soon", "in 12 days"),
    ];
    assert.deepEqual(buildRollup("Civic", three), {
      kind: "reminder_overdue",
      title: "Civic: 3 services overdue",
      body: "• Oil change (overdue by 1,200 mi)\n• Tire rotation (in 300 mi)\n• State inspection (in 12 days)",
    });
    // Later a fourth comes due: only that one is new, so only it is listed.
    assert.deepEqual(buildRollup("Civic", [occurrence("r4", "Wiper blades", "due_soon", "in 20 days")]), {
      kind: "reminder_due",
      title: "Civic: Wiper blades is due soon",
      body: "• Wiper blades (in 20 days)",
    });
    // Nothing new -> no notification at all.
    assert.equal(buildRollup("Civic", []), null);
  });

  test("notifications sent by the old sweep are recognized (no re-send on deploy)", () => {
    // The old sweep stored ONE row per email with member keys joined by "|".
    const oldRow = "reminder:r1:overdue:m90540|reminder:r2:due_soon:d2027-01-15";
    const known = splitLegacyKeys([oldRow]);
    assert.equal(known.has(legacyOccurrenceKey("r1", "overdue", 90540, day("2027-01-01"))), true);
    assert.equal(known.has(legacyOccurrenceKey("r2", "due_soon", null, day("2027-01-15"))), true);
    assert.equal(known.has(legacyOccurrenceKey("r3", "overdue", 90540, null)), false);
  });
});

