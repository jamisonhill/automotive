/*
 * Unit tests for the browser-side date conversion (src/lib/local-datetime.ts).
 *
 * The functions use the machine's time zone, so the zone is pinned to New
 * York here to stand in for "the person's browser". The server in the
 * examples is on UTC.
 */
process.env.TZ = "America/New_York";

import assert from "node:assert/strict";
import { test } from "node:test";

const { localDateInputToIso, localDateTimeInputToIso, toLocalDateInput, toLocalDateTimeInput } = await import(
  "../../src/lib/local-datetime.ts"
);

test("11 pm typed in New York is 04:00 UTC the next day", () => {
  assert.equal(localDateTimeInputToIso("2026-12-20T23:00"), "2026-12-21T04:00:00.000Z");
});

test("round trip: saving an edit without touching the time does not move it", () => {
  let stored = localDateTimeInputToIso("2026-12-20T23:00");
  for (let edit = 0; edit < 3; edit += 1) {
    const shownInForm = toLocalDateTimeInput(new Date(stored));
    assert.equal(shownInForm, "2026-12-20T23:00");
    stored = localDateTimeInputToIso(shownInForm);
  }
  assert.equal(stored, "2026-12-21T04:00:00.000Z");
});

test("the old behavior, for the record: a UTC server parsing the raw string drifts 5 hours per edit", () => {
  // What the server did: read "2026-12-20T23:00" in ITS zone (UTC).
  const serverParse = (value) => new Date(`${value}:00Z`);
  let stored = serverParse("2026-12-20T23:00");
  assert.equal(stored.toISOString(), "2026-12-20T23:00:00.000Z"); // 5 hours early already
  // Edit form shows it in the browser's zone; saving parses in the server's.
  stored = serverParse(toLocalDateTimeInput(stored));
  assert.equal(stored.toISOString(), "2026-12-20T18:00:00.000Z");
  stored = serverParse(toLocalDateTimeInput(stored));
  assert.equal(stored.toISOString(), "2026-12-20T13:00:00.000Z");
});

test("summer time is handled: 11 pm on July 4 in New York is 03:00 UTC", () => {
  assert.equal(localDateTimeInputToIso("2026-07-04T23:00"), "2026-07-05T03:00:00.000Z");
});

test("a calendar day is stored at local noon and comes back as the same day", () => {
  const stored = localDateInputToIso("2026-12-22");
  assert.equal(stored, "2026-12-22T17:00:00.000Z"); // noon in New York
  assert.equal(toLocalDateInput(new Date(stored)), "2026-12-22");
});

test("a legacy row stored at midnight UTC still shows its own day, not the evening before", () => {
  // Saved by the old code as new Date("2026-12-22"). In New York that instant
  // is 7 pm on Dec 21 — showing local time would move the date back a day.
  assert.equal(toLocalDateInput(new Date("2026-12-22T00:00:00.000Z")), "2026-12-22");
});

test("blank or unreadable input converts to an empty string, not a made-up date", () => {
  assert.equal(localDateTimeInputToIso(""), "");
  assert.equal(localDateTimeInputToIso("yesterday"), "");
  assert.equal(localDateInputToIso(""), "");
});
