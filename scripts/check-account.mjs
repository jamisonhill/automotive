#!/usr/bin/env node
/*
 * End-to-end check of the account-level features: full data export, account
 * deletion (rows AND files), notification preferences, the reminder sweep's
 * handling of those preferences, AI-scan consent, and Resend email delivery.
 *
 * Like check-mobile-api.mjs it talks to a RUNNING server over HTTP, so it
 * tests what a real client sees. Point it at a throwaway database, never
 * production: every run signs up five fresh accounts and deletes two of them.
 *
 * Start the server like this (the last three variables are what let this
 * script see the email the server "sends" — it runs a tiny fake Resend API
 * on RESEND_STUB_PORT and the server must be pointed at it):
 *
 *   export DATABASE_URL="file:$PWD/.scratch/dev.sqlite" DATA_DIR="$PWD/.scratch/data" \
 *     SESSION_SECRET="dev-only-session-secret-dev-only-session-secret" \
 *     APP_PUBLIC_URL="http://localhost:3996" PUSH_TRANSPORT=stub \
 *     CRON_SECRET="dev-only-cron-secret" OCR_TRANSPORT=stub \
 *     EMAIL_PROVIDER=resend RESEND_API_KEY="re_test_stub_key_123" \
 *     RESEND_API_BASE="http://127.0.0.1:3995"
 *   npx next dev -p 3996
 *
 * OCR_TRANSPORT=stub keeps scans on this machine. Without it the web scan
 * limit checks are skipped, so they can never spend real Anthropic money.
 *
 * Then run:
 *
 *   API=http://localhost:3996 \
 *   SCRATCH_DB=$PWD/.scratch/dev.sqlite SCRATCH_DATA_DIR=$PWD/.scratch/data \
 *   CRON_SECRET="dev-only-cron-secret" \
 *   node scripts/check-account.mjs
 *
 * Environment:
 *   API               Base URL of the running server (default http://localhost:3996).
 *   SCRATCH_DB        Absolute path of the SQLite file the server uses. Needed
 *                     for most checks: the script inserts fixture rows and
 *                     asserts on rows directly, through the `sqlite3` CLI.
 *   SCRATCH_DATA_DIR  The server's DATA_DIR, for file-on-disk assertions.
 *   CRON_SECRET       Same value the server has; used to trigger the sweep.
 *   RESEND_STUB_PORT  Port for the fake Resend API (default 3995). Must match
 *                     the port in the server's RESEND_API_BASE.
 *   UPDATE_GOLDEN=1   Re-capture scripts/fixtures/per-vehicle-csv-golden.json
 *                     from the server instead of comparing against it. Only
 *                     do this on a commit whose CSV output you trust.
 *
 * Prints PASS / FAIL / SKIP per check; exits non-zero if anything failed.
 * No dependencies: Node's built-in fetch and http, plus the system `sqlite3`
 * and `unzip` commands.
 *
 * What could go wrong running it:
 *   - Without SCRATCH_DB / SCRATCH_DATA_DIR most checks print SKIP.
 *   - If the server was not started with the three email variables above the
 *     fake Resend API never hears from it and the email checks FAIL with a
 *     hint.
 *   - Signups are rate-limited per client IP. The script sends a random
 *     private address in the cf-connecting-ip header on each run so repeated
 *     local runs do not trip that limit. (Only a server that is NOT behind
 *     Cloudflare trusts that header from a client — i.e. local dev.)
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API = (process.env.API ?? "http://localhost:3996").replace(/\/$/, "");
const SCRATCH_DB = process.env.SCRATCH_DB ?? null;
const SCRATCH_DATA_DIR = process.env.SCRATCH_DATA_DIR ?? null;
const CRON_SECRET = process.env.CRON_SECRET ?? null;
const RESEND_STUB_PORT = Number(process.env.RESEND_STUB_PORT ?? 3995);
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === "1";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.join(SCRIPT_DIR, "fixtures", "per-vehicle-csv-golden.json");

const PASSWORD = "Check-account-9xQ!";
// One pretend client address per run — see the header comment on rate limits.
const RUN_IP = `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
// Short unique tag so fixture row ids never collide between runs.
const RUN = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;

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

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * This script's fixtures aren't in mileage order (it tests accounts, not
 * odometers), and the server now questions out-of-order readings unless the
 * request confirms them. So every fuel, service and odometer write says so.
 */
function withOdometerConfirmed(urlPath, body) {
  const carriesReading = /\/(fuel|service|odometer)(\/[^/]+)?$/.test(urlPath);
  return carriesReading && body && typeof body === "object" ? { confirmOdometer: true, ...body } : body;
}

/**
 * One JSON API call. Returns { status, body, headers } where body is parsed
 * JSON when the response is JSON, else the raw text.
 */
async function call(method, urlPath, { token, body, rawBody, cookie } = {}) {
  const headers = { "cf-connecting-ip": RUN_IP };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${urlPath}`, {
    method,
    headers,
    redirect: "manual",
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(withOdometerConfirmed(urlPath, body)) : undefined,
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON — keep the text.
  }
  return { status: response.status, body: parsed, headers: response.headers };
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

const expect401 = (name, result) => expect(name, result, 401, (b) => b.ok === false);

async function signUp(label) {
  const email = `acct-${label}-${RUN}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: PASSWORD } });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Signup failed for ${email}: ${show(result)}`);
  }
  return { email, token: result.body.accessToken, userId: result.body.user.id };
}

/** Like signUp, but also keeps the refresh token (the phone's long-lived credential). */
async function signUpWithTokens(label) {
  const email = `acct-${label}-${RUN}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: PASSWORD } });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Signup failed for ${email}: ${show(result)}`);
  }
  return { email, token: result.body.accessToken, refreshToken: result.body.refreshToken, userId: result.body.user.id };
}

/** Create something through the API and return the response body, or throw. */
async function mustCreate(what, urlPath, token, body) {
  const result = await call("POST", urlPath, { token, body });
  if (result.status !== 200 && result.status !== 201) {
    throw new Error(`Could not create ${what}: ${show(result)}`);
  }
  return result.body;
}

/** Upload a photo through the real mobile endpoint. Returns the Photo id. */
async function uploadPhoto(token, vehicleId, bytes, caption) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
  form.append("kind", "vehicle");
  form.append("caption", caption);
  const response = await fetch(`${API}/api/v1/vehicles/${vehicleId}/photos`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "cf-connecting-ip": RUN_IP },
    body: form,
  });
  const body = await response.json();
  if (!body.ok) throw new Error(`Photo upload failed: ${response.status} ${JSON.stringify(body)}`);
  return body.id;
}

// ---------------------------------------------------------------------------
// SQLite helpers (through the sqlite3 command-line tool)
// ---------------------------------------------------------------------------

const hasDatabase = Boolean(SCRATCH_DB && existsSync(SCRATCH_DB));

/** Run SQL and return the rows as objects (SELECT) or [] (writes). */
function sql(statement) {
  const output = execFileSync("sqlite3", ["-json", "-cmd", ".timeout 5000", SCRATCH_DB], {
    // Foreign keys are off by default in the sqlite3 CLI; turn them on so a
    // bad fixture row fails loudly instead of being silently orphaned.
    input: `PRAGMA foreign_keys = ON;\n${statement}`,
    encoding: "utf8",
  });
  return output.trim() ? JSON.parse(output) : [];
}

/** Turn a JS value into a SQL literal the way Prisma stores it in SQLite. */
function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  // Prisma stores DateTime in SQLite as integer milliseconds since 1970.
  if (value instanceof Date) return String(value.getTime());
  return `'${String(value).replaceAll("'", "''")}'`;
}

function insertStatement(table, row) {
  const columns = Object.keys(row).map((c) => `"${c}"`).join(", ");
  const values = Object.values(row).map(literal).join(", ");
  return `INSERT INTO "${table}" (${columns}) VALUES (${values});`;
}

const count = (table, where) => Number(sql(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where};`)[0].n);

// ---------------------------------------------------------------------------
// Fake Resend API — records every request the server makes to it
// ---------------------------------------------------------------------------

/** Sending to this address makes the fake API answer 422, like Resend does for a bad request. */
const FORCE_ERROR_ADDRESS = "force-error@example.com";

/** Every request the fake Resend API has received, oldest first. */
const resendRequests = [];

function startResendStub() {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          // Leave json null — a check below will flag a non-JSON body.
        }
        resendRequests.push({ method: request.method, path: request.url, headers: request.headers, raw, json });
        if (json?.to?.includes?.(FORCE_ERROR_ADDRESS)) {
          // Same error shape as the real API.
          response.writeHead(422, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ statusCode: 422, name: "validation_error", message: "Invalid `to` field." }));
          return;
        }
        // Same success shape as the real API: { "id": "<uuid>" }.
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: `stub-${resendRequests.length}` }));
      });
    });
    server.on("error", reject);
    server.listen(RESEND_STUB_PORT, "127.0.0.1", () => resolve(server));
  });
}

/** Emails the stub received for one recipient. */
const emailsTo = (address) =>
  resendRequests.filter((r) => Array.isArray(r.json?.to) ? r.json.to.includes(address) : r.json?.to === address);

// ---------------------------------------------------------------------------
// Fixture vehicle: fixed, awkward values in every CSV dataset
// ---------------------------------------------------------------------------

/**
 * Insert a vehicle whose every row has FIXED content (dates, numbers, text
 * with commas / quotes / line breaks, nulls, booleans). Because nothing in it
 * depends on "now", the CSVs the server produces for it must match the golden
 * file byte for byte — that is how we know a refactor of the export code did
 * not change the existing per-vehicle CSV route's output.
 *
 * Row ids carry the run tag so reruns don't collide; the ids that APPEAR in
 * a CSV (source_id, resolved_issue_id, ...) are fixed strings.
 */
function insertFixtureVehicle(userId, files) {
  const vehicleId = `fx${RUN}veh`;
  const utc = (text) => new Date(text);
  const statements = [
    insertStatement("Vehicle", {
      id: vehicleId, userId, nickname: "Fixture, \"The Truck\"", year: 2008, make: "Toyota", model: "Tacoma",
      trim: "SR5", vin: "5TEUU42N08Z500001", engine: "4.0L V6", transmission: "5-speed automatic",
      drivetrain: "4WD", color: "Silver", licensePlate: "FIX-0001", purchaseDate: utc("2019-06-01T00:00:00Z"),
      purchaseMileage: 98000, purchasePrice: 15500.5, photoPath: files.vehiclePhotoName, notes: "Line one\nLine two",
      isActive: true, createdAt: utc("2020-01-02T03:04:05Z"), updatedAt: utc("2020-01-02T03:04:05Z"),
    }),
    insertStatement("Baseline", {
      id: `fx${RUN}base`, vehicleId, recordedAt: utc("2019-06-02T12:00:00Z"), mileageAtBaseline: 98000,
      treadFL: 7, treadFR: 7, treadRL: 6, treadRR: 6, tireBrand: "Michelin", brakePadFront: 6.5,
      oilCondition: "good", knownIssues: "Slight oil weep, valve cover", notes: "Bought used",
    }),
    insertStatement("FuelEntry", {
      id: `fx${RUN}fuel1`, vehicleId, filledAt: utc("2021-03-01T15:04:05Z"), odometer: 100000, gallons: 15.25,
      pricePerGallon: 2.899, totalCost: 44.21, octane: 87, station: "Shell, Main St", partialFill: false,
      missedFill: false, notes: null, tripMiles: null, tripMpg: null, createdAt: utc("2021-03-01T15:05:00Z"),
    }),
    insertStatement("FuelEntry", {
      id: `fx${RUN}fuel2`, vehicleId, filledAt: utc("2021-03-15T08:30:00Z"), odometer: 100305, gallons: 16.1,
      pricePerGallon: null, totalCost: null, octane: null, station: null, partialFill: true, missedFill: true,
      notes: "He said \"fill it\"\nand left", tripMiles: 305, tripMpg: 18.944099378881987,
      createdAt: utc("2021-03-15T08:31:00Z"),
    }),
    insertStatement("ServiceEntry", {
      id: `fx${RUN}svc1`, vehicleId, category: "routine", serviceType: "oil_change", customLabel: null,
      performedAt: utc("2021-04-01T10:00:00Z"), odometer: 100900, partBrand: "Toyota", partNumber: "90915-YZZD3",
      partCondition: "new", supplier: "Dealer", warrantyMonths: 12, warrantyMiles: 12000, partsCost: 32.5,
      laborCost: 0, totalCost: 32.5, diy: true, shopName: null, symptoms: null, diagnosis: null,
      notes: "5W-30, 5.5 qt", receiptPath: files.receiptName, oilType: "synthetic", oilViscosity: "5W-30",
      oilFilterPart: "90915-YZZD3", oilQuarts: 5.5, clientId: "fixed-phone-retry-token", resolvedIssueId: null,
      createdAt: utc("2021-04-01T11:00:00Z"), updatedAt: utc("2021-04-01T11:00:00Z"),
    }),
    insertStatement("ServiceEntry", {
      id: `fx${RUN}svc2`, vehicleId, category: "repair", serviceType: "custom", customLabel: "Replace \"clock spring\"",
      performedAt: utc("2021-05-20T16:45:00Z"), odometer: 102000, partsCost: null, laborCost: 180, totalCost: 310.75,
      diy: false, shopName: "Bob's Garage, LLC", symptoms: "Airbag light;\nhorn dead", diagnosis: "Open circuit",
      notes: null, receiptPath: null, resolvedIssueId: "fixed-issue-1", createdAt: utc("2021-05-20T17:00:00Z"),
      updatedAt: utc("2021-05-20T17:00:00Z"),
    }),
    insertStatement("TireSet", {
      id: `fx${RUN}tire1`, vehicleId, brand: "BFGoodrich", model: "All-Terrain T/A KO2", size: "265/70R16",
      loadIndex: "121", speedRating: "S", treadwear: 500, installedAt: utc("2020-10-10T00:00:00Z"),
      installMileage: 99000, removedAt: null, removeMileage: null, removeReason: null, cost: 899.99,
      notes: "Rotate every 5,000",
    }),
    insertStatement("TireSet", {
      id: `fx${RUN}tire0`, vehicleId, brand: "Michelin", model: "LTX", size: "245/75R16",
      installedAt: utc("2017-01-01T00:00:00Z"), installMileage: 70000, removedAt: utc("2020-10-10T00:00:00Z"),
      removeMileage: 99000, removeReason: "worn", cost: null, notes: null,
    }),
    insertStatement("TreadDepthLog", {
      id: `fx${RUN}tread1`, tireSetId: `fx${RUN}tire1`, recordedAt: utc("2021-01-10T00:00:00Z"), mileage: 99800,
      fl: 14, fr: 14, rl: 15, rr: 15, notes: "Even wear",
    }),
    insertStatement("TirePressureLog", {
      id: `fx${RUN}psi1`, vehicleId, tireSetId: `fx${RUN}tire1`, recordedAt: utc("2021-02-01T07:00:00Z"),
      ambientF: 41.5, flBefore: 29, frBefore: 30, rlBefore: 28.5, rrBefore: 29, flAfter: 32, frAfter: 32,
      rlAfter: 32, rrAfter: 32, notes: "Cold morning",
    }),
    insertStatement("Reminder", {
      id: `fx${RUN}rem1`, vehicleId, label: "Oil change", serviceType: "oil_change", intervalMiles: 5000,
      intervalMonths: 6, lastDoneMiles: 100900, lastDoneAt: utc("2021-04-01T10:00:00Z"), isActive: true,
      notes: "Synthetic only", notifyEnabled: false,
    }),
    insertStatement("Reminder", {
      id: `fx${RUN}rem2`, vehicleId, label: "Coolant, flush", serviceType: null, intervalMiles: null,
      intervalMonths: 60, lastDoneMiles: null, lastDoneAt: null, isActive: false, notes: null, notifyEnabled: false,
    }),
    insertStatement("Issue", {
      id: `fx${RUN}iss1`, vehicleId, reportedAt: utc("2021-05-01T09:00:00Z"), reportedMileage: 101500,
      status: "resolved", symptom: "Airbag light on, horn dead", diagnosis: "Clock spring", dtcCodes: "B1801,B1802",
      resolvedAt: utc("2021-05-20T16:45:00Z"), resolvedServiceEntryId: "fixed-service-1", notes: "See receipt",
    }),
    insertStatement("Issue", {
      id: `fx${RUN}iss2`, vehicleId, reportedAt: utc("2021-06-01T09:00:00Z"), reportedMileage: null,
      status: "open", symptom: "Squeak over bumps", diagnosis: null, dtcCodes: null, resolvedAt: null,
      resolvedServiceEntryId: null, notes: null,
    }),
    insertStatement("OdometerReading", {
      id: `fx${RUN}odo1`, vehicleId, miles: 98000, recordedAt: utc("2019-06-02T12:00:00Z"), source: "baseline",
      sourceId: null, createdAt: utc("2019-06-02T12:00:00Z"),
    }),
    insertStatement("OdometerReading", {
      id: `fx${RUN}odo2`, vehicleId, miles: 100000, recordedAt: utc("2021-03-01T15:04:05Z"), source: "fuel",
      sourceId: "fixed-source-fuel-1", createdAt: utc("2021-03-01T15:05:00Z"),
    }),
    insertStatement("OdometerReading", {
      id: `fx${RUN}odo3`, vehicleId, miles: 100950, recordedAt: utc("2021-04-10T00:00:00Z"), source: "manual",
      sourceId: null, createdAt: utc("2021-04-10T00:00:01Z"),
    }),
  ];
  sql(statements.join("\n"));
  return vehicleId;
}

const CSV_DATASETS = ["fuel", "service", "tires", "reminders", "issues", "odometer"];

/** Fetch all six CSVs for one vehicle from the existing per-vehicle route. */
async function fetchVehicleCsvs(cookie, vehicleId) {
  const result = {};
  for (const dataset of CSV_DATASETS) {
    const response = await fetch(`${API}/api/export/${vehicleId}/${dataset}`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    if (response.status !== 200) throw new Error(`GET /api/export/${vehicleId}/${dataset} -> ${response.status}`);
    result[dataset] = await response.text();
  }
  return result;
}

// ---------------------------------------------------------------------------
// Web helpers: sign in with the real login form, post server-action forms
// ---------------------------------------------------------------------------

/** Pull the "name=value" cookie pairs out of a response's Set-Cookie headers. */
function cookiesFrom(response) {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Decode the handful of HTML entities React emits inside attribute values. */
const decodeHtml = (text) =>
  text.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/**
 * Find the <form> in `html` that contains `marker` and return its hidden
 * inputs as [name, value] pairs. A form rendered with a server action carries
 * hidden "$ACTION_…" inputs; posting them back (as multipart form data) is
 * exactly what a browser does when JavaScript has not loaded yet, so it runs
 * the real action.
 */
function hiddenInputsOfForm(html, marker) {
  const forms = html.match(/<form[\s\S]*?<\/form>/g) ?? [];
  const form = forms.find((candidate) => candidate.includes(marker));
  if (!form) return null;
  const pairs = [];
  for (const input of form.match(/<input[^>]*type="hidden"[^>]*>/g) ?? []) {
    const name = /name="([^"]*)"/.exec(input)?.[1];
    const value = /value="([^"]*)"/.exec(input)?.[1] ?? "";
    if (name) pairs.push([decodeHtml(name), decodeHtml(value)]);
  }
  return pairs;
}

/**
 * Submit a server-action form the no-JavaScript way: GET the page, copy the
 * chosen form's hidden inputs, add `fields`, POST as multipart.
 * Returns the fetch Response (redirects are NOT followed), or null when the
 * form could not be found in the page.
 */
async function postPageForm(pagePath, cookie, marker, fields, ip = RUN_IP) {
  const page = await fetch(`${API}${pagePath}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" });
  const html = await page.text();
  const hidden = hiddenInputsOfForm(html, marker);
  if (!hidden) return null;
  const form = new FormData();
  for (const [name, value] of hidden) form.append(name, value);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return fetch(`${API}${pagePath}`, {
    method: "POST",
    headers: { ...(cookie ? { Cookie: cookie } : {}), "cf-connecting-ip": ip },
    body: form,
    redirect: "manual",
  });
}

/** Sign in through the real /login form; returns the session cookie string. */
async function webLogin(email) {
  const response = await postPageForm("/login", null, 'name="password"', { email, password: PASSWORD });
  if (!response) throw new Error("Could not find the login form in /login");
  const cookie = cookiesFrom(response);
  if (!cookie.includes("=")) throw new Error(`Web login for ${email} set no cookie (status ${response.status})`);
  return cookie;
}

/**
 * Call a server action the way the browser's JavaScript does: POST to the
 * page with the action's id in the Next-Action header. `form` carries the
 * arguments in React's encoding (field "0" is the argument list; "$K1" in it
 * means "the form fields whose names start with 1_").
 * Returns { status, headers, text } — text is React's streamed reply, in
 * which the action's return value appears as JSON.
 */
async function callAction(pagePath, cookie, actionId, form, ip = RUN_IP) {
  const response = await fetch(`${API}${pagePath}`, {
    method: "POST",
    headers: { Cookie: cookie, "Next-Action": actionId, Accept: "text/x-component", "cf-connecting-ip": ip },
    body: form,
    redirect: "manual",
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/**
 * Server actions that a client component imports are referenced from the
 * page's JavaScript as createServerReference("<id>", …, "<name>"). Download
 * the page's script files and return { name: id } for every one found.
 * (`next dev` keeps the names; a production build strips them, in which case
 * this returns {} and the dependent checks are skipped.)
 */
async function findClientActionIds(pageHtml) {
  const scriptPaths = [...new Set([...pageHtml.matchAll(/"(\/_next\/static\/chunks\/[^"\\]+\.js)/g)].map((m) => m[1]))];
  const ids = {};
  for (const scriptPath of scriptPaths) {
    const source = await (await fetch(`${API}${scriptPath}`)).text();
    for (const match of source.matchAll(/createServerReference[^(]{0,5}\)\("([0-9a-f]{20,})"[^;]{0,4000}?"(\w+)"\);/g)) {
      ids[match[2]] = match[1];
    }
  }
  return ids;
}

/**
 * Download the export ZIP, check it with the system unzip, and extract it.
 * Returns the response status/headers plus what unzip said.
 */
async function downloadExport(headers, workDir, label) {
  const response = await fetch(`${API}/api/v1/export`, { headers, redirect: "manual" });
  const zipPath = path.join(workDir, `${label}.zip`);
  const extractedDir = path.join(workDir, label);
  writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
  const result = { status: response.status, headers: response.headers, extractedDir, unzipTestOk: false, unzipTestOutput: "", listing: "" };
  try {
    // `unzip -t` re-reads every entry and verifies its CRC-32; it exits
    // non-zero (execFileSync throws) if anything is wrong with the archive.
    result.unzipTestOutput = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
    result.unzipTestOk = result.unzipTestOutput.includes("No errors detected");
    result.listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
    mkdirSync(extractedDir, { recursive: true });
    execFileSync("unzip", ["-q", zipPath, "-d", extractedDir]);
  } catch (error) {
    result.unzipTestOutput = String(error.stdout ?? error.message).slice(0, 300);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`Checking ${API}  (run ${RUN})\n`);
  if (!hasDatabase) console.log("NOTE  SCRATCH_DB not set or missing — database-backed checks will be skipped\n");

  const stub = await startResendStub();
  try {
    await runChecks();
  } finally {
    stub.close();
  }
}

async function runChecks() {
  const alice = await signUp("alice"); // owns two vehicles; exported, then deleted through the API
  const bob = await signUp("bob"); // the "other user" whose data must stay untouched

  // -------------------------------------------------------------------------
  // Seed: Alice gets one vehicle through the API and one fixture vehicle
  // -------------------------------------------------------------------------
  const aliceCar = (
    await mustCreate("vehicle", "/api/v1/vehicles", alice.token, {
      nickname: "Alice Daily", year: 2015, make: "Honda", model: "Civic", currentMiles: 50000,
    })
  ).vehicle.id;
  const aliceBase = `/api/v1/vehicles/${aliceCar}`;
  const aliceFuel = (
    await mustCreate("fuel", `${aliceBase}/fuel`, alice.token, {
      filledAt: "2026-01-05T12:00:00Z", odometer: 50300, gallons: 10, pricePerGallon: 3.5, station: "ALICE-STATION-ONE",
    })
  ).id;
  await mustCreate("fuel", `${aliceBase}/fuel`, alice.token, {
    filledAt: "2026-01-12T12:00:00Z", odometer: 50600, gallons: 10, totalCost: 36,
  });
  const aliceService = (
    await mustCreate("service", `${aliceBase}/service`, alice.token, {
      serviceType: "oil_change", performedAt: "2026-01-20T12:00:00Z", odometer: 50700, totalCost: 64.5,
      shopName: "ALICE-SHOP", notes: "0W-20",
    })
  ).id;
  const aliceReminder = (
    await mustCreate("reminder", `${aliceBase}/reminders`, alice.token, {
      label: "ALICE-REMINDER", serviceType: "oil_change", intervalMiles: 5000,
    })
  ).id;
  await mustCreate("odometer", `${aliceBase}/odometer`, alice.token, { miles: 50800 });

  // Random bytes stand in for images: nothing on the server decodes them, and
  // random content makes the "bytes equal what was uploaded" check meaningful.
  const alicePhotoBytes = randomBytes(4096);
  const alicePhotoId = await uploadPhoto(alice.token, aliceCar, alicePhotoBytes, "ALICE-PHOTO-CAPTION");

  // Bob: one vehicle, one fill-up, one uploaded photo.
  const bobCar = (
    await mustCreate("vehicle", "/api/v1/vehicles", bob.token, {
      nickname: "Bob Wagon", year: 2012, make: "Subaru", model: "Outback", currentMiles: 120000,
    })
  ).vehicle.id;
  await mustCreate("fuel", `/api/v1/vehicles/${bobCar}/fuel`, bob.token, {
    filledAt: "2026-02-01T12:00:00Z", odometer: 120200, gallons: 12, pricePerGallon: 3.1, station: "BOB-STATION",
  });
  const bobPhotoBytes = randomBytes(2048);
  const bobPhotoId = await uploadPhoto(bob.token, bobCar, bobPhotoBytes, "BOB-PHOTO-CAPTION");

  // The fixture vehicle also needs a receipt and a legacy vehicle photo on
  // disk. The API has no receipt upload (that is a web-form feature), so the
  // script writes the files where the server's storage layer keeps them and
  // points the rows at them — the same end state an upload produces.
  let fixtureCar = null;
  const fixtureFiles = { receiptName: null, receiptBytes: null, vehiclePhotoName: null, vehiclePhotoBytes: null };
  if (hasDatabase && SCRATCH_DATA_DIR) {
    const storedName = (bytes, extension) =>
      `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}-${randomBytes(4).toString("hex")}.${extension}`;
    fixtureFiles.receiptBytes = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(3000)]);
    fixtureFiles.receiptName = storedName(fixtureFiles.receiptBytes, "pdf");
    fixtureFiles.vehiclePhotoBytes = randomBytes(5000);
    fixtureFiles.vehiclePhotoName = storedName(fixtureFiles.vehiclePhotoBytes, "jpg");
    mkdirSync(path.join(SCRATCH_DATA_DIR, "receipts"), { recursive: true });
    mkdirSync(path.join(SCRATCH_DATA_DIR, "photos"), { recursive: true });
    writeFileSync(path.join(SCRATCH_DATA_DIR, "receipts", fixtureFiles.receiptName), fixtureFiles.receiptBytes);
    writeFileSync(path.join(SCRATCH_DATA_DIR, "photos", fixtureFiles.vehiclePhotoName), fixtureFiles.vehiclePhotoBytes);
    fixtureCar = insertFixtureVehicle(alice.userId, fixtureFiles);
  }

  const aliceCookie = await webLogin(alice.email);

  // -------------------------------------------------------------------------
  // Existing per-vehicle CSV route: output must not have changed
  // -------------------------------------------------------------------------
  console.log("# per-vehicle CSV route (must be byte-for-byte unchanged)");
  let routeCsvs = null;
  if (!fixtureCar) {
    skip("per-vehicle CSV output matches the golden capture", "set SCRATCH_DB and SCRATCH_DATA_DIR");
  } else {
    routeCsvs = await fetchVehicleCsvs(aliceCookie, fixtureCar);
    if (UPDATE_GOLDEN) {
      mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(routeCsvs, null, 2)}\n`);
      console.log(`NOTE  wrote golden CSV capture to ${GOLDEN_PATH}`);
    }
    if (!existsSync(GOLDEN_PATH)) {
      check("per-vehicle CSV output matches the golden capture", false, `missing ${GOLDEN_PATH}`);
    } else {
      const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
      for (const dataset of CSV_DATASETS) {
        check(
          `GET /api/export/:vehicleId/${dataset} is byte-for-byte the golden capture`,
          routeCsvs[dataset] === golden[dataset],
          `got ${JSON.stringify(routeCsvs[dataset]).slice(0, 200)}`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Full account export
  // -------------------------------------------------------------------------
  console.log("\n# full export (GET /api/v1/export)");
  expect401("export without auth is 401", await call("GET", "/api/v1/export"));

  // Share Alice's car with Bob. Bob can now SEE it in the app, but he does not
  // own it, so it must not appear in his export.
  if (hasDatabase) {
    sql(insertStatement("VehicleShare", {
      id: `fx${RUN}share`, vehicleId: aliceCar, userId: bob.userId, role: "viewer", createdByUserId: alice.userId,
    }));
  }

  const workDir = mkdtempSync(path.join(tmpdir(), "check-account-"));
  try {
    const aliceExport = await downloadExport({ Authorization: `Bearer ${alice.token}` }, workDir, "alice");
    check("export with a Bearer token is 200", aliceExport.status === 200, `status ${aliceExport.status}`);
    check(
      "export Content-Type is application/zip",
      aliceExport.headers.get("content-type") === "application/zip",
      aliceExport.headers.get("content-type"),
    );
    check(
      'export Content-Disposition is attachment; filename="domelight-export-YYYY-MM-DD.zip"',
      /^attachment; filename="domelight-export-\d{4}-\d{2}-\d{2}\.zip"$/.test(aliceExport.headers.get("content-disposition") ?? ""),
      aliceExport.headers.get("content-disposition"),
    );
    check(
      "export is not cacheable (Cache-Control: no-store)",
      (aliceExport.headers.get("cache-control") ?? "").includes("no-store"),
      aliceExport.headers.get("cache-control"),
    );
    check("`unzip -t` accepts the archive", aliceExport.unzipTestOk, aliceExport.unzipTestOutput);
    check(
      "`unzip -l` lists README.txt and data.json under domelight-export/",
      aliceExport.listing.includes("domelight-export/README.txt") && aliceExport.listing.includes("domelight-export/data.json"),
      aliceExport.listing.slice(0, 400),
    );

    const root = path.join(aliceExport.extractedDir, "domelight-export");
    const dataText = readFileSync(path.join(root, "data.json"), "utf8");
    let data = null;
    try {
      data = JSON.parse(dataText);
    } catch {
      // Reported by the next check.
    }
    check("data.json parses as JSON", data !== null);
    if (data) {
      check(
        "data.json account has the email and createdAt (ISO 8601 UTC)",
        data.account?.email === alice.email && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(data.account?.createdAt ?? ""),
        JSON.stringify(data.account),
      );
      const leaked = ["passwordHash", "tokenHash", "sessionEpoch", "revenueCatId", "clientId", "storageKey", "lastNotified", "expoPushToken"]
        .filter((word) => dataText.includes(word));
      check("data.json has no password hash, tokens or internal bookkeeping", leaked.length === 0, leaked.join(", "));

      const exportedIds = data.vehicles.map((v) => v.id).sort();
      const expectedIds = [aliceCar, fixtureCar].filter(Boolean).sort();
      check(
        `data.json has exactly Alice's ${expectedIds.length} owned vehicles`,
        JSON.stringify(exportedIds) === JSON.stringify(expectedIds),
        JSON.stringify(exportedIds),
      );

      const car = data.vehicles.find((v) => v.id === aliceCar);
      check(
        "data.json: API-created vehicle has its 2 fuel entries (ids + values)",
        car?.fuelEntries?.length === 2 &&
          car.fuelEntries.some((f) => f.id === aliceFuel && f.station === "ALICE-STATION-ONE" && f.gallons === 10 && f.filledAt === "2026-01-05T12:00:00.000Z"),
        JSON.stringify(car?.fuelEntries).slice(0, 300),
      );
      check(
        "data.json: service entry, reminder and odometer readings are present",
        car?.serviceEntries?.some((s) => s.id === aliceService && s.shopName === "ALICE-SHOP" && s.receiptFile === null) &&
          car.reminders?.some((r) => r.id === aliceReminder && r.label === "ALICE-REMINDER" && r.intervalMiles === 5000) &&
          car.odometerReadings?.some((o) => o.miles === 50800 && o.source === "manual") &&
          car.odometerReadings.some((o) => o.source === "fuel" && o.sourceId === aliceFuel),
        JSON.stringify({ s: car?.serviceEntries?.length, r: car?.reminders?.length, o: car?.odometerReadings?.length }),
      );
      const photo = car?.photos?.find((p) => p.id === alicePhotoId);
      check(
        "data.json: uploaded photo metadata with a path into photos/",
        photo?.caption === "ALICE-PHOTO-CAPTION" && photo.bytes === alicePhotoBytes.length && /^photos\/.+\.jpg$/.test(photo.file ?? ""),
        JSON.stringify(photo),
      );
      check(
        "export: uploaded photo bytes equal the uploaded bytes",
        Boolean(photo?.file) && existsSync(path.join(root, photo.file)) && readFileSync(path.join(root, photo.file)).equals(alicePhotoBytes),
      );
      check("data.json reports no missing files", Array.isArray(data.missingFiles) && data.missingFiles.length === 0, JSON.stringify(data.missingFiles));

      for (const vehicle of data.vehicles) {
        const missing = CSV_DATASETS.filter((d) => !existsSync(path.join(root, vehicle.csvFolder ?? "missing", `${d}.csv`)));
        check(`export: all six CSVs exist for vehicle ${vehicle.nickname}`, missing.length === 0, `missing ${missing.join(", ")}`);
      }
      const carFuelCsv = car ? readFileSync(path.join(root, car.csvFolder, "fuel.csv"), "utf8") : "";
      check(
        "export: fuel.csv has the header row and both fill-ups",
        carFuelCsv.startsWith("filled_at,odometer,gallons,") && carFuelCsv.includes("ALICE-STATION-ONE") && carFuelCsv.trim().split("\r\n").length === 3,
        carFuelCsv.slice(0, 200),
      );

      if (fixtureCar) {
        const fixture = data.vehicles.find((v) => v.id === fixtureCar);
        const receiptEntry = fixture?.serviceEntries?.find((s) => s.receiptFile);
        // The part and oil details travel with the entry; the phone's retry
        // token (clientId) does not — the "leaked" check above covers that.
        check(
          "export: data.json service entry carries the part and oil details, including oilQuarts",
          receiptEntry?.partBrand === "Toyota" && receiptEntry?.partNumber === "90915-YZZD3" && receiptEntry?.oilType === "synthetic" &&
            receiptEntry?.oilViscosity === "5W-30" && receiptEntry?.oilFilterPart === "90915-YZZD3" && receiptEntry?.oilQuarts === 5.5 &&
            !("clientId" in receiptEntry),
          JSON.stringify(receiptEntry),
        );
        check(
          "export: receipt bytes equal the stored receipt",
          Boolean(receiptEntry) &&
            receiptEntry.receiptFile === `receipts/${fixtureFiles.receiptName}` &&
            readFileSync(path.join(root, receiptEntry.receiptFile)).equals(fixtureFiles.receiptBytes),
          JSON.stringify(receiptEntry?.receiptFile),
        );
        check(
          "export: vehicle cover photo bytes equal the stored photo",
          fixture?.photoFile === `photos/${fixtureFiles.vehiclePhotoName}` &&
            readFileSync(path.join(root, fixture.photoFile)).equals(fixtureFiles.vehiclePhotoBytes),
          JSON.stringify(fixture?.photoFile),
        );
        check(
          "data.json: baseline, issues, tire sets with tread logs, and pressure logs",
          fixture?.baseline?.mileageAtBaseline === 98000 &&
            fixture.issues?.length === 2 &&
            fixture.tireSets?.length === 2 &&
            fixture.tireSets.some((t) => t.treadDepthLogs?.length === 1 && t.treadDepthLogs[0].fl === 14) &&
            fixture.tirePressureLogs?.length === 1 &&
            fixture.tireSets.some((t) => t.id === fixture.tirePressureLogs[0].tireSetId),
          JSON.stringify({ b: fixture?.baseline?.mileageAtBaseline, i: fixture?.issues?.length, t: fixture?.tireSets?.length, p: fixture?.tirePressureLogs?.length }),
        );
        const mismatched = CSV_DATASETS.filter(
          (d) => readFileSync(path.join(root, fixture.csvFolder, `${d}.csv`), "utf8") !== routeCsvs[d],
        );
        check("export: CSVs in the ZIP are identical to the per-vehicle route's CSVs", mismatched.length === 0, mismatched.join(", "));
      } else {
        skip("export: receipt, cover photo, baseline/tires/issues, CSV-equals-route", "set SCRATCH_DB and SCRATCH_DATA_DIR");
      }
    }

    const readme = readFileSync(path.join(root, "README.txt"), "utf8");
    check(
      "README.txt names the account, the export date and ISO 8601 UTC",
      readme.includes(alice.email) && readme.includes("ISO 8601") && readme.includes("UTC") && readme.includes(new Date().toISOString().slice(0, 10)),
      readme.slice(0, 200),
    );

    // The web account page's "Export my data" link uses the session cookie.
    const cookieExport = await fetch(`${API}/api/v1/export`, { headers: { Cookie: aliceCookie }, redirect: "manual" });
    const cookieBytes = Buffer.from(await cookieExport.arrayBuffer());
    check(
      "export with the web session cookie is 200 and a ZIP (starts with PK)",
      cookieExport.status === 200 && cookieBytes.subarray(0, 2).toString("latin1") === "PK",
      `status ${cookieExport.status}`,
    );

    // --- Bob's export must contain none of Alice's data -----------------------
    const bobExport = await downloadExport({ Authorization: `Bearer ${bob.token}` }, workDir, "bob");
    const bobRoot = path.join(bobExport.extractedDir, "domelight-export");
    const bobText = bobExport.unzipTestOk ? readFileSync(path.join(bobRoot, "data.json"), "utf8") : "";
    const bobData = bobText ? JSON.parse(bobText) : null;
    const aliceMarkers = [alice.email, alice.userId, aliceCar, aliceFuel, aliceService, "ALICE-", "Alice Daily", fixtureCar, "Fixture", fixtureFiles.receiptName, fixtureFiles.vehiclePhotoName].filter(Boolean);
    const foundInBob = aliceMarkers.filter((marker) => bobText.includes(marker) || bobExport.listing.includes(marker));
    check(
      "second user's export contains only their own vehicle (the one shared with them is left out)",
      bobExport.unzipTestOk && bobData?.vehicles?.length === 1 && bobData.vehicles[0].id === bobCar && bobText.includes("BOB-STATION"),
      JSON.stringify(bobData?.vehicles?.map((v) => v.id)),
    );
    check("second user's export contains none of the first user's data or files", foundInBob.length === 0, foundInBob.join(", "));
    const bobPhoto = bobData?.vehicles?.[0]?.photos?.[0];
    check(
      "second user's export has their own photo bytes",
      Boolean(bobPhoto?.file) && readFileSync(path.join(bobRoot, bobPhoto.file)).equals(bobPhotoBytes),
    );
    check("first user's export contains none of the second user's data", !dataText.includes("BOB-") && !dataText.includes(bob.email) && !dataText.includes(bobCar));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  // Notification preferences API
  // -------------------------------------------------------------------------
  console.log("\n# notification preferences (/api/v1/notifications/preferences)");
  const carol = await signUp("carol"); // will switch reminder EMAIL off
  const dave = await signUp("dave"); // will switch REMINDERS off; later deleted through the web form
  const PREFS = "/api/v1/notifications/preferences";
  const ALL_ON = { emailEnabled: true, pushEnabled: true, remindersEnabled: true, odometerPromptsEnabled: true };
  const sameSettings = (body, expected) =>
    Object.keys(expected).every((key) => body[key] === expected[key]);
  const exactKeys = (body, keys) => JSON.stringify(Object.keys(body).sort()) === JSON.stringify([...keys].sort());

  expect401("GET preferences without auth is 401", await call("GET", PREFS));
  expect401("PATCH preferences without auth is 401", await call("PATCH", PREFS, { body: { emailEnabled: false } }));
  expect(
    "GET preferences with no saved row returns the defaults (all true) and exactly the four fields",
    await call("GET", PREFS, { token: carol.token }),
    200,
    (b) => sameSettings(b, ALL_ON) && exactKeys(b, Object.keys(ALL_ON)),
  );
  if (hasDatabase) {
    check("GET preferences did not create a row", count("NotificationPreference", `userId = ${literal(carol.userId)}`) === 0);
  }
  expect(
    "PATCH { emailEnabled: false } returns ok + the full state, only that field changed",
    await call("PATCH", PREFS, { token: carol.token, body: { emailEnabled: false } }),
    200,
    (b) => b.ok === true && sameSettings(b, { ...ALL_ON, emailEnabled: false }) && exactKeys(b, ["ok", ...Object.keys(ALL_ON)]),
  );
  expect(
    "PATCH { odometerPromptsEnabled: false } is a partial update (emailEnabled stays false)",
    await call("PATCH", PREFS, { token: carol.token, body: { odometerPromptsEnabled: false } }),
    200,
    (b) => sameSettings(b, { ...ALL_ON, emailEnabled: false, odometerPromptsEnabled: false }),
  );
  expect(
    "GET preferences reflects the saved changes",
    await call("GET", PREFS, { token: carol.token }),
    200,
    (b) => sameSettings(b, { ...ALL_ON, emailEnabled: false, odometerPromptsEnabled: false }),
  );
  expect("PATCH {} changes nothing and returns the state", await call("PATCH", PREFS, { token: carol.token, body: {} }), 200, (b) => b.ok === true && b.emailEnabled === false);
  const is400 = (b) => b.ok === false && typeof b.message === "string";
  expect('PATCH with a string ("false") is 400', await call("PATCH", PREFS, { token: carol.token, body: { emailEnabled: "false" } }), 400, is400);
  expect("PATCH with a number (1) is 400", await call("PATCH", PREFS, { token: carol.token, body: { remindersEnabled: 1 } }), 400, is400);
  expect("PATCH with null is 400", await call("PATCH", PREFS, { token: carol.token, body: { pushEnabled: null } }), 400, is400);
  expect("PATCH with a body that is not JSON is 400", await call("PATCH", PREFS, { token: carol.token, rawBody: "not json" }), 400, is400);
  expect(
    "a rejected PATCH changed nothing",
    await call("GET", PREFS, { token: carol.token }),
    200,
    (b) => sameSettings(b, { ...ALL_ON, emailEnabled: false, odometerPromptsEnabled: false }),
  );
  expect(
    "another user's preferences are untouched (still defaults)",
    await call("GET", PREFS, { token: dave.token }),
    200,
    (b) => sameSettings(b, ALL_ON),
  );
  expect(
    "PATCH { remindersEnabled: false } for the second test user",
    await call("PATCH", PREFS, { token: dave.token, body: { remindersEnabled: false } }),
    200,
    (b) => b.ok === true && sameSettings(b, { ...ALL_ON, remindersEnabled: false }),
  );

  // -------------------------------------------------------------------------
  // Reminder sweep honors the preferences
  // -------------------------------------------------------------------------
  console.log("\n# reminder sweep vs. preferences (POST /api/internal/notifications/sweep)");
  // Each of the three gets a vehicle with a reminder that is overdue by date
  // (every 6 months, last done 400 days ago), so mileage doesn't matter.
  const overdueReminder = { label: "Overdue check", intervalMonths: 6, lastDoneAt: new Date(Date.now() - 400 * 86_400_000).toISOString() };
  await mustCreate("reminder", `/api/v1/vehicles/${bobCar}/reminders`, bob.token, overdueReminder);
  const carVehicleFor = async (user, nickname) =>
    (await mustCreate("vehicle", "/api/v1/vehicles", user.token, { nickname, year: 2010, make: "Ford", model: "Focus", currentMiles: 80000 })).vehicle.id;
  const carolCar = await carVehicleFor(carol, "Carol Car");
  const daveCar = await carVehicleFor(dave, "Dave Car");
  await mustCreate("reminder", `/api/v1/vehicles/${carolCar}/reminders`, carol.token, overdueReminder);
  await mustCreate("reminder", `/api/v1/vehicles/${daveCar}/reminders`, dave.token, overdueReminder);

  /** Reminder emails (not signup/reset mail) the stub received for a user. */
  const reminderEmailsTo = (user) => emailsTo(user.email).filter((r) => /overdue|due soon/.test(r.json.subject ?? ""));
  const runSweep = () =>
    fetch(`${API}/api/internal/notifications/sweep`, { method: "POST", headers: { Authorization: `Bearer ${CRON_SECRET}` } });

  const emailStubConnected = resendRequests.length > 0;
  if (!CRON_SECRET) {
    skip("reminder sweep checks", "set CRON_SECRET to the server's value");
  } else if (!emailStubConnected) {
    check(
      "the server is sending email through the fake Resend API",
      false,
      `no request reached the stub on port ${RESEND_STUB_PORT} — start the server with EMAIL_PROVIDER=resend RESEND_API_KEY=... RESEND_API_BASE=http://127.0.0.1:${RESEND_STUB_PORT}`,
    );
  } else {
    const sweep = await runSweep();
    const sweepBody = await sweep.json().catch(() => null);
    check("sweep with CRON_SECRET is 200 { ok: true }", sweep.status === 200 && sweepBody?.ok === true, `${sweep.status} ${JSON.stringify(sweepBody)}`);
    check(
      "sweep: a user with default preferences gets the overdue-reminder email",
      reminderEmailsTo(bob).length === 1 && reminderEmailsTo(bob)[0].json.subject.includes("Overdue check is overdue"),
      JSON.stringify(reminderEmailsTo(bob).map((r) => r.json.subject)),
    );
    check("sweep: emailEnabled = false -> no reminder email", reminderEmailsTo(carol).length === 0, JSON.stringify(reminderEmailsTo(carol).map((r) => r.json.subject)));
    check("sweep: remindersEnabled = false -> no reminder email", reminderEmailsTo(dave).length === 0, JSON.stringify(reminderEmailsTo(dave).map((r) => r.json.subject)));
    if (hasDatabase) {
      check(
        "sweep: remindersEnabled = false -> no notification logged on any channel",
        count("NotificationLog", `userId = ${literal(dave.userId)}`) === 0,
      );
      check("sweep: the default user's notification was logged once", count("NotificationLog", `userId = ${literal(bob.userId)}`) === 1);
    }
    await runSweep();
    check("a second sweep does not email the same occurrence again", reminderEmailsTo(bob).length === 1, `${reminderEmailsTo(bob).length} emails`);

    // Turn Carol's email back on: the very same reminder now produces an
    // email, which proves the preference (not something else) was the gate.
    await call("PATCH", PREFS, { token: carol.token, body: { emailEnabled: true } });
    await runSweep();
    check("sweep: after emailEnabled is switched back on, the email is sent", reminderEmailsTo(carol).length === 1, `${reminderEmailsTo(carol).length} emails`);
    check("sweep: the remindersEnabled = false user still has none", reminderEmailsTo(dave).length === 0);
    // pushEnabled. Carol gets a (fake) registered phone and a second overdue
    // reminder, which makes a new occurrence to notify about. With email AND
    // push off there is no channel left, so nothing may be logged or sent;
    // with push back on, the sweep logs it and pushes (the server's
    // PUSH_TRANSPORT=stub just prints it) — still without an email.
    if (hasDatabase) {
      sql(insertStatement("Device", { id: `fx${RUN}dev`, userId: carol.userId, expoPushToken: `ExponentPushToken[check-${RUN}]`, platform: "ios" }));
      await mustCreate("reminder", `/api/v1/vehicles/${carolCar}/reminders`, carol.token, { ...overdueReminder, label: "Push check" });
      const carolLogs = () => count("NotificationLog", `userId = ${literal(carol.userId)}`);
      const logsBefore = carolLogs();
      await call("PATCH", PREFS, { token: carol.token, body: { emailEnabled: false, pushEnabled: false } });
      await runSweep();
      check("sweep: pushEnabled = false (and email off) -> nothing sent or logged, even with a registered device", carolLogs() === logsBefore && reminderEmailsTo(carol).length === 1, `${carolLogs()} logs`);
      await call("PATCH", PREFS, { token: carol.token, body: { pushEnabled: true } });
      await runSweep();
      check("sweep: pushEnabled = true (email still off) -> notified by push only, no email", carolLogs() === logsBefore + 1 && reminderEmailsTo(carol).length === 1, `${carolLogs()} logs, ${reminderEmailsTo(carol).length} emails`);
      await call("PATCH", PREFS, { token: carol.token, body: { emailEnabled: true } });
    } else {
      skip("sweep: pushEnabled on/off", "set SCRATCH_DB");
    }
    const unauthorizedSweep = await fetch(`${API}/api/internal/notifications/sweep`, { method: "POST", headers: { Authorization: "Bearer wrong" } });
    check("sweep with the wrong secret is 401", unauthorizedSweep.status === 401, `status ${unauthorizedSweep.status}`);
  }

  // -------------------------------------------------------------------------
  // Resend transport: what the server actually sends
  // -------------------------------------------------------------------------
  console.log("\n# email delivery through the fake Resend API");
  if (!emailStubConnected) {
    check(
      "the server is sending email through the fake Resend API",
      false,
      `no request reached the stub on port ${RESEND_STUB_PORT} — see the header of this script for the server's env vars`,
    );
  } else {
    const verification = emailsTo(alice.email).find((r) => r.json.subject === "Confirm your email for Domelight");
    check("signup sent the verification email (subject says Domelight)", Boolean(verification), JSON.stringify(emailsTo(alice.email).map((r) => r.json.subject)));

    const before = resendRequests.length;
    expect(
      "POST /auth/password-reset/request returns its generic success",
      await call("POST", "/api/v1/auth/password-reset/request", { body: { email: bob.email } }),
      200,
      (b) => b.ok === true,
    );
    const resetRequest = resendRequests.slice(before).find((r) => r.json?.to?.includes?.(bob.email));
    check("password reset: exactly one request reached Resend", resendRequests.length === before + 1 && Boolean(resetRequest), `${resendRequests.length - before} requests`);
    if (resetRequest) {
      const { json, headers } = resetRequest;
      check("resend request: method is POST and path is /emails", resetRequest.method === "POST" && resetRequest.path === "/emails", `${resetRequest.method} ${resetRequest.path}`);
      check("resend request: Authorization is 'Bearer re_…'", /^Bearer re_\S+$/.test(headers.authorization ?? ""), (headers.authorization ?? "").slice(0, 10));
      check("resend request: Content-Type is application/json", (headers["content-type"] ?? "").startsWith("application/json"), headers["content-type"]);
      check("resend request: body is JSON with from / to[] / subject / text", json !== null && typeof json.from === "string" && Array.isArray(json.to) && json.to.length === 1 && json.to[0] === bob.email && typeof json.subject === "string" && typeof json.text === "string", resetRequest.raw.slice(0, 200));
      check("resend request: from is 'Name <address>' and reply_to is the same address", /^.+ <[^<>@\s]+@[^<>@\s]+>$/.test(json.from ?? "") && json.reply_to === json.from, `${json.from} / ${json.reply_to}`);
      check("resend request: subject is 'Reset your Domelight password'", json.subject === "Reset your Domelight password", json.subject);
      check("resend request: text contains the reset link", /https?:\/\/\S+\/reset\?token=\S+/.test(json.text ?? ""));
      const allowedKeys = ["from", "to", "subject", "text", "html", "reply_to"];
      const unknownKeys = Object.keys(json ?? {}).filter((key) => !allowedKeys.includes(key));
      check("resend request: only documented fields are sent", unknownKeys.length === 0, unknownKeys.join(", "));

      // A password reset must sign out phones too. A phone keeps a long-lived
      // refresh token; if the reset left it usable, whoever holds that phone
      // (or stole the token) could keep the account after the owner reset the
      // password. Uses a brand-new account so nobody else's tokens are touched.
      const resetUser = await signUpWithTokens("reset");
      const mailBefore = resendRequests.length;
      await call("POST", "/api/v1/auth/password-reset/request", { body: { email: resetUser.email } });
      const resetMail = resendRequests.slice(mailBefore).find((r) => r.json?.to?.includes?.(resetUser.email));
      const resetToken = /\/reset\?token=([^\s&]+)/.exec(resetMail?.json?.text ?? "")?.[1];
      if (!resetToken) {
        check("password reset: the reset email carried a token", false, resetMail?.raw?.slice(0, 200) ?? "no email");
      } else {
        const NEW_PASSWORD = "Check-account-reset-7kP!";
        expect("before the reset, the access token works", await call("GET", "/api/v1/me", { token: resetUser.token }), 200);
        expect(
          "POST /auth/password-reset/confirm with the emailed token succeeds",
          await call("POST", "/api/v1/auth/password-reset/confirm", { body: { token: decodeURIComponent(resetToken), password: NEW_PASSWORD } }),
          200,
          (b) => b.ok === true,
        );
        expect401("after the reset, the old access token is refused", await call("GET", "/api/v1/me", { token: resetUser.token }));
        expect401(
          "after the reset, the old refresh token is refused (the phone is signed out)",
          await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: resetUser.refreshToken } }),
        );
        expect401("after the reset, the old password no longer signs in", await call("POST", "/api/v1/auth/login", { body: { email: resetUser.email, password: PASSWORD } }));
        const freshLogin = expect("after the reset, the new password signs in", await call("POST", "/api/v1/auth/login", { body: { email: resetUser.email, password: NEW_PASSWORD } }), 200, (b) => b.ok === true && b.refreshToken);
        expect(
          "a refresh token issued AFTER the reset works normally",
          await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: freshLogin.body.refreshToken } }),
          200,
          (b) => b.ok === true && b.accessToken,
        );
      }
    }
  }

  // The transport itself, imported straight from the source file (current
  // Node versions can import TypeScript that has only type annotations). This
  // is the only way to see what send() does when Resend answers with an error.
  let emailModule = null;
  try {
    emailModule = await import(path.join(SCRIPT_DIR, "..", "src", "lib", "email.ts"));
  } catch (error) {
    skip("ResendEmailTransport: failed send throws with the HTTP status", `this Node cannot import TypeScript directly (${error.code ?? error.message})`);
  }
  if (emailModule) {
    const savedEnv = { ...process.env };
    const secretKey = "re_unit_test_SECRET_key";
    Object.assign(process.env, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: secretKey, RESEND_API_BASE: `http://127.0.0.1:${RESEND_STUB_PORT}/` });
    delete process.env.EMAIL_FROM;
    const message = { to: FORCE_ERROR_ADDRESS, subject: "unit", text: "SECRET-BODY-TEXT" };
    let thrown = null;
    try {
      await emailModule.sendEmail(message);
    } catch (error) {
      thrown = error;
    }
    check("ResendEmailTransport: a 422 from Resend throws, and the message includes the HTTP status", thrown instanceof Error && thrown.message.includes("422"), String(thrown?.message));
    check("ResendEmailTransport: the error does not contain the API key or the message body", Boolean(thrown) && !thrown.message.includes(secretKey) && !thrown.message.includes("SECRET-BODY-TEXT"), String(thrown?.message));
    const okBefore = resendRequests.length;
    // The transport prints one "[email:resend] sent id=…" line per send; keep
    // it out of this script's PASS/FAIL output.
    const realLog = console.log;
    console.log = () => {};
    try {
      await emailModule.sendEmail({ ...message, to: "unit-ok@example.com" });
    } finally {
      console.log = realLog;
    }
    const unitRequest = resendRequests[okBefore];
    check(
      "ResendEmailTransport: default sender is 'Domelight <servant@obedworks.com>' and a trailing slash on RESEND_API_BASE is tolerated",
      unitRequest?.json?.from === "Domelight <servant@obedworks.com>" && unitRequest.path === "/emails" && unitRequest.headers.authorization === `Bearer ${secretKey}`,
      `${unitRequest?.json?.from} ${unitRequest?.path}`,
    );
    process.env.RESEND_API_BASE = "http://127.0.0.1:9"; // nothing listens on the discard port
    let networkError = null;
    try {
      await emailModule.sendEmail(message);
    } catch (error) {
      networkError = error;
    }
    check("ResendEmailTransport: an unreachable API throws (no silent success)", networkError instanceof Error, String(networkError?.message));
    delete process.env.RESEND_API_KEY;
    check("without RESEND_API_KEY the console transport is used", emailModule.getEmailTransport().constructor.name === "ConsoleEmailTransport");
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }

  // -------------------------------------------------------------------------
  // AI-scan consent: API
  // -------------------------------------------------------------------------
  console.log("\n# AI-scan consent");
  const meConsent = async (user) => (await call("GET", "/api/v1/me", { token: user.token })).body.aiConsent;
  check("GET /me: aiConsent is false for a new account", (await meConsent(carol)) === false);
  expect("POST /consent/ai { granted: true }", await call("POST", "/api/v1/consent/ai", { token: carol.token, body: { granted: true } }), 200, (b) => b.ok === true && b.aiConsent === true);
  check("GET /me reflects consent on", (await meConsent(carol)) === true);
  expect("POST /consent/ai { granted: false }", await call("POST", "/api/v1/consent/ai", { token: carol.token, body: { granted: false } }), 200, (b) => b.ok === true && b.aiConsent === false);
  check("GET /me reflects consent off", (await meConsent(carol)) === false);

  // -------------------------------------------------------------------------
  // Web sign-in / sign-up rate limits (the forms had none)
  // -------------------------------------------------------------------------
  console.log("\n# web: sign-in and sign-up rate limits (form posts — no browser)");
  {
    // Where a form post sent us, decoded: "/login?error=Invalid email or password".
    const landing = (response) => decodeURIComponent(new URL(response?.headers.get("location") ?? "/", API).search);
    // A different pretend address for every attempt, so only the PER-EMAIL
    // limit can be what stops us (and this run's own IP budget is untouched).
    let hop = 0;
    const freshIp = () => `10.99.${randomBytes(1)[0]}.${(hop += 1)}`;

    // Sign-in: 10 guesses per 15 minutes for one email, then "Too many attempts".
    const victim = `acct-ratelimit-${RUN}@example.com`; // no such account — the limit must not care
    const signInResults = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const response = await postPageForm("/login", null, 'name="password"', { email: victim, password: `wrong-${attempt}` }, freshIp());
      signInResults.push(landing(response));
    }
    check(
      "web sign-in: the first 10 wrong guesses for one email get the generic error",
      signInResults.slice(0, 10).every((where) => where.includes("Invalid email or password")),
      JSON.stringify(signInResults.slice(0, 10)),
    );
    check("web sign-in: the 11th guess for that email is rate-limited, even from a new IP", signInResults[10].includes("Too many attempts"), signInResults[10]);
    expect(
      "the web and mobile sign-ins share the per-email budget: the API now answers 429 for that email",
      await call("POST", "/api/v1/auth/login", { body: { email: victim, password: "wrong-again" } }),
      429,
      (b) => b.ok === false,
    );

    // Sign-up: 5 attempts an hour for one email. The first creates the account,
    // the next four say "already exists", the sixth is limited.
    const newcomer = `acct-signuplimit-${RUN}@example.com`;
    const signUpResults = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await postPageForm("/signup", null, 'name="confirmPassword"', { email: newcomer, password: PASSWORD, confirmPassword: PASSWORD }, freshIp());
      signUpResults.push(response ? `${response.headers.get("location")}` : "form not found");
    }
    check(
      "web sign-up: attempts 2-5 for one email reach the action (\"already exists\")",
      signUpResults.slice(1, 5).every((where) => decodeURIComponent(where).includes("already exists")),
      JSON.stringify(signUpResults),
    );
    check("web sign-up: the 6th attempt for that email is rate-limited", decodeURIComponent(signUpResults[5]).includes("Too many attempts"), signUpResults[5]);

    // Sign-up per IP: shares the mobile route's 10-an-hour budget. Use it up
    // through the API from one address, then the web form from that address
    // is refused before it creates anything.
    const crowdedIp = `10.98.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      // Invalid bodies: the per-IP limit is counted before the body is read.
      await fetch(`${API}/api/v1/auth/signup`, { method: "POST", headers: { "cf-connecting-ip": crowdedIp, "Content-Type": "application/json" }, body: "{" });
    }
    const blocked = await postPageForm("/signup", null, 'name="confirmPassword"', { email: `acct-ipblocked-${RUN}@example.com`, password: PASSWORD, confirmPassword: PASSWORD }, crowdedIp);
    check("web sign-up: refused once that IP has used its 10 sign-ups for the hour", decodeURIComponent(blocked?.headers.get("location") ?? "").includes("Too many attempts"), `${blocked?.headers.get("location")}`);
    if (hasDatabase) {
      check("side effect: the IP-limited sign-up created no account", count("User", `email = ${literal(`acct-ipblocked-${RUN}@example.com`)}`) === 0);
    }
  }

  // -------------------------------------------------------------------------
  // Web flows, driven without a browser
  // -------------------------------------------------------------------------
  console.log("\n# web: account page, switches, consent step, delete (form posts — no browser)");
  const carolCookie = await webLogin(carol.email);
  const accountPage = await fetch(`${API}/account`, { headers: { Cookie: carolCookie }, redirect: "manual" });
  const accountHtml = await accountPage.text();
  const accountHas = (text) => accountHtml.includes(text);
  check(
    "/account renders the new sections (Notifications, AI scanning, Export my data, Delete account)",
    accountPage.status === 200 && ["Notifications", "Service reminders", "Email me reminders", "AI scanning", "Export my data", "Delete account"].every(accountHas),
    `status ${accountPage.status}`,
  );
  check('/account: export is a plain link to /api/v1/export with no download attribute', /<a href="\/api\/v1\/export"(?![^>]*\sdownload)[^>]*>/.test(accountHtml));
  check("/account: AI-scanning text names Anthropic as a third-party AI provider, says it is optional and where to turn it off", accountHas("Anthropic, a third-party AI") && accountHas("optional") && accountHas("Only that photo is sent") && accountHas("Account page"));
  check("/account: says reminder emails go to the account's address", accountHas("Reminder emails go to your account") && accountHas(carol.email));

  // Switches: each is a form with hidden fields; post it like a browser would.
  const prefsOf = async (user) => (await call("GET", PREFS, { token: user.token })).body;
  let posted = await postPageForm("/account", carolCookie, 'value="remindersEnabled"', {});
  // A no-JavaScript form post to an action that doesn't redirect answers 200
  // with the re-rendered page (303 if a future Next.js redirects instead).
  check("web: the 'Service reminders' switch form posts successfully", posted !== null && (posted.status === 200 || posted.status === 303), `status ${posted?.status}`);
  check("web: 'Service reminders' switch turned remindersEnabled off", (await prefsOf(carol)).remindersEnabled === false);
  posted = await postPageForm("/account", carolCookie, 'value="remindersEnabled"', {});
  check("web: tapping it again turns remindersEnabled back on", (await prefsOf(carol)).remindersEnabled === true);
  posted = await postPageForm("/account", carolCookie, 'value="emailEnabled"', {});
  check("web: 'Email me reminders' switch flips emailEnabled", (await prefsOf(carol)).emailEnabled === false);
  posted = await postPageForm("/account", carolCookie, 'value="aiScanning"', {});
  check("web: 'AI scanning' switch records consent (GET /me aiConsent true)", (await meConsent(carol)) === true);
  posted = await postPageForm("/account", carolCookie, 'value="aiScanning"', {});
  check("web: 'AI scanning' switch withdraws consent (GET /me aiConsent false)", (await meConsent(carol)) === false);

  // Consent step in the fuel form. The form's two server actions are called
  // from the browser by JavaScript, so there is no hidden-input form to post;
  // instead we look up each action's id in the page's scripts and call it the
  // way the browser's JavaScript does.
  const fuelPagePath = `/vehicles/${carolCar}/fuel/new`;
  const fuelPage = await fetch(`${API}${fuelPagePath}`, { headers: { Cookie: carolCookie }, redirect: "manual" });
  const fuelHtml = await fuelPage.text();
  check("fuel form (no consent): tells the person they will be asked before a photo is sent", fuelPage.status === 200 && fuelHtml.includes("ask before your first photo is sent anywhere"), `status ${fuelPage.status}`);
  const actionIds = await findClientActionIds(fuelHtml);
  if (!actionIds.extractPumpData || !actionIds.grantAiConsentAction) {
    skip("fuel form consent actions", "could not find the action ids in the page scripts (works against `next dev`)");
  } else {
    const scan = async ({ bytes = randomBytes(64), type = "image/jpeg", ip } = {}) => {
      const form = new FormData();
      form.append("1_photo", new Blob([bytes], { type }), "pump.jpg");
      form.append("0", JSON.stringify(["$K1"]));
      return callAction(fuelPagePath, carolCookie, actionIds.extractPumpData, form, ip);
    };
    let scanResult = await scan();
    check(
      "web scan without consent is refused with code ai_consent_required",
      scanResult.text.includes('"ok":false') && scanResult.text.includes('"code":"ai_consent_required"'),
      scanResult.text.slice(-200),
    );
    const grantForm = new FormData();
    grantForm.append("0", "[]");
    const grant = await callAction(fuelPagePath, carolCookie, actionIds.grantAiConsentAction, grantForm);
    check("'Allow scanning' action records consent (GET /me aiConsent true)", grant.text.includes('"ok":true') && (await meConsent(carol)) === true, grant.text.slice(-120));
    scanResult = await scan();
    check(
      "web scan with consent gets past the consent gate",
      !scanResult.text.includes("ai_consent_required") && (scanResult.text.includes('"ok":true') || scanResult.text.includes('"ok":false')),
      scanResult.text.slice(-200),
    );

    // Scan limits. The web shares the phone's monthly quota (free: 3) and its
    // hourly limit per IP address. Only run against the stub: these checks
    // send dozens of scans, which would cost money against the real model.
    if (!scanResult.text.includes("Stub Station") || !hasDatabase) {
      skip("web scan quota and rate limit", "start the server with OCR_TRANSPORT=stub and set SCRATCH_DB");
    } else {
      const carolScans = `userId = ${literal(carol.userId)}`;
      const succeeded = (result) => result.text.includes('"ok":true');
      const outOfScans = (result) => result.text.includes("used all 3 of your scans");
      check("web scan: a successful scan is recorded against the quota", count("OcrUsage", carolScans) === 1);
      sql(`DELETE FROM OcrUsage WHERE ${carolScans};`); // start the month over

      const failed = await scan({ bytes: Buffer.from("stub-ocr-please-fail") });
      check("web scan: a scan the model fails on uses none of the quota", failed.text.includes('"ok":false') && count("OcrUsage", carolScans) === 0, failed.text.slice(-200));
      const wrongType = await scan({ type: "text/plain" });
      check("web scan: a refused file type uses none of the quota", wrongType.text.includes("Unsupported image type") && count("OcrUsage", carolScans) === 0, wrongType.text.slice(-200));

      // All at once: the reservation must hold when requests race each other.
      const burst = await Promise.all(Array.from({ length: 10 }, () => scan()));
      check(
        "web scan: 10 sent at once on a free account, exactly 3 succeed and 7 are out of scans",
        burst.filter(succeeded).length === 3 && burst.filter(outOfScans).length === 7 && count("OcrUsage", carolScans) === 3,
        `${burst.filter(succeeded).length} ok, ${burst.filter(outOfScans).length} refused, ${count("OcrUsage", carolScans)} rows`,
      );

      // The same account on the phone API is out of scans too.
      const phoneForm = new FormData();
      phoneForm.append("file", new Blob([randomBytes(64)], { type: "image/jpeg" }), "scan.jpg");
      const phoneScan = await fetch(`${API}/api/v1/ocr/fuel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${carol.token}`, "cf-connecting-ip": RUN_IP },
        body: phoneForm,
      });
      check("web and phone scans share one quota (phone is 402 after 3 web scans)", phoneScan.status === 402, `status ${phoneScan.status}`);

      // Hourly limit, from an address of its own so nothing else is throttled.
      const busyIp = `busy-scan-${RUN}`;
      const hourly = [];
      for (let i = 0; i < 31; i += 1) hourly.push(await scan({ ip: busyIp }));
      check(
        "web scan: the 31st scan in an hour from one address is rate-limited",
        hourly.slice(0, 30).every(outOfScans) && hourly[30].text.includes("Too many scans"),
        hourly[30].text.slice(-200),
      );
    }

    const fuelHtmlAfter = await (await fetch(`${API}${fuelPagePath}`, { headers: { Cookie: carolCookie } })).text();
    check("fuel form (with consent): no longer shows the 'we'll ask' note", !fuelHtmlAfter.includes("ask before your first photo is sent anywhere"));
    await postPageForm("/account", carolCookie, 'value="aiScanning"', {});
    scanResult = await scan();
    check("after withdrawing on /account, the web scan is refused again", scanResult.text.includes('"code":"ai_consent_required"'), scanResult.text.slice(-200));
  }

  // Delete account from the web, with the password prompt. Dave gets a photo
  // first so we can watch its file go; we remove that file from disk before
  // deleting to prove a file that is already gone does not fail the delete.
  const davePhotoId = await uploadPhoto(dave.token, daveCar, randomBytes(1024), "dave photo");
  const daveCookie = await webLogin(dave.email);
  const daveAccountHtml = await (await fetch(`${API}/account`, { headers: { Cookie: daveCookie } })).text();
  // In development the page's data names each server action it references.
  const deleteActionId = /\\"id\\":\\"([0-9a-f]+)\\",\\"bound\\":null,\\"name\\":\\"deleteAccountAction\\"/.exec(daveAccountHtml)?.[1];
  if (!deleteActionId) {
    skip("web delete-account action", "could not find the action id in /account (works against `next dev`)");
  } else {
    const submitDelete = (cookie, password) => {
      const form = new FormData();
      form.append("1_password", password);
      form.append("0", JSON.stringify([null, "$K1"]));
      return callAction("/account", cookie, deleteActionId, form);
    };
    const userExists = (user) => !hasDatabase || count("User", `id = ${literal(user.userId)}`) === 1;

    let attempt = await submitDelete(daveCookie, "");
    check("web delete with no password is refused inline", attempt.text.includes("Enter your password to confirm.") && userExists(dave), attempt.text.slice(-200));
    attempt = await submitDelete(daveCookie, "definitely-not-the-password");
    check("web delete with the wrong password is refused inline and deletes nothing", attempt.text.includes("That password isn't right.") && attempt.text.includes("Your account was not deleted.") && userExists(dave), attempt.text.slice(-200));

    // Household refusal, surfaced as a readable message on the web.
    const erin = await signUp("erin");
    if (hasDatabase) {
      sql([
        insertStatement("Household", { id: `fx${RUN}house`, name: "Erin House", ownerUserId: erin.userId, updatedAt: new Date() }),
        insertStatement("HouseholdMembership", { id: `fx${RUN}mem1`, householdId: `fx${RUN}house`, userId: erin.userId, role: "owner" }),
        insertStatement("HouseholdMembership", { id: `fx${RUN}mem2`, householdId: `fx${RUN}house`, userId: bob.userId, role: "member" }),
      ].join("\n"));
      const erinCookie = await webLogin(erin.email);
      attempt = await submitDelete(erinCookie, PASSWORD);
      check(
        "web delete by a shared-household owner shows the readable refusal",
        attempt.text.includes('Other people share \\"Erin House\\". Remove them from the household before deleting your account') && userExists(erin),
        attempt.text.slice(-250),
      );
      expect(
        "DELETE /api/v1/account still refuses a shared-household owner with 409 owns_shared_household",
        await call("DELETE", "/api/v1/account", { token: erin.token, body: { password: PASSWORD } }),
        409,
        (b) => b.ok === false && b.code === "owns_shared_household" && typeof b.message === "string" && exactKeys(b, ["ok", "code", "message"]),
      );
      check("the refused owner's account still exists", userExists(erin));
    } else {
      skip("household-owner refusal (web and API)", "set SCRATCH_DB");
    }

    let davePhotoFile = null;
    if (hasDatabase && SCRATCH_DATA_DIR) {
      davePhotoFile = path.join(SCRATCH_DATA_DIR, "photos", sql(`SELECT storageKey FROM Photo WHERE id = ${literal(davePhotoId)};`)[0].storageKey);
      rmSync(davePhotoFile); // already gone before the delete runs
    }
    // A scan-usage row for this user: it has no database link to the user, so
    // the delete has to remove it on purpose.
    if (hasDatabase) {
      sql(`INSERT INTO OcrUsage (id, userId, createdAt) VALUES (${literal(`ocr-${RUN}`)}, ${literal(dave.userId)}, ${Date.now()});`);
    }
    attempt = await submitDelete(daveCookie, PASSWORD);
    const redirectTarget = attempt.headers.get("x-action-redirect") ?? attempt.headers.get("location") ?? "";
    check("web delete with the right password redirects to /login?deleted=1", redirectTarget.includes("/login?deleted=1"), `status ${attempt.status} redirect "${redirectTarget}" ${attempt.text.slice(-150)}`);
    check(
      "web delete clears the session cookie",
      attempt.headers.getSetCookie().some((line) => /^auto_session=;/.test(line) && /Max-Age=0/i.test(line)),
      JSON.stringify(attempt.headers.getSetCookie()),
    );
    if (hasDatabase) {
      check(
        "web delete removed the user and their vehicle (and a missing photo file did not block it)",
        count("User", `id = ${literal(dave.userId)}`) === 0 && count("Vehicle", `userId = ${literal(dave.userId)}`) === 0 && count("Photo", `id = ${literal(davePhotoId)}`) === 0,
      );
      check("web delete removed the user's scan-usage rows too", count("OcrUsage", `userId = ${literal(dave.userId)}`) === 0);
    }
    const afterDelete = await fetch(`${API}/account`, { headers: { Cookie: daveCookie }, redirect: "manual" });
    check("the deleted user's old session cookie no longer opens /account", afterDelete.status === 307 || afterDelete.status === 303, `status ${afterDelete.status}`);
  }
  const deletedPage = await (await fetch(`${API}/login?deleted=1`)).text();
  check("/login?deleted=1 shows the 'account has been deleted' confirmation", deletedPage.includes("Your account has been deleted"));
  check("/login without it does not", !(await (await fetch(`${API}/login`)).text()).includes("Your account has been deleted"));

  // -------------------------------------------------------------------------
  // Account deletion through the API: rows AND files
  // -------------------------------------------------------------------------
  console.log("\n# account deletion (DELETE /api/v1/account)");
  expect401("DELETE /account without auth is 401", await call("DELETE", "/api/v1/account"));
  expect401("DELETE /account without auth is 401 even with a password in the body", await call("DELETE", "/api/v1/account", { body: { password: PASSWORD } }));
  // The password is required: a token alone must not be enough to wipe an account.
  expect(
    "DELETE /account with a token but no body is 400 password_required",
    await call("DELETE", "/api/v1/account", { token: alice.token }),
    400,
    (b) => b.ok === false && b.code === "password_required" && typeof b.message === "string",
  );
  expect(
    "DELETE /account with an empty password is 400 password_required",
    await call("DELETE", "/api/v1/account", { token: alice.token, body: { password: "" } }),
    400,
    (b) => b.code === "password_required",
  );
  expect(
    "DELETE /account with a body that is not JSON is 400 password_required",
    await call("DELETE", "/api/v1/account", { token: alice.token, rawBody: "password=nope" }),
    400,
    (b) => b.code === "password_required",
  );
  expect(
    "DELETE /account with the wrong password is 403 wrong_password",
    await call("DELETE", "/api/v1/account", { token: alice.token, body: { password: "not-the-password" } }),
    403,
    (b) => b.ok === false && b.code === "wrong_password" && typeof b.message === "string",
  );
  expect("after those refusals the account still exists and the token still works", await call("GET", "/api/v1/me", { token: alice.token }), 200);
  if (hasDatabase) check("side effect: the user row is still there", count("User", `id = ${literal(alice.userId)}`) === 1);
  if (!hasDatabase || !SCRATCH_DATA_DIR) {
    skip("account deletion removes rows and files", "set SCRATCH_DB and SCRATCH_DATA_DIR");
  } else {
    const storageKeyOf = (photoId) => sql(`SELECT storageKey FROM Photo WHERE id = ${literal(photoId)};`)[0].storageKey;
    const aliceFiles = [
      path.join(SCRATCH_DATA_DIR, "photos", storageKeyOf(alicePhotoId)),
      path.join(SCRATCH_DATA_DIR, "photos", fixtureFiles.vehiclePhotoName),
      path.join(SCRATCH_DATA_DIR, "receipts", fixtureFiles.receiptName),
    ];
    const bobFile = path.join(SCRATCH_DATA_DIR, "photos", storageKeyOf(bobPhotoId));
    check("before delete: the user's photo, cover photo and receipt files are on disk", aliceFiles.every((file) => existsSync(file)), aliceFiles.filter((f) => !existsSync(f)).join(", "));

    const aliceVehicles = `(${[aliceCar, fixtureCar].map(literal).join(", ")})`;
    const VEHICLE_TABLES = ["FuelEntry", "ServiceEntry", "Reminder", "OdometerReading", "Photo", "TireSet", "TirePressureLog", "Issue", "Baseline", "VehicleShare"];
    const rowsFor = (vehicles) => Object.fromEntries(VEHICLE_TABLES.map((table) => [table, count(table, `vehicleId IN ${vehicles}`)]));
    const bobRowsBefore = rowsFor(`(${literal(bobCar)})`);

    expect(
      "DELETE /account returns exactly { ok: true }",
      await call("DELETE", "/api/v1/account", { token: alice.token, body: { password: PASSWORD } }),
      200,
      (b) => JSON.stringify(b) === '{"ok":true}',
    );
    const aliceRowsAfter = rowsFor(aliceVehicles);
    check(
      "delete removed the user row, both vehicles and every dependent row",
      count("User", `id = ${literal(alice.userId)}`) === 0 &&
        count("Vehicle", `userId = ${literal(alice.userId)}`) === 0 &&
        count("TreadDepthLog", `tireSetId LIKE 'fx${RUN}%'`) === 0 &&
        Object.values(aliceRowsAfter).every((n) => n === 0),
      JSON.stringify(aliceRowsAfter),
    );
    check("delete removed the user's files from disk (photo, cover photo, receipt)", aliceFiles.every((file) => !existsSync(file)), aliceFiles.filter((f) => existsSync(f)).join(", "));
    check(
      "the other user's rows are intact",
      count("User", `id = ${literal(bob.userId)}`) === 1 &&
        count("Vehicle", `id = ${literal(bobCar)}`) === 1 &&
        JSON.stringify(rowsFor(`(${literal(bobCar)})`)) === JSON.stringify({ ...bobRowsBefore }) &&
        bobRowsBefore.FuelEntry === 1 && bobRowsBefore.Photo === 1,
      JSON.stringify(rowsFor(`(${literal(bobCar)})`)),
    );
    check("the other user's photo file is intact (same bytes)", existsSync(bobFile) && readFileSync(bobFile).equals(bobPhotoBytes));
    expect401("the deleted user's token no longer works", await call("GET", "/api/v1/me", { token: alice.token }));

    // Wrong passwords are limited per account (10 per 15 minutes), so a
    // stolen token can't be used to guess the password here.
    const guesser = await signUpWithTokens("guesser");
    const guesses = [];
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      guesses.push((await call("DELETE", "/api/v1/account", { token: guesser.token, body: { password: `guess-${attempt}` } })).status);
    }
    check("10 wrong passwords are each 403, the 11th is 429", guesses.slice(0, 10).every((status) => status === 403) && guesses[10] === 429, guesses.join(","));
    check("side effect: the guessed-at account still exists", count("User", `id = ${literal(guesser.userId)}`) === 1);
  }

  // -------------------------------------------------------------------------
  // Product name
  // -------------------------------------------------------------------------
  console.log("\n# product name");
  const loginHtml = await (await fetch(`${API}/login`)).text();
  check("/login heading and browser title say Domelight", loginHtml.includes(">Domelight</h1>") && /<title>Sign in · Domelight<\/title>/.test(loginHtml));
  const manifest = await (await fetch(`${API}/manifest.webmanifest`)).json().catch(() => null);
  check("web app manifest name and short_name are Domelight", manifest?.name === "Domelight" && manifest?.short_name === "Domelight", JSON.stringify(manifest)?.slice(0, 120));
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
