/*
 * Unit tests for reminder status in src/lib/reminders.ts (items 2, 4, 5, 8a).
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

import { estimateCurrentMiles, odometerJson } from "../../src/lib/odometer.ts";
import {
  computeReminderStatus,
  latestServiceEntry,
  mergeLastDone,
  pickNextDue,
  pickTrigger,
  reminderDetail,
  reminderJson,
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
// Item 2 — same status everywhere: history is always part of the answer
// ===========================================================================
describe("item 2: a reminder created after its service history still has a status", () => {
  test("nothing saved on the reminder, one matching entry: counts from the entry", () => {
    const computed = computeReminderStatus(
      reminder({ intervalMiles: 5000, intervalMonths: 6 }),
      [entry(85540, "2026-09-22")],
      observed(89300),
      NOW,
    );
    assert.equal(computed.lastDoneMiles, 85540);
    assert.equal(computed.lastDoneSource, "service");
    assert.equal(computed.dueMiles, 90540);
    assert.equal(computed.milesRemaining, 1240);
    assert.equal(computed.dueDate.toISOString(), "2027-03-22T12:00:00.000Z");
    assert.equal(computed.daysRemaining, 90);
    assert.equal(computed.status, "ok");
    assert.equal(computed.needsLastDone, false);
  });

  test("with an empty history (what the API and sweep used to pass) it is no_data", () => {
    const computed = computeReminderStatus(reminder(), [], observed(89300), NOW);
    assert.equal(computed.status, "no_data");
  });

  test("seeding a new reminder = merge of nothing-supplied with the latest entry", () => {
    const seeded = mergeLastDone(
      { miles: null, at: null },
      latestServiceEntry([entry(80500, "2026-06-01"), entry(85540, "2026-12-01")]),
    );
    assert.deepEqual(seeded, { miles: 85540, at: day("2026-12-01"), source: "service" });
  });
});

// ===========================================================================
// Item 4 — stale / projected odometer
// ===========================================================================
describe("item 4: reminders on an old odometer reading", () => {
  // 50,000 on Aug 1 and 53,000 on Sep 30 = 60 days, 50 mi/day. Today is
  // Dec 22, 83 days after the last reading -> projected 53,000 + 4,150.
  const olderReadings = [reading(50000, "2026-08-01"), reading(53000, "2026-09-30")];

  test("a reading 83 days old is projected forward at the car's pace", () => {
    const estimate = estimateCurrentMiles(olderReadings, NOW);
    assert.equal(estimate.confidence, "projected");
    assert.equal(estimate.milesPerDay, 50);
    assert.equal(estimate.miles, 57150);
    assert.equal(estimate.lastReadingMiles, 53000);
    assert.deepEqual(odometerJson(estimate), {
      currentMiles: 53000,
      odometerReadAt: "2026-09-30T12:00:00.000Z",
      estimatedMiles: 57150,
      mileageIsEstimate: true,
      odometerConfidence: "projected",
    });
  });

  test("'in 3,000 mi forever' is gone: the projection makes it overdue, flagged as an estimate", () => {
    // Due at 56,000. Raw reading says 3,000 left; projected says 1,150 over.
    const estimate = estimateCurrentMiles(olderReadings, NOW);
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 51000, lastDoneAt: day("2026-08-15") }),
      [],
      { miles: estimate.miles, confidence: estimate.confidence },
      NOW,
    );
    assert.equal(computed.milesRemaining, -1150);
    assert.equal(computed.status, "overdue");
    assert.equal(computed.mileageIsEstimate, true);
    assert.equal(computed.odometerConfidence, "projected");
  });

  test("a recent reading is used as-is and is not flagged", () => {
    const estimate = estimateCurrentMiles([reading(53000, "2026-12-15")], NOW);
    assert.equal(estimate.confidence, "observed");
    assert.equal(odometerJson(estimate).mileageIsEstimate, false);
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 51000 }),
      [],
      { miles: estimate.miles, confidence: estimate.confidence },
      NOW,
    );
    assert.equal(computed.milesRemaining, 3000);
    assert.equal(computed.mileageIsEstimate, false);
    assert.equal(computed.odometerConfidence, "observed");
  });

  test("a reading older than 120 days is stale: never a green 'in 3,000 mi'", () => {
    const estimate = estimateCurrentMiles([reading(50000, "2026-01-01"), reading(53000, "2026-06-01")], NOW);
    assert.equal(estimate.confidence, "stale");
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 51000 }), // due at 56,000; stale reading 53,000
      [],
      { miles: estimate.miles, confidence: estimate.confidence },
      NOW,
    );
    assert.equal(computed.status, "no_data");
    assert.equal(computed.noDataReason, "odometer_stale");
    assert.equal(computed.milesRemaining, null);
    assert.equal(computed.dueMiles, 56000); // still reported
    assert.equal(computed.mileageBlocked, "stale");
    assert.equal(computed.mileageIsEstimate, true);
    assert.equal(reminderJson(computed).detail, "update odometer");
  });

  test("stale odometer + a date side: status comes from the date, mileage is flagged", () => {
    const computed = computeReminderStatus(
      reminder({ intervalMonths: 6, lastDoneMiles: 51000, lastDoneAt: day("2026-10-22") }),
      [],
      { miles: 53000, confidence: "stale" },
      NOW,
    );
    assert.equal(computed.status, "ok");
    assert.equal(computed.trigger, "date");
    assert.equal(computed.mileageBlocked, "stale");
    assert.equal(computed.mileageIsEstimate, true);
  });

  test("a stale reading that is ALREADY past due still reports overdue (it can only be worse)", () => {
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 47000 }), // due at 52,000; stale reading 53,000
      [],
      { miles: 53000, confidence: "stale" },
      NOW,
    );
    assert.equal(computed.status, "overdue");
    assert.equal(computed.milesRemaining, -1000);
    assert.equal(computed.mileageBlocked, null);
    assert.equal(computed.mileageIsEstimate, true);
  });

  test("no readings at all: mileage-only reminder asks for an odometer reading", () => {
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 51000 }),
      [],
      { miles: null, confidence: "stale" },
      NOW,
    );
    assert.equal(computed.status, "no_data");
    assert.equal(computed.noDataReason, "odometer_unknown");
    assert.equal(computed.mileageBlocked, "unknown");
  });
});

// ===========================================================================
// Item 5 — the text and the numbers
// ===========================================================================
describe("item 5: detail text and structured fields", () => {
  test("thousands separators", () => {
    assert.equal(reminderDetail(-1200, null), "overdue by 1,200 mi");
    assert.equal(reminderDetail(12500, null), "in 12,500 mi");
    assert.equal(reminderDetail(320, null), "in 320 mi");
    assert.equal(reminderDetail(null, -1100), "overdue by 3 years");
    // Days up to two months, then months, then years.
    assert.equal(reminderDetail(null, 1), "in 1 day");
    assert.equal(reminderDetail(null, 59), "in 59 days");
    assert.equal(reminderDetail(null, 91), "in 3 months");
    assert.equal(reminderDetail(null, 365), "in 1 year");
    assert.equal(reminderDetail(null, 366), "in 1 year");
    assert.equal(reminderDetail(null, 425), "in 14 months");
    assert.equal(reminderDetail(null, 730), "in 2 years");
    assert.equal(reminderDetail(null, 14), "in 14 days");
  });

  test("exactly zero reads 'due now', not 'in 0 mi'", () => {
    assert.equal(reminderDetail(0, null), "due now");
    assert.equal(reminderDetail(null, 0), "due now");
    assert.equal(reminderDetail(0, 200), "due now");
    const computed = computeReminderStatus(reminder({ lastDoneMiles: 80000 }), [], observed(85000), NOW);
    assert.equal(computed.status, "overdue");
    assert.equal(computed.milesRemaining, 0);
  });

  test("the text describes the dimension that triggered the status", () => {
    // Date overdue, miles fine -> talk about the date.
    assert.equal(pickTrigger(3000, -14), "date");
    assert.equal(reminderDetail(3000, -14), "overdue by 14 days");
    // Miles overdue, date fine -> miles.
    assert.equal(pickTrigger(-1200, 60), "miles");
    // Date inside its 30-day window, miles outside its 500-mile window. The
    // old "30 mi per day" comparison alone would have said miles (600 < 900).
    assert.equal(pickTrigger(600, 30), "date");
    assert.equal(reminderDetail(600, 30), "in 30 days");
    // Miles inside its window, date outside.
    assert.equal(pickTrigger(400, 45), "miles");
    // Both fine: whichever runs out first at ~30 mi/day (3,000 mi ~ 100 days).
    assert.equal(pickTrigger(3000, 120), "miles");
    assert.equal(pickTrigger(3000, 60), "date");
    // Both overdue: the one further past due.
    assert.equal(pickTrigger(-100, -30), "date");
    assert.equal(pickTrigger(-2000, -30), "miles");
    assert.equal(pickTrigger(null, null), null);
  });

  test("no_data text says what is missing instead of 'due'", () => {
    assert.equal(reminderDetail(null, null), "last done unknown");
    assert.equal(reminderDetail(null, null, "last_done_unknown"), "last done unknown");
    assert.equal(reminderDetail(null, null, "odometer_stale"), "update odometer");
    assert.equal(reminderDetail(null, null, "odometer_unknown"), "update odometer");
  });

  test("the exact JSON for one reminder (overdue by miles)", () => {
    const computed = computeReminderStatus(
      reminder({
        intervalMiles: 5000,
        intervalMonths: 6,
        lastDoneMiles: 80000,
        lastDoneAt: day("2026-01-10"),
        notes: "0W-20",
      }),
      [entry(85540, "2026-09-22")],
      observed(91740),
      NOW,
    );
    assert.deepEqual(reminderJson(computed), {
      id: "r1",
      label: "Oil change",
      serviceType: "oil_change",
      isActive: true,
      notes: "0W-20",
      status: "overdue",
      detail: "overdue by 1,200 mi",
      intervalMiles: 5000,
      intervalMonths: 6,
      lastDoneMiles: 85540,
      lastDoneAt: "2026-09-22T12:00:00.000Z",
      lastDoneSource: "service",
      dueMiles: 90540,
      dueDate: "2027-03-22T12:00:00.000Z",
      milesRemaining: -1200,
      daysRemaining: 90,
      // Engine hours: all null for a reminder that doesn't count them.
      intervalHours: null,
      lastDoneHours: null,
      dueHours: null,
      hoursRemaining: null,
      trigger: "miles",
      needsLastDone: false,
      noDataReason: null,
      odometerConfidence: "observed",
      mileageIsEstimate: false,
    });
  });

  test("due-soon thresholds: 500 miles / 30 days", () => {
    const at = (miles) => computeReminderStatus(reminder({ lastDoneMiles: 80000 }), [], observed(miles), NOW).status;
    assert.equal(at(84499), "ok"); // 501 left
    assert.equal(at(84500), "due_soon"); // 500 left
    assert.equal(at(84999), "due_soon"); // 1 left
    assert.equal(at(85001), "overdue"); // 1 over
    const monthsOnly = (lastDone) =>
      computeReminderStatus(
        reminder({ intervalMiles: null, intervalMonths: 12, lastDoneAt: day(lastDone) }),
        [],
        observed(null),
        NOW,
      );
    // Today is Dec 22, 2026. Last done Jan 21 -> due Jan 21, 2027 = 30 days.
    assert.equal(monthsOnly("2026-01-21").daysRemaining, 30);
    assert.equal(monthsOnly("2026-01-21").status, "due_soon");
    // Last done Jan 22 -> 31 days left -> still ok.
    assert.equal(monthsOnly("2026-01-22").daysRemaining, 31);
    assert.equal(monthsOnly("2026-01-22").status, "ok");
    // Last done Dec 22, 2025 -> due today -> overdue, "due now".
    assert.equal(monthsOnly("2025-12-22").daysRemaining, 0);
    assert.equal(monthsOnly("2025-12-22").status, "overdue");
  });

  test("the garage card picks the worst reminder, then the one with least runway", () => {
    const make = (id, lastDoneMiles) =>
      computeReminderStatus(reminder({ id, label: id, lastDoneMiles }), [], observed(85000), NOW);
    const picked = pickNextDue([
      make("fine", 84000), // 4,000 left
      make("a-little-over", 79900), // 100 over
      make("unknown", null), // no_data: never picked
      make("way-over", 78000), // 2,000 over
    ]);
    assert.equal(picked.reminder.id, "way-over");
    assert.equal(pickNextDue([make("unknown", null)]), null);
  });
});

// ===========================================================================
// Item 8a — unknown history is explicit, and never invents a due date
// ===========================================================================
describe("item 8a: unknown history", () => {
  test("no last-done and no matching service: no_data, flagged, no due date", () => {
    const computed = computeReminderStatus(
      reminder({ intervalMiles: 5000, intervalMonths: 6 }),
      [],
      observed(85000),
      NOW,
    );
    assert.equal(computed.status, "no_data");
    assert.equal(computed.noDataReason, "last_done_unknown");
    assert.equal(computed.needsLastDone, true);
    assert.equal(computed.dueMiles, null);
    assert.equal(computed.dueDate, null);
    assert.equal(computed.milesRemaining, null);
    assert.equal(computed.daysRemaining, null);
    assert.equal(computed.trigger, null);
    const json = reminderJson(computed);
    assert.equal(json.needsLastDone, true);
    assert.equal(json.noDataReason, "last_done_unknown");
    assert.equal(json.detail, "last done unknown");
  });

  test("half-known history: the known side gives the status, the flag is still raised", () => {
    // Date known, mileage not: the 5,000-mile side is silent until answered.
    const computed = computeReminderStatus(
      reminder({ intervalMiles: 5000, intervalMonths: 6, lastDoneAt: day("2026-10-22") }),
      [],
      observed(85000),
      NOW,
    );
    assert.equal(computed.status, "ok");
    assert.equal(computed.needsLastDone, true);
    assert.equal(computed.noDataReason, null);
  });

  test("once answered, the flag clears", () => {
    const computed = computeReminderStatus(
      reminder({ lastDoneMiles: 82000 }),
      [],
      observed(85000),
      NOW,
    );
    assert.equal(computed.needsLastDone, false);
    assert.equal(computed.status, "ok");
    assert.equal(computed.milesRemaining, 2000);
  });
});

// ---------------------------------------------------------------------------
// Engine hours: a third way for a reminder to come due (added 2026-12-30).
// ---------------------------------------------------------------------------
describe("engine hours", () => {
  const hoursOnly = (overrides = {}) => reminder({ intervalMiles: null, intervalHours: 250, lastDoneHours: 1000, ...overrides });
  const none = { miles: null, confidence: "stale" };

  test("due at last done + interval; fine, due soon and overdue at the boundaries", () => {
    const at = (hours) => computeReminderStatus(hoursOnly(), [], none, NOW, hours);
    assert.equal(at(1200).dueHours, 1250);
    assert.equal(at(1200).hoursRemaining, 50);
    assert.equal(at(1200).status, "ok");
    assert.equal(at(1225).status, "due_soon"); // exactly 25 left
    assert.equal(at(1224.9).status, "ok");
    assert.equal(at(1250).status, "overdue"); // exactly 0 left
    assert.equal(at(1260.5).hoursRemaining, -10.5);
    assert.equal(at(1260.5).trigger, "hours");
  });

  test("no reading or no last-done: nothing to say, and it asks for the missing piece", () => {
    const noReading = computeReminderStatus(hoursOnly(), [], none, NOW, null);
    assert.equal(noReading.status, "no_data");
    assert.equal(noReading.hoursRemaining, null);
    const noLastDone = computeReminderStatus(hoursOnly({ lastDoneHours: null }), [], none, NOW, 1200);
    assert.equal(noLastDone.status, "no_data");
    assert.equal(noLastDone.needsLastDone, true);
  });

  test("a matching service entry with hours moves last done forward", () => {
    const entries = [{ performedAt: day("2026-11-01"), odometer: 80000, engineHours: 1180 }];
    const computed = computeReminderStatus(hoursOnly(), entries, none, NOW, 1200);
    assert.equal(computed.lastDoneHours, 1180);
    assert.equal(computed.hoursRemaining, 230);
  });

  test("the wording, and which of several triggers speaks", () => {
    assert.equal(reminderDetail(null, null, null, 40), "in 40 hr");
    assert.equal(reminderDetail(null, null, null, -5.5), "overdue by 5.5 hr");
    assert.equal(reminderDetail(null, null, null, 0), "due now");
    // Overdue by hours beats plenty of miles and days.
    assert.equal(pickTrigger(3000, 200, -1), "hours");
    // Overdue by miles beats hours that are merely due soon.
    assert.equal(pickTrigger(-10, 200, 20), "miles");
    // All comfortable: 100 hours is about 50 days, sooner than 90 days.
    assert.equal(pickTrigger(null, 90, 100), "hours");
    assert.equal(pickTrigger(null, 30, 100), "date");
  });

  test("a reminder that doesn't count hours is exactly as it was, whatever the meter says", () => {
    const without = computeReminderStatus(reminder({ lastDoneMiles: 85540 }), [], observed(89300), NOW);
    const withMeter = computeReminderStatus(reminder({ lastDoneMiles: 85540 }), [], observed(89300), NOW, 5000);
    assert.deepEqual(reminderJson(withMeter), reminderJson(without));
    assert.equal(pickTrigger(320, 14), pickTrigger(320, 14, null));
  });
});
