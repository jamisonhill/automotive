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
 * What could go wrong running it: the signup and login routes are rate-limited
 * per client IP (in memory). The script sends a random private address in the
 * cf-connecting-ip header on each run so repeated local runs do not trip those
 * limits. (Only a server that is NOT behind Cloudflare trusts that header from
 * a client — i.e. local dev.) If you still see 429s, restart the dev server.
 */

import { createHash, randomBytes } from "node:crypto";

const API = (process.env.API ?? "http://localhost:3997").replace(/\/$/, "");
const SCRATCH_DB = process.env.SCRATCH_DB ?? null;
const PASSWORD = "Check-mobile-api-9xQ!";
// One pretend client address per run — see the header comment on rate limits.
const RUN_IP = `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;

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
async function call(method, path, { token, body, rawBody, ip = RUN_IP } = {}) {
  // `ip: null` sends no address header at all (to test that case).
  const headers = ip ? { "cf-connecting-ip": ip } : {};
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
    body: { email, password: PASSWORD },
  });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Signup failed for ${email}: ${show(result)}`);
  }
  if (!result.body.accessToken) throw new Error(`Signup returned no accessToken: ${show(result)}`);
  return {
    email,
    token: result.body.accessToken,
    refreshToken: result.body.refreshToken,
    userId: result.body.user?.id ?? null,
  };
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

/**
 * Upload a file as multipart/form-data, the way the iPhone app does.
 * `fields` are the extra form fields (kind, serviceEntryId, …). Returns
 * { status, body } like call().
 */
async function upload(path, { token, bytes, type = "image/jpeg", filename = "photo.jpg", fields = {}, fieldName = "file", ip = RUN_IP }) {
  const form = new FormData();
  if (bytes) form.append(fieldName, new Blob([bytes], { type }), filename);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const headers = { "cf-connecting-ip": ip };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${API}${path}`, { method: "POST", headers, body: form });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON — keep the text.
  }
  return { status: response.status, body: parsed };
}

/** A few bytes that pass for a JPEG (the server checks the declared type, not the pixels). */
const fakeJpeg = (label) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`check-mobile-api ${label} ${Math.random()}`)]);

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
  // A request that names a user in an `x-user-id` header, with no cookie or
  // token, must be treated as signed out, not as that user. (These paths end
  // in .png because the proxy used to skip anything that looked like a static
  // file, so the header reached the app untouched; the app must not trust it
  // either way.)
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
  // The proxy's session gate runs on app routes even when the URL ends like
  // an image; only the real static files (public/icons, the manifest) skip it.
  // ---------------------------------------------------------------------
  console.log("\n# proxy: which paths skip the session gate");
  {
    const get = (path, headers = {}) => fetch(`${API}${path}`, { headers, redirect: "manual" });
    const toLogin = (reply) => reply.status === 307 && new URL(reply.headers.get("location") ?? "", API).pathname === "/login";
    for (const path of ["/vehicles/x.png", "/api/photos/0123456789abcdef-01234567.jpg", "/vehicles/icon.svg", "/account/x.ico"]) {
      const reply = await get(path);
      check(`signed out: GET ${path} redirects to /login`, toLogin(reply), `status ${reply.status} location ${reply.headers.get("location")}`);
    }
    // Proof that it is the PROXY answering (not just the page protecting
    // itself): only the proxy clears a bad session cookie as it redirects.
    for (const path of ["/vehicles/x.png", "/api/photos/0123456789abcdef-01234567.jpg"]) {
      const reply = await get(path, { Cookie: "auto_session=not-a-real-session" });
      check(
        `bad session cookie on ${path}: the proxy redirects and clears the cookie`,
        toLogin(reply) && /auto_session=;/.test(reply.headers.get("set-cookie") ?? ""),
        `status ${reply.status} set-cookie ${reply.headers.get("set-cookie")}`,
      );
    }
    const iconPng = await get("/icons/icon-192.png");
    check("signed out: /icons/icon-192.png still loads (200 image/png)", iconPng.status === 200 && (iconPng.headers.get("content-type") ?? "").startsWith("image/png"), `status ${iconPng.status}`);
    const iconSvg = await get("/icons/icon.svg");
    check("signed out: /icons/icon.svg still loads (200 image/svg+xml)", iconSvg.status === 200 && (iconSvg.headers.get("content-type") ?? "").startsWith("image/svg"), `status ${iconSvg.status}`);
    const touchIcon = await get("/icons/apple-touch-icon.png");
    check("signed out: /icons/apple-touch-icon.png still loads", touchIcon.status === 200, `status ${touchIcon.status}`);
    const manifest = await get("/manifest.webmanifest");
    check("signed out: /manifest.webmanifest still loads (200)", manifest.status === 200 && (manifest.headers.get("content-type") ?? "").includes("manifest"), `status ${manifest.status}`);
    for (const path of ["/favicon.ico", "/.well-known/apple-app-site-association"]) {
      const reply = await get(path);
      check(`signed out: ${path} is not redirected to /login`, reply.status !== 307 && reply.status !== 302, `status ${reply.status}`);
    }
    const loginPage = await get("/login");
    check("signed out: /login still renders", loginPage.status === 200);

    // Security headers (next.config.ts) on a page, an API reply and a static file.
    console.log("\n# security headers");
    const wanted = {
      "x-content-type-options": (v) => v === "nosniff",
      "x-frame-options": (v) => v === "DENY",
      "referrer-policy": (v) => v === "strict-origin-when-cross-origin",
      "strict-transport-security": (v) => /max-age=\d{8,}/.test(v ?? ""),
      "permissions-policy": (v) => /camera=\(self\)/.test(v ?? "") && /microphone=\(\)/.test(v ?? ""),
      "content-security-policy": (v) => /frame-ancestors 'none'/.test(v ?? ""),
    };
    for (const [label, reply] of [["/login (page)", loginPage], ["/api/health (API)", await get("/api/health")], ["/icons/icon-192.png (static file)", iconPng], ["a redirect to /login", await get("/vehicles/x.png")]]) {
      const missing = Object.entries(wanted).filter(([name, ok]) => !ok(reply.headers.get(name))).map(([name]) => `${name}=${reply.headers.get(name)}`);
      check(`${label} carries all six security headers`, missing.length === 0, missing.join("; "));
    }
  }

  // ---------------------------------------------------------------------
  // Refresh-token rotation.
  // A phone trades its refresh token for a new pair every ~15 minutes. Each
  // token works once. Three situations matter:
  //   - a retry moments after a rotation (the first answer got lost) must
  //     work, or bad reception would sign people out;
  //   - two requests sent at the same instant must not confuse the server;
  //   - a token presented long after it was rotated means it leaked, and the
  //     whole family (every token descended from that login) is revoked.
  // ---------------------------------------------------------------------
  console.log("\n# refresh tokens");
  {
    const refresh = (refreshToken) => call("POST", "/api/v1/auth/refresh", { body: { refreshToken } });
    const login = async () =>
      (await call("POST", "/api/v1/auth/login", { body: { email: owner.email, password: PASSWORD } })).body.refreshToken;
    const isPair = (b) => b.ok === true && typeof b.accessToken === "string" && typeof b.refreshToken === "string";

    // Normal rotation, then a retry with the SAME token straight away.
    const first = await login();
    const rotated = expect("POST /auth/refresh rotates a refresh token", await refresh(first), 200, isPair);
    const retried = expect(
      "retrying with the just-rotated token (lost response) still works",
      await refresh(first),
      200,
      (b) => isPair(b) && b.refreshToken !== rotated.body.refreshToken,
    );
    expect(
      "the access token from the retry is accepted",
      await call("GET", "/api/v1/me", { token: retried.body.accessToken }),
      200,
    );
    expect("…and the retry did not revoke the family: the first successor still works", await refresh(rotated.body.refreshToken), 200, isPair);

    // Two requests at the same instant with one token.
    const racing = await login();
    const [raceA, raceB] = await Promise.all([refresh(racing), refresh(racing)]);
    check(
      "two simultaneous uses of one token: both answered, with different successors",
      raceA.status === 200 && raceB.status === 200 && raceA.body.refreshToken !== raceB.body.refreshToken,
      `${raceA.status} / ${raceB.status}`,
    );
    if (database) {
      // Only ONE of the two may have claimed the token (set usedAt); the other
      // must have gone down the "retry" path. Either way the family has exactly
      // the original plus two successors, and nothing was revoked.
      const hashOf = (raw) => createHash("sha256").update(raw).digest("hex");
      const original = database.prepare("SELECT familyId, usedAt FROM RefreshToken WHERE tokenHash = ?").get(hashOf(racing));
      const family = database.prepare("SELECT usedAt, revokedAt FROM RefreshToken WHERE familyId = ?").all(original.familyId);
      check(
        "side effect: the raced token is marked used once; family = original + 2 successors, none revoked",
        original.usedAt !== null && family.length === 3 && family.filter((row) => row.usedAt !== null).length === 1 && family.every((row) => row.revokedAt === null),
        JSON.stringify(family),
      );

      // Reuse OUTSIDE the grace window. We can't wait a minute in a check, so
      // move the "used at" time of the rotated token five minutes into the past.
      const leaked = await login();
      const successor = expect("rotate a token that will then be replayed late", await refresh(leaked), 200, isPair).body.refreshToken;
      database.prepare("UPDATE RefreshToken SET usedAt = ? WHERE tokenHash = ?").run(Date.now() - 5 * 60 * 1000, hashOf(leaked));
      expect401("a token replayed long after it was rotated is refused", await refresh(leaked));
      expect401("…and that revoked the whole family: its successor is refused too", await refresh(successor));
      const leakedFamily = database
        .prepare("SELECT COUNT(*) AS n FROM RefreshToken WHERE revokedAt IS NULL AND familyId = (SELECT familyId FROM RefreshToken WHERE tokenHash = ?)")
        .get(hashOf(leaked));
      check("side effect: no token in the replayed family is still live", Number(leakedFamily.n) === 0, `${leakedFamily.n} live`);
    } else {
      skip("refresh: single claim and late-replay revocation", "set SCRATCH_DB");
    }
    expect401("an unknown refresh token is refused", await refresh("not-a-real-refresh-token"));
    check("the original access token is unaffected by all of the above", (await call("GET", "/api/v1/me", { token: owner.token })).status === 200);
  }

  // ---------------------------------------------------------------------
  // Sign-in: timing and rate limits.
  // ---------------------------------------------------------------------
  console.log("\n# sign-in (timing, per-email limit, missing IP header)");
  {
    const randomIp = () => `10.77.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
    const login = (email, password, ip) => call("POST", "/api/v1/auth/login", { body: { email, password }, ip });

    // Timing: "no such email" must take about as long as "wrong password".
    // Both should cost one bcrypt comparison (a few hundred ms). Before the
    // fix the unknown-email path skipped it and answered in a few ms, which
    // let anyone find registered emails with a stopwatch.
    const timed = async (email) => {
      const started = performance.now();
      const result = await login(email, "definitely-not-the-password", randomIp());
      return { ms: performance.now() - started, status: result.status };
    };
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    await timed(stranger.email); // warm-up: the first call may include compile time on a dev server
    const known = [];
    const unknown = [];
    for (let round = 0; round < 3; round += 1) {
      known.push(await timed(stranger.email));
      unknown.push(await timed(`nobody-${Date.now()}-${round}@example.com`));
    }
    const knownMs = median(known.map((t) => t.ms));
    const unknownMs = median(unknown.map((t) => t.ms));
    check("wrong password and unknown email both answer 401", [...known, ...unknown].every((t) => t.status === 401));
    check(
      "unknown email takes about as long as a wrong password (no timing leak)",
      unknownMs > 0.6 * knownMs && unknownMs < 1.67 * knownMs && unknownMs > 30,
      `known ${knownMs.toFixed(0)} ms, unknown ${unknownMs.toFixed(0)} ms`,
    );

    // Per-email limit: 10 attempts per 15 minutes, no matter how many IPs.
    const target = `limit-target-${Date.now()}@example.com`;
    const statuses = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) statuses.push((await login(target, `guess-${attempt}`, randomIp())).status);
    check("10 wrong guesses for one email from 10 different IPs are each answered 401", statuses.every((status) => status === 401), statuses.join(","));
    const eleventh = await fetch(`${API}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": randomIp() },
      body: JSON.stringify({ email: target, password: "guess-11" }),
    });
    check(
      "the 11th guess for that email is 429 with a Retry-After header, even from a new IP",
      eleventh.status === 429 && Number(eleventh.headers.get("retry-after")) > 0,
      `status ${eleventh.status} retry-after ${eleventh.headers.get("retry-after")}`,
    );
    expect("another email is not affected by that limit", await login(owner.email, PASSWORD, randomIp()), 200, (b) => b.ok === true);

    // No client-IP header at all: the request must still be limited (it used
    // to skip the limiter). 20 an hour for sign-in, so by the 21st request a
    // 429 must have appeared. Bodies are invalid on purpose — the IP limit is
    // counted before the body is read, so this costs no password hashing.
    // (If this server process already saw such requests in the last hour the
    // 429 simply comes sooner.)
    let limitedAt = 0;
    for (let attempt = 1; attempt <= 21 && !limitedAt; attempt += 1) {
      const reply = await call("POST", "/api/v1/auth/login", { rawBody: "{", ip: null });
      if (reply.status === 429) limitedAt = attempt;
    }
    check("requests with no client-IP header are still rate-limited", limitedAt > 0, "no 429 within 21 requests");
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
    "Set at least one interval (miles, months or hours).",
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
  // The original eleven fields plus the numeric/flag fields added so the
  // phone can format reminders itself (see reminderJson in src/lib/reminders.ts).
  const reminderKeys = [
    "daysRemaining", "detail", "dueDate", "dueHours", "dueMiles", "hoursRemaining", "id", "intervalHours", "intervalMiles",
    "intervalMonths", "isActive", "label", "lastDoneAt", "lastDoneHours", "lastDoneMiles",
    "lastDoneSource", "mileageIsEstimate", "milesRemaining", "needsLastDone",
    "noDataReason", "notes", "odometerConfidence", "serviceType", "status", "trigger",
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
    // Overdue on BOTH sides: 5,000 mi past due and about 219 days past due
    // (last done 400 days ago, 6-month interval). The text describes the side
    // that is further past due at ~30 mi/day — here the date — and the
    // numbers carry both.
    oilBefore.status === "overdue" &&
      oilBefore.dueMiles === 45000 &&
      oilBefore.milesRemaining === -5000 &&
      oilBefore.daysRemaining < -200 &&
      oilBefore.trigger === "date" &&
      oilBefore.detail === `overdue by ${Math.round(-oilBefore.daysRemaining / 30.44)} months`,
    JSON.stringify(oilBefore),
  );
  const pausedInList = firstList.find((r) => r.id === pausedReminder);
  check(
    "GET /reminders: miles-only reminder 49,000 mi overdue reads with a thousands separator",
    // Paused thing: every 1,000 mi, last done at 1 -> due at 1,001; car at 50,000.
    pausedInList.detail === "overdue by 48,999 mi" && pausedInList.milesRemaining === -48999 && pausedInList.trigger === "miles",
    JSON.stringify(pausedInList),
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
        "category", "customLabel", "diy", "engineHours", "id", "label", "laborCost", "notes", "odometer",
        // Added by the service-detail work: the part/oil fields and the photo list.
        "oilFilterPart", "oilQuarts", "oilType", "oilViscosity", "partBrand", "partNumber",
        "partsCost", "performedAt", "photos", "serviceType", "shopName", "totalCost",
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
        "pricePerGallon", "state", "station", "totalCost", "tripMpg",
      ]) &&
      secondFill.state === null &&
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
    "Set at least one interval (miles, months or hours).",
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
  expect400(
    "POST /complete with a doneAt in the future is 400",
    await call("POST", completePath, { token: owner.token, body: { doneAt: new Date(Date.now() + 3 * 86_400_000).toISOString() } }),
    "future",
  );
  expect(
    "POST /complete with an empty body marks the reminder done and returns previous / applied / reminder",
    await call("POST", completePath, { token: owner.token, body: {} }),
    200,
    (b) =>
      b.ok === true &&
      // What was saved before, so the phone can offer Undo...
      b.previous.lastDoneMiles === null && b.previous.lastDoneAt === reminderPatch.lastDoneAt &&
      // ...what was written, and where the mileage came from...
      typeof b.applied.lastDoneAt === "string" && b.applied.milesSource === "observed" &&
      // ...and the reminder as every other endpoint now reports it.
      b.reminder.id === inspectionReminder && b.reminder.status === "ok",
  );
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
  expect(
    "POST /complete with restore writes the given values back (Undo)",
    await call("POST", completePath, { token: owner.token, body: { restore: { lastDoneMiles: 51234, lastDoneAt: explicitDoneAt } } }),
    200,
    (b) => b.applied.milesSource === "restored" && b.reminder.lastDoneMiles === 51234 && b.reminder.lastDoneAt === explicitDoneAt,
  );
  expect400(
    "POST /complete with restore AND miles is 400",
    await call("POST", completePath, { token: owner.token, body: { restore: { lastDoneMiles: 1, lastDoneAt: null }, miles: 2 } }),
  );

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
  // Its own account: the free plan allows two vehicles, and the stranger
  // account needs its allowance for the photo checks further down.
  const mathUser = (await signUp("math")).token;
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
      JSON.stringify(["allTime", "avgMpg", "cost", "costPerMile", "fillupCount", "id", "last12Months", "name", "series", "totalSpent"]) &&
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

  // ---------------------------------------------------------------------
  // Photos: two users, each with a vehicle. Nothing one of them does may
  // touch the other's photos.
  // ---------------------------------------------------------------------
  console.log("\n# photos");
  {
    const photosPath = `${base}/photos`;
    const strangerCar = (
      await call("POST", "/api/v1/vehicles", {
        token: stranger.token,
        body: { nickname: "Stranger Car", year: 2018, make: "Toyota", model: "Corolla", currentMiles: 30000 },
      })
    ).body.vehicle.id;
    const strangerPhotosPath = `/api/v1/vehicles/${strangerCar}/photos`;
    const strangerService = (
      await call("POST", `/api/v1/vehicles/${strangerCar}/service`, {
        token: stranger.token,
        body: { serviceType: "wiper_blades", performedAt: daysAgo(1), odometer: 30000 },
      })
    ).body.id;

    const add = async (path, token, label, fields = { kind: "vehicle" }) => upload(path, { token, bytes: fakeJpeg(label), fields });
    const p1 = expect("POST /photos uploads a photo", await add(photosPath, owner.token, "p1"), 200, (b) => b.ok === true && b.id).body.id;
    const p2 = (await add(photosPath, owner.token, "p2")).body.id;
    const p3 = (await add(photosPath, owner.token, "p3")).body.id;
    const s1 = (await add(strangerPhotosPath, stranger.token, "s1")).body.id;
    const s2 = (await add(strangerPhotosPath, stranger.token, "s2")).body.id;
    check("both users have photos to test with", Boolean(p1 && p2 && p3 && s1 && s2));
    const order = async (path, token) => (await call("GET", path, { token })).body.photos.map((photo) => photo.id).join(",");
    const reorder = (token, orderedIds) => call("POST", "/api/v1/photos/reorder", { token, body: { orderedIds } });

    // Garage groups: each person's own, holding only cars they can see.
    const putGroups = (token, groups) => call("PUT", "/api/v1/garage/groups", { token, body: { groups } });
    const groupsOf = async (token) => JSON.stringify((await call("GET", "/api/v1/vehicles", { token })).body.groups);
    expect401("PUT /garage/groups without a token is 401", await putGroups(null, []));
    check("GET /vehicles starts with no groups", (await groupsOf(stranger.token)) === "[]");
    expect(
      "PUT /garage/groups saves, trims names, drops cars the person can't see and repeats; a car can be in two groups",
      await putGroups(stranger.token, [{ name: " Mine ", vehicleIds: [strangerCar, vehicleId, strangerCar] }, { name: "Kids", vehicleIds: [strangerCar] }]),
      200,
      (b) => JSON.stringify(b.groups) === JSON.stringify([{ name: "Mine", vehicleIds: [strangerCar] }, { name: "Kids", vehicleIds: [strangerCar] }]),
    );
    check("side effect: GET /vehicles returns the groups in order", (await groupsOf(stranger.token)) === JSON.stringify([{ name: "Mine", vehicleIds: [strangerCar] }, { name: "Kids", vehicleIds: [strangerCar] }]));
    check("side effect: nobody else's groups changed", (await groupsOf(owner.token)) === "[]");
    expect400("PUT /garage/groups with the same name twice is 400", await putGroups(stranger.token, [{ name: "Mine", vehicleIds: [] }, { name: "mine ", vehicleIds: [] }]));
    expect400("PUT /garage/groups with a blank name is 400", await putGroups(stranger.token, [{ name: "  ", vehicleIds: [] }]));
    check("side effect: refused saves left the groups alone", (await groupsOf(stranger.token)).includes("Kids"));
    expect("PUT /garage/groups with an empty list removes them", await putGroups(stranger.token, []), 200, (b) => b.groups.length === 0);

    expectNoAccess("POST /photos to a vehicle you have no access to is 404", await add(photosPath, stranger.token, "intruder"));
    expect401("POST /photos/reorder without a token is 401", await reorder(null, [p1, p2]));

    // Reorder: the happy path first.
    check("photos start in upload order", (await order(photosPath, owner.token)) === [p1, p2, p3].join(","));
    expect("POST /photos/reorder applies the new order", await reorder(owner.token, [p3, p1, p2]), 200, (b) => b.ok === true);
    check("side effect: GET /photos returns the new order", (await order(photosPath, owner.token)) === [p3, p1, p2].join(","));

    // The defect: only the FIRST id was checked. Lead with one of your own
    // photos and the rest could be anybody's.
    expectNoAccess("reorder with a stranger's photo ids after one of your own is 404", await reorder(owner.token, [p1, s2, s1]));
    check("side effect: the stranger's photo order is untouched", (await order(strangerPhotosPath, stranger.token)) === [s1, s2].join(","));
    check("side effect: a refused reorder changed none of the caller's own photos either", (await order(photosPath, owner.token)) === [p3, p1, p2].join(","));
    expectNoAccess("reorder of only someone else's photos is 404", await reorder(stranger.token, [p2, p1, p3]));
    check("side effect: the owner's order is untouched", (await order(photosPath, owner.token)) === [p3, p1, p2].join(","));
    expectNoAccess("reorder with an unknown id is 404", await reorder(owner.token, [p1, MISSING]));
    expect("reorder with the same id listed twice is accepted (first position wins)", await reorder(owner.token, [p1, p2, p1, p3]), 200);
    check("side effect: order is p1, p2, p3", (await order(photosPath, owner.token)) === [p1, p2, p3].join(","));

    // Attaching a photo to a service entry / issue: it must be THIS vehicle's.
    const attached = expect(
      "POST /photos attached to this vehicle's own service entry is 200",
      await add(photosPath, owner.token, "receipt", { kind: "receipt", serviceEntryId: serviceId }),
      200,
      (b) => b.ok === true && b.id,
    ).body.id;
    check(
      "side effect: it is listed under ?serviceEntryId=",
      (await order(`${photosPath}?serviceEntryId=${serviceId}`, owner.token)) === attached,
    );
    expect400(
      "POST /photos with ANOTHER vehicle's serviceEntryId is 400",
      await add(photosPath, owner.token, "planted", { kind: "receipt", serviceEntryId: strangerService }),
      "service entry",
    );
    check(
      "side effect: nothing was attached to the stranger's service entry",
      (await order(`${strangerPhotosPath}?serviceEntryId=${strangerService}`, stranger.token)) === "",
    );
    expect400("POST /photos with an unknown serviceEntryId is 400", await add(photosPath, owner.token, "x", { kind: "receipt", serviceEntryId: MISSING }), "service entry");
    expect400("POST /photos with an unknown issueId is 400", await add(photosPath, owner.token, "x", { kind: "damage", issueId: MISSING }), "issue");
    expect400(
      "POST /photos with both serviceEntryId and issueId is 400",
      await add(photosPath, owner.token, "x", { kind: "other", serviceEntryId: serviceId, issueId: MISSING }),
      "not both",
    );

    // Delete: the row and the stored file.
    expectNoAccess("DELETE /photos/:id of someone else's photo is 404", await call("DELETE", `/api/v1/photos/${p2}`, { token: stranger.token }));
    expect("…and the photo is still served to its owner", await call("GET", `/api/v1/photos/${p2}/file`, { token: owner.token }), 200);
    const photoDataDir = process.env.SCRATCH_DATA_DIR ?? null;
    if (database && photoDataDir) {
      const { access } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const onDisk = (key) => access(join(photoDataDir, "photos", key)).then(() => true, () => false);
      const keyOf = (id) => database.prepare("SELECT storageKey FROM Photo WHERE id = ?").get(id).storageKey;
      const [key1, key2] = [keyOf(p1), keyOf(p2)];
      check("before delete: the photo's file is on disk", await onDisk(key1));
      expect("DELETE /photos/:id deletes a photo", await call("DELETE", `/api/v1/photos/${p1}`, { token: owner.token }), 200, (b) => b.ok === true);
      check("side effect: DELETE /photos/:id removed the stored file from disk", !(await onDisk(key1)));
      check("side effect: other photos' files are still on disk", await onDisk(key2));
    } else {
      skip("DELETE /photos/:id removes the stored file", "set SCRATCH_DB and SCRATCH_DATA_DIR");
      expect("DELETE /photos/:id deletes a photo", await call("DELETE", `/api/v1/photos/${p1}`, { token: owner.token }), 200, (b) => b.ok === true);
    }
    expectNoAccess("the deleted photo is gone (GET file is 404)", await call("GET", `/api/v1/photos/${p1}/file`, { token: owner.token }));
    const remaining = (await order(photosPath, owner.token)).split(",");
    check(
      "side effect: the deleted photo is no longer listed, the others are",
      !remaining.includes(p1) && remaining.length === 3 && [p2, p3, attached].every((id) => remaining.includes(id)),
      remaining.join(","),
    );
    expectNoAccess("deleting it a second time is 404", await call("DELETE", `/api/v1/photos/${p1}`, { token: owner.token }));
  }

  // ---------------------------------------------------------------------
  // Upload limits: wrong type / too large / not a form must be refused with
  // a clear 400 or 413 in the usual JSON shape — never a 500 — and without
  // the server swallowing the whole body first.
  // ---------------------------------------------------------------------
  console.log("\n# uploads (type and size limits)");
  const MB = 1024 * 1024;
  /** A hand-built multipart body, sent as a stream so there is NO Content-Length header. */
  const streamedUpload = async (path, token, megabytes) => {
    const boundary = `----check${Date.now()}`;
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (sent === 0) controller.enqueue(head);
        if (sent < megabytes) {
          controller.enqueue(Buffer.alloc(MB, 0x41));
          sent += 1;
        } else {
          controller.enqueue(tail);
          controller.close();
        }
      },
    });
    try {
      const response = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": RUN_IP, "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
        duplex: "half",
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch (error) {
      // The server may hang up as soon as it has seen too much; that is a refusal too.
      return { status: 0, body: null, error: String(error?.cause?.code ?? error) };
    }
  };
  const uploadError = (status, code) => (b) => b.ok === false && b.code === code && typeof b.message === "string" && b.message.length > 0;
  {
    const photosPath = `${base}/photos`;
    const photoCount = async () => (await call("GET", photosPath, { token: owner.token })).body.photos.length;
    const before = await photoCount();
    expect(
      "POST /photos with a non-image file is 400 unsupported_type",
      await upload(photosPath, { token: owner.token, bytes: Buffer.from("just some text"), type: "text/plain", filename: "notes.txt" }),
      400,
      uploadError(400, "unsupported_type"),
    );
    expect(
      "POST /photos with a file just over 10 MB is 413 file_too_large",
      await upload(photosPath, { token: owner.token, bytes: Buffer.alloc(10 * MB + 1, 0x41) }),
      413,
      uploadError(413, "file_too_large"),
    );
    expect(
      "POST /photos with a 13 MB request is 413 (refused from Content-Length)",
      await upload(photosPath, { token: owner.token, bytes: Buffer.alloc(13 * MB, 0x41) }),
      413,
      uploadError(413, "file_too_large"),
    );
    const streamed = await streamedUpload(photosPath, owner.token, 13);
    check(
      "POST /photos streaming 13 MB with no Content-Length is cut off (413)",
      streamed.status === 413 && streamed.body?.code === "file_too_large",
      JSON.stringify(streamed),
    );
    expect("POST /photos with no file is 400", await upload(photosPath, { token: owner.token, fields: { kind: "vehicle" } }), 400, uploadError(400, "invalid_upload"));
    expect("POST /photos with a JSON body instead of a form is 400", await call("POST", photosPath, { token: owner.token, body: { file: "nope" } }), 400, uploadError(400, "invalid_upload"));
    expect("POST /photos with a broken multipart body is 400", await fetch(`${API}${photosPath}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.token}`, "cf-connecting-ip": RUN_IP, "Content-Type": "multipart/form-data; boundary=xyz" },
      body: "this is not multipart at all",
    }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) })), 400, (b) => b?.ok === false);
    check("side effect: none of the refused uploads created a photo", (await photoCount()) === before);
    expect("a normal upload still works after all that", await upload(photosPath, { token: owner.token, bytes: fakeJpeg("ok"), fields: { kind: "vehicle" } }), 200, (b) => b.ok === true);
  }

  // ---------------------------------------------------------------------
  // Pump-photo scan (POST /ocr/fuel). Needs the server started with
  // OCR_TRANSPORT=stub (the dev-server script does this) so no photo leaves
  // this machine and no API key is needed.
  // ---------------------------------------------------------------------
  console.log("\n# scan (POST /ocr/fuel)");
  {
    const SCAN = "/api/v1/ocr/fuel";
    const scanner = await signUp("scanner"); // a fresh free account: 3 scans a month, none used
    const scan = (options = {}) => upload(SCAN, { token: scanner.token, bytes: fakeJpeg("pump"), filename: "scan.jpg", ...options });

    expect401("POST /ocr/fuel without a token is 401", await upload(SCAN, { bytes: fakeJpeg("pump") }));
    expect("POST /ocr/fuel before AI consent is 403 ai_consent_required", await scan(), 403, (b) => b.code === "ai_consent_required");
    expect("grant AI consent", await call("POST", "/api/v1/consent/ai", { token: scanner.token, body: { granted: true } }), 200);

    // Bad uploads: clear 400 / 413, never 500, and they must not use up a scan.
    expect("scan with a non-image file is 400 unsupported_type", await scan({ bytes: Buffer.from("hello"), type: "text/plain", filename: "a.txt" }), 400, uploadError(400, "unsupported_type"));
    expect("scan with a HEIC photo is 400 unsupported_type (the model can't read HEIC)", await scan({ type: "image/heic", filename: "a.heic" }), 400, uploadError(400, "unsupported_type"));
    expect("scan with a file just over 10 MB is 413 file_too_large", await scan({ bytes: Buffer.alloc(10 * MB + 1, 0x41) }), 413, uploadError(413, "file_too_large"));
    expect("scan with a 13 MB request is 413 file_too_large", await scan({ bytes: Buffer.alloc(13 * MB, 0x41) }), 413, uploadError(413, "file_too_large"));
    const streamedScan = await streamedUpload(SCAN, scanner.token, 13);
    check("scan streaming 13 MB with no Content-Length is cut off (413)", streamedScan.status === 413, JSON.stringify(streamedScan));
    expect("scan with no file is 400", await scan({ bytes: null, fields: { note: "no file here" } }), 400, uploadError(400, "invalid_upload"));
    expect("scan with a JSON body instead of a form is 400", await call("POST", SCAN, { token: scanner.token, body: {} }), 400, uploadError(400, "invalid_upload"));
    if (database && scanner.userId) {
      const usage = database.prepare("SELECT COUNT(*) AS n FROM OcrUsage WHERE userId = ?").get(scanner.userId);
      check("side effect: refused uploads used none of the scan quota", Number(usage.n) === 0, `${usage.n} rows`);
    } else {
      skip("refused uploads used none of the scan quota", "set SCRATCH_DB");
    }

    // Quota. A free account gets 3 scans a month. The server reserves a scan
    // BEFORE calling the model, so requests sent together can't all slip
    // through, and gives the reservation back if the model call fails.
    const usageRows = () =>
      database && scanner.userId ? Number(database.prepare("SELECT COUNT(*) AS n FROM OcrUsage WHERE userId = ?").get(scanner.userId).n) : null;

    // A scan that FAILS at the model must not cost a scan. (The stub fails
    // when the image contains this marker.)
    const failing = Buffer.concat([fakeJpeg("fail"), Buffer.from("stub-ocr-please-fail")]);
    expect("a scan the model fails on is 502", await scan({ bytes: failing }), 502, (b) => b.ok === false);
    if (usageRows() !== null) check("side effect: the failed scan's reservation was released (0 used)", usageRows() === 0, `${usageRows()} rows`);

    // Ten at once: exactly three may succeed.
    const burst = await Promise.all(Array.from({ length: 10 }, () => scan()));
    const tally = burst.reduce((counts, reply) => ({ ...counts, [reply.status]: (counts[reply.status] ?? 0) + 1 }), {});
    check(
      "10 scans sent at once on a free account: exactly 3 succeed, 7 are 402 quota_exceeded",
      tally[200] === 3 && tally[402] === 7 && burst.filter((r) => r.status === 402).every((r) => r.body.code === "quota_exceeded" && r.body.limit === 3),
      JSON.stringify(tally),
    );
    check(
      "the successful scans return fields and a quota within the limit",
      burst.filter((r) => r.status === 200).every((r) => r.body.ok === true && r.body.fields?.gallons > 0 && r.body.quota.limit === 3 && r.body.quota.used <= 3),
    );
    if (usageRows() !== null) check("side effect: exactly 3 scans are recorded", usageRows() === 3, `${usageRows()} rows`);
    expect(
      "one more scan is 402 with used 3 of 3",
      await scan(),
      402,
      (b) => b.code === "quota_exceeded" && b.used === 3 && b.limit === 3,
    );
    expect("a failing scan when the quota is already used up is 402, not 502 (nothing is sent to the model)", await scan({ bytes: failing }), 402);
  }

  // =====================================================================
  // SERVICE DETAIL  (branch feat/service-detail)
  // Part and oil fields on service entries, safe retries with `clientId`,
  // GET /service/last ("same as last time"), and receipt photos.
  // Uses its own account and vehicles so nothing above is disturbed.
  // =====================================================================
  console.log("\n# service detail (part/oil fields, clientId retries, service/last, receipt photos)");
  {
    const DETAIL_FIELDS = ["partBrand", "partNumber", "oilViscosity", "oilType", "oilFilterPart", "oilQuarts"];
    const account = await signUp("detail");
    const user = account.token;
    const makeCar = async (nickname) =>
      (await call("POST", "/api/v1/vehicles", { token: user, body: { nickname, year: 2020, make: "Subaru", model: "Outback" } })).body.vehicle.id;
    const car = await makeCar("Detail Car");
    const otherCar = await makeCar("Other Car");
    const carBase = `/api/v1/vehicles/${car}`;
    const otherBase = `/api/v1/vehicles/${otherCar}`;
    check("setup: the detail account has two vehicles", Boolean(car && otherCar));

    const post = (body, { token = user, vehicleBase = carBase } = {}) => call("POST", `${vehicleBase}/service`, { token, body });
    const patch = (id, body, token = user) => call("PATCH", `${carBase}/service/${id}`, { token, body });
    const getEntry = async (id, token = user) => (await call("GET", `${carBase}/service/${id}`, { token })).body.entry;
    const last = (serviceType, { token = user, vehicleBase = carBase } = {}) =>
      call("GET", `${vehicleBase}/service/last${serviceType === undefined ? "" : `?serviceType=${encodeURIComponent(serviceType)}`}`, { token });
    const pick = (entry) => Object.fromEntries(DETAIL_FIELDS.map((field) => [field, entry?.[field]]));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    // confirmOdometer: these checks are about the detail fields, not about
    // the odometer sanity rule, so every body says "the reading is right".
    const oilBody = (daysBack, odometer, extra = {}) => ({
      serviceType: "oil_change",
      performedAt: daysAgo(daysBack),
      odometer,
      confirmOdometer: true,
      diy: true,
      totalCost: 52.4,
      ...extra,
    });
    const details = {
      partBrand: "Mobil 1",
      partNumber: "M1-0W20-5QT",
      oilViscosity: "0W-20",
      oilType: "synthetic",
      oilFilterPart: "Subaru 15208AA15A",
      oilQuarts: 4.5,
    };

    // --- create with every detail field, read them back -------------------
    const firstReply = expect(
      "POST /service with all six detail fields is 201 { ok, id } (no `deduped` key on a new entry)",
      await post(oilBody(30, 60000, details)),
      201,
      (b) => b.ok === true && typeof b.id === "string" && !("deduped" in b),
    );
    const firstId = firstReply.body.id;
    const firstEntry = await getEntry(firstId);
    check("GET /service/:id returns the six detail fields as saved", same(pick(firstEntry), details), JSON.stringify(firstEntry));
    check(
      "GET /service/:id has `photos: []` for an entry with no photos, and never a clientId",
      Array.isArray(firstEntry.photos) && firstEntry.photos.length === 0 && !("clientId" in firstEntry),
      JSON.stringify(firstEntry),
    );
    check(
      "GET /service/:id keeps every field it had before (label, costs, diy, ...)",
      firstEntry.id === firstId && firstEntry.label === "Oil change" && firstEntry.category === "routine" && firstEntry.odometer === 60000 &&
        firstEntry.totalCost === 52.4 && firstEntry.partsCost === null && firstEntry.diy === true && firstEntry.notes === null,
      JSON.stringify(firstEntry),
    );
    const plainId = (await post({ serviceType: "tire_rotation", performedAt: daysAgo(29), odometer: 60050, confirmOdometer: true })).body.id;
    const plainEntry = await getEntry(plainId);
    check(
      "an entry created without detail fields returns all six as null (the keys are still there)",
      DETAIL_FIELDS.every((field) => field in plainEntry && plainEntry[field] === null),
      JSON.stringify(plainEntry),
    );
    expect(
      "POST /service: detail text is trimmed, and \"\" / null count as not set",
      await post({ serviceType: "air_filter", performedAt: daysAgo(28), odometer: 60100, confirmOdometer: true, partBrand: "  Wix  ", partNumber: "", oilType: null }),
      201,
    );
    const trimmed = (await last("air_filter")).body.entry;
    check("…read back: partBrand \"Wix\", partNumber null, oilType null", trimmed.partBrand === "Wix" && trimmed.partNumber === null && trimmed.oilType === null, JSON.stringify(trimmed));

    // --- validation --------------------------------------------------------
    expect400("POST /service with oilType \"olive\" is 400 and names the allowed types", await post(oilBody(1, 70000, { oilType: "olive" })), "oilType: Must be one of: conventional, synthetic, high-mileage, blend");
    for (const oilType of ["conventional", "synthetic", "high-mileage", "blend"]) {
      check(`oilType "${oilType}" is accepted`, (await patch(firstId, oilBody(30, 60000, { oilType }))).status === 200);
    }
    await patch(firstId, oilBody(30, 60000, { oilType: "synthetic" }));
    expect400("POST /service with oilQuarts 0 is 400", await post(oilBody(1, 70000, { oilQuarts: 0 })), "oilQuarts");
    expect400("POST /service with oilQuarts 51 is 400", await post(oilBody(1, 70000, { oilQuarts: 51 })), "oilQuarts");
    expect400("POST /service with oilQuarts -1 is 400", await post(oilBody(1, 70000, { oilQuarts: -1 })), "oilQuarts");
    expect400("POST /service with oilQuarts as a string is 400 (JSON numbers only)", await post(oilBody(1, 70000, { oilQuarts: "4.5" })), "oilQuarts");
    expect400("POST /service with a 121-character partBrand is 400", await post(oilBody(1, 70000, { partBrand: "x".repeat(121) })), "partBrand");
    expect400("POST /service with a 121-character partNumber is 400", await post(oilBody(1, 70000, { partNumber: "x".repeat(121) })), "partNumber");
    expect400("POST /service with a 121-character oilFilterPart is 400", await post(oilBody(1, 70000, { oilFilterPart: "x".repeat(121) })), "oilFilterPart");
    expect400("POST /service with a 21-character oilViscosity is 400", await post(oilBody(1, 70000, { oilViscosity: "x".repeat(21) })), "oilViscosity");
    expect400("POST /service with an empty clientId is 400", await post(oilBody(1, 70000, { clientId: "" })), "clientId");
    expect400("POST /service with a 101-character clientId is 400", await post(oilBody(1, 70000, { clientId: "c".repeat(101) })), "clientId");
    expect400("PATCH /service/:id with oilType \"olive\" is 400", await patch(firstId, oilBody(30, 60000, { oilType: "olive" })), "oilType");
    expect400("PATCH /service/:id with oilQuarts 0 is 400", await patch(firstId, oilBody(30, 60000, { oilQuarts: 0 })), "oilQuarts");
    expect400("PATCH /service/:id with oilQuarts 51 is 400", await patch(firstId, oilBody(30, 60000, { oilQuarts: 51 })), "oilQuarts");
    check("side effect: none of the refused requests created or changed anything", same(pick(await getEntry(firstId)), details) && (await last("oil_change")).body.entry.id === firstId);
    expect("oilQuarts 50 (the largest allowed) is accepted", await patch(firstId, oilBody(30, 60000, { oilQuarts: 50 })), 200);
    await patch(firstId, oilBody(30, 60000, { oilQuarts: 4.5 }));

    // --- PATCH: absent leaves it, null / "" clears it, a value replaces it --
    expect(
      "PATCH /service/:id from an OLDER app build (no detail keys at all) is 200",
      await patch(firstId, oilBody(30, 60000, { totalCost: 55, notes: "edited by an old build" })),
      200,
      (b) => b.ok === true,
    );
    let afterPatch = await getEntry(firstId);
    check(
      "…a key ABSENT from the body leaves all six stored values untouched (and the rest of the edit is saved)",
      same(pick(afterPatch), details) && afterPatch.totalCost === 55 && afterPatch.notes === "edited by an old build",
      JSON.stringify(afterPatch),
    );
    expect("PATCH /service/:id with partBrand null, oilViscosity \"\", oilQuarts null is 200", await patch(firstId, oilBody(30, 60000, { partBrand: null, oilViscosity: "", oilQuarts: null })), 200);
    afterPatch = await getEntry(firstId);
    check(
      "…null and \"\" CLEAR those three; the three keys that were absent are still there",
      same(pick(afterPatch), { ...details, partBrand: null, oilViscosity: null, oilQuarts: null }),
      JSON.stringify(afterPatch),
    );
    expect("PATCH /service/:id with partBrand, oilType and oilQuarts values is 200", await patch(firstId, oilBody(30, 60000, { partBrand: "Castrol", oilType: "blend", oilQuarts: 5 })), 200);
    afterPatch = await getEntry(firstId);
    check(
      "…a value REPLACES; absent keys keep what they had (partNumber, oilFilterPart kept; oilViscosity still cleared)",
      same(pick(afterPatch), { ...details, partBrand: "Castrol", oilType: "blend", oilQuarts: 5, oilViscosity: null }),
      JSON.stringify(afterPatch),
    );
    expect("PATCH /service/:id clearing all six at once is 200", await patch(firstId, oilBody(30, 60000, Object.fromEntries(DETAIL_FIELDS.map((field) => [field, null])))), 200);
    check("…all six are null", same(pick(await getEntry(firstId)), Object.fromEntries(DETAIL_FIELDS.map((field) => [field, null]))));
    expect("PATCH /service/:id setting all six again is 200", await patch(firstId, oilBody(30, 60000, details)), 200);
    check("…all six are back", same(pick(await getEntry(firstId)), details));

    // --- clientId: a retried POST must not create a twin -------------------
    const oilReminderId = (
      await call("POST", `${carBase}/reminders`, { token: user, body: { label: "Oil change", serviceType: "oil_change", intervalMiles: 5000 } })
    ).body.id;
    const reminder = async () => (await call("GET", `${carBase}/reminders`, { token: user })).body.reminders.find((r) => r.id === oilReminderId);
    check("setup: the new Oil change reminder starts from the entry already on file (60,000)", (await reminder())?.lastDoneMiles === 60000, JSON.stringify(await reminder()));

    const clientId = `check-${randomBytes(8).toString("hex")}`;
    const queued = oilBody(5, 66000, { ...details, clientId });
    const savedReply = expect("POST /service with a clientId is 201 the first time", await post(queued), 201, (b) => b.ok === true && b.id && !("deduped" in b));
    const savedId = savedReply.body.id;
    const reminderAfterSave = await reminder();
    check("side effect: the entry advanced the Oil change reminder to 66,000", reminderAfterSave.lastDoneMiles === 66000 && reminderAfterSave.lastDoneAt === queued.performedAt, JSON.stringify(reminderAfterSave));
    expect(
      "the SAME POST again (a retry after a lost reply) is 200 { ok, id: <same id>, deduped: true }",
      await post(queued),
      200,
      (b) => b.ok === true && b.id === savedId && b.deduped === true,
    );
    // A retry whose body differs proves the second request wrote nothing: if
    // it had been applied, the entry and the reminder would now say 67,000.
    expect(
      "a retry with the same clientId but a DIFFERENT body is still 200 deduped with the first id",
      await post(oilBody(4, 67000, { partBrand: "Changed", clientId })),
      200,
      (b) => b.id === savedId && b.deduped === true,
    );
    const afterRetry = await getEntry(savedId);
    check("…the stored entry is the first one, unchanged", afterRetry.odometer === 66000 && afterRetry.performedAt === queued.performedAt && same(pick(afterRetry), details), JSON.stringify(afterRetry));
    const reminderAfterRetry = await reminder();
    check(
      "…and the reminder was advanced once, not twice (still 66,000 on the first entry's date)",
      reminderAfterRetry.lastDoneMiles === 66000 && reminderAfterRetry.lastDoneAt === reminderAfterSave.lastDoneAt,
      JSON.stringify(reminderAfterRetry),
    );
    check("…GET /service/last still returns that one entry", (await last("oil_change")).body.entry.id === savedId);
    expect("PATCH /service/:id carrying a clientId is 200 (the key is ignored)", await patch(savedId, { ...queued, clientId: "something-else" }), 200);
    if (database) {
      const one = (sqlText, ...args) => database.prepare(sqlText).get(...args);
      check("database: exactly one ServiceEntry row has that clientId", one("SELECT COUNT(*) AS n FROM ServiceEntry WHERE vehicleId = ? AND clientId = ?", car, clientId).n === 1);
      check("database: the vehicle has exactly two oil_change rows (no twin)", one("SELECT COUNT(*) AS n FROM ServiceEntry WHERE vehicleId = ? AND serviceType = 'oil_change'", car).n === 2);
      check("database: PATCH did not change the stored clientId", one("SELECT clientId FROM ServiceEntry WHERE id = ?", savedId).clientId === clientId);
      const mirror = () => database.prepare("SELECT miles FROM OdometerReading WHERE source = 'service' AND sourceId = ?").all(savedId);
      check("database: the entry has exactly one odometer mirror row (66,000)", mirror().length === 1 && mirror()[0].miles === 66000, JSON.stringify(mirror()));
      // Simulate a save that died halfway: the entry exists, its odometer row doesn't.
      database.prepare("DELETE FROM OdometerReading WHERE source = 'service' AND sourceId = ?").run(savedId);
      expect("a deduped retry of an entry whose odometer row is missing is still 200 deduped", await post(queued), 200, (b) => b.id === savedId && b.deduped === true);
      check("…and it put the odometer mirror row back (one row, 66,000)", mirror().length === 1 && mirror()[0].miles === 66000, JSON.stringify(mirror()));
    } else {
      skip("clientId retry: one row, one odometer mirror, mirror repaired", "set SCRATCH_DB");
    }
    const otherCarReply = expect(
      "the same clientId on a DIFFERENT vehicle is a new entry (201): the id is per vehicle",
      await post(oilBody(5, 12000, { clientId }), { vehicleBase: otherBase }),
      201,
      (b) => b.id && b.id !== savedId,
    );
    const otherCarEntry = otherCarReply.body.id;
    // Six copies of one queued entry sent at the same moment: one is saved,
    // the other five are told about it.
    const burstClientId = `burst-${randomBytes(8).toString("hex")}`;
    const burst = await Promise.all(
      Array.from({ length: 6 }, () => post({ serviceType: "wiper_blades", performedAt: daysAgo(3), odometer: 66100, confirmOdometer: true, clientId: burstClientId })),
    );
    const burstIds = new Set(burst.map((reply) => reply.body?.id));
    check(
      "6 identical POSTs sent at once: one 201, five 200 deduped, all with the same id",
      burst.filter((r) => r.status === 201).length === 1 && burst.filter((r) => r.status === 200 && r.body.deduped === true).length === 5 && burstIds.size === 1,
      JSON.stringify(burst.map((r) => [r.status, r.body])).slice(0, 400),
    );
    if (database) {
      const rows = database.prepare("SELECT COUNT(*) AS n FROM ServiceEntry WHERE vehicleId = ? AND clientId = ?").get(car, burstClientId).n;
      const mirrors = database.prepare("SELECT COUNT(*) AS n FROM OdometerReading WHERE source = 'service' AND sourceId = ?").get([...burstIds][0] ?? "").n;
      check("database: the burst left one entry and one odometer row", rows === 1 && mirrors === 1, JSON.stringify({ rows, mirrors }));
    } else {
      skip("burst left one entry and one odometer row", "set SCRATCH_DB");
    }
    const cabinBody = { serviceType: "cabin_filter", performedAt: daysAgo(2), odometer: 66200, confirmOdometer: true };
    const firstCabin = expect("POST /service WITHOUT a clientId, sent twice, creates two entries — only a clientId makes a retry safe", await post(cabinBody), 201).body.id;
    const secondCabin = expect("…the second one is 201 with a different id", await post(cabinBody), 201, (b) => b.id !== firstCabin).body.id;

    // --- GET /service/last ---------------------------------------------------
    const lastOil = expect("GET /service/last?serviceType=oil_change is 200 with an entry", await last("oil_change"), 200, (b) => b.entry && b.entry.id === savedId);
    check("service/last returns exactly the shape of GET /service/:id", same(lastOil.body.entry, await getEntry(savedId)), JSON.stringify(lastOil.body.entry));
    check(
      "service/last has every documented key",
      same(Object.keys(lastOil.body.entry).sort(), ["category", "customLabel", "diy", "engineHours", "id", "label", "laborCost", "notes", "odometer", "oilFilterPart", "oilQuarts", "oilType", "oilViscosity", "partBrand", "partNumber", "partsCost", "performedAt", "photos", "serviceType", "shopName", "totalCost"]),
      Object.keys(lastOil.body.entry).sort().join(","),
    );
    // An OLD job typed in today: it is the newest row, but not the latest work.
    const backdated = (await post(oilBody(90, 55000, { partBrand: "Old stuff" }))).body.id;
    check("service/last goes by when the work was done, not when it was typed in", backdated && (await last("oil_change")).body.entry.id === savedId);
    check("service/last: two entries on the same instant -> the one saved last", (await last("cabin_filter")).body.entry.id === secondCabin);
    expect("service/last for a type never logged on this vehicle is 200 { entry: null }", await last("brake_pads"), 200, (b) => "entry" in b && b.entry === null);
    expect("service/last is per vehicle: the other car's oil change is its own", await last("oil_change", { vehicleBase: otherBase }), 200, (b) => b.entry.id === otherCarEntry);
    expect("service/last for an unknown type id is 200 { entry: null }", await last("no_such_type"), 200, (b) => b.entry === null);
    expect("service/last?serviceType=custom with no custom entries is { entry: null }", await last("custom"), 200, (b) => b.entry === null);
    await post({ serviceType: "custom", customLabel: "Ceramic coat", performedAt: daysAgo(20), odometer: 62000, confirmOdometer: true });
    const newestCustom = (await post({ serviceType: "custom", customLabel: "Undercoating", performedAt: daysAgo(10), odometer: 64000, confirmOdometer: true, partBrand: "Fluid Film" })).body.id;
    expect(
      "service/last?serviceType=custom returns the latest custom entry",
      await last("custom"),
      200,
      (b) => b.entry.id === newestCustom && b.entry.label === "Undercoating" && b.entry.partBrand === "Fluid Film",
    );
    expect400("service/last with no serviceType is 400", await last(undefined), "serviceType");
    expect400("service/last with an empty serviceType is 400", await last(""), "serviceType");
    expect401("service/last without a token is 401", await last("oil_change", { token: null }));
    expectNoAccess("service/last as a stranger is 404", await last("oil_change", { token: stranger.token }));
    expectNoAccess("service/last as a stranger with no serviceType is 404 too (not 400)", await last(undefined, { token: stranger.token }));
    expectNoAccess("service/last on an unknown vehicle is 404", await last("oil_change", { vehicleBase: `/api/v1/vehicles/${MISSING}` }));
    // "last" must be its own route, not an entry whose id happens to be "last".
    check(
      "routing: /service/last is not handled by the /service/:entryId route (no \"Service entry not found\")",
      (await last("brake_pads")).status === 200 && (await call("GET", `${carBase}/service/last`, { token: user })).body.message !== "Service entry not found.",
    );
    expect("routing: PATCH /service/last is 405 (the route only reads)", await call("PATCH", `${carBase}/service/last`, { token: user, body: oilBody(1, 70000) }), 405);
    expect("routing: DELETE /service/last is 405", await call("DELETE", `${carBase}/service/last`, { token: user }), 405);
    check("…and a real entry id still reaches GET /service/:entryId", (await getEntry(savedId)).id === savedId);

    // --- receipt photos ------------------------------------------------------
    const photosPath = `${carBase}/photos`;
    const attach = (fields, { token = user, path = photosPath } = {}) => upload(path, { token, bytes: fakeJpeg(`detail-${fields.kind}`), fields });
    const receiptPhoto = expect(
      "POST /photos with kind=receipt and serviceEntryId attaches a receipt to the entry",
      await attach({ kind: "receipt", serviceEntryId: savedId }),
      200,
      (b) => b.ok === true && typeof b.id === "string",
    ).body.id;
    const beforePhoto = (await attach({ kind: "before", serviceEntryId: savedId })).body.id;
    const loosePhoto = (await attach({ kind: "vehicle" })).body.id; // a photo of the car, attached to no entry
    check("setup: three photos uploaded", Boolean(receiptPhoto && beforePhoto && loosePhoto));
    const wantPhotos = [{ id: receiptPhoto, kind: "receipt" }, { id: beforePhoto, kind: "before" }];
    check("GET /service/:id lists the entry's photos as [{ id, kind }], oldest first", same((await getEntry(savedId)).photos, wantPhotos), JSON.stringify((await getEntry(savedId)).photos));
    check("GET /service/last lists the same photos", same((await last("oil_change")).body.entry.photos, wantPhotos));
    check("another entry's photo list is still empty", same((await getEntry(firstId)).photos, []));
    expect("the receipt image can be fetched (GET /photos/:id/file)", await call("GET", `/api/v1/photos/${receiptPhoto}/file`, { token: user }), 200);
    expect400(
      "POST /photos naming an entry that belongs to ANOTHER vehicle is 400",
      await attach({ kind: "receipt", serviceEntryId: otherCarEntry }),
      "service entry",
    );
    expect400(
      "…and the other way round (this car's entry through the other car's URL) is 400",
      await attach({ kind: "receipt", serviceEntryId: savedId }, { path: `${otherBase}/photos` }),
      "service entry",
    );
    expectNoAccess("POST /photos to the entry as a stranger is 404", await attach({ kind: "receipt", serviceEntryId: savedId }, { token: stranger.token }));
    check("side effect: the refused uploads attached nothing", same((await getEntry(savedId)).photos, wantPhotos));

    // Roles: give the stranger account a direct share on this vehicle.
    let memberPhoto = null;
    if (database && stranger.userId && account.userId) {
      const setShare = (role) => {
        database.prepare("DELETE FROM VehicleShare WHERE vehicleId = ? AND userId = ?").run(car, stranger.userId);
        if (role) {
          database
            .prepare("INSERT INTO VehicleShare (id, vehicleId, userId, role, createdByUserId, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
            .run(`detail_${Date.now()}_${role}`, car, stranger.userId, role, account.userId, Date.now());
        }
      };
      setShare("viewer");
      expect("a viewer can GET /service/last", await last("oil_change", { token: stranger.token }), 200, (b) => b.entry.id === savedId);
      check("a viewer sees the detail fields and photos on GET /service/:id", same(await getEntry(savedId, stranger.token), await getEntry(savedId)));
      expectNoAccess("a viewer cannot attach a receipt photo (404)", await attach({ kind: "receipt", serviceEntryId: savedId }, { token: stranger.token }));
      expectNoAccess("a viewer cannot POST /service with detail fields (404)", await post(oilBody(1, 70000, details), { token: stranger.token }));
      setShare("member");
      memberPhoto = expect(
        "a member can attach a receipt photo to the entry",
        await attach({ kind: "receipt", serviceEntryId: savedId }, { token: stranger.token }),
        200,
        (b) => b.ok === true && b.id,
      ).body.id;
      check(
        "…and it is listed last (oldest first)",
        same((await getEntry(savedId)).photos, [...wantPhotos, { id: memberPhoto, kind: "receipt" }]),
      );
      // Since 2026-12-30 a member changes only what they logged themselves.
      expect("a member cannot PATCH an entry the owner logged (403)", await patch(savedId, { ...queued, oilQuarts: 4.7 }, stranger.token), 403, (b) => b.code === "not_yours");
      check("…and nothing changed", same(pick(await getEntry(savedId)), details));
      setShare(null);
      expectNoAccess("with the share removed, service/last is 404 again", await last("oil_change", { token: stranger.token }));
    } else {
      skip("viewer / member rules for service/last and receipt photos", "set SCRATCH_DB");
    }

    // --- deleting the entry removes its photos (rows AND files) -------------
    const entryPhotoIds = [receiptPhoto, beforePhoto, ...(memberPhoto ? [memberPhoto] : [])];
    const detailDataDir = process.env.SCRATCH_DATA_DIR ?? null;
    let onDisk = null;
    let keys = null;
    if (database && detailDataDir) {
      const { access } = await import("node:fs/promises");
      const { join } = await import("node:path");
      onDisk = (key) => access(join(detailDataDir, "photos", key)).then(() => true, () => false);
      keys = Object.fromEntries([...entryPhotoIds, loosePhoto].map((id) => [id, database.prepare("SELECT storageKey FROM Photo WHERE id = ?").get(id)?.storageKey]));
      const present = await Promise.all(Object.values(keys).map((key) => onDisk(key)));
      check("before the delete: every photo's file is on disk", present.every(Boolean), JSON.stringify(present));
    }
    expect("DELETE /service/:id on an entry with photos is 200", await call("DELETE", `${carBase}/service/${savedId}`, { token: user }), 200, (b) => b.ok === true);
    const listedAfter = (await call("GET", photosPath, { token: user })).body.photos.map((photo) => photo.id);
    check(
      "side effect: the entry's photos are gone from GET /photos; the car's own photo is still there",
      entryPhotoIds.every((id) => !listedAfter.includes(id)) && listedAfter.includes(loosePhoto),
      JSON.stringify(listedAfter),
    );
    for (const id of entryPhotoIds) {
      expectNoAccess(`side effect: a deleted entry's photo can no longer be fetched (${id === receiptPhoto ? "receipt" : id === beforePhoto ? "before" : "member's receipt"})`, await call("GET", `/api/v1/photos/${id}/file`, { token: user }));
    }
    expect("the car's own photo is still served", await call("GET", `/api/v1/photos/${loosePhoto}/file`, { token: user }), 200);
    if (database && onDisk && keys) {
      const rowsLeft = database.prepare("SELECT COUNT(*) AS n FROM Photo WHERE serviceEntryId = ?").get(savedId).n;
      check("database: no Photo rows are left for the deleted entry", rowsLeft === 0, `${rowsLeft} rows`);
      const filesLeft = await Promise.all(entryPhotoIds.map((id) => onDisk(keys[id])));
      check("disk: the deleted entry's photo files were removed (they used to be orphaned)", filesLeft.every((there) => !there), JSON.stringify(filesLeft));
      check("disk: the car's own photo file was not touched", await onDisk(keys[loosePhoto]));
    } else {
      skip("deleting an entry removes its photo rows and files", "set SCRATCH_DB and SCRATCH_DATA_DIR");
    }
    check("after the delete, service/last falls back to the previous oil change", (await last("oil_change")).body.entry.id === firstId);
    check("…and the reminder fell back with it (60,000)", (await reminder()).lastDoneMiles === 60000, JSON.stringify(await reminder()));
    // The retry token went with the entry, so the same clientId now saves a new one.
    expect("after the delete, the same clientId creates a fresh entry (201)", await post(queued), 201, (b) => b.id && b.id !== savedId && !("deduped" in b));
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
