#!/usr/bin/env node
/*
 * End-to-end check of reminder correctness: the phone API and the email sweep
 * against a RUNNING dev server and its scratch SQLite file.
 *
 * It complements tests/reminders.test.mjs (pure rules, no server): this one
 * proves the rules are actually wired into the routes and the sweep.
 *
 * NEVER point this at production. It signs up two accounts, creates vehicles,
 * writes rows straight into the database and triggers the notification sweep.
 *
 * Usage:
 *   API=http://localhost:3983 \
 *   SCRATCH_DB=/absolute/path/to/dev.sqlite \
 *   CRON_SECRET=dev-only-cron-secret \
 *   SERVER_LOG=/absolute/path/to/dev-server.log   (optional) \
 *   node scripts/check-reminders.mjs
 *
 *   SCRATCH_DB  (required) the SQLite file the server is using. Needed to
 *               back-date odometer readings, plant an old-style notification
 *               row, and put a second user in a household.
 *   SERVER_LOG  (optional) the dev server's output file. With it, the script
 *               also reads the reminder emails the console email provider
 *               printed and checks what each one lists. Without it those
 *               checks print SKIP.
 *
 * What could go wrong running it: signup is rate-limited per IP (10/hour, in
 * memory) — restart the dev server if signup returns 429.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const API = (process.env.API ?? "http://localhost:3983").replace(/\/$/, "");
const SCRATCH_DB = process.env.SCRATCH_DB;
const CRON_SECRET = process.env.CRON_SECRET ?? "dev-only-cron-secret";
const SERVER_LOG = process.env.SERVER_LOG ?? null;

if (!SCRATCH_DB) {
  console.error("Set SCRATCH_DB to the dev server's SQLite file.");
  process.exit(2);
}
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(API)) {
  // A guard rail: this script writes test data and triggers emails.
  console.error(`Refusing to run against ${API} — localhost only.`);
  process.exit(2);
}

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? `  -> ${detail}` : ""}`);
  }
}
function skip(name, reason) {
  skipped += 1;
  console.log(`SKIP  ${name}  (${reason})`);
}

/** Add `confirmOdometer: true` to writes that carry an odometer reading. */
function withOdometerConfirmed(path, body) {
  const carriesReading = /\/(fuel|service|odometer)(\/[^/]+)?$/.test(path);
  return carriesReading && body && typeof body === "object" ? { confirmOdometer: true, ...body } : body;
}

async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    // This script logs wrong mileages on purpose (a typo is what it tests the
    // reminders against). The server now questions such readings unless the
    // request confirms them, so every fuel, service and odometer write here
    // says "yes, I mean it".
    body: body !== undefined ? JSON.stringify(withOdometerConfirmed(path, body)) : undefined,
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON — keep the text.
  }
  return { status: response.status, body: parsed };
}

/** Like call(), but throws unless the status is the expected one. */
async function must(method, path, options, status = 200) {
  const result = await call(method, path, options);
  if (result.status !== status) {
    throw new Error(`${method} ${path} -> ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`);
  }
  return result.body;
}

async function signUp(label) {
  const email = `remind-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const body = await call("POST", "/api/v1/auth/signup", { body: { email, password: "Check-reminders-9xQ!" } });
  if (body.status === 429) throw new Error("Signup rate limit hit — restart the dev server and run again.");
  if (!body.body?.accessToken) throw new Error(`Signup failed: ${body.status} ${JSON.stringify(body.body)}`);
  return { email, token: body.body.accessToken, userId: body.body.user.id };
}

const DAY = 86_400_000;
const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();
const json = (value) => JSON.stringify(value);

const database = new DatabaseSync(SCRATCH_DB);
// The server has the same file open; wait a little rather than fail if it is
// mid-write.
database.exec("PRAGMA busy_timeout = 5000");

/** Trigger the sweep exactly as the production timer does. */
async function sweep() {
  const response = await fetch(`${API}/api/internal/notifications/sweep`, {
    method: "POST",
    headers: { Authorization: `Bearer ${CRON_SECRET}` },
  });
  if (response.status !== 200) throw new Error(`sweep -> ${response.status} ${await response.text()}`);
  return response.json();
}

/** How much of the server log existed before a step (to read only new lines). */
const logSize = () => (SERVER_LOG ? readFileSync(SERVER_LOG, "utf8").length : 0);

/**
 * The reminder emails the console email provider printed since `from`, for
 * one recipient. Each is the text block that follows "[email:console] → to".
 */
function emailsSince(from, to) {
  if (!SERVER_LOG) return null;
  const fresh = readFileSync(SERVER_LOG, "utf8").slice(from);
  return fresh
    .split("[email:console] → ")
    .slice(1)
    .filter((block) => block.startsWith(to));
}

const logRows = (userId, vehicleId) =>
  database
    .prepare(
      "SELECT dedupeKey, reminderId, kind, title FROM NotificationLog WHERE userId = ? AND vehicleId = ? AND kind IN ('reminder_due','reminder_overdue') ORDER BY dedupeKey",
    )
    .all(userId, vehicleId);

async function main() {
  console.log(`Checking reminders on ${API}\n`);
  const owner = await signUp("owner");
  const member = await signUp("member");

  const createVehicle = async (nickname, currentMiles) =>
    (await must("POST", "/api/v1/vehicles", { token: owner.token, body: { nickname, year: 2015, make: "Honda", model: "Civic", currentMiles } }, 201)).vehicle.id;
  const addReminder = async (vehicleId, body, token = owner.token) =>
    (await must("POST", `/api/v1/vehicles/${vehicleId}/reminders`, { token, body }, 201)).id;
  const reminders = async (vehicleId, token = owner.token) =>
    (await must("GET", `/api/v1/vehicles/${vehicleId}/reminders`, { token })).reminders;
  const reminder = async (vehicleId, id) => (await reminders(vehicleId)).find((r) => r.id === id);
  const detail = (vehicleId, token = owner.token) => must("GET", `/api/v1/vehicles/${vehicleId}`, { token });
  const garage = async (token = owner.token) => (await must("GET", "/api/v1/vehicles", { token })).vehicles;

  // =====================================================================
  // Items 6 + 7 — the email sweep
  // =====================================================================
  console.log("# item 6: one notification per reminder occurrence");
  const sweepCar = await createVehicle("Sweep Car", 60000);
  // Clear out anything already pending in this scratch database so the
  // counts below are only about this vehicle.
  await sweep();

  const oil = await addReminder(sweepCar, { label: "Oil change", intervalMiles: 5000, lastDoneMiles: 54000 }); // 1,000 over
  const inspection = await addReminder(sweepCar, { label: "State inspection", intervalMonths: 12, lastDoneAt: daysAgo(400) }); // overdue
  const tires = await addReminder(sweepCar, { label: "Tire rotation", intervalMiles: 5000, lastDoneMiles: 55300 }); // 300 left

  let mark = logSize();
  let result = await sweep();
  check("three reminders due -> ONE notification", result.notificationsSent === 1, json(result));
  let rows = logRows(owner.userId, sweepCar);
  check(
    "three log rows, one per reminder occurrence, each carrying its reminder id",
    rows.length === 3 && new Set(rows.map((r) => r.reminderId)).size === 3 && rows.every((r) => r.dedupeKey.includes(":from:")),
    json(rows),
  );
  check(
    "keys are reminder + level + the last-done counted from",
    rows.some((r) => r.dedupeKey === `reminder:${oil}:overdue:from:m54000:d-`) &&
      rows.some((r) => r.dedupeKey === `reminder:${tires}:due_soon:from:m55300:d-`) &&
      rows.some((r) => r.dedupeKey.startsWith(`reminder:${inspection}:overdue:from:m-:d`)),
    json(rows.map((r) => r.dedupeKey)),
  );
  let emails = emailsSince(mark, owner.email);
  if (emails) {
    check(
      "that one email lists all three, with readable amounts",
      emails.length === 1 &&
        emails[0].includes("Sweep Car: 3 services overdue") &&
        emails[0].includes("• Oil change (overdue by 1,000 mi)") &&
        emails[0].includes("• State inspection (overdue by") &&
        emails[0].includes("• Tire rotation (in 300 mi)"),
      json(emails),
    );
  } else skip("email text for the first sweep", "set SERVER_LOG");

  mark = logSize();
  result = await sweep();
  check("sweeping again sends nothing", result.notificationsSent === 0, json(result));

  // Complete one of the three. The old roll-up key (the joined list of
  // everything due) changed here, which re-sent the other two.
  await must("POST", `/api/v1/vehicles/${sweepCar}/reminders/${oil}/complete`, { token: owner.token, body: {} });
  result = await sweep();
  check("complete one of three -> next sweep sends NOTHING", result.notificationsSent === 0, json(result));
  check("no new log rows after completing one", logRows(owner.userId, sweepCar).length === 3);
  emails = emailsSince(mark, owner.email);
  if (emails) check("no email was printed for those two sweeps", emails.length === 0, json(emails));
  else skip("no email after completing one", "set SERVER_LOG");

  // A fourth reminder becomes due.
  const wipers = await addReminder(sweepCar, { label: "Wiper blades", intervalMonths: 12, lastDoneAt: daysAgo(350) }); // ~15 days left
  mark = logSize();
  result = await sweep();
  check("a new reminder becomes due -> one notification", result.notificationsSent === 1, json(result));
  emails = emailsSince(mark, owner.email);
  if (emails) {
    check(
      "that email lists ONLY the new one",
      emails.length === 1 &&
        emails[0].includes("Sweep Car: Wiper blades is due soon") &&
        emails[0].includes("• Wiper blades (in ") &&
        !emails[0].includes("State inspection") &&
        !emails[0].includes("Tire rotation") &&
        !emails[0].includes("Oil change"),
      json(emails),
    );
  } else skip("email text for the fourth reminder", "set SERVER_LOG");
  check("four log rows now", logRows(owner.userId, sweepCar).length === 4, json(logRows(owner.userId, sweepCar)));

  // A notification sent by the OLD sweep (one row, keys joined by "|", no
  // reminderId) must be recognized so deploying this does not re-send it.
  const cabin = await addReminder(sweepCar, { label: "Cabin air filter", intervalMonths: 24, lastDoneAt: daysAgo(800) }); // overdue
  const cabinDue = (await reminder(sweepCar, cabin)).dueDate.slice(0, 10);
  database
    .prepare(
      "INSERT INTO NotificationLog (id, userId, vehicleId, reminderId, kind, dedupeKey, channel, title, body, sentAt) VALUES (?, ?, ?, NULL, 'reminder_overdue', ?, 'email', 'old', 'old', ?)",
    )
    .run(`legacy_${Date.now()}`, owner.userId, sweepCar, `reminder:${cabin}:overdue:d${cabinDue}|reminder:someone-else:due_soon:m1`, Date.now());
  result = await sweep();
  check("an occurrence already announced by the old sweep is not re-sent", result.notificationsSent === 0, json(result));

  console.log("\n# item 7: household members get reminder emails too");
  check("before joining, the member has no notifications for this vehicle", logRows(member.userId, sweepCar).length === 0);
  const householdId = `hh_${Date.now()}`;
  database
    .prepare("INSERT INTO Household (id, name, ownerUserId, createdAt, updatedAt) VALUES (?, 'Check household', ?, ?, ?)")
    .run(householdId, owner.userId, Date.now(), Date.now());
  database
    .prepare("INSERT INTO HouseholdMembership (id, householdId, userId, role, joinedAt) VALUES (?, ?, ?, 'member', ?)")
    .run(`hm_${Date.now()}`, householdId, member.userId, Date.now());
  database.prepare("UPDATE Vehicle SET householdId = ? WHERE id = ?").run(householdId, sweepCar);
  check(
    "the member can now see the vehicle through the access helper",
    (await garage(member.token)).some((v) => v.id === sweepCar),
  );

  const ownerRowsBefore = logRows(owner.userId, sweepCar).length;
  mark = logSize();
  result = await sweep();
  check("the member gets ONE roll-up notification", result.notificationsSent === 1, json(result));
  const memberRows = logRows(member.userId, sweepCar);
  check(
    "the member's log has the four reminders currently due (the completed oil change is not one)",
    memberRows.length === 4 &&
      [inspection, tires, wipers, cabin].every((id) => memberRows.some((r) => r.reminderId === id)) &&
      !memberRows.some((r) => r.reminderId === oil),
    json(memberRows),
  );
  check("the owner was not notified again", logRows(owner.userId, sweepCar).length === ownerRowsBefore);
  emails = emailsSince(mark, member.email);
  const ownerEmails = emailsSince(mark, owner.email);
  if (emails && ownerEmails) {
    check(
      "one email went to the member, none to the owner",
      emails.length === 1 && emails[0].includes("Sweep Car: 4 services overdue") && ownerEmails.length === 0,
      json({ emails, ownerEmails }),
    );
  } else skip("who the household email went to", "set SERVER_LOG");
  result = await sweep();
  check("sweeping again sends nothing to anyone", result.notificationsSent === 0, json(result));

  // A member who turned reminder emails off is left alone.
  await addReminder(sweepCar, { label: "Brake fluid", intervalMonths: 24, lastDoneAt: daysAgo(900) });
  database
    .prepare(
      "INSERT INTO NotificationPreference (userId, pushEnabled, emailEnabled, remindersEnabled, odometerPromptsEnabled, digestMode, sendHourLocal, updatedAt) VALUES (?, 1, 0, 1, 1, 'daily', 9, ?)",
    )
    .run(member.userId, Date.now());
  mark = logSize();
  result = await sweep();
  emails = emailsSince(mark, member.email);
  check(
    "member with reminder emails OFF gets nothing; the owner still gets the new one",
    result.notificationsSent === 1 && logRows(member.userId, sweepCar).length === 4 && (emails === null || emails.length === 0),
    json({ result, emails }),
  );

  // =====================================================================
  // Item 8a + item 1 — unknown history, then a mistyped service entry
  // =====================================================================
  console.log("\n# item 8a: unknown history is explicit");
  const car = await createVehicle("Rule Car", 85000);
  const base = `/api/v1/vehicles/${car}`;
  const oilChange = await addReminder(car, { label: "Oil change", serviceType: "oil_change", intervalMiles: 5000 });
  let r = await reminder(car, oilChange);
  check(
    "no last-done, no history: no_data, needsLastDone, and NO invented due point",
    r.status === "no_data" && r.needsLastDone === true && r.noDataReason === "last_done_unknown" &&
      r.dueMiles === null && r.dueDate === null && r.milesRemaining === null && r.daysRemaining === null &&
      r.trigger === null && r.detail === "last done unknown",
    json(r),
  );
  check("a no_data reminder is never the garage card's nextDue", (await garage()).find((v) => v.id === car).nextDue === null);

  console.log("\n# item 1: correcting or deleting a service entry un-corrupts its reminder");
  const typo = (await must("POST", `${base}/service`, {
    token: owner.token,
    body: { serviceType: "oil_change", performedAt: new Date().toISOString(), odometer: 185540 },
  }, 201)).id;
  r = await reminder(car, oilChange);
  check("oil change mistyped as 185,540: the reminder counts from it (due 190,540)", r.lastDoneMiles === 185540 && r.dueMiles === 190540, json(r));

  await must("PATCH", `${base}/service/${typo}`, {
    token: owner.token,
    body: { serviceType: "oil_change", performedAt: new Date().toISOString(), odometer: 85540 },
  });
  r = await reminder(car, oilChange);
  check(
    "entry corrected to 85,540: the reminder counts from 85,540 (due 90,540, 5,000 left)",
    r.lastDoneMiles === 85540 && r.dueMiles === 90540 && r.milesRemaining === 5000 && r.lastDoneSource === "service" && r.status === "ok",
    json(r),
  );
  check(
    "the SAVED row was rolled back too, not just the computed view",
    database.prepare("SELECT lastDoneMiles FROM Reminder WHERE id = ?").get(oilChange).lastDoneMiles === 85540,
  );

  await must("DELETE", `${base}/service/${typo}`, { token: owner.token });
  r = await reminder(car, oilChange);
  check(
    "entry deleted (say it was logged on the wrong vehicle): reminder is back to unknown, not stuck",
    r.lastDoneMiles === null && r.lastDoneAt === null && r.status === "no_data" && r.needsLastDone === true,
    json(r),
  );

  // A manual mark that is newer than the service history must survive.
  await must("POST", `${base}/reminders/${oilChange}/complete`, { token: owner.token, body: { miles: 86000 } });
  const older = (await must("POST", `${base}/service`, {
    token: owner.token,
    body: { serviceType: "oil_change", performedAt: daysAgo(30), odometer: 84000 },
  }, 201)).id;
  r = await reminder(car, oilChange);
  check("Mark Done at 86,000 today survives logging an OLDER service (84,000, 30 days ago)", r.lastDoneMiles === 86000 && r.lastDoneSource === "manual", json(r));
  await must("PATCH", `${base}/service/${older}`, { token: owner.token, body: { serviceType: "oil_change", performedAt: daysAgo(30), odometer: 84100 } });
  await must("DELETE", `${base}/service/${older}`, { token: owner.token });
  r = await reminder(car, oilChange);
  check("...and survives that older entry being edited and deleted", r.lastDoneMiles === 86000 && r.dueMiles === 91000, json(r));

  // =====================================================================
  // Item 2 — same answer everywhere; new reminders start from history
  // =====================================================================
  console.log("\n# item 2: a reminder created AFTER its service history");
  await must("POST", `${base}/service`, {
    token: owner.token,
    body: { serviceType: "tire_rotation", performedAt: daysAgo(10), odometer: 84500 },
  }, 201);
  const rotation = await addReminder(car, { label: "Tire rotation", serviceType: "tire_rotation", intervalMiles: 5000 });
  r = await reminder(car, rotation);
  check(
    "created with no last-done: seeded from the logged service (84,500 -> due 89,500, 4,500 left)",
    r.lastDoneMiles === 84500 && r.lastDoneSource === "service" && r.dueMiles === 89500 && r.milesRemaining === 4500 && r.status === "ok" && r.detail === "in 4,500 mi",
    json(r),
  );
  check(
    "the seed was saved on the row",
    database.prepare("SELECT lastDoneMiles FROM Reminder WHERE id = ?").get(rotation).lastDoneMiles === 84500,
  );
  // Blank the saved values, the way a reminder created BEFORE this fix looks.
  database.prepare("UPDATE Reminder SET lastDoneMiles = NULL, lastDoneAt = NULL WHERE id = ?").run(rotation);
  r = await reminder(car, rotation);
  const onDetail = (await detail(car)).reminders.find((x) => x.id === rotation);
  const onCard = (await garage()).find((v) => v.id === car).nextDue;
  check(
    "an old-style row with nothing saved still gets its status from history (this used to be no_data on the phone)",
    r.status === "ok" && r.dueMiles === 89500,
    json(r),
  );
  check("reminders list and vehicle detail return the identical object", json(onDetail) === json(r), json(onDetail));
  check("the garage card's nextDue is that same object (least runway of the two)", json(onCard) === json(r), json(onCard));

  // =====================================================================
  // Item 8b — Mark Done: explicit values, validation, Undo
  // =====================================================================
  console.log("\n# item 8b: mark done with miles + date, and undo");
  const complete = (body) => call("POST", `${base}/reminders/${oilChange}/complete`, { token: owner.token, body });
  let done = await complete({ doneAt: new Date(Date.now() + 3 * DAY).toISOString() });
  check("a doneAt three days in the future is 400", done.status === 400 && done.body.ok === false, json(done));
  const twoDaysAgo = daysAgo(2);
  const before = await reminder(car, oilChange);
  done = await complete({ miles: 87000, doneAt: twoDaysAgo });
  check(
    "explicit miles + date are applied; the response carries previous, applied and the reminder",
    done.status === 200 && done.body.ok === true &&
      done.body.previous.lastDoneMiles === 86000 && done.body.previous.lastDoneAt === before.lastDoneAt &&
      done.body.applied.lastDoneMiles === 87000 && done.body.applied.lastDoneAt === twoDaysAgo && done.body.applied.milesSource === "provided" &&
      done.body.reminder.id === oilChange && done.body.reminder.lastDoneMiles === 87000 && done.body.reminder.dueMiles === 92000,
    json(done),
  );
  const undo = await complete({ restore: done.body.previous });
  check(
    "Undo: sending `previous` back as `restore` puts the old values back",
    undo.status === 200 && undo.body.applied.milesSource === "restored" &&
      undo.body.reminder.lastDoneMiles === 86000 && undo.body.reminder.lastDoneAt === before.lastDoneAt &&
      undo.body.previous.lastDoneMiles === 87000,
    json(undo),
  );
  done = await complete({ restore: { lastDoneMiles: 1, lastDoneAt: null }, miles: 5 });
  check("restore together with miles is 400", done.status === 400, json(done));
  done = await complete({ restore: { lastDoneMiles: 1 } });
  check("restore with a missing key is 400", done.status === 400, json(done));
  done = await complete({});
  check(
    "empty body: today's date and the current odometer, labeled 'observed'",
    done.status === 200 && done.body.applied.lastDoneMiles === 85000 && done.body.applied.milesSource === "observed" &&
      Math.abs(Date.parse(done.body.applied.lastDoneAt) - Date.now()) < 60_000,
    json(done),
  );
  done = await complete({ restore: { lastDoneMiles: null, lastDoneAt: null } });
  check(
    "restore to nulls puts 'last done unknown' back",
    done.status === 200 && done.body.reminder.status === "no_data" && done.body.reminder.needsLastDone === true,
    json(done),
  );

  // =====================================================================
  // Item 3 — one definition of current mileage
  // =====================================================================
  console.log("\n# item 3: current mileage ignores a mistyped reading");
  const insertReading = (miles, recordedAtMs) =>
    database
      .prepare("INSERT INTO OdometerReading (id, vehicleId, miles, recordedAt, source, createdAt) VALUES (?, ?, ?, ?, 'manual', ?)")
      .run(`odo_${miles}_${recordedAtMs}`, car, miles, recordedAtMs, Date.now());
  insertReading(152000, Date.now() - 5 * DAY); // typo HIGH: the old "maximum" rule would pick it
  insertReading(8600, Date.now()); // typo LOW and newest: the old "latest by date" rule would pick it
  let vehicle = (await detail(car)).vehicle;
  const card = (await garage()).find((v) => v.id === car);
  check(
    "detail and garage list both say 85,000 (not 152,000, not 8,600)",
    vehicle.currentMiles === 85000 && card.currentMiles === 85000,
    json({ detail: vehicle.currentMiles, list: card.currentMiles }),
  );
  r = await reminder(car, rotation);
  check("reminder math uses the same 85,000 (4,500 left of 89,500)", r.milesRemaining === 4500, json(r));

  // =====================================================================
  // Item 4 — stale / projected odometer
  // =====================================================================
  console.log("\n# item 4: an old odometer reading is projected, then called stale");
  database.prepare("DELETE FROM OdometerReading WHERE vehicleId = ?").run(car);
  const now = Date.now();
  insertReading(50000, now - 143 * DAY);
  insertReading(53000, now - 83 * DAY); // 3,000 mi in 60 days = 50 mi/day; 83 days ago
  const brakes = await addReminder(car, { label: "Brake pads", intervalMiles: 5000, lastDoneMiles: 51000 }); // due 56,000
  vehicle = (await detail(car)).vehicle;
  const listed = (await garage()).find((v) => v.id === car);
  check(
    "vehicle payload: last reading 53,000, estimate 57,150, flagged as an estimate, with the reading's date",
    vehicle.currentMiles === 53000 && vehicle.estimatedMiles === 57150 && vehicle.mileageIsEstimate === true &&
      vehicle.odometerConfidence === "projected" && Math.abs(Date.parse(vehicle.odometerReadAt) - (now - 83 * DAY)) < 1000,
    json(vehicle),
  );
  check(
    "the garage list carries the same odometer fields",
    listed.currentMiles === 53000 && listed.estimatedMiles === 57150 && listed.mileageIsEstimate === true &&
      listed.odometerConfidence === "projected" && listed.odometerReadAt === vehicle.odometerReadAt,
    json(listed),
  );
  r = await reminder(car, brakes);
  check(
    "the raw reading says 'in 3,000 mi'; the API now says overdue by 1,150 (estimate), flagged",
    r.status === "overdue" && r.milesRemaining === -1150 && r.detail === "overdue by 1,150 mi" &&
      r.mileageIsEstimate === true && r.odometerConfidence === "projected",
    json(r),
  );

  // Push both readings 60 more days into the past: the newest is now 143 days old.
  database.prepare("UPDATE OdometerReading SET recordedAt = recordedAt - ? WHERE vehicleId = ?").run(60 * DAY, car);
  vehicle = (await detail(car)).vehicle;
  r = await reminder(car, brakes);
  check(
    "143 days old: confidence 'stale', no projection",
    vehicle.odometerConfidence === "stale" && vehicle.currentMiles === 53000 && vehicle.estimatedMiles === 53000 && vehicle.mileageIsEstimate === false,
    json(vehicle),
  );
  check(
    "the mileage reminder is NOT a green 'in 3,000 mi': no_data / odometer_stale, due point still given",
    r.status === "no_data" && r.noDataReason === "odometer_stale" && r.milesRemaining === null && r.dueMiles === 56000 &&
      r.mileageIsEstimate === true && r.odometerConfidence === "stale" && r.detail === "update odometer",
    json(r),
  );
  mark = logSize();
  result = await sweep();
  check("the sweep sends an 'update your mileage' prompt for it", result.odometerPrompts >= 1, json(result));
  emails = emailsSince(mark, owner.email);
  if (emails) check("...by email, naming the car", emails.some((e) => e.includes("Update Rule Car's mileage")), json(emails));
  else skip("odometer prompt email text", "set SERVER_LOG");

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(`\nABORTED: ${error.message}`);
  process.exit(1);
});
