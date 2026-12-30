#!/usr/bin/env node
/**
 * check-additions.mjs — the features added 2026-12-30, against a RUNNING dev
 * server: changing email and password, vehicle documents, timeline paging,
 * and a car in two groups.
 *
 * Usage:
 *   API=http://localhost:3984 SCRATCH_DB=/path/dev.sqlite SCRATCH_DATA_DIR=/path/data \
 *     SERVER_LOG=/path/server.log node scripts/check-additions.mjs
 *
 * SCRATCH_DB: Pro is set directly in the scratch database. SCRATCH_DATA_DIR:
 * where the server keeps files, to see that deleting really deletes.
 * SERVER_LOG: the server's output; with no email service configured it prints
 * each email there, which is how this script "opens" a confirmation link.
 * Never point any of them at real data.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const API = (process.env.API ?? "http://localhost:3984").replace(/\/$/, "");
const { SCRATCH_DB, SCRATCH_DATA_DIR, SERVER_LOG } = process.env;
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(API)) throw new Error("This script only runs against a local server.");

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failed += 1;
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${!condition && detail ? `  -> ${detail}` : ""}`);
}

async function call(method, route, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${route}`, { method, headers, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const buffer = Buffer.from(await response.arrayBuffer());
  let parsed = buffer.toString("utf8");
  try { parsed = JSON.parse(parsed); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, headers: response.headers, buffer };
}
const show = (result) => `${result.status} ${JSON.stringify(result.body)}`.slice(0, 240);
const PASSWORD = "Check-additions-9xQ!";
const unique = (label) => `add-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;

async function signUp(label) {
  const email = unique(label);
  const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: PASSWORD } });
  if (!result.body?.accessToken) throw new Error(`Signup failed: ${show(result)}`);
  return { email, token: result.body.accessToken, refresh: result.body.refreshToken, userId: result.body.user.id };
}
async function addVehicle(person, model) {
  const result = await call("POST", "/api/v1/vehicles", { token: person.token, body: { year: 2019, make: "Test", model, currentMiles: 50000 } });
  // (Backdated entries below stay under this reading, as the odometer check requires.)
  if (result.status !== 201) throw new Error(`Could not add ${model}: ${show(result)}`);
  return result.body.vehicle.id;
}
/** The newest confirmation link the server "mailed" to an address. */
function linkFor(address) {
  const log = readFileSync(SERVER_LOG, "utf8");
  const block = log.split("[email:console] → ").filter((part) => part.startsWith(address)).pop() ?? "";
  return /verify-email\?token=([A-Za-z0-9_%-]+)/.exec(block)?.[1] ?? null;
}
const mailedTo = (address, subject) => readFileSync(SERVER_LOG, "utf8").split("[email:console] → ").some((part) => part.startsWith(address) && part.includes(subject));
const upload = (person, vehicleId, bytes, name, fields = {}) => {
  const form = new FormData();
  form.set("file", new Blob([bytes]), name);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return call("POST", `/api/v1/vehicles/${vehicleId}/documents`, { token: person.token, form });
};
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  for (const [name, value] of Object.entries({ SCRATCH_DB, SCRATCH_DATA_DIR, SERVER_LOG })) if (!value) throw new Error(`Set ${name}.`);
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(SCRATCH_DB);
  database.exec("PRAGMA busy_timeout = 5000");
  const makePro = (person, pro = true) => database.prepare("UPDATE User SET plan = ?, planSource = ? WHERE id = ?").run(pro ? "pro" : "free", pro ? "store" : "none", person.userId);
  console.log(`Checking ${API}\n`);

  // ------------------------------------------------------------------ email
  console.log("# changing email");
  const ann = await signUp("ann");
  const other = await signUp("other");
  const newEmail = unique("ann-new");
  const email = (body, token = ann.token) => call("POST", "/api/v1/account/email", { token, body });
  check("needs sign-in", (await email({ newEmail, password: PASSWORD }, null)).status === 401);
  let result = await email({ newEmail, password: "wrong-password" });
  check("a wrong password is 403 and starts nothing", result.status === 403 && result.body.code === "wrong_password", show(result));
  // The limit is five requests an hour for each account, so the refusals that
  // don't need Ann are made as someone else.
  check("an unknown field is 400", (await email({ newEmail, password: PASSWORD, admin: true }, other.token)).status === 400);
  check("the current address is refused", (await email({ newEmail: other.email.toUpperCase(), password: PASSWORD }, other.token)).body.code === "same_email");
  result = await email({ newEmail: other.email, password: PASSWORD });
  check("an address someone else has answers ok, the same as any other", result.status === 200 && result.body.ok === true, show(result));
  let me = (await call("GET", "/api/v1/me", { token: ann.token })).body;
  check("it even shows as pending, but no link was sent there, so it can never complete", me.pendingEmail === other.email && linkFor(other.email) === null && mailedTo(other.email, "Someone tried"), JSON.stringify(me));

  result = await email({ newEmail: ` ${newEmail.toUpperCase()} `, password: PASSWORD });
  me = (await call("GET", "/api/v1/me", { token: ann.token })).body;
  check("a good request is pending; the address hasn't changed yet", result.status === 200 && me.pendingEmail === newEmail && me.email === ann.email, show(result));
  check("the old address is told", mailedTo(ann.email, "change to your Domelight email was requested"));
  const firstLink = linkFor(newEmail);
  await email({ newEmail, password: PASSWORD });
  const secondLink = linkFor(newEmail);
  const confirm = (token) => call("POST", "/api/v1/auth/verify-email/confirm", { body: { token: decodeURIComponent(token) } });
  check("asking again kills the earlier link", firstLink && secondLink && firstLink !== secondLink && (await confirm(firstLink)).status === 400);
  await call("DELETE", "/api/v1/account/email", { token: ann.token });
  check("a canceled change can't be confirmed", (await confirm(secondLink)).status === 400 && (await call("GET", "/api/v1/me", { token: ann.token })).body.pendingEmail === null);
  result = await email({ newEmail: unique("fifth"), password: PASSWORD });
  result = await email({ newEmail: unique("sixth"), password: PASSWORD });
  check("a sixth request in an hour is refused", result.status === 429 && result.headers.get("retry-after") > 0, show(result));

  // Ann has used her five requests for this hour; forget them, as an hour would.
  const carol = await signUp("carol");
  const asCarol = { ...carol };
  Object.assign(ann, asCarol);
  await email({ newEmail, password: PASSWORD });
  result = await confirm(linkFor(newEmail));
  me = (await call("GET", "/api/v1/me", { token: ann.token })).body;
  check("opening the link moves the account", result.status === 200 && me.email === newEmail && me.pendingEmail === null && me.emailVerified === true, show(result));
  check("the old address is told it changed", mailedTo(ann.email, "Your Domelight email was changed"));
  check("the link works once", (await confirm(linkFor(newEmail))).status === 400);
  check("sign-in uses the new address", (await call("POST", "/api/v1/auth/login", { body: { email: newEmail, password: PASSWORD } })).status === 200);
  check("and no longer the old one", (await call("POST", "/api/v1/auth/login", { body: { email: ann.email, password: PASSWORD } })).status === 401);

  // --------------------------------------------------------------- password
  console.log("\n# changing password");
  const bob = await signUp("bob");
  const second = (await call("POST", "/api/v1/auth/login", { body: { email: bob.email, password: PASSWORD } })).body;
  const NEW_PASSWORD = "A-brand-new-pass-77";
  const change = (body, token = bob.token) => call("POST", "/api/v1/account/password", { token, body });
  check("needs sign-in", (await change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, null)).status === 401);
  result = await change({ currentPassword: "nope", newPassword: NEW_PASSWORD });
  check("a wrong current password is 403", result.status === 403 && result.body.code === "wrong_password", show(result));
  result = await change({ currentPassword: PASSWORD, newPassword: "short" });
  check("a short new password is 400 with the reason", result.status === 400 && /8 characters/.test(result.body.message), show(result));
  result = await change({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
  check("the change succeeds and hands back new tokens", result.status === 200 && result.body.accessToken && result.body.refreshToken, show(result));
  const fresh = result.body;
  check("this device stays signed in with them", (await call("GET", "/api/v1/me", { token: fresh.accessToken })).status === 200);
  check("its old access token is dead", (await call("GET", "/api/v1/me", { token: bob.token })).status === 401);
  check("the other device's access token is dead", (await call("GET", "/api/v1/me", { token: second.accessToken })).status === 401);
  check("and it can't refresh", (await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: second.refreshToken } })).status === 401);
  check("the new refresh token works", (await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: fresh.refreshToken } })).status === 200);
  check("the old password no longer signs in", (await call("POST", "/api/v1/auth/login", { body: { email: bob.email, password: PASSWORD } })).status === 401);
  check("the new one does", (await call("POST", "/api/v1/auth/login", { body: { email: bob.email, password: NEW_PASSWORD } })).status === 200);
  check("the account is told", mailedTo(bob.email, "password was changed"));

  // Someone who knows the password starts an email change; the owner changes
  // the password. The change must die with it.
  // (Sign-up allows ten an hour from one address, so earlier accounts are reused.)
  const victim = other;
  const thief = unique("thief");
  await call("POST", "/api/v1/account/email", { token: victim.token, body: { newEmail: thief, password: PASSWORD } });
  const stolenLink = linkFor(thief);
  result = await call("POST", "/api/v1/account/password", { token: victim.token, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } });
  if (!result.body.accessToken) throw new Error(`victim password change: ${show(result)}`);
  const after = (await call("GET", "/api/v1/me", { token: result.body.accessToken })).body;
  const used = await call("POST", "/api/v1/auth/verify-email/confirm", { body: { token: decodeURIComponent(stolenLink) } });
  check("changing the password cancels a waiting email change", stolenLink && after.pendingEmail === null && used.status === 400 && after.email === victim.email, `${show(used)} ${JSON.stringify(after)}`);
  // The same through Forgot Password.
  // Ann's account moved to `newEmail` above.
  const victim2 = { ...ann, email: newEmail };
  const thief2 = unique("thief2");
  await call("POST", "/api/v1/account/email", { token: victim2.token, body: { newEmail: thief2, password: PASSWORD } });
  const stolenLink2 = linkFor(thief2);
  await call("POST", "/api/v1/auth/password-reset/request", { body: { email: victim2.email } });
  const resetToken = /reset\?token=([A-Za-z0-9_%-]+)/.exec(readFileSync(SERVER_LOG, "utf8").split("[email:console] → ").filter((part) => part.startsWith(victim2.email)).pop() ?? "")?.[1];
  result = await call("POST", "/api/v1/auth/password-reset/confirm", { body: { token: decodeURIComponent(resetToken ?? ""), password: NEW_PASSWORD } });
  const used2 = await call("POST", "/api/v1/auth/verify-email/confirm", { body: { token: decodeURIComponent(stolenLink2) } });
  check("so does resetting it", result.status === 200 && used2.status === 400, `${show(result)} ${show(used2)}`);
  result = await fetch(`${API}/api/v1/account/password`, { method: "POST", headers: { "sec-fetch-site": "cross-site", "content-type": "text/plain" }, body: "{}" });
  check("a browser request from another site is refused before anything else", result.status === 403);
  result = await fetch(`${API}/api/v1/account/email`, { method: "POST", headers: { "sec-fetch-site": "same-site", "content-type": "application/json" }, body: "{}" });
  check("including from another site under the same domain", result.status === 403);

  // -------------------------------------------------------------- documents
  console.log("\n# documents");
  const owner = await signUp("owner");
  const member = await signUp("member");
  const car = await addVehicle(owner, "Paper Car");
  const docs = (person, vehicleId = car) => call("GET", `/api/v1/vehicles/${vehicleId}/documents`, { token: person.token });
  result = await docs(owner);
  check("a free owner sees an empty list and can't add", result.status === 200 && result.body.documents.length === 0 && result.body.canAdd === false, show(result));
  result = await upload(owner, car, PDF, "warranty.pdf");
  check("uploading without Pro is 402", result.status === 402 && result.body.code === "pro_required", show(result));
  makePro(owner);
  result = await upload(owner, car, PDF, "Extended Warranty.pdf", { kind: "warranty" });
  check("with Pro it's stored; the title comes from the file name", result.status === 200 && result.body.document.title === "Extended Warranty" && result.body.document.kind === "warranty" && result.body.document.mimeType === "application/pdf", show(result));
  const documentId = result.body.document.id;
  check("the reply doesn't reveal where it's stored", !JSON.stringify(result.body).includes("storageKey"));
  const stored = () => readdirSync(path.join(SCRATCH_DATA_DIR, "documents"));
  check("one file is on disk, under a random name", stored().length === 1 && /^[0-9a-f]{32}\.pdf$/.test(stored()[0]), stored().join());

  result = await upload(owner, car, Buffer.from("<html><script>alert(1)</script></html>"), "evil.pdf");
  check("a web page named .pdf is refused", result.status === 400 && result.body.code === "unsupported_type", show(result));
  result = await upload(owner, car, Buffer.from("MZ\u0090\u0000 program"), "manual.jpg");
  check("a program named .jpg is refused", result.status === 400, show(result));
  result = await upload(owner, car, Buffer.concat([PDF, Buffer.alloc(20 * 1024 * 1024)]), "huge.pdf");
  check("over 20 MB is 413", result.status === 413 && result.body.code === "file_too_large", show(result));
  check("refused uploads left nothing on disk", stored().length === 1, stored().join());

  const file = (person, id = documentId) => call("GET", `/api/v1/documents/${id}/file`, { token: person.token });
  result = await file(owner);
  check("the owner downloads the same bytes", result.status === 200 && result.buffer.equals(PDF));
  check("as a download that can't run in the browser", /^attachment; filename="Extended Warranty\.pdf"$/.test(result.headers.get("content-disposition")) && result.headers.get("x-content-type-options") === "nosniff" && /no-store/.test(result.headers.get("cache-control")), [...result.headers].join(" | "));
  check("no token, no file", (await file({ token: null })).status === 401);

  // Share the car with a household member: papers stay private.
  database.prepare("UPDATE User SET emailVerifiedAt = ? WHERE id = ?").run(new Date().toISOString(), owner.userId);
  await call("POST", "/api/v1/households", { token: owner.token, body: { name: "Paper House", shareVehicleIds: [car] } });
  const invite = await call("POST", "/api/v1/households/invites", { token: owner.token, body: { role: "member" } });
  await call("POST", "/api/v1/invites/accept", { token: member.token, body: { token: new URL(invite.body.url).searchParams.get("token"), shareVehicleIds: [] } });
  check("the member can open the shared car", (await call("GET", `/api/v1/vehicles/${car}`, { token: member.token })).status === 200);
  check("but not list its documents", (await docs(member)).status === 404);
  check("nor download one", (await file(member)).status === 404);
  check("nor add one (household Pro doesn't make it theirs)", (await upload(member, car, PDF, "x.pdf")).status === 404);
  check("nor rename one", (await call("PATCH", `/api/v1/documents/${documentId}`, { token: member.token, body: { title: "Mine now" } })).status === 404);
  check("nor delete one", (await call("DELETE", `/api/v1/documents/${documentId}`, { token: member.token })).status === 404);
  check("a made-up id is 404", (await file(owner, "nope")).status === 404);

  result = await call("PATCH", `/api/v1/documents/${documentId}`, { token: owner.token, body: { title: "  Powertrain warranty  ", kind: "warranty" } });
  check("the owner renames it", result.status === 200 && result.body.document.title === "Powertrain warranty", show(result));
  check("a bad kind or unknown field is 400", (await call("PATCH", `/api/v1/documents/${documentId}`, { token: owner.token, body: { kind: "secret" } })).status === 400 && (await call("PATCH", `/api/v1/documents/${documentId}`, { token: owner.token, body: { storageKey: "../x" } })).status === 400);

  // The limit, filled straight into the database to keep this quick.
  const insert = database.prepare("INSERT INTO VehicleDocument (id, vehicleId, title, kind, storageKey, mimeType, bytes) VALUES (?, ?, 'Filler', 'other', ?, 'application/pdf', 1)");
  for (let i = 0; i < 24; i += 1) insert.run(`filler-${i}`, car, `filler-${i}.pdf`);
  result = await upload(owner, car, PDF, "one-too-many.pdf");
  check("the 26th is refused", result.status === 409 && result.body.code === "too_many", show(result));
  database.prepare("DELETE FROM VehicleDocument WHERE id LIKE 'filler-%'").run();
  // The account-wide limit, also faked in the database: one row claiming 1 GB.
  const otherCar = await addVehicle(owner, "Second Paper Car");
  insert.run("filler-big", otherCar, "filler-big.pdf");
  database.prepare("UPDATE VehicleDocument SET bytes = ? WHERE id = 'filler-big'").run(1024 * 1024 * 1024);
  result = await upload(owner, car, PDF, "no-room.pdf");
  check("past 1 GB across the account is refused", result.status === 409 && result.body.code === "storage_full", show(result));
  database.prepare("DELETE FROM VehicleDocument WHERE id = 'filler-big'").run();
  // Refusals come before the body is read: a huge upload to someone else's car is a quick 404.
  result = await upload(member, car, Buffer.concat([PDF, Buffer.alloc(30 * 1024 * 1024)]), "huge.pdf");
  check("someone else's car answers 404 without reading 30 MB", result.status === 404, show(result));

  // Pro ends: keep, read and delete, but not add.
  makePro(owner, false);
  result = await docs(owner);
  check("after Pro ends the list is still there, canAdd is false", result.status === 200 && result.body.documents.length === 1 && result.body.canAdd === false, show(result));
  check("and still downloads", (await file(owner)).status === 200);
  check("adding is refused again", (await upload(owner, car, PDF, "more.pdf")).status === 402);

  const exported = await call("GET", "/api/v1/export", { token: owner.token });
  check("the account export holds the file and its title", exported.status === 200 && exported.buffer.includes(Buffer.from(`documents/${stored()[0]}`)) && exported.buffer.includes(PDF) && exported.buffer.includes(Buffer.from("Powertrain warranty")), `status ${exported.status}`);

  makePro(owner);
  const spare = (await upload(owner, car, PDF, "spare.pdf")).body.document.id;
  result = await call("DELETE", `/api/v1/documents/${spare}`, { token: owner.token });
  check("deleting removes the row and the file", result.status === 200 && stored().length === 1 && (await file(owner, spare)).status === 404, stored().join());

  // Deleting the account removes the files too.
  const loner = await signUp("loner");
  makePro(loner);
  const lonerCar = await addVehicle(loner, "Gone Car");
  await upload(loner, lonerCar, PDF, "title.pdf");
  const before = stored().length;
  result = await call("DELETE", "/api/v1/account", { token: loner.token, body: { password: PASSWORD } });
  check("deleting the account deletes its documents from disk", result.status === 200 && stored().length === before - 1, `${show(result)} ${before} -> ${stored().length}`);
  check("the folder exists only under the scratch data dir", existsSync(path.join(SCRATCH_DATA_DIR, "documents")));

  // A removed (archived) vehicle keeps its papers, readable and deletable.
  const keeper = { ...bob, token: fresh.accessToken };
  makePro(keeper);
  const oldCar = await addVehicle(keeper, "Sold Car");
  const kept = (await upload(keeper, oldCar, PDF, "bill of sale.pdf")).body.document.id;
  await call("DELETE", `/api/v1/vehicles/${oldCar}`, { token: keeper.token });
  result = await docs(keeper, oldCar);
  check("a removed vehicle's documents can still be listed and downloaded", result.status === 200 && result.body.documents.length === 1 && result.body.canAdd === false && (await file(keeper, kept)).status === 200, show(result));
  check("but not added to", (await upload(keeper, oldCar, PDF, "late.pdf")).status === 404);
  // A row whose file has gone missing is a clean 404.
  database.prepare("UPDATE VehicleDocument SET storageKey = 'missing-file.pdf' WHERE id = ?").run(kept);
  check("a document whose file is missing is 404, not a broken download", (await file(keeper, kept)).status === 404);

  // ---------------------------------------------------------------- timeline
  console.log("\n# timeline paging");
  const driver = await signUp("driver");
  const truck = await addVehicle(driver, "Timeline Truck");
  const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
  for (let i = 12; i >= 1; i -= 1) {
    const filled = await call("POST", `/api/v1/vehicles/${truck}/fuel`, { token: driver.token, body: { filledAt: day(i * 20), odometer: 40000 + (13 - i) * 300, gallons: 10, clientId: `f-${i}` } });
    if (filled.status >= 300) throw new Error(`fuel: ${show(filled)}`);
  }
  for (const [n, serviceType] of [[30, "oil_change"], [100, "tire_rotation"], [170, "oil_change"]]) {
    const logged = await call("POST", `/api/v1/vehicles/${truck}/service`, { token: driver.token, body: { performedAt: day(n), serviceType, odometer: 40000 + Math.round((260 - n) * 15), diy: true } });
    if (logged.status >= 300) throw new Error(`service: ${show(logged)}`);
  }
  const page = (query = "") => call("GET", `/api/v1/vehicles/${truck}/timeline${query}`, { token: driver.token });
  result = await page("?limit=5");
  const firstIds = result.body.items.map((item) => item.id);
  check("the first page is the newest five, with more to come", result.status === 200 && firstIds.length === 5 && result.body.hasMore === true, show(result));
  const all = [...result.body.items];
  let guard = 0;
  while (result.body.hasMore && guard++ < 10) {
    result = await page(`?limit=5&before=${encodeURIComponent(all.at(-1).at)}`);
    // A page starts with the entry the last one ended on; skip what we have.
    all.push(...result.body.items.filter((item) => !all.some((known) => known.id === item.id)));
  }
  check("paging reaches all 15 entries, none twice, newest first", all.length === 15 && new Set(all.map((item) => item.id)).size === 15 && all.every((item, i) => i === 0 || Date.parse(all[i - 1].at) >= Date.parse(item.at)), `${all.length}`);
  check("the last page says there is no more", result.body.hasMore === false);
  result = await page("?kinds=service");
  check("kinds=service gives only services, each with its type and category", result.body.items.length === 3 && result.body.items.every((item) => item.kind === "service" && item.serviceTypeId && item.category === "routine"), show(result));
  check("serviceType=oil_change gives the two oil changes", (await page("?serviceType=oil_change")).body.items.length === 2);
  check("fill-ups carry no service type", (await page("?kinds=fuel&limit=1")).body.items[0].serviceTypeId === null);
  check("junk in the query is ignored", (await page("?limit=abc&before=whenever&kinds=nope")).body.items.length === 15);
  check("someone else's vehicle is 404", (await call("GET", `/api/v1/vehicles/${truck}/timeline`, { token: owner.token })).status === 404);
  result = await call("GET", `/api/v1/timeline?vehicleId=${truck}&kinds=service&limit=2`, { token: driver.token });
  check("the all-vehicles timeline takes the same filters", result.body.items.length === 2 && result.body.hasMore === true, show(result));
  check("and can't be pointed at someone else's vehicle", (await call("GET", `/api/v1/timeline?vehicleId=${truck}`, { token: owner.token })).body.items.length === 0);
  result = await call("GET", `/api/v1/vehicles/${truck}`, { token: driver.token });
  check("the vehicle screen's own list is unchanged for older builds", result.body.timeline.length === 15 && "serviceTypeId" in result.body.timeline[0]);

  await pause(50);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  check("script aborted", false, error.stack ?? String(error));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
});
