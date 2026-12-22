#!/usr/bin/env node
/**
 * check-household.mjs — proves household sharing actually shares vehicles.
 *
 * Until 2026-12-22 a member who accepted an invite saw an empty garage,
 * because nothing ever put a vehicle into a household. This walks the whole
 * story with three throwaway accounts (owner, member, stranger) against a
 * RUNNING dev server and checks what each can see at every step.
 *
 * Usage (with apps/ios/Scripts/dev-server.sh running in garage-mobile):
 *
 *   API=http://localhost:3999 SCRATCH_DB=/path/to/dev.sqlite node scripts/check-household.mjs
 *
 * SCRATCH_DB is required: inviting needs a Pro plan and a verified email, and
 * the script sets both directly in the scratch database (there is no way to
 * buy Pro or click an email link from a script). Never point it at real data.
 *
 * What could go wrong: signup is rate-limited per IP (10/hour, in memory), so
 * after a few runs it returns 429 — restart the dev server to reset.
 */

const API = (process.env.API ?? "http://localhost:3999").replace(/\/$/, "");
const SCRATCH_DB = process.env.SCRATCH_DB ?? null;

let passed = 0;
let failed = 0;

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

/** One HTTP call. Returns { status, body } with body parsed as JSON when possible. */
async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

const show = (result) => `${result.status} ${JSON.stringify(result.body)}`.slice(0, 300);

async function signUp(label) {
  const email = `household-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", {
    body: { email, password: "Check-household-9xQ!" },
  });
  if (!result.body?.accessToken) throw new Error(`Signup failed for ${label}: ${show(result)}`);
  return { email, token: result.body.accessToken, userId: result.body.user.id };
}

async function addVehicle(person, model) {
  const result = await call("POST", "/api/v1/vehicles", {
    token: person.token,
    body: { year: 2018, make: "Test", model, currentMiles: 40000 },
  });
  if (result.status !== 201) throw new Error(`Could not add ${model}: ${show(result)}`);
  return result.body.vehicle.id;
}

/** The models this person can see in their garage, sorted. */
async function garage(person) {
  const result = await call("GET", "/api/v1/vehicles", { token: person.token });
  if (result.status !== 200) throw new Error(`Could not list vehicles: ${show(result)}`);
  return result.body.vehicles.map((vehicle) => vehicle.model).sort();
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  if (!SCRATCH_DB) throw new Error("Set SCRATCH_DB to the dev server's SQLite file.");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(SCRATCH_DB);
  console.log(`Checking ${API}\n`);

  const owner = await signUp("owner");
  const member = await signUp("member");
  const stranger = await signUp("stranger");

  const ownerCar = await addVehicle(owner, "Owner Car");
  await addVehicle(member, "Member Car");

  // Inviting needs Pro and a verified email: set both on the owner directly.
  database
    .prepare("UPDATE User SET plan = 'pro', planSource = 'store', emailVerifiedAt = ? WHERE id = ?")
    .run(new Date().toISOString(), owner.userId);

  // --- Create the household and invite the member -------------------------
  const created = await call("POST", "/api/v1/households", { token: owner.token, body: { name: "Check Household" } });
  check("owner creates a household", created.status === 200 && created.body.ok === true, show(created));

  const invite = await call("POST", "/api/v1/households/invites", { token: owner.token, body: { role: "member" } });
  check("owner creates an invite link", invite.status === 200 && typeof invite.body.url === "string", show(invite));
  const inviteToken = new URL(invite.body.url).searchParams.get("token");

  check("before joining, the member sees only their own car", same(await garage(member), ["Member Car"]));

  const accepted = await call("POST", "/api/v1/invites/accept", { token: member.token, body: { token: inviteToken } });
  check("member accepts the invite", accepted.status === 200 && accepted.body.ok === true, show(accepted));

  // --- The point of the feature -------------------------------------------
  check("after joining, the member sees the owner's car too", same(await garage(member), ["Member Car", "Owner Car"]), JSON.stringify(await garage(member)));
  check("the owner sees the member's car too", same(await garage(owner), ["Member Car", "Owner Car"]), JSON.stringify(await garage(owner)));
  check("a stranger sees neither", same(await garage(stranger), []));

  const detail = await call("GET", `/api/v1/vehicles/${ownerCar}`, { token: member.token });
  check("member can open the owner's car", detail.status === 200, show(detail));

  const fill = await call("POST", `/api/v1/vehicles/${ownerCar}/fuel`, {
    token: member.token,
    body: { filledAt: new Date().toISOString(), odometer: 40300, gallons: 10, pricePerGallon: 3.5 },
  });
  check("member can log a fill-up on the owner's car", fill.status === 200 && fill.body.ok === true, show(fill));

  const strangerFill = await call("POST", `/api/v1/vehicles/${ownerCar}/fuel`, {
    token: stranger.token,
    body: { filledAt: new Date().toISOString(), odometer: 40600, gallons: 10, pricePerGallon: 3.5 },
  });
  check("a stranger cannot log on it (404, not 403)", strangerFill.status === 404, show(strangerFill));

  // --- A car added after joining is shared too ------------------------------
  await addVehicle(member, "Member Second Car");
  check(
    "a car the member adds later appears for the owner",
    same(await garage(owner), ["Member Car", "Member Second Car", "Owner Car"]),
    JSON.stringify(await garage(owner)),
  );

  // --- Leaving takes your cars with you and loses the others ----------------
  const left = await call("POST", "/api/v1/households/leave", { token: member.token });
  check("member leaves the household", left.status === 200, show(left));
  check("after leaving, the member sees only their own cars", same(await garage(member), ["Member Car", "Member Second Car"]), JSON.stringify(await garage(member)));
  check("after the member leaves, the owner sees only their own car", same(await garage(owner), ["Owner Car"]), JSON.stringify(await garage(owner)));
  const afterLeave = await call("GET", `/api/v1/vehicles/${ownerCar}`, { token: member.token });
  check("the member can no longer open the owner's car", afterLeave.status === 404, show(afterLeave));

  database.close();
}

try {
  await main();
} catch (error) {
  // A thrown error (server down, signup rate-limited) is a failure too.
  failed += 1;
  console.log(`FAIL  script aborted  -> ${error?.stack ?? error}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
