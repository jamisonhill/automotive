/*
 * Unit tests for how a reminder follows its service history (item 1).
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
  computeReminderStatus,
  lastDoneAfterServiceChange,
  latestServiceEntry,
  mergeLastDone,
} from "../../src/lib/reminders.ts";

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
// Item 1 — a corrected or deleted service entry must un-corrupt its reminder
// ===========================================================================
describe("item 1: last-done follows service history when it is corrected", () => {
  test("latest entry is the latest by DATE, not the highest mileage", () => {
    const latest = latestServiceEntry([entry(185540, "2026-03-01"), entry(85540, "2026-11-01")]);
    assert.equal(latest.odometer, 85540);
  });

  test("the headline bug: 185,540 typed for 85,540, then corrected", () => {
    // After the typo was saved, the reminder held 185,540 / Dec 1.
    const saved = { miles: 185540, at: day("2026-12-01") };
    // The user edits the entry to 85,540 (same date). `removed` is the entry
    // as it was before the edit; `remaining` is the history after it.
    const next = lastDoneAfterServiceChange(
      saved,
      [entry(80500, "2026-06-01"), entry(85540, "2026-12-01")],
      entry(185540, "2026-12-01"),
    );
    assert.deepEqual(next, { miles: 85540, at: day("2026-12-01") });

    // And the 5,000-mile reminder is due at 90,540 again — not 190,540.
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: next.miles, lastDoneAt: next.at }),
      [entry(80500, "2026-06-01"), entry(85540, "2026-12-01")],
      observed(86000),
      NOW,
    );
    assert.equal(computed.dueMiles, 90540);
    assert.equal(computed.milesRemaining, 4540);
    assert.equal(computed.status, "ok");
  });

  test("entry logged on the wrong vehicle, then deleted: falls back to the previous entry", () => {
    const next = lastDoneAfterServiceChange(
      { miles: 185540, at: day("2026-12-01") },
      [entry(80500, "2026-06-01")],
      entry(185540, "2026-12-01"),
    );
    assert.deepEqual(next, { miles: 80500, at: day("2026-06-01") });
  });

  test("the only entry is deleted: back to 'last done unknown' (documented limit)", () => {
    const next = lastDoneAfterServiceChange(
      { miles: 185540, at: day("2026-12-01") },
      [],
      entry(185540, "2026-12-01"),
    );
    assert.deepEqual(next, { miles: null, at: null });
  });

  test("a wrong DATE is rolled back too (2027 typed for 2026)", () => {
    const next = lastDoneAfterServiceChange(
      { miles: 85540, at: day("2027-12-01") },
      [entry(85540, "2026-12-01")],
      entry(85540, "2027-12-01"),
    );
    assert.deepEqual(next, { miles: 85540, at: day("2026-12-01") });
  });

  test("a newer manual 'Mark Done' survives an edit to an older entry", () => {
    // Oil change logged Mar 1 at 85,540; user tapped Mark Done on Jun 1 at 90,000.
    const saved = { miles: 90000, at: day("2026-06-01") };
    const next = lastDoneAfterServiceChange(
      saved,
      [entry(85600, "2026-03-01")], // the Mar entry, corrected from 85,540
      entry(85540, "2026-03-01"),
    );
    assert.deepEqual(next, saved);
  });

  test("'Mark Done' at the SAME mileage as a service, but a week later, survives deleting it", () => {
    // Mark Done defaults to the current odometer, which is often exactly the
    // last service's odometer. The later date marks it as the user's own.
    const saved = { miles: 85540, at: day("2026-12-08") };
    const next = lastDoneAfterServiceChange(saved, [], entry(85540, "2026-12-01"));
    assert.deepEqual(next, saved);
  });

  test("a new entry moves the reminder forward", () => {
    const next = lastDoneAfterServiceChange(
      { miles: 80500, at: day("2026-06-01") },
      [entry(80500, "2026-06-01"), entry(85540, "2026-12-01")],
      null,
    );
    assert.deepEqual(next, { miles: 85540, at: day("2026-12-01") });
  });

  test("a back-dated new entry does NOT pull a newer manual mark back", () => {
    const saved = { miles: 90000, at: day("2026-06-01") };
    const next = lastDoneAfterServiceChange(saved, [entry(85540, "2026-03-01")], null);
    assert.deepEqual(next, saved);
  });

  test("changing an entry's service type releases the old type's reminder", () => {
    // Entry was oil_change, edited to tire_rotation: for the OIL reminder the
    // entry is simply gone (remaining = []), and it was the source.
    const next = lastDoneAfterServiceChange(
      { miles: 85540, at: day("2026-12-01") },
      [],
      entry(85540, "2026-12-01"),
    );
    assert.deepEqual(next, { miles: null, at: null });
  });

  test("merge rule: more recent wins; same calendar day goes to the service entry", () => {
    // Saved is older -> service entry.
    assert.deepEqual(mergeLastDone({ miles: 80000, at: day("2026-01-05") }, entry(85540, "2026-03-01")), {
      miles: 85540,
      at: day("2026-03-01"),
      source: "service",
    });
    // Saved is newer -> manual.
    assert.deepEqual(mergeLastDone({ miles: 90000, at: day("2026-06-01") }, entry(85540, "2026-03-01")), {
      miles: 90000,
      at: day("2026-06-01"),
      source: "manual",
    });
    // Same day -> service entry (this also heals rows corrupted before the fix:
    // saved 185,540 on the same day as the corrected 85,540 entry).
    assert.equal(
      mergeLastDone({ miles: 185540, at: new Date("2026-12-01T18:00:00Z") }, entry(85540, "2026-12-01")).miles,
      85540,
    );
    // No entry at all -> the saved value; nothing at all -> unknown.
    assert.equal(mergeLastDone({ miles: 70000, at: null }, null).source, "manual");
    assert.deepEqual(mergeLastDone({ miles: null, at: null }, null), { miles: null, at: null, source: null });
    // A manual date with no mileage borrows the entry's mileage.
    assert.deepEqual(mergeLastDone({ miles: null, at: day("2026-06-01") }, entry(85540, "2026-03-01")), {
      miles: 85540,
      at: day("2026-06-01"),
      source: "manual",
    });
  });
});

