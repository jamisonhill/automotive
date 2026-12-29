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

// A real 1x1 JPEG, for the photo check.
const TINY_JPEG =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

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

  // --- A car added after joining is private until shared ------------------------------
  const second = await addVehicle(member, "Member Second Car");
  check(
    "a car the member adds later is private",
    same(await garage(owner), ["Member Car", "Owner Car"]),
    JSON.stringify(await garage(owner)),
  );
  const shareSecond = await call("PUT", `/api/v1/vehicles/${second}/sharing`, { token: member.token, body: { shared: true } });
  check("until they share it", shareSecond.status === 200 && same(await garage(owner), ["Member Car", "Member Second Car", "Owner Car"]), show(shareSecond));

  // --- Leaving takes your cars with you and loses the others ----------------
  const left = await call("POST", "/api/v1/households/leave", { token: member.token });
  check("member leaves the household", left.status === 200, show(left));
  check("after leaving, the member sees only their own cars", same(await garage(member), ["Member Car", "Member Second Car"]), JSON.stringify(await garage(member)));
  check("after the member leaves, the owner sees only their own car", same(await garage(owner), ["Owner Car"]), JSON.stringify(await garage(owner)));
  const afterLeave = await call("GET", `/api/v1/vehicles/${ownerCar}`, { token: member.token });
  check("the member can no longer open the owner's car", afterLeave.status === 404, show(afterLeave));

  await checkRules(database, { owner, member, stranger, ownerCar, second });
  database.close();
}

/** The rules from the 2026-12-29 security review: mostly things that must NOT work. */
async function checkRules(database, { owner, member, stranger, ownerCar, second }) {
  const invite = async (person, role = "member") => {
    const made = await call("POST", "/api/v1/households/invites", { token: person.token, body: { role } });
    if (made.status !== 200) throw new Error(`Could not invite: ${show(made)}`);
    return { id: made.body.id, token: new URL(made.body.url).searchParams.get("token") };
  };
  const accept = (person, token, extra = { shareVehicleIds: [] }) =>
    call("POST", "/api/v1/invites/accept", { token: person.token, body: { token, ...extra } });
  const put = (person, vehicle, what, body) => call("PUT", `/api/v1/vehicles/${vehicle}/${what}`, { token: person.token, body });
  const household = async (person) => (await call("GET", "/api/v1/households", { token: person.token })).body;
  const setRole = (person, userId, role) => call("PATCH", "/api/v1/households/members", { token: person.token, body: { userId, role } });
  const remove = (person, userId) => call("POST", "/api/v1/households/members", { token: person.token, body: { userId } });
  const edit = { year: 2001, make: "Changed", model: "By Someone Else" };

  // Out of the household the member is on the free plan, which stops at two cars.
  database.prepare("UPDATE User SET plan = 'pro', planSource = 'store' WHERE id = ?").run(member.userId);

  console.log("\n# choosing what to share when joining");
  const archived = await addVehicle(member, "Archived Car");
  await call("DELETE", `/api/v1/vehicles/${archived}`, { token: member.token });
  const first = await invite(owner);
  const looked = await call("POST", "/api/v1/invites/preview", { token: member.token, body: { token: first.token } });
  check("an invite can be looked at first", looked.status === 200 && looked.body.householdName === "Check Household" && looked.body.role === "member", show(looked));
  for (const [what, ids] of [["someone else's car", [ownerCar]], ["an archived car", [archived]], ["one good and one bad id", [second, "nope"]]]) {
    const refused = await accept(member, first.token, { shareVehicleIds: ids });
    check(`joining with ${what} is refused and changes nothing`, refused.status === 409 && (await household(member)).household === null && same(await garage(owner), ["Owner Car"]), show(refused));
  }
  const typo = await accept(member, first.token, { shareVehicleIDs: [] });
  check("a misspelled field is a 400, not share-everything", typo.status === 400 && (await household(member)).household === null, show(typo));
  const joined = await accept(member, first.token);
  check("refused attempts didn't use the link up; joining with none shares none", joined.status === 200 && same(await garage(owner), ["Owner Car"]), show(joined));
  check("a used link can't be used again", (await accept(stranger, first.token)).status === 409);

  console.log("\n# whose car is it");
  await put(member, second, "sharing", { shared: true });
  check("the household owner sees it as shared by the member", (await call("GET", "/api/v1/vehicles", { token: owner.token })).body.vehicles.some((v) => v.id === second && v.role === "member" && v.sharedBy === member.email));
  check("the household owner can't edit it", (await call("PATCH", `/api/v1/vehicles/${second}`, { token: owner.token, body: edit })).status === 404);
  check("the household owner can't remove it", (await call("DELETE", `/api/v1/vehicles/${second}`, { token: owner.token })).status === 404);
  check("the household owner can't unshare it", (await put(owner, second, "sharing", { shared: false })).status === 404);
  check("a member can't share the owner's car either way", (await put(member, ownerCar, "sharing", { shared: false })).status === 404);
  check("a stranger can't share or hide it", (await put(stranger, second, "sharing", { shared: true })).status === 404 && (await put(stranger, second, "hidden", { hidden: true })).status === 404);
  check("sharing without a household is refused", (await put(stranger, await addVehicle(stranger, "Lone Car"), "sharing", { shared: true })).status === 409);

  console.log("\n# hiding");
  check("the owner can hide the member's car", (await put(owner, second, "hidden", { hidden: true })).status === 200 && same(await garage(owner), ["Owner Car"]));
  check("hiding affects nobody else", (await garage(member)).includes("Member Second Car"));
  check("a hidden car leaves insights and the timeline", !(await call("GET", "/api/v1/insights", { token: owner.token })).body.insights.some((v) => v.id === second) && !(await call("GET", "/api/v1/timeline", { token: owner.token })).body.vehicles.some((v) => v.id === second));
  check("a hidden car is still listed under shared with me", (await household(owner)).sharedWithMe.some((v) => v.id === second && v.isHidden));
  check("your own car can't be hidden", (await put(owner, ownerCar, "hidden", { hidden: true })).status === 404 && (await garage(owner)).includes("Owner Car"));
  await put(member, second, "sharing", { shared: false });
  check("hiding and showing grants no access once it's unshared", (await put(owner, second, "hidden", { hidden: false })).status === 404 && (await call("GET", `/api/v1/vehicles/${second}`, { token: owner.token })).status === 404);
  await put(member, second, "sharing", { shared: true });
  await put(owner, second, "hidden", { hidden: false });
  check("shown again", (await garage(owner)).includes("Member Second Car"));

  console.log("\n# unsharing cuts off every way in");
  const paths = [`/api/v1/vehicles/${second}`, `/api/v1/vehicles/${second}/photos`, `/api/export/${second}/fuel`];
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(TINY_JPEG, "base64")], { type: "image/jpeg" }), "p.jpg");
  form.append("clientId", `check-${Date.now()}`);
  const uploaded = await fetch(`${API}/api/v1/vehicles/${second}/photos`, { method: "POST", headers: { Authorization: `Bearer ${member.token}` }, body: form });
  const photoId = uploaded.ok ? database.prepare("SELECT id FROM Photo WHERE vehicleId = ?").get(second)?.id : null;
  if (photoId) paths.push(`/api/v1/photos/${photoId}/file`);
  else console.log(`SKIP  photo file check -> upload answered ${uploaded.status} ${(await uploaded.text()).slice(0, 200)}`);
  // The export page is for the website, so it wants a cookie: leave it out if it does.
  const status = async (path) => (await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${owner.token}` }, redirect: "manual" })).status;
  for (const path of paths) {
    await put(member, second, "sharing", { shared: true });
    const before = await status(path);
    if (before !== 200) { console.log(`SKIP  ${path.replace(second, ":id")} -> ${before} with a Bearer token`); continue; }
    await put(member, second, "sharing", { shared: false });
    const after = await status(path);
    check(`${path.replace(second, ":id").replace(photoId, ":photo")} is 404 at once`, after === 404, String(after));
  }

  console.log("\n# changing access");
  const canLog = () => call("POST", `/api/v1/vehicles/${ownerCar}/fuel`, { token: member.token, body: { filledAt: new Date().toISOString(), odometer: 40500 + Math.floor(passed), gallons: 5, pricePerGallon: 3 } });
  check("a member can log", (await canLog()).status === 200);
  check("a member can't change roles", (await setRole(member, member.userId, "member")).status === 403);
  check("the role owner can't be given", (await setRole(owner, member.userId, "owner")).status === 400);
  check("the owner can't change their own role", (await setRole(owner, owner.userId, "viewer")).status === 403);
  check("nobody outside the household can be changed", (await setRole(owner, stranger.userId, "viewer")).status === 403);
  check("the owner makes them view only", (await setRole(owner, member.userId, "viewer")).status === 200);
  check("which applies to their next request", (await canLog()).status === 404);
  await setRole(owner, member.userId, "member");
  check("and back", (await canLog()).status === 200);

  console.log("\n# invite links");
  check("a mistyped role is refused", (await call("POST", "/api/v1/households/invites", { token: owner.token, body: { role: "veiwer" } })).status === 400);
  const revoked = await invite(owner);
  check("the owner sees it pending, without the link", (await household(owner)).invites.some((i) => i.id === revoked.id && !("tokenHash" in i) && !("url" in i)));
  check("a member doesn't see invites", (await household(member)).invites.length === 0);
  check("a member can't revoke it", (await call("DELETE", `/api/v1/households/invites/${revoked.id}`, { token: member.token })).status === 404);
  check("the owner revokes it", (await call("DELETE", `/api/v1/households/invites/${revoked.id}`, { token: owner.token })).status === 200);
  check("a revoked link fails, to look at or to use", (await accept(stranger, revoked.token)).status === 409 && (await call("POST", "/api/v1/invites/preview", { token: stranger.token, body: { token: revoked.token } })).status === 409);
  const expired = await invite(owner);
  database.prepare("UPDATE Invite SET expiresAt = ? WHERE id = ?").run(Date.now() - 1000, expired.id);
  check("an expired link fails", (await accept(stranger, expired.token)).status === 409);

  const kept = await invite(owner);
  check("the owner removes the member", (await remove(owner, member.userId)).status === 200);
  check("a removed person can't rejoin with a link made earlier", (await accept(member, kept.token)).status === 409);

  const raced = await invite(owner);
  const both = await Promise.all([accept(member, raced.token), accept(stranger, raced.token)]);
  const joinedCount = database.prepare("SELECT count(*) AS n FROM HouseholdMembership WHERE role != 'owner' AND householdId = (SELECT id FROM Household WHERE ownerUserId = ?)").get(owner.userId).n;
  check("two people opening one link at once: exactly one joins", joinedCount === 1 && both.filter((r) => r.status === 200).length === 1, both.map(show).join(" | "));
  await remove(owner, member.userId);
  await remove(owner, stranger.userId);

  console.log("\n# handing the household over");
  await accept(member, (await invite(owner)).token, { shareVehicleIds: [second] });
  const old = await invite(owner);
  const moved = await call("POST", "/api/v1/households/transfer", { token: owner.token, body: { newOwnerUserId: member.userId } });
  check("the owner hands the household to the member", moved.status === 200, show(moved));
  check("the former owner's link stops working", (await accept(stranger, old.token)).status === 409);
  check("the new owner can't edit or remove the former owner's car", (await call("PATCH", `/api/v1/vehicles/${ownerCar}`, { token: member.token, body: edit })).status === 404 && (await call("DELETE", `/api/v1/vehicles/${ownerCar}`, { token: member.token })).status === 404);
  check("the former owner still owns their car", (await call("GET", `/api/v1/vehicles/${ownerCar}`, { token: owner.token })).body.vehicle?.role === "owner");
  check("the former owner can no longer change roles", (await setRole(owner, member.userId, "viewer")).status === 403);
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
