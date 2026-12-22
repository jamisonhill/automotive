#!/usr/bin/env node
/*
 * End-to-end check of the mobile API (/api/v1) write endpoints.
 *
 * Talks to a RUNNING server over HTTP — it does not import app code — so it
 * tests exactly what the iPhone app will see. Point it at a throwaway
 * database, never production: it signs up two fresh accounts every run and
 * creates (then archives) a vehicle.
 *
 * Usage:
 *   API=http://localhost:3997 node scripts/check-mobile-api.mjs
 *
 * Optional:
 *   SCRATCH_DB=/absolute/path/to/dev.sqlite
 *       Path to the SQLite file the server is using. When set, the script
 *       also (a) confirms archived rows are still physically in the database
 *       and (b) grants the second user viewer / member access directly in the
 *       database to test the role rules. Without it those checks print SKIP.
 *   SCRATCH_DATA_DIR=/absolute/path/to/data
 *       The server's DATA_DIR. With SCRATCH_DB, also checks that deleting a
 *       service entry removes its receipt file from DATA_DIR/receipts.
 *
 * Prints PASS / FAIL per check and exits non-zero if anything failed.
 * No dependencies: Node's built-in fetch (and node:sqlite for SCRATCH_DB).
 *
 * What could go wrong running it: the signup route is rate-limited per IP
 * (10/hour, in memory), so after about five runs against one server process
 * signups start returning 429 — restart the dev server to reset.
 */

const API = (process.env.API ?? "http://localhost:3997").replace(/\/$/, "");
const SCRATCH_DB = process.env.SCRATCH_DB ?? null;

let passed = 0;
let failed = 0;
let skipped = 0;

/** Record one check. `detail` is printed only on failure. */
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

/**
 * One HTTP call. Returns { status, body } where body is parsed JSON when the
 * response is JSON, else the raw text (the "no access" 404 is plain text).
 */
async function call(method, path, { token, body, rawBody } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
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

const show = (result) => `${result.status} ${JSON.stringify(result.body)}`.slice(0, 300);

/** Expect a status (and optionally a predicate on the body). */
function expect(name, result, status, predicate = () => true) {
  let ok = result.status === status;
  if (ok) {
    try {
      ok = Boolean(predicate(result.body));
    } catch {
      ok = false;
    }
  }
  check(name, ok, show(result));
  return result;
}

/** A validation failure: 400 with the { ok: false, message } envelope. */
function expect400(name, result, messageIncludes) {
  return expect(
    name,
    result,
    400,
    (b) =>
      b.ok === false &&
      typeof b.message === "string" &&
      b.message.length > 0 &&
      (!messageIncludes || b.message.includes(messageIncludes)),
  );
}

/** An unknown-entry 404: JSON envelope (the vehicle itself is accessible). */
const expect404 = (name, result) => expect(name, result, 404, (b) => b.ok === false && typeof b.message === "string");
/** A no-access 404 — any body; must not be distinguishable by status. */
const expectNoAccess = (name, result) => expect(name, result, 404);
const expect401 = (name, result) => expect(name, result, 401, (b) => b.ok === false);

async function signUp(label) {
  const email = `check-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", {
    body: { email, password: "Check-mobile-api-9xQ!" },
  });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Signup failed for ${email}: ${show(result)}`);
  }
  if (!result.body.accessToken) throw new Error(`Signup returned no accessToken: ${show(result)}`);
  return { email, token: result.body.accessToken, userId: result.body.user?.id ?? null };
}

/** Open the scratch SQLite file, or null when SCRATCH_DB isn't set/usable. */
async function openDatabase() {
  if (!SCRATCH_DB) return null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return new DatabaseSync(SCRATCH_DB);
  } catch (error) {
    console.log(`NOTE  could not open SCRATCH_DB (${error.message}); database checks will be skipped`);
    return null;
  }
}

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const MISSING = "does-not-exist";

async function main() {
  console.log(`Checking ${API}\n`);
  const database = await openDatabase();

  const owner = await signUp("owner");
  const stranger = await signUp("stranger");
  check("signup returns access tokens for two users", Boolean(owner.token && stranger.token));

  // ---------------------------------------------------------------------
  // Identity never comes from a request header.
  // The proxy that strips a client-sent `x-user-id` does not run on paths that
  // look like static files (anything ending .png, .jpg, …), so these requests
  // reach the app with the header intact. With no cookie or token they must be
  // treated as signed out, not as the user named in the header.
  // ---------------------------------------------------------------------
  if (owner.userId) {
    const spoofed = { "x-user-id": owner.userId };
    const apiReply = await fetch(`${API}/api/v1/vehicles/x.png`, { headers: spoofed });
    check("spoofed x-user-id on an API path the proxy skips -> 401", apiReply.status === 401, `status ${apiReply.status}`);
    const pageReply = await fetch(`${API}/vehicles/x.png`, { headers: spoofed, redirect: "manual" });
    check(
      "spoofed x-user-id on a page path the proxy skips -> redirect to /login",
      pageReply.status === 307 && (pageReply.headers.get("location") ?? "").includes("/login"),
      `status ${pageReply.status} location ${pageReply.headers.get("location")}`,
    );
  } else {
    skip("spoofed x-user-id checks", "signup did not return a user id");
  }

  // ---------------------------------------------------------------------
  // Vehicle + baseline mileage
  // ---------------------------------------------------------------------
  const created = expect(
    "POST /vehicles creates a vehicle",
    await call("POST", "/api/v1/vehicles", {
      token: owner.token,
      body: { nickname: "Check Car", year: 2015, make: "Honda", model: "Civic", currentMiles: 50000 },
    }),
    201,
    (b) => b.ok === true && b.vehicle.id,
  );
  const vehicleId = created.body.vehicle.id;
  const base = `/api/v1/vehicles/${vehicleId}`;
  const detail = async () => (await call("GET", base, { token: owner.token })).body;

  // ---------------------------------------------------------------------
  // 1. Service types
  // ---------------------------------------------------------------------
  console.log("\n# service-types");
  const types = expect(
    "GET /service-types returns the catalog",
    await call("GET", "/api/v1/service-types", { token: owner.token }),
    200,
    (b) => Array.isArray(b.types) && b.types.length > 10,
  ).body.types;
  check(
    "service-types: first is oil_change with the documented shape",
    types[0].id === "oil_change" &&
      types[0].label === "Oil change" &&
      types[0].category === "routine" &&
      types[0].defaultWarrantyMonths === null,
    JSON.stringify(types[0]),
  );
  check("service-types: includes custom (last)", types.at(-1).id === "custom");
  check(
    "service-types: battery has defaultWarrantyMonths 36",
    types.find((t) => t.id === "battery")?.defaultWarrantyMonths === 36,
  );
  expect401("GET /service-types without a token is 401", await call("GET", "/api/v1/service-types"));

  // ---------------------------------------------------------------------
  // 4a. Reminders: create + list (done before service so we can watch one advance)
  // ---------------------------------------------------------------------
  console.log("\n# reminders");
  const oilReminder = expect(
    "POST /reminders creates an Oil change reminder",
    await call("POST", `${base}/reminders`, {
      token: owner.token,
      body: {
        label: "Oil change",
        serviceType: "oil_change",
        intervalMiles: 5000,
        intervalMonths: 6,
        lastDoneMiles: 40000,
        lastDoneAt: daysAgo(400),
      },
    }),
    201,
    (b) => b.ok === true && typeof b.id === "string",
  ).body.id;
  const inspectionReminder = expect(
    "POST /reminders creates a months-only reminder (nulls accepted for omitted fields)",
    await call("POST", `${base}/reminders`, {
      token: owner.token,
      body: {
        label: "State inspection",
        serviceType: null,
        intervalMiles: null,
        intervalMonths: 12,
        lastDoneMiles: null,
        lastDoneAt: daysAgo(500),
        notes: null,
      },
    }),
    201,
  ).body.id;
  const pausedReminder = expect(
    "POST /reminders creates a paused reminder",
    await call("POST", `${base}/reminders`, {
      token: owner.token,
      body: { label: "Paused thing", intervalMiles: 1000, lastDoneMiles: 1, isActive: false },
    }),
    201,
  ).body.id;

  expect400(
    "POST /reminders with no interval is 400 with the documented message",
    await call("POST", `${base}/reminders`, { token: owner.token, body: { label: "No interval" } }),
    "Set at least one interval (miles or months).",
  );
  expect400(
    "POST /reminders with a blank label is 400",
    await call("POST", `${base}/reminders`, { token: owner.token, body: { label: " ", intervalMiles: 100 } }),
  );
  expect400(
    "POST /reminders with intervalMiles 0 is 400",
    await call("POST", `${base}/reminders`, { token: owner.token, body: { label: "x", intervalMiles: 0 } }),
  );
  expect400(
    "POST /reminders with a non-JSON body is 400",
    await call("POST", `${base}/reminders`, { token: owner.token, rawBody: "not json" }),
  );
  expect401("POST /reminders without a token is 401", await call("POST", `${base}/reminders`, { body: {} }));
  expectNoAccess(
    "POST /reminders as a user with no access is 404",
    await call("POST", `${base}/reminders`, { token: stranger.token, body: { label: "x", intervalMiles: 100 } }),
  );
  expectNoAccess(
    "POST /reminders on an unknown vehicle is 404",
    await call("POST", `/api/v1/vehicles/${MISSING}/reminders`, {
      token: owner.token,
      body: { label: "x", intervalMiles: 100 },
    }),
  );

  const listReminders = async () => (await call("GET", `${base}/reminders`, { token: owner.token })).body.reminders;
  const firstList = expect(
    "GET /reminders lists all three, including the paused one",
    await call("GET", `${base}/reminders`, { token: owner.token }),
    200,
    (b) => b.reminders.length === 3,
  ).body.reminders;
  const reminderKeys = [
    "detail", "id", "intervalMiles", "intervalMonths", "isActive", "label",
    "lastDoneAt", "lastDoneMiles", "notes", "serviceType", "status",
  ];
  check(
    "GET /reminders: each item has exactly the documented fields",
    firstList.every((r) => JSON.stringify(Object.keys(r).sort()) === JSON.stringify(reminderKeys)),
    JSON.stringify(Object.keys(firstList[0]).sort()),
  );
  check("GET /reminders: paused reminder is sorted last", firstList.at(-1).id === pausedReminder && firstList.at(-1).isActive === false);
  const oilBefore = firstList.find((r) => r.id === oilReminder);
  check(
    "GET /reminders: Oil change starts overdue (due at 45,000, car at 50,000)",
    oilBefore.status === "overdue" && oilBefore.detail === "overdue by 5000 mi",
    JSON.stringify(oilBefore),
  );
  check(
    "GET /reminders: both overdue reminders come before anything else",
    firstList[0].status === "overdue" && firstList[1].status === "overdue",
  );
  const detailBefore = await detail();
  const oilOnDetail = detailBefore.reminders.find((r) => r.id === oilReminder);
  check(
    "reminder status/detail match the vehicle-detail route",
    oilOnDetail && oilOnDetail.status === oilBefore.status && oilOnDetail.detail === oilBefore.detail,
    JSON.stringify(oilOnDetail),
  );
  expect401("GET /reminders without a token is 401", await call("GET", `${base}/reminders`));
  expectNoAccess("GET /reminders as a user with no access is 404", await call("GET", `${base}/reminders`, { token: stranger.token }));
  expectNoAccess("GET /reminders on an unknown vehicle is 404", await call("GET", `/api/v1/vehicles/${MISSING}/reminders`, { token: owner.token }));

  // ---------------------------------------------------------------------
  // 2. Service entries
  // ---------------------------------------------------------------------
  console.log("\n# service");
  // performedAt is "now" (not back-dated) so this entry's odometer reading is
  // the newest one and therefore shows up as the vehicle's currentMiles.
  const serviceBody = {
    serviceType: "oil_change",
    performedAt: new Date().toISOString(),
    odometer: 50500,
    totalCost: 64.5,
    partsCost: 40,
    laborCost: 24.5,
    diy: false,
    shopName: "Quick Lube",
    notes: "0W-20",
  };
  const serviceId = expect(
    "POST /service creates an oil_change entry",
    await call("POST", `${base}/service`, { token: owner.token, body: serviceBody }),
    201,
    (b) => b.ok === true && typeof b.id === "string",
  ).body.id;

  const oilAfterService = (await listReminders()).find((r) => r.id === oilReminder);
  check(
    "side effect: the oil_change entry advanced the Oil change reminder",
    oilAfterService.lastDoneMiles === 50500 &&
      oilAfterService.lastDoneAt === serviceBody.performedAt &&
      oilAfterService.status === "ok",
    JSON.stringify(oilAfterService),
  );
  check(
    "side effect: the service entry created an odometer reading (currentMiles 50,500)",
    (await detail()).vehicle.currentMiles === 50500,
  );

  const serviceEntry = expect(
    "GET /service/:id returns the entry",
    await call("GET", `${base}/service/${serviceId}`, { token: owner.token }),
    200,
    (b) => b.entry.id === serviceId,
  ).body.entry;
  check(
    "GET /service/:id: documented fields, label + category derived from the catalog",
    JSON.stringify(Object.keys(serviceEntry).sort()) ===
      JSON.stringify([
        "category", "customLabel", "diy", "id", "label", "laborCost", "notes", "odometer",
        "partsCost", "performedAt", "serviceType", "shopName", "totalCost",
      ]) &&
      serviceEntry.label === "Oil change" &&
      serviceEntry.category === "routine" &&
      serviceEntry.customLabel === null &&
      serviceEntry.performedAt === serviceBody.performedAt &&
      serviceEntry.odometer === 50500 &&
      serviceEntry.totalCost === 64.5 &&
      serviceEntry.diy === false &&
      serviceEntry.shopName === "Quick Lube",
    JSON.stringify(serviceEntry),
  );

  const batteryId = expect(
    "POST /service with only required fields (battery) is 201",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "battery", performedAt: daysAgo(30), odometer: 49000 },
    }),
    201,
  ).body.id;
  const batteryEntry = (await call("GET", `${base}/service/${batteryId}`, { token: owner.token })).body.entry;
  check(
    "POST /service: category derived (battery -> repair), diy defaults false, absent values null",
    batteryEntry.category === "repair" &&
      batteryEntry.diy === false &&
      batteryEntry.totalCost === null &&
      batteryEntry.shopName === null &&
      batteryEntry.notes === null,
    JSON.stringify(batteryEntry),
  );

  const customId = expect(
    "POST /service custom with a label is 201",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "custom", customLabel: "Ceramic coat", performedAt: daysAgo(10), odometer: 49050, diy: true },
    }),
    201,
  ).body.id;
  const customEntry = (await call("GET", `${base}/service/${customId}`, { token: owner.token })).body.entry;
  check(
    "custom entry: label is the custom label, category routine, diy true",
    customEntry.label === "Ceramic coat" && customEntry.customLabel === "Ceramic coat" && customEntry.category === "routine" && customEntry.diy === true,
    JSON.stringify(customEntry),
  );

  expect400(
    "POST /service custom without customLabel is 400",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "custom", performedAt: daysAgo(1), odometer: 50000 },
    }),
    "Custom label",
  );
  expect400(
    "POST /service with a string odometer is 400 (JSON numbers only)",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "oil_change", performedAt: daysAgo(1), odometer: "50000" },
    }),
    "odometer",
  );
  expect400(
    "POST /service with a negative cost is 400",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "oil_change", performedAt: daysAgo(1), odometer: 50000, totalCost: -1 },
    }),
  );
  expect400(
    "POST /service with a missing performedAt is 400",
    await call("POST", `${base}/service`, { token: owner.token, body: { serviceType: "oil_change", odometer: 50000 } }),
    "performedAt",
  );
  expect400(
    "POST /service with an unparseable date is 400",
    await call("POST", `${base}/service`, {
      token: owner.token,
      body: { serviceType: "oil_change", performedAt: "yesterday-ish", odometer: 50000 },
    }),
  );
  expect401("POST /service without a token is 401", await call("POST", `${base}/service`, { body: serviceBody }));
  expectNoAccess("POST /service as a user with no access is 404", await call("POST", `${base}/service`, { token: stranger.token, body: serviceBody }));
  expectNoAccess("POST /service on an unknown vehicle is 404", await call("POST", `/api/v1/vehicles/${MISSING}/service`, { token: owner.token, body: serviceBody }));

  expect404("GET /service/:id unknown id is 404", await call("GET", `${base}/service/${MISSING}`, { token: owner.token }));
  expect401("GET /service/:id without a token is 401", await call("GET", `${base}/service/${serviceId}`));
  expectNoAccess("GET /service/:id as a user with no access is 404", await call("GET", `${base}/service/${serviceId}`, { token: stranger.token }));

  // Seed web-only fields + a receipt file directly, to prove PATCH leaves them
  // alone and DELETE cleans the receipt up. Needs database access.
  if (database) {
    database
      .prepare("UPDATE ServiceEntry SET partBrand = 'Mobil 1', warrantyMonths = 12, oilViscosity = '0W-20', category = 'inspection', receiptPath = 'kept-receipt.pdf' WHERE id = ?")
      .run(serviceId);
  }

  const patchedService = { ...serviceBody, odometer: 50600, totalCost: 70, shopName: null, notes: "Edited" };
  delete patchedService.partsCost; // omitted -> cleared
  expect(
    "PATCH /service/:id updates the entry",
    await call("PATCH", `${base}/service/${serviceId}`, { token: owner.token, body: patchedService }),
    200,
    (b) => b.ok === true,
  );
  const serviceAfterPatch = (await call("GET", `${base}/service/${serviceId}`, { token: owner.token })).body.entry;
  check(
    "PATCH /service/:id: body fields overwritten, omitted/null optionals cleared",
    serviceAfterPatch.odometer === 50600 &&
      serviceAfterPatch.totalCost === 70 &&
      serviceAfterPatch.partsCost === null &&
      serviceAfterPatch.laborCost === 24.5 &&
      serviceAfterPatch.shopName === null &&
      serviceAfterPatch.notes === "Edited",
    JSON.stringify(serviceAfterPatch),
  );
  check(
    "side effect: PATCH /service moved the linked odometer reading and the reminder",
    (await detail()).vehicle.currentMiles === 50600 &&
      (await listReminders()).find((r) => r.id === oilReminder).lastDoneMiles === 50600,
  );
  if (database) {
    const row = database.prepare("SELECT partBrand, warrantyMonths, oilViscosity, category, receiptPath FROM ServiceEntry WHERE id = ?").get(serviceId);
    check(
      "PATCH /service/:id leaves receipt, parts, warranty, oil fields and an unchanged type's category untouched",
      row.partBrand === "Mobil 1" && row.warrantyMonths === 12 && row.oilViscosity === "0W-20" && row.category === "inspection" && row.receiptPath === "kept-receipt.pdf",
      JSON.stringify(row),
    );
    const odometerRows = database.prepare("SELECT COUNT(*) AS n FROM OdometerReading WHERE sourceId = ? AND source = 'service'").get(serviceId);
    check("service entry has exactly one linked odometer reading", odometerRows.n === 1, JSON.stringify(odometerRows));
    database.prepare("UPDATE ServiceEntry SET receiptPath = NULL WHERE id = ?").run(serviceId);
  } else {
    skip("PATCH /service/:id leaves web-only fields untouched", "set SCRATCH_DB");
  }

  expect400(
    "PATCH /service/:id with invalid body is 400",
    await call("PATCH", `${base}/service/${serviceId}`, { token: owner.token, body: { ...serviceBody, odometer: -5 } }),
  );
  expect400(
    "PATCH /service/:id to custom without a label is 400",
    await call("PATCH", `${base}/service/${serviceId}`, { token: owner.token, body: { ...serviceBody, serviceType: "custom" } }),
  );
  expect404("PATCH /service/:id unknown id is 404", await call("PATCH", `${base}/service/${MISSING}`, { token: owner.token, body: serviceBody }));
  expect401("PATCH /service/:id without a token is 401", await call("PATCH", `${base}/service/${serviceId}`, { body: serviceBody }));
  expectNoAccess("PATCH /service/:id as a user with no access is 404", await call("PATCH", `${base}/service/${serviceId}`, { token: stranger.token, body: serviceBody }));

  expect401("DELETE /service/:id without a token is 401", await call("DELETE", `${base}/service/${customId}`));
  expectNoAccess("DELETE /service/:id as a user with no access is 404", await call("DELETE", `${base}/service/${customId}`, { token: stranger.token }));
  expect404("DELETE /service/:id unknown id is 404", await call("DELETE", `${base}/service/${MISSING}`, { token: owner.token }));
  expect("DELETE /service/:id deletes the entry", await call("DELETE", `${base}/service/${customId}`, { token: owner.token }), 200, (b) => b.ok === true);
  expect404("GET /service/:id after delete is 404", await call("GET", `${base}/service/${customId}`, { token: owner.token }));
  if (database) {
    const leftovers = database.prepare("SELECT COUNT(*) AS n FROM OdometerReading WHERE sourceId = ?").get(customId);
    check("DELETE /service/:id removed its linked odometer reading", leftovers.n === 0, JSON.stringify(leftovers));
  } else {
    skip("DELETE /service/:id removed its linked odometer reading", "set SCRATCH_DB");
  }

  // ---------------------------------------------------------------------
  // 3. Fuel entries
  // ---------------------------------------------------------------------
  console.log("\n# fuel");
  // Three full fills, 300 miles apart, 10 gallons each -> 30 mpg for #2 and #3.
  // The odometers sit BELOW the vehicle's 50,000 reading from today because
  // these fills are dated in the past: the API now refuses a back-dated
  // reading that is higher than a later one (code "odometer_suspect").
  const fuelBodies = [
    { filledAt: daysAgo(1.5), odometer: 49100, gallons: 10, pricePerGallon: 3.5 },
    { filledAt: daysAgo(1.0), odometer: 49400, gallons: 10, pricePerGallon: 3.5, station: "Shell" },
    { filledAt: daysAgo(0.5), odometer: 49700, gallons: 10, totalCost: 36 },
  ];
  const fuelIds = [];
  for (const [index, body] of fuelBodies.entries()) {
    const result = expect(
      `POST /fuel (existing route) creates fill-up ${index + 1}`,
      await call("POST", `${base}/fuel`, { token: owner.token, body }),
      200,
      (b) => b.ok === true && b.id,
    );
    fuelIds.push(result.body.id);
  }
  const getFuel = async (id) => (await call("GET", `${base}/fuel/${id}`, { token: owner.token })).body.entry;

  const secondFill = expect(
    "GET /fuel/:id returns the entry",
    await call("GET", `${base}/fuel/${fuelIds[1]}`, { token: owner.token }),
    200,
    (b) => b.entry.id === fuelIds[1],
  ).body.entry;
  check(
    "GET /fuel/:id: documented fields, tripMpg 30, derived totalCost 35",
    JSON.stringify(Object.keys(secondFill).sort()) ===
      JSON.stringify([
        "filledAt", "gallons", "id", "missedFill", "notes", "odometer", "partialFill",
        "pricePerGallon", "station", "totalCost", "tripMpg",
      ]) &&
      secondFill.tripMpg === 30 &&
      secondFill.totalCost === 35 &&
      secondFill.station === "Shell" &&
      secondFill.notes === null &&
      secondFill.partialFill === false,
    JSON.stringify(secondFill),
  );
  check("fill-up 3 starts at 30 mpg", (await getFuel(fuelIds[2])).tripMpg === 30);

  expect404("GET /fuel/:id unknown id is 404", await call("GET", `${base}/fuel/${MISSING}`, { token: owner.token }));
  expect401("GET /fuel/:id without a token is 401", await call("GET", `${base}/fuel/${fuelIds[1]}`));
  expectNoAccess("GET /fuel/:id as a user with no access is 404", await call("GET", `${base}/fuel/${fuelIds[1]}`, { token: stranger.token }));

  // Edit gallons 10 -> 12: 300 mi / 12 gal = 25 mpg; total re-derived from $/gal.
  const fuelPatch = { filledAt: fuelBodies[1].filledAt, odometer: 49400, gallons: 12, pricePerGallon: 3.5, station: "Shell", notes: "topped off" };
  expect("PATCH /fuel/:id updates the fill-up", await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: owner.token, body: fuelPatch }), 200, (b) => b.ok === true);
  const secondAfterPatch = await getFuel(fuelIds[1]);
  check(
    "side effect: editing gallons changed tripMpg (30 -> 25) and re-derived totalCost (42)",
    secondAfterPatch.tripMpg === 25 && secondAfterPatch.gallons === 12 && secondAfterPatch.totalCost === 42 && secondAfterPatch.notes === "topped off",
    JSON.stringify(secondAfterPatch),
  );

  // Derive $/gal from totalCost, and move the odometer: later fill must follow.
  expect(
    "PATCH /fuel/:id with totalCost only derives pricePerGallon",
    await call("PATCH", `${base}/fuel/${fuelIds[1]}`, {
      token: owner.token,
      body: { filledAt: fuelBodies[1].filledAt, odometer: 49500, gallons: 10, totalCost: 40, pricePerGallon: null },
    }),
    200,
  );
  const secondAfterMove = await getFuel(fuelIds[1]);
  check(
    "PATCH /fuel/:id: pricePerGallon derived (4), station cleared when omitted, tripMpg 40",
    secondAfterMove.pricePerGallon === 4 && secondAfterMove.station === null && secondAfterMove.tripMpg === 40,
    JSON.stringify(secondAfterMove),
  );
  check(
    "side effect: editing a fill-up's odometer recomputed the NEXT fill-up (30 -> 20 mpg)",
    (await getFuel(fuelIds[2])).tripMpg === 20,
  );
  expect(
    "PATCH /fuel/:id marking it a partial fill is 200",
    await call("PATCH", `${base}/fuel/${fuelIds[1]}`, {
      token: owner.token,
      body: { filledAt: fuelBodies[1].filledAt, odometer: 49500, gallons: 10, partialFill: true },
    }),
    200,
  );
  check(
    "side effect: a partial fill has no tripMpg and its gallons roll into the next fill (600 mi / 20 gal = 30)",
    (await getFuel(fuelIds[1])).tripMpg === null && (await getFuel(fuelIds[2])).tripMpg === 30,
  );
  // Put it back to a plain full fill at 49,400 for the delete check below.
  await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: owner.token, body: { ...fuelBodies[1] } });
  check("fill-ups restored to 30 mpg each", (await getFuel(fuelIds[1])).tripMpg === 30 && (await getFuel(fuelIds[2])).tripMpg === 30);

  expect400(
    "PATCH /fuel/:id with zero gallons is 400",
    await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: owner.token, body: { ...fuelBodies[1], gallons: 0 } }),
    "gallons",
  );
  expect400(
    "PATCH /fuel/:id with a string boolean is 400",
    await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: owner.token, body: { ...fuelBodies[1], partialFill: "on" } }),
  );
  expect400(
    "PATCH /fuel/:id missing filledAt is 400",
    await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: owner.token, body: { odometer: 1, gallons: 1 } }),
  );
  expect404("PATCH /fuel/:id unknown id is 404", await call("PATCH", `${base}/fuel/${MISSING}`, { token: owner.token, body: fuelBodies[1] }));
  expect401("PATCH /fuel/:id without a token is 401", await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { body: fuelBodies[1] }));
  expectNoAccess("PATCH /fuel/:id as a user with no access is 404", await call("PATCH", `${base}/fuel/${fuelIds[1]}`, { token: stranger.token, body: fuelBodies[1] }));

  expect401("DELETE /fuel/:id without a token is 401", await call("DELETE", `${base}/fuel/${fuelIds[1]}`));
  expectNoAccess("DELETE /fuel/:id as a user with no access is 404", await call("DELETE", `${base}/fuel/${fuelIds[1]}`, { token: stranger.token }));
  expect404("DELETE /fuel/:id unknown id is 404", await call("DELETE", `${base}/fuel/${MISSING}`, { token: owner.token }));
  expect("DELETE /fuel/:id deletes the fill-up", await call("DELETE", `${base}/fuel/${fuelIds[1]}`, { token: owner.token }), 200, (b) => b.ok === true);
  expect404("GET /fuel/:id after delete is 404", await call("GET", `${base}/fuel/${fuelIds[1]}`, { token: owner.token }));
  check(
    "side effect: deleting a fill-up recomputed the next one (600 mi / 10 gal = 60 mpg)",
    (await getFuel(fuelIds[2])).tripMpg === 60,
  );

  // ---------------------------------------------------------------------
  // 4b. Reminders: edit, complete, delete
  // ---------------------------------------------------------------------
  console.log("\n# reminders (edit / complete / delete)");
  const reminderPatch = { label: "Annual inspection", intervalMonths: 12, lastDoneAt: daysAgo(500), notes: "Bring registration", isActive: true };
  expect("PATCH /reminders/:id updates the reminder", await call("PATCH", `${base}/reminders/${inspectionReminder}`, { token: owner.token, body: reminderPatch }), 200, (b) => b.ok === true);
  const inspectionAfterPatch = (await listReminders()).find((r) => r.id === inspectionReminder);
  check(
    "PATCH /reminders/:id: fields saved, still overdue",
    inspectionAfterPatch.label === "Annual inspection" && inspectionAfterPatch.notes === "Bring registration" && inspectionAfterPatch.status === "overdue" && inspectionAfterPatch.detail.startsWith("overdue by"),
    JSON.stringify(inspectionAfterPatch),
  );
  expect400(
    "PATCH /reminders/:id with no interval is 400 with the documented message",
    await call("PATCH", `${base}/reminders/${inspectionReminder}`, { token: owner.token, body: { label: "x" } }),
    "Set at least one interval (miles or months).",
  );
  expect404("PATCH /reminders/:id unknown id is 404", await call("PATCH", `${base}/reminders/${MISSING}`, { token: owner.token, body: reminderPatch }));
  expect401("PATCH /reminders/:id without a token is 401", await call("PATCH", `${base}/reminders/${inspectionReminder}`, { body: reminderPatch }));
  expectNoAccess("PATCH /reminders/:id as a user with no access is 404", await call("PATCH", `${base}/reminders/${inspectionReminder}`, { token: stranger.token, body: reminderPatch }));

  const completePath = `${base}/reminders/${inspectionReminder}/complete`;
  expect400("POST /complete with negative miles is 400", await call("POST", completePath, { token: owner.token, body: { miles: -1 } }), "miles");
  expect400("POST /complete with a bad date is 400", await call("POST", completePath, { token: owner.token, body: { doneAt: "nope" } }));
  expect404("POST /complete unknown reminder is 404", await call("POST", `${base}/reminders/${MISSING}/complete`, { token: owner.token, body: {} }));
  expect401("POST /complete without a token is 401", await call("POST", completePath, { body: {} }));
  expectNoAccess("POST /complete as a user with no access is 404", await call("POST", completePath, { token: stranger.token, body: {} }));
  const beforeComplete = Date.now();
  expect("POST /complete with an empty body marks the reminder done", await call("POST", completePath, { token: owner.token, body: {} }), 200, (b) => b.ok === true);
  const inspectionAfterComplete = (await listReminders()).find((r) => r.id === inspectionReminder);
  const currentMilesNow = (await detail()).vehicle.currentMiles;
  check(
    "side effect: complete changed status overdue -> ok, lastDoneAt ~now, lastDoneMiles = current mileage",
    inspectionAfterComplete.status === "ok" &&
      Math.abs(Date.parse(inspectionAfterComplete.lastDoneAt) - beforeComplete) < 60_000 &&
      inspectionAfterComplete.lastDoneMiles === currentMilesNow,
    `${JSON.stringify(inspectionAfterComplete)} currentMiles=${currentMilesNow}`,
  );
  const explicitDoneAt = daysAgo(3);
  expect("POST /complete with explicit doneAt + miles is 200", await call("POST", completePath, { token: owner.token, body: { doneAt: explicitDoneAt, miles: 51234 } }), 200);
  const inspectionExplicit = (await listReminders()).find((r) => r.id === inspectionReminder);
  check(
    "POST /complete stores the explicit doneAt and miles",
    inspectionExplicit.lastDoneAt === explicitDoneAt && inspectionExplicit.lastDoneMiles === 51234,
    JSON.stringify(inspectionExplicit),
  );
  expect("POST /complete with no body at all is 200", await call("POST", completePath, { token: owner.token }), 200);

  expect401("DELETE /reminders/:id without a token is 401", await call("DELETE", `${base}/reminders/${pausedReminder}`));
  expectNoAccess("DELETE /reminders/:id as a user with no access is 404", await call("DELETE", `${base}/reminders/${pausedReminder}`, { token: stranger.token }));
  expect404("DELETE /reminders/:id unknown id is 404", await call("DELETE", `${base}/reminders/${MISSING}`, { token: owner.token }));
  expect("DELETE /reminders/:id deletes the reminder", await call("DELETE", `${base}/reminders/${pausedReminder}`, { token: owner.token }), 200, (b) => b.ok === true);
  check("GET /reminders no longer lists the deleted reminder", !(await listReminders()).some((r) => r.id === pausedReminder));

  // ---------------------------------------------------------------------
  // 5. Odometer
  // ---------------------------------------------------------------------
  console.log("\n# odometer");
  expect400("POST /odometer with negative miles is 400", await call("POST", `${base}/odometer`, { token: owner.token, body: { miles: -1 } }), "miles");
  expect400("POST /odometer with fractional miles is 400", await call("POST", `${base}/odometer`, { token: owner.token, body: { miles: 10.5 } }));
  expect400("POST /odometer with no miles is 400", await call("POST", `${base}/odometer`, { token: owner.token, body: {} }));
  expect401("POST /odometer without a token is 401", await call("POST", `${base}/odometer`, { body: { miles: 1 } }));
  expectNoAccess("POST /odometer as a user with no access is 404", await call("POST", `${base}/odometer`, { token: stranger.token, body: { miles: 1 } }));
  expectNoAccess("POST /odometer on an unknown vehicle is 404", await call("POST", `/api/v1/vehicles/${MISSING}/odometer`, { token: owner.token, body: { miles: 1 } }));
  expect("POST /odometer records a reading", await call("POST", `${base}/odometer`, { token: owner.token, body: { miles: 52345 } }), 201, (b) => b.ok === true);
  check("side effect: odometer post changed currentMiles on the vehicle detail (52,345)", (await detail()).vehicle.currentMiles === 52345);
  expect(
    "POST /odometer with an explicit past recordedAt is 201",
    await call("POST", `${base}/odometer`, { token: owner.token, body: { miles: 48000, recordedAt: daysAgo(90) } }),
    201,
  );
  check("a back-dated reading does not change currentMiles", (await detail()).vehicle.currentMiles === 52345);

  // ---------------------------------------------------------------------
  // 7. Timeline item fields
  // ---------------------------------------------------------------------
  console.log("\n# timeline");
  const timeline = expect(
    "GET /timeline returns items and the vehicles array",
    await call("GET", "/api/v1/timeline", { token: owner.token }),
    200,
    (b) => b.items.length >= 4 && Array.isArray(b.vehicles) && b.vehicles.some((v) => v.id === vehicleId),
  ).body;
  const timelineItemOk = (item) =>
    item.vehicleId === vehicleId &&
    item.vehicleName === "Check Car" &&
    typeof item.entryId === "string" &&
    item.id === `${item.kind}_${item.entryId}` &&
    ["title", "subtitle", "at", "miles", "byName", "kind"].every((key) => key in item);
  check("timeline: every item has vehicleId, vehicleName, entryId (= id without prefix) and the old fields", timeline.items.every(timelineItemOk), JSON.stringify(timeline.items[0]));
  check(
    "timeline: entryId opens the entry (service + fuel)",
    timeline.items.some((i) => i.kind === "service" && i.entryId === serviceId) && timeline.items.some((i) => i.kind === "fuel" && i.entryId === fuelIds[2]),
  );
  const detailTimeline = (await detail()).timeline;
  check("vehicle-detail timeline items carry the same three fields", detailTimeline.length > 0 && detailTimeline.every(timelineItemOk), JSON.stringify(detailTimeline[0]));
  check("timeline: a user with no vehicles gets nothing from this vehicle", (await call("GET", "/api/v1/timeline", { token: stranger.token })).body.items.length === 0);

  // ---------------------------------------------------------------------
  // 8. Fuel math, insights, odometer sanity, idempotency
  // Uses two fresh vehicles on the second account so the numbers are exact.
  // ---------------------------------------------------------------------
  console.log("\n# fuel math + insights");
  const mathUser = stranger.token;
  const newVehicle = async (nickname) =>
    expect(
      `POST /vehicles creates "${nickname}"`,
      await call("POST", "/api/v1/vehicles", { token: mathUser, body: { nickname, year: 2019, make: "Honda", model: "CR-V" } }),
      201,
    ).body.vehicle.id;
  const postFuel = (vehicle, body) => call("POST", `/api/v1/vehicles/${vehicle}/fuel`, { token: mathUser, body });
  const fuelEntry = async (vehicle, id) => (await call("GET", `/api/v1/vehicles/${vehicle}/fuel/${id}`, { token: mathUser })).body.entry;
  const insightFor = async (vehicle) =>
    (await call("GET", "/api/v1/insights", { token: mathUser })).body.insights.find((i) => i.id === vehicle);
  const full = (days, odometer, gallons, totalCost, extra = {}) => ({ filledAt: daysAgo(days), odometer, gallons, totalCost, ...extra });

  // --- Vehicle A: cost per mile, average MPG, all-time vs 12 months -------
  const carA = await newVehicle("Math A");
  const a1 = (await postFuel(carA, full(20, 10000, 12, 50))).body.id;
  const a2 = (await postFuel(carA, full(13, 10300, 10, 50))).body.id;
  let insight = await insightFor(carA);
  check(
    "insights: two full $50 fills 300 mi apart -> costPerMile 0.167 (was 0.33), avgMpg 30, totalSpent 100, fillupCount 2",
    insight.costPerMile === 0.167 && insight.avgMpg === 30 && insight.totalSpent === 100 && insight.fillupCount === 2,
    JSON.stringify(insight),
  );
  check(
    "insights: response shape (legacy flat fields + allTime + last12Months + series)",
    JSON.stringify(Object.keys(insight).sort()) ===
      JSON.stringify(["allTime", "avgMpg", "costPerMile", "fillupCount", "id", "last12Months", "name", "series", "totalSpent"]) &&
      JSON.stringify(Object.keys(insight.allTime).sort()) ===
        JSON.stringify(["avgMpg", "costPerMile", "fillupCount", "measuredCost", "measuredGallons", "measuredMiles", "totalSpent"]) &&
      JSON.stringify(Object.keys(insight.last12Months).sort()) ===
        JSON.stringify(["avgMpg", "costPerMile", "fillupCount", "measuredCost", "measuredGallons", "measuredMiles", "since", "totalSpent"]) &&
      insight.allTime.measuredMiles === 300 && insight.allTime.measuredGallons === 10 && insight.allTime.measuredCost === 50,
    JSON.stringify(insight),
  );

  await postFuel(carA, full(6, 10400, 5, 20));
  insight = await insightFor(carA);
  check(
    "insights: 300 mi/10 gal + 100 mi/5 gal -> avgMpg 26.7 (miles / gallons), not 25.0 (mean of 30 and 20)",
    insight.avgMpg === 26.7 && insight.costPerMile === 0.175 && insight.series.length === 2 && insight.series[0].mpg === 30 && insight.series[1].mpg === 20,
    JSON.stringify(insight),
  );

  // Two fills from over a year ago (a 200-mile, 10-gallon, $30 trip), then
  // mark the first recent fill "missed" so the year-long gap isn't a trip.
  await postFuel(carA, full(400, 9000, 10, 30));
  await postFuel(carA, full(390, 9200, 10, 30));
  expect(
    "PATCH /fuel/:id flags the first recent fill as 'missed previous fill-up'",
    await call("PATCH", `/api/v1/vehicles/${carA}/fuel/${a1}`, { token: mathUser, body: { ...full(20, 10000, 12, 50), missedFill: true } }),
    200,
  );
  insight = await insightFor(carA);
  check(
    "insights: existing fields are ALL-TIME (600 mi / 25 gal = 24 mpg, $100 / 600 mi = 0.167, $180 spent, 5 fill-ups)",
    insight.avgMpg === 24 && insight.costPerMile === 0.167 && insight.totalSpent === 180 && insight.fillupCount === 5 &&
      insight.allTime.avgMpg === 24 && insight.allTime.totalSpent === 180 && insight.allTime.measuredMiles === 600,
    JSON.stringify(insight),
  );
  check(
    "insights: last12Months is separate (400 mi / 15 gal = 26.7 mpg, $70 / 400 mi = 0.175, $120 spent, 3 fill-ups)",
    insight.last12Months.avgMpg === 26.7 && insight.last12Months.costPerMile === 0.175 && insight.last12Months.totalSpent === 120 &&
      insight.last12Months.fillupCount === 3 && insight.last12Months.measuredMiles === 400 && typeof insight.last12Months.since === "string",
    JSON.stringify(insight.last12Months),
  );
  check("insights: series has one point per measured trip, oldest first (20, 30, 20)", JSON.stringify(insight.series.map((p) => p.mpg)) === "[20,30,20]", JSON.stringify(insight.series));

  // lastMpg on the garage card survives a partial fill.
  await postFuel(carA, { filledAt: daysAgo(2), odometer: 10500, gallons: 3, partialFill: true });
  const cardA = (await call("GET", "/api/v1/vehicles", { token: mathUser })).body.vehicles.find((v) => v.id === carA);
  check("GET /vehicles: lastMpg is the newest NON-NULL value after a partial fill (20, was null)", cardA.lastMpg === 20, JSON.stringify(cardA));
  check("fill-up 2 still reads 30 mpg", (await fuelEntry(carA, a2)).tripMpg === 30);

  // --- Vehicle B: MPG chain rules, odometer sanity, idempotency -----------
  console.log("\n# mpg chain + odometer sanity");
  const carB = await newVehicle("Math B");
  const baseB = `/api/v1/vehicles/${carB}`;
  await postFuel(carB, full(30, 1000, 10, 30));
  await postFuel(carB, { filledAt: daysAgo(25), odometer: 1600, gallons: 5, partialFill: true, missedFill: true });
  const afterMissed = (await postFuel(carB, full(20, 1900, 10, 30))).body.id;
  check(
    "MPG chain: partial fill flagged 'missed' voids the trip (null, was 900 / 15 = 60 mpg)",
    (await fuelEntry(carB, afterMissed)).tripMpg === null,
  );
  const b4 = (await postFuel(carB, full(18, 2200, 10, 30))).body.id;
  check("MPG chain: the trip AFTER that is clean again (300 / 10 = 30)", (await fuelEntry(carB, b4)).tripMpg === 30);

  // An old receipt entered late: odometer lower than the entry before it.
  const lateReceipt = full(17, 1500, 8, 24);
  const refused = expect(
    "POST /fuel lower than the previous reading is 400 odometer_suspect with the previous reading",
    await postFuel(carB, lateReceipt),
    400,
    (b) =>
      b.ok === false && b.code === "odometer_suspect" && b.reason === "lower_than_previous" && b.odometer === 1500 &&
      b.previous.miles === 2200 && typeof b.previous.recordedAt === "string" && b.next === null &&
      b.message === "That's lower than your last reading (2,200).",
  );
  void refused;
  const lateId = expect(
    "POST /fuel with confirmOdometer: true saves it anyway",
    await postFuel(carB, { ...lateReceipt, confirmOdometer: true }),
    200,
    (b) => b.ok === true && b.deduped === false,
  ).body.id;
  const b6 = (await postFuel(carB, full(16, 2500, 10, 30))).body.id;
  const b7 = (await postFuel(carB, full(15, 2800, 10, 30))).body.id;
  check(
    "MPG chain: the out-of-order entry has no MPG and is not an anchor (next fill null, was (2500-1500)/10 = 100 mpg)",
    (await fuelEntry(carB, lateId)).tripMpg === null && (await fuelEntry(carB, b6)).tripMpg === null,
    JSON.stringify([await fuelEntry(carB, lateId), await fuelEntry(carB, b6)]),
  );
  check("MPG chain: and the fill after that measures normally (30)", (await fuelEntry(carB, b7)).tripMpg === 30);

  expect(
    "POST /fuel 10,000 miles above a reading from a day earlier is 400 odometer_suspect (jump_too_large)",
    await postFuel(carB, full(14, 12800, 10, 30)),
    400,
    (b) => b.code === "odometer_suspect" && b.reason === "jump_too_large" && b.previous.miles === 2800,
  );
  expect(
    "POST /fuel back-dated above a later reading is 400 odometer_suspect (higher_than_next)",
    await postFuel(carB, full(40, 5000, 10, 30)),
    400,
    (b) => b.code === "odometer_suspect" && b.reason === "higher_than_next" && b.previous === null && b.next.miles === 1000,
  );
  expect(
    "PATCH /fuel/:id moving the odometer below the previous reading is 400 odometer_suspect",
    await call("PATCH", `${baseB}/fuel/${b7}`, { token: mathUser, body: full(15, 100, 10, 30) }),
    400,
    (b) => b.code === "odometer_suspect" && b.reason === "lower_than_previous",
  );
  expect(
    "PATCH /fuel/:id that leaves odometer and date alone is not questioned, even on an entry saved by override",
    await call("PATCH", `${baseB}/fuel/${lateId}`, { token: mathUser, body: { ...lateReceipt, notes: "old receipt" } }),
    200,
  );
  expect(
    "POST /service with a suspect odometer is 400 odometer_suspect",
    await call("POST", `${baseB}/service`, { token: mathUser, body: { serviceType: "oil_change", performedAt: daysAgo(3), odometer: 100 } }),
    400,
    (b) => b.code === "odometer_suspect" && b.reason === "lower_than_previous" && b.previous.miles === 2800,
  );
  const overrideService = expect(
    "POST /service with confirmOdometer: true is 201",
    await call("POST", `${baseB}/service`, { token: mathUser, body: { serviceType: "oil_change", performedAt: daysAgo(3), odometer: 100, confirmOdometer: true } }),
    201,
  ).body.id;
  expect(
    "PATCH /service/:id to another suspect odometer is 400 odometer_suspect",
    await call("PATCH", `${baseB}/service/${overrideService}`, { token: mathUser, body: { serviceType: "oil_change", performedAt: daysAgo(3), odometer: 50 } }),
    400,
    (b) => b.code === "odometer_suspect",
  );
  expect("DELETE /service/:id removes the override entry", await call("DELETE", `${baseB}/service/${overrideService}`, { token: mathUser }), 200);
  expect(
    "POST /odometer lower than the last reading is 400 odometer_suspect",
    await call("POST", `${baseB}/odometer`, { token: mathUser, body: { miles: 1 } }),
    400,
    (b) => b.code === "odometer_suspect" && b.reason === "lower_than_previous" && b.previous.miles === 2800,
  );
  expect(
    "POST /odometer with confirmOdometer: true is 201",
    await call("POST", `${baseB}/odometer`, { token: mathUser, body: { miles: 2790, recordedAt: daysAgo(14.5), confirmOdometer: true } }),
    201,
  );

  // Validation parity.
  const goodFill = full(10, 3100, 10, 30);
  expect400("POST /fuel with filledAt null is 400 (was stored as 1970)", await postFuel(carB, { ...goodFill, filledAt: null }), "filledAt");
  expect400("POST /fuel dated 2 days in the future is 400", await postFuel(carB, { ...goodFill, filledAt: daysAgo(-2) }), "future");
  expect400("POST /fuel with a date-time that has no time zone is 400", await postFuel(carB, { ...goodFill, filledAt: "2026-01-05T10:00:00" }), "time zone");
  expect400("POST /fuel with 501 gallons is 400", await postFuel(carB, { ...goodFill, gallons: 501 }), "gallons");
  expect400("POST /fuel with totalCost 0 is 400 (cost must be positive)", await postFuel(carB, { ...goodFill, totalCost: 0 }), "totalCost");
  expect400("POST /fuel with octane 60 is 400", await postFuel(carB, { ...goodFill, octane: 60 }), "octane");
  expect400(
    "POST /service dated 2 days in the future is 400",
    await call("POST", `${baseB}/service`, { token: mathUser, body: { serviceType: "oil_change", performedAt: daysAgo(-2), odometer: 3000 } }),
    "future",
  );
  expect400("POST /odometer dated 2 days in the future is 400", await call("POST", `${baseB}/odometer`, { token: mathUser, body: { miles: 3000, recordedAt: daysAgo(-2) } }), "future");

  // Idempotency.
  console.log("\n# idempotency");
  const withClientId = { ...goodFill, clientId: `check-${Date.now()}` };
  const firstPush = expect("POST /fuel with a clientId is 200", await postFuel(carB, withClientId), 200, (b) => b.deduped === false).body.id;
  check("that fill-up measures 300 / 10 = 30 mpg", (await fuelEntry(carB, firstPush)).tripMpg === 30);
  if (database) {
    // Simulate the old half-finished save: the entry exists, but its odometer
    // row was never written and its MPG was never computed.
    database.prepare("DELETE FROM OdometerReading WHERE sourceId = ? AND source = 'fuel'").run(firstPush);
    database.prepare("UPDATE FuelEntry SET tripMiles = NULL, tripMpg = NULL WHERE id = ?").run(firstPush);
    expect("retry with the same clientId is 200 deduped", await postFuel(carB, withClientId), 200, (b) => b.deduped === true && b.id === firstPush);
    const mirror = database.prepare("SELECT COUNT(*) AS n, MAX(miles) AS miles FROM OdometerReading WHERE sourceId = ? AND source = 'fuel'").get(firstPush);
    check(
      "the deduped retry REPAIRED the missing odometer row and the MPG",
      mirror.n === 1 && mirror.miles === 3100 && (await fuelEntry(carB, firstPush)).tripMpg === 30,
      JSON.stringify(mirror),
    );
  } else {
    skip("deduped retry repairs a half-saved entry", "set SCRATCH_DB");
  }
  const noClientId = full(8, 3400, 10, 30);
  const original = expect("POST /fuel without a clientId is 200", await postFuel(carB, noClientId), 200, (b) => b.deduped === false).body.id;
  expect(
    "the identical POST again (same minute, odometer, gallons) returns the existing entry, not a second one",
    await postFuel(carB, noClientId),
    200,
    (b) => b.deduped === true && b.id === original,
  );
  if (database) {
    const twins = database.prepare("SELECT COUNT(*) AS n FROM FuelEntry WHERE vehicleId = ? AND odometer = 3400").get(carB);
    check("only one row exists for that fill-up", twins.n === 1, JSON.stringify(twins));
    const orphans = database
      .prepare(
        "SELECT (SELECT COUNT(*) FROM FuelEntry WHERE vehicleId = ?) AS fills, (SELECT COUNT(*) FROM OdometerReading WHERE vehicleId = ? AND source = 'fuel') AS mirrors",
      )
      .get(carB, carB);
    check("every fill-up on the vehicle has exactly one odometer row", orphans.fills === orphans.mirrors, JSON.stringify(orphans));
  } else {
    skip("no duplicate rows / one odometer row per fill-up", "set SCRATCH_DB");
  }
  // Atomicity: make the SECOND step of a save (the odometer row) fail and
  // confirm the first step (the fill-up row) is rolled back with it, then
  // that the phone's retry with the same clientId saves everything.
  if (database) {
    database.exec(
      "CREATE TRIGGER check_fail_odometer BEFORE INSERT ON OdometerReading WHEN NEW.miles = 3555 BEGIN SELECT RAISE(ABORT, 'check-mobile-api forced failure'); END;",
    );
    const doomed = { ...full(7.75, 3555, 5, 15, { partialFill: true }), clientId: `check-atomic-${Date.now()}` };
    let failedPush;
    try {
      failedPush = await postFuel(carB, doomed);
    } finally {
      database.exec("DROP TRIGGER check_fail_odometer;");
    }
    check("a failure while writing the odometer row answers 500", failedPush.status === 500, show(failedPush));
    const leftBehind = database.prepare("SELECT COUNT(*) AS n FROM FuelEntry WHERE vehicleId = ? AND odometer = 3555").get(carB);
    check("and leaves NO half-saved fill-up behind (the whole write rolled back)", leftBehind.n === 0, JSON.stringify(leftBehind));
    const retried = expect("the retry with the same clientId then saves it for real", await postFuel(carB, doomed), 200, (b) => b.deduped === false);
    const retriedMirror = database.prepare("SELECT COUNT(*) AS n FROM OdometerReading WHERE sourceId = ? AND source = 'fuel'").get(retried.body.id);
    check("with its odometer row", retriedMirror.n === 1, JSON.stringify(retriedMirror));
    await call("DELETE", `${baseB}/fuel/${retried.body.id}`, { token: mathUser });
  } else {
    skip("a failed write rolls back completely", "set SCRATCH_DB");
  }

  // Ten different fill-ups at once: every write is its own transaction and
  // SQLite takes one writer at a time, so none may fail or lose its MPG.
  const burst = await Promise.all(
    Array.from({ length: 10 }, (_, i) => postFuel(carB, full(7 - i * 0.5, 3700 + i * 300, 10, 30))),
  );
  check("10 concurrent POST /fuel all succeed", burst.every((r) => r.status === 200 && r.body.ok === true), burst.map((r) => r.status).join(","));
  const burstMpg = await Promise.all(burst.filter((r) => r.body?.id).map((r) => fuelEntry(carB, r.body.id)));
  check("and every one of them ends up at 30 mpg", burstMpg.length === 10 && burstMpg.every((e) => e.tripMpg === 30), JSON.stringify(burstMpg.map((e) => e.tripMpg)));

  // ---------------------------------------------------------------------
  // 6. Vehicle edit + archive
  // ---------------------------------------------------------------------
  console.log("\n# vehicle");
  const vehiclePatch = { nickname: "Renamed", year: 2016, make: "Honda", model: "Accord", trim: "EX-L" };
  expect400("PATCH /vehicles/:id with year 1800 is 400", await call("PATCH", base, { token: owner.token, body: { ...vehiclePatch, year: 1800 } }), "year");
  expect400("PATCH /vehicles/:id with a blank make is 400", await call("PATCH", base, { token: owner.token, body: { ...vehiclePatch, make: "" } }));
  expect400("PATCH /vehicles/:id missing model is 400", await call("PATCH", base, { token: owner.token, body: { year: 2016, make: "Honda" } }));
  expect401("PATCH /vehicles/:id without a token is 401", await call("PATCH", base, { body: vehiclePatch }));
  expectNoAccess("PATCH /vehicles/:id as a user with no access is 404", await call("PATCH", base, { token: stranger.token, body: vehiclePatch }));
  expectNoAccess("PATCH /vehicles/:id unknown id is 404", await call("PATCH", `/api/v1/vehicles/${MISSING}`, { token: owner.token, body: vehiclePatch }));
  expect("PATCH /vehicles/:id updates the vehicle", await call("PATCH", base, { token: owner.token, body: vehiclePatch }), 200, (b) => b.ok === true);
  let vehicleNow = (await detail()).vehicle;
  check(
    "PATCH /vehicles/:id saved all five fields",
    vehicleNow.nickname === "Renamed" && vehicleNow.year === 2016 && vehicleNow.model === "Accord" && vehicleNow.trim === "EX-L",
    JSON.stringify(vehicleNow),
  );
  expect("PATCH /vehicles/:id with nickname \"\" and trim null clears both", await call("PATCH", base, { token: owner.token, body: { ...vehiclePatch, nickname: "", trim: null } }), 200);
  vehicleNow = (await detail()).vehicle;
  check("nickname and trim are null after clearing", vehicleNow.nickname === null && vehicleNow.trim === null, JSON.stringify(vehicleNow));
  check(
    "timeline vehicleName falls back to \"year make model\" with no nickname",
    (await call("GET", "/api/v1/timeline", { token: owner.token })).body.items[0]?.vehicleName === "2016 Honda Accord",
  );

  // Role rules: grant the second user access straight in the database.
  if (database && stranger.userId && owner.userId) {
    const setShare = (role) => {
      database.prepare("DELETE FROM VehicleShare WHERE vehicleId = ? AND userId = ?").run(vehicleId, stranger.userId);
      if (role) {
        database
          .prepare("INSERT INTO VehicleShare (id, vehicleId, userId, role, createdByUserId, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
          .run(`check_${Date.now()}_${role}`, vehicleId, stranger.userId, role, owner.userId, Date.now());
      }
    };
    console.log("\n# roles (viewer / member via a direct share)");
    setShare("viewer");
    const viewer = stranger.token;
    expect("viewer can GET /reminders", await call("GET", `${base}/reminders`, { token: viewer }), 200);
    expect("viewer can GET /service/:id", await call("GET", `${base}/service/${serviceId}`, { token: viewer }), 200);
    expect("viewer can GET /fuel/:id", await call("GET", `${base}/fuel/${fuelIds[2]}`, { token: viewer }), 200);
    expectNoAccess("viewer cannot POST /service", await call("POST", `${base}/service`, { token: viewer, body: serviceBody }));
    expectNoAccess("viewer cannot PATCH /service/:id", await call("PATCH", `${base}/service/${serviceId}`, { token: viewer, body: serviceBody }));
    expectNoAccess("viewer cannot DELETE /service/:id", await call("DELETE", `${base}/service/${serviceId}`, { token: viewer }));
    expectNoAccess("viewer cannot PATCH /fuel/:id", await call("PATCH", `${base}/fuel/${fuelIds[2]}`, { token: viewer, body: fuelBodies[2] }));
    expectNoAccess("viewer cannot DELETE /fuel/:id", await call("DELETE", `${base}/fuel/${fuelIds[2]}`, { token: viewer }));
    expectNoAccess("viewer cannot POST /reminders", await call("POST", `${base}/reminders`, { token: viewer, body: { label: "x", intervalMiles: 100 } }));
    expectNoAccess("viewer cannot PATCH /reminders/:id", await call("PATCH", `${base}/reminders/${oilReminder}`, { token: viewer, body: reminderPatch }));
    expectNoAccess("viewer cannot DELETE /reminders/:id", await call("DELETE", `${base}/reminders/${oilReminder}`, { token: viewer }));
    expectNoAccess("viewer cannot POST /complete", await call("POST", `${base}/reminders/${oilReminder}/complete`, { token: viewer, body: {} }));
    expectNoAccess("viewer cannot POST /odometer", await call("POST", `${base}/odometer`, { token: viewer, body: { miles: 60000 } }));
    expectNoAccess("viewer cannot PATCH the vehicle", await call("PATCH", base, { token: viewer, body: vehiclePatch }));
    expectNoAccess("viewer cannot DELETE (archive) the vehicle", await call("DELETE", base, { token: viewer }));

    setShare("member");
    const member = stranger.token;
    expect("member can POST /odometer", await call("POST", `${base}/odometer`, { token: member, body: { miles: 52400 } }), 201);
    const memberService = expect("member can POST /service", await call("POST", `${base}/service`, { token: member, body: { serviceType: "wiper_blades", performedAt: new Date().toISOString(), odometer: 52400 } }), 201).body.id;
    expect("member can DELETE /service/:id", await call("DELETE", `${base}/service/${memberService}`, { token: member }), 200);
    expect("member can POST /complete", await call("POST", `${base}/reminders/${oilReminder}/complete`, { token: member, body: {} }), 200);
    expectNoAccess("member cannot PATCH the vehicle (owner only)", await call("PATCH", base, { token: member, body: vehiclePatch }));
    expectNoAccess("member cannot DELETE (archive) the vehicle (owner only)", await call("DELETE", base, { token: member }));
    check("vehicle is still active after viewer/member archive attempts", (await call("GET", base, { token: owner.token })).status === 200);
    setShare(null);
  } else {
    skip("viewer / member role rules", "set SCRATCH_DB");
  }

  // Receipt cleanup on delete: needs the server's DATA_DIR, so only when the
  // caller tells us where it is.
  const dataDir = process.env.SCRATCH_DATA_DIR ?? null;
  if (database && dataDir) {
    const { mkdir, writeFile, access } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const receiptName = `${"ab12".repeat(4)}-${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}.pdf`;
    await mkdir(join(dataDir, "receipts"), { recursive: true });
    await writeFile(join(dataDir, "receipts", receiptName), "fake receipt");
    database.prepare("UPDATE ServiceEntry SET receiptPath = ? WHERE id = ?").run(receiptName, batteryId);
    expect("DELETE /service/:id on an entry with a receipt is 200", await call("DELETE", `${base}/service/${batteryId}`, { token: owner.token }), 200);
    const stillThere = await access(join(dataDir, "receipts", receiptName)).then(() => true, () => false);
    check("side effect: DELETE /service/:id removed the receipt file from disk", !stillThere);
  } else {
    skip("DELETE /service/:id removes the receipt file", "set SCRATCH_DB and SCRATCH_DATA_DIR");
  }

  console.log("\n# archive");
  expect401("DELETE /vehicles/:id without a token is 401", await call("DELETE", base));
  expectNoAccess("DELETE /vehicles/:id as a user with no access is 404", await call("DELETE", base, { token: stranger.token }));
  expectNoAccess("DELETE /vehicles/:id unknown id is 404", await call("DELETE", `/api/v1/vehicles/${MISSING}`, { token: owner.token }));
  check("vehicle is listed before archiving", (await call("GET", "/api/v1/vehicles", { token: owner.token })).body.vehicles.some((v) => v.id === vehicleId));
  expect("DELETE /vehicles/:id archives the vehicle", await call("DELETE", base, { token: owner.token }), 200, (b) => b.ok === true);
  check("archived vehicle is gone from GET /vehicles", !(await call("GET", "/api/v1/vehicles", { token: owner.token })).body.vehicles.some((v) => v.id === vehicleId));
  const timelineAfter = (await call("GET", "/api/v1/timeline", { token: owner.token })).body;
  check(
    "archived vehicle is gone from GET /timeline (items and vehicles)",
    !timelineAfter.items.some((i) => i.vehicleId === vehicleId) && !timelineAfter.vehicles.some((v) => v.id === vehicleId),
  );
  expectNoAccess("GET /vehicles/:id on the archived vehicle is 404", await call("GET", base, { token: owner.token }));
  expectNoAccess("writes to the archived vehicle are 404", await call("POST", `${base}/odometer`, { token: owner.token, body: { miles: 99999 } }));
  if (database) {
    const count = (table) => database.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE vehicleId = ?`).get(vehicleId).n;
    const vehicleRow = database.prepare("SELECT isActive FROM Vehicle WHERE id = ?").get(vehicleId);
    const counts = { fuel: count("FuelEntry"), service: count("ServiceEntry"), reminders: count("Reminder"), odometer: count("OdometerReading") };
    check(
      "archive kept every row in SQLite (vehicle isActive = 0; fuel, service, reminders, odometer still present)",
      vehicleRow && Number(vehicleRow.isActive) === 0 && counts.fuel === 2 && counts.service >= 1 && counts.reminders === 2 && counts.odometer >= 5,
      `${JSON.stringify(vehicleRow)} ${JSON.stringify(counts)}`,
    );
    database.close();
  } else {
    skip("archive kept every row in SQLite", "set SCRATCH_DB");
  }
}

try {
  await main();
} catch (error) {
  // A thrown error (server down, signup rate-limited, unexpected shape) is a
  // failure in its own right — report it rather than dying with a stack only.
  failed += 1;
  console.log(`FAIL  script aborted  -> ${error?.stack ?? error}`);
}

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed > 0 ? 1 : 0);
