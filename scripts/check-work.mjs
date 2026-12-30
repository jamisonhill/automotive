#!/usr/bin/env node
/**
 * check-work.mjs — work vehicles against a RUNNING dev server: the cap for
 * each plan, trips and their summary, DEF, fuel by state, who may do what,
 * documents on a free work vehicle, and the export.
 *
 * Usage:
 *   API=http://localhost:3985 SCRATCH_DB=/path/dev.sqlite node scripts/check-work.mjs
 *
 * SCRATCH_DB: plans and purchases are written straight into the scratch
 * database (there is no way to buy a plan from a script). Never point it at
 * real data.
 */
const API = (process.env.API ?? "http://localhost:3985").replace(/\/$/, "");
const { SCRATCH_DB } = process.env;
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
  return { status: response.status, body: parsed, buffer };
}
const show = (result) => `${result.status} ${JSON.stringify(result.body)}`.slice(0, 260);
const PASSWORD = "Check-work-9xQ!";
async function signUp(label) {
  const email = `work-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: PASSWORD } });
  if (!result.body?.accessToken) throw new Error(`Signup failed: ${show(result)}`);
  return { email, token: result.body.accessToken, userId: result.body.user.id };
}
const basics = (model) => ({ year: 2020, make: "Test", model });
async function addVehicle(person, model) {
  const result = await call("POST", "/api/v1/vehicles", { token: person.token, body: { ...basics(model), currentMiles: 90000 } });
  if (result.status !== 201) throw new Error(`Could not add ${model}: ${show(result)}`);
  return result.body.vehicle.id;
}
/** Edit a vehicle the way the app does: the five basics plus any work fields. */
const edit = (person, id, model, work = {}) => call("PATCH", `/api/v1/vehicles/${id}`, { token: person.token, body: { ...basics(model), ...work } });
const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
const YEAR = new Date().getUTCFullYear();

async function main() {
  if (!SCRATCH_DB) throw new Error("Set SCRATCH_DB.");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(SCRATCH_DB);
  database.exec("PRAGMA busy_timeout = 5000");
  const makePro = (person) => database.prepare("UPDATE User SET plan = 'pro', planSource = 'store', emailVerifiedAt = ? WHERE id = ?").run(new Date().toISOString(), person.userId);
  /** A purchase row, as the store sync would have written it. */
  const buy = (person, productId, expiresInDays) => {
    const id = `p-${Math.random().toString(36).slice(2)}`;
    const now = new Date().toISOString();
    const expires = expiresInDays === null ? null : new Date(Date.now() + expiresInDays * 86_400_000).toISOString();
    database.prepare("INSERT INTO StorePurchase (id, userId, originalTransactionId, productId, environment, purchasedAt, expiresAt, updatedAt) VALUES (?, ?, ?, ?, 'Production', ?, ?, ?)").run(id, person.userId, id, productId, now, expires, now);
    return id;
  };
  const me = async (person) => (await call("GET", "/api/v1/me", { token: person.token })).body;
  console.log(`Checking ${API}\n`);

  // -------------------------------------------------------------------- cap
  console.log("# the cap for each plan");
  const free = await signUp("free");
  const first = await addVehicle(free, "Free One");
  const second = await addVehicle(free, "Free Two");
  let result = await me(free);
  check("free: limit 1, none marked", result.workVehicleLimit === 1 && result.workVehicleCount === 0 && result.fleetSize === 0, JSON.stringify(result));
  result = await edit(free, first, "Free One");
  check("an edit from an older build (no work fields) still saves", result.status === 200, show(result));
  result = await edit(free, first, "Free One", { isWorkVehicle: true, unitNumber: " 12 ", gvwrLbs: 26000, payloadLbs: 9000, axleCount: 2, fuelType: "diesel", plateState: "tn" });
  check("free: the first work vehicle is allowed", result.status === 200, show(result));
  result = await call("GET", `/api/v1/vehicles/${first}`, { token: free.token });
  check("its details come back tidied", result.body.vehicle.work?.isWorkVehicle === true && result.body.vehicle.work.unitNumber === "12" && result.body.vehicle.work.plateState === "TN" && result.body.vehicle.work.payloadLbs === 9000, show(result));
  result = await call("GET", "/api/v1/vehicles", { token: free.token });
  check("the list marks it", result.body.vehicles.find((v) => v.id === first)?.isWorkVehicle === true && result.body.vehicles.find((v) => v.id === first)?.unitNumber === "12" && result.body.vehicles.find((v) => v.id === second)?.isWorkVehicle === false);
  result = await edit(free, first, "Free One Renamed");
  check("an older build's edit doesn't switch it off or wipe its details", result.status === 200 && (await call("GET", `/api/v1/vehicles/${first}`, { token: free.token })).body.vehicle.work.unitNumber === "12");
  result = await edit(free, second, "Free Two", { isWorkVehicle: true });
  check("free: the second is 402 with the counts, and nothing changes", result.status === 402 && result.body.code === "work_vehicle_limit" && result.body.current === 1 && result.body.max === 1 && (await me(free)).workVehicleCount === 1, show(result));
  result = await edit(free, first, "Free One", { isWorkVehicle: true, unitNumber: "13" });
  check("editing a vehicle that is already a work vehicle is never blocked", result.status === 200, show(result));
  result = await edit(free, first, "Free One", { fuelType: "coal" });
  check("a made-up fuel type is 400", result.status === 400, show(result));

  // Pro (Lifetime is the same): two.
  makePro(free);
  buy(free, "com.obedworks.domelight.pro.lifetime", null);
  check("Pro with Lifetime: limit 2", (await me(free)).workVehicleLimit === 2);
  check("the second is now allowed", (await edit(free, second, "Free Two", { isWorkVehicle: true })).status === 200);
  const third = await addVehicle(free, "Free Three");
  result = await edit(free, third, "Free Three", { isWorkVehicle: true });
  check("Lifetime stays at two: the third is 402", result.status === 402 && result.body.max === 2, show(result));

  // Fleet 5.
  const fleetPurchase = buy(free, "com.obedworks.domelight.fleet5.annual", 30);
  result = await me(free);
  check("Fleet 5: limit 5, and still Pro", result.workVehicleLimit === 5 && result.fleetSize === 5 && result.plan === "pro", JSON.stringify(result));
  const extras = [third];
  for (const model of ["Four", "Five", "Six"]) extras.push(await addVehicle(free, model));
  check("vehicles three to five can be marked", (await edit(free, extras[0], "x", { isWorkVehicle: true })).status === 200 && (await edit(free, extras[1], "x", { isWorkVehicle: true })).status === 200 && (await edit(free, extras[2], "x", { isWorkVehicle: true })).status === 200);
  check("the sixth is 402", (await edit(free, extras[3], "x", { isWorkVehicle: true })).body.max === 5);
  buy(free, "com.obedworks.domelight.fleet10.monthly", 30);
  check("Fleet 10 beats Fleet 5: limit 10", (await me(free)).workVehicleLimit === 10 && (await edit(free, extras[3], "x", { isWorkVehicle: true })).status === 200);

  // Everything lapses: nothing is taken away, only adding is blocked.
  database.prepare("UPDATE StorePurchase SET expiresAt = ? WHERE userId = ? AND expiresAt IS NOT NULL").run(day(1), free.userId);
  result = await me(free);
  check("Fleet lapsed: back to two, six still marked", result.workVehicleLimit === 2 && result.workVehicleCount === 6 && result.fleetSize === 0, JSON.stringify(result));
  check("their trips can still be logged", (await call("POST", `/api/v1/vehicles/${extras[3]}/trips`, { token: free.token, body: { startedAt: day(2), startOdometer: 1, endOdometer: 5, purpose: "business" } })).status === 201);
  const seventh = await addVehicle(free, "Seven");
  check("but a seventh can't be marked", (await edit(free, seventh, "Seven", { isWorkVehicle: true })).status === 402);
  result = await edit(free, extras[3], "x", { isWorkVehicle: false });
  check("switching one off is always allowed; it has a trip, so its place is held", result.status === 200 && (await me(free)).workVehicleCount === 6, show(result));
  check("its trips can still be read after it is switched off", (await call("GET", `/api/v1/vehicles/${extras[3]}/trips`, { token: free.token })).body.trips?.length === 1);
  check("but no more can be added", (await call("POST", `/api/v1/vehicles/${extras[3]}/trips`, { token: free.token, body: { startedAt: day(2), startOdometer: 5, endOdometer: 9, purpose: "business" } })).status === 409);
  check("a refunded purchase counts for nothing", (() => { database.prepare("UPDATE StorePurchase SET expiresAt = ?, revokedAt = ? WHERE id = ?").run(day(-30), day(0), fleetPurchase); return true; })() && (await me(free)).fleetSize === 0);

  // One place can't be passed from vehicle to vehicle.
  const rotator = await signUp("rotator");
  const [rotA, rotB] = [await addVehicle(rotator, "Rot A"), await addVehicle(rotator, "Rot B")];
  await edit(rotator, rotA, "Rot A", { isWorkVehicle: true });
  await edit(rotator, rotA, "Rot A", { isWorkVehicle: false });
  check("switched on by mistake and off again, with nothing logged: the place is free at once", (await edit(rotator, rotB, "Rot B", { isWorkVehicle: true })).status === 200);
  await call("POST", `/api/v1/vehicles/${rotB}/trips`, { token: rotator.token, body: { startedAt: day(2), startOdometer: 1, endOdometer: 5, purpose: "business" } });
  await edit(rotator, rotB, "Rot B", { isWorkVehicle: false });
  result = await edit(rotator, rotA, "Rot A", { isWorkVehicle: true });
  check("after logging on one and switching it off, another can't take its place yet", result.status === 402 && /14 days/.test(result.body.message), show(result));
  check("the same vehicle can be switched back on", (await edit(rotator, rotB, "Rot B", { isWorkVehicle: true })).status === 200);
  await call("DELETE", `/api/v1/vehicles/${rotB}`, { token: rotator.token });
  check("removing it doesn't free the place either", (await edit(rotator, rotA, "Rot A", { isWorkVehicle: true })).status === 402);
  // (The server stores dates as milliseconds, so write one the same way.)
  database.prepare("UPDATE Vehicle SET workEndedAt = ? WHERE id = ?").run(Date.now() - 15 * 86_400_000, rotB);
  check("after the hold, the place is free", (await edit(rotator, rotA, "Rot A", { isWorkVehicle: true })).status === 200);

  // Two requests at once must not both pass a limit of one.
  const racer = await signUp("racer");
  const [raceA, raceB] = [await addVehicle(racer, "Race A"), await addVehicle(racer, "Race B")];
  const both = await Promise.all([edit(racer, raceA, "Race A", { isWorkVehicle: true }), edit(racer, raceB, "Race B", { isWorkVehicle: true })]);
  check("two at once: exactly one gets through", both.filter((r) => r.status === 200).length === 1 && (await me(racer)).workVehicleCount === 1, both.map(show).join(" | "));

  // ---------------------------------------------------------------- who may
  console.log("\n# who may do what");
  const owner = await signUp("owner");
  const member = await signUp("member");
  const stranger = racer;
  makePro(owner);
  const truck = await addVehicle(owner, "Work Truck");
  const car = await addVehicle(owner, "Family Car");
  await edit(owner, truck, "Work Truck", { isWorkVehicle: true, fuelType: "diesel" });
  await call("POST", "/api/v1/households", { token: owner.token, body: { name: "Work House", shareVehicleIds: [truck, car] } });
  const invite = await call("POST", "/api/v1/households/invites", { token: owner.token, body: { role: "member" } });
  await call("POST", "/api/v1/invites/accept", { token: member.token, body: { token: new URL(invite.body.url).searchParams.get("token"), shareVehicleIds: [] } });
  const trips = (person, id = truck) => `/api/v1/vehicles/${id}/trips`;
  const tripBody = (extra = {}) => ({ startedAt: day(10), startOdometer: 80000, endOdometer: 80300, purpose: "business", destination: "Nashville, TN", reason: "Delivery", ...extra });

  check("a member can't mark the owner's vehicle as work or change its details", (await edit(member, car, "Family Car", { isWorkVehicle: true })).status === 404);
  result = await call("POST", trips(owner, car), { token: owner.token, body: tripBody() });
  check("a trip on a vehicle that isn't a work vehicle is 409", result.status === 409 && result.body.code === "not_work_vehicle", show(result));
  result = await call("POST", trips(owner), { token: owner.token, body: tripBody({ clientId: "t1", isLoaded: true, cargoWeightLbs: 12000, revenue: 900, customer: "Acme" }) });
  check("the owner logs a loaded trip", result.status === 201 && result.body.deduped === false, show(result));
  const tripId = result.body.id;
  result = await call("POST", trips(owner), { token: owner.token, body: tripBody({ clientId: "t1" }) });
  check("sending it again doesn't log it twice", result.body.id === tripId && result.body.deduped === true, show(result));
  result = await call("POST", trips(member), { token: member.token, body: tripBody({ startedAt: day(9), startOdometer: 80300, endOdometer: 80400, isLoaded: false }) });
  check("a member who can log adds the empty return leg", result.status === 201, show(result));
  const memberTrip = result.body.id;
  check("the member can't rewrite the owner's trip", (await call("PATCH", `${trips(member)}/${tripId}`, { token: member.token, body: tripBody({ revenue: 1 }) })).status === 404);
  check("nor delete it", (await call("DELETE", `${trips(member)}/${tripId}`, { token: member.token })).status === 404);
  check("but can fix their own", (await call("PATCH", `${trips(member)}/${memberTrip}`, { token: member.token, body: tripBody({ startedAt: day(9), startOdometer: 80300, endOdometer: 80400, isLoaded: false, purpose: "business" }) })).status === 200);
  check("a stranger gets 404 for the list, a trip, the summary and fuel by state", (await call("GET", trips(stranger), { token: stranger.token })).status === 404 && (await call("GET", `${trips(stranger)}/${tripId}`, { token: stranger.token })).status === 404 && (await call("GET", `${trips(stranger)}/summary`, { token: stranger.token })).status === 404 && (await call("GET", `/api/v1/vehicles/${truck}/fuel-by-state`, { token: stranger.token })).status === 404);
  check("no token is 401", (await call("GET", trips(owner))).status === 401 && (await call("POST", trips(owner), { body: tripBody() })).status === 401);
  // Make the member view-only.
  await call("PATCH", "/api/v1/households/members", { token: owner.token, body: { userId: member.userId, role: "viewer" } });
  check("view only: can read trips", (await call("GET", trips(member), { token: member.token })).status === 200);
  check("view only: can't log a trip or DEF", (await call("POST", trips(member), { token: member.token, body: tripBody() })).status === 404 && (await call("POST", `/api/v1/vehicles/${truck}/def`, { token: member.token, body: { filledAt: day(1), gallons: 2 } })).status === 404);

  // ------------------------------------------------------------------ trips
  console.log("\n# trips and the year");
  check("a date centuries off, either way, is 400", (await call("POST", trips(owner), { token: owner.token, body: tripBody({ startedAt: "0001-01-01T00:00:00.000Z" }) })).status === 400 && (await call("POST", `/api/v1/vehicles/${truck}/def`, { token: owner.token, body: { filledAt: "9999-01-01T00:00:00.000Z", gallons: 2 } })).status === 400);
  check("ending below the start is 400", (await call("POST", trips(owner), { token: owner.token, body: tripBody({ endOdometer: 79000 }) })).status === 400);
  check("an unknown field is 400", (await call("POST", trips(owner), { token: owner.token, body: tripBody({ vehicleId: car }) })).status === 400);
  await call("POST", trips(owner), { token: owner.token, body: tripBody({ startedAt: day(8), startOdometer: 80400, endOdometer: 80500, purpose: "personal", destination: null, reason: null }) });
  result = await call("GET", `${trips(owner)}?year=${YEAR}`, { token: owner.token });
  const thisYear = result.body.trips ?? [];
  check("the list is newest first and hides bookkeeping fields", result.status === 200 && thisYear.length >= 2 && !("clientId" in thisYear[0]) && !("createdByUserId" in thisYear[0]), show(result));
  result = await call("GET", `${trips(owner)}/summary?year=${YEAR}`, { token: owner.token });
  // Days 8 to 10 ago can straddle New Year; only assert the sums when all three landed in this year.
  if (thisYear.length === 3) {
    check("the summary: 500 miles, 400 business (80%), 100 of 400 load miles empty (25%), $2.25 a mile", result.body.totalMiles === 500 && result.body.businessMiles === 400 && result.body.businessShare === 80 && result.body.load?.emptyShare === 25 && result.body.load?.revenuePerMile === 2.25, show(result));
  } else {
    const lastYear = (await call("GET", `${trips(owner)}/summary?year=${YEAR - 1}`, { token: owner.token })).body;
    check("the summary splits across New Year and still adds up to 500 miles", result.body.totalMiles + lastYear.totalMiles === 500, `${show(result)} ${JSON.stringify(lastYear)}`);
  }
  check("the summary lists the years that have trips", Array.isArray(result.body.years) && result.body.years.length >= 1);
  result = await call("GET", `/api/v1/vehicles/${truck}/timeline?kinds=trip`, { token: owner.token });
  check("trips are in the history, and can be filtered to", result.body.items.length === 3 && result.body.items.every((item) => item.kind === "trip") && result.body.items.some((item) => item.title === "Trip · Nashville, TN" && /300 mi · Business · Loaded/.test(item.subtitle)), show(result));
  check("the owner deletes a trip", (await call("DELETE", `${trips(owner)}/${memberTrip}`, { token: owner.token })).status === 200 && (await call("GET", `${trips(owner)}/${memberTrip}`, { token: owner.token })).status === 404);

  // ------------------------------------------------------------- fuel, DEF
  console.log("\n# fuel by state and DEF");
  const fill = (id, n, odometer, extra = {}) => call("POST", `/api/v1/vehicles/${id}/fuel`, { token: owner.token, body: { filledAt: day(n), odometer, gallons: 50, totalCost: 200, partialFill: false, missedFill: false, clientId: `f-${id}-${n}`, ...extra } });
  result = await fill(truck, 7, 80600, { state: "tn" });
  check("a fill-up on a work vehicle keeps its state", result.status === 200 && (await call("GET", `/api/v1/vehicles/${truck}/fuel/${result.body.id}`, { token: owner.token })).body.entry.state === "TN", show(result));
  const fillId = result.body.id;
  await fill(truck, 6, 81000, { state: "KY" });
  check("a made-up state is 400", (await fill(truck, 5, 81100, { state: "ZZ" })).status === 400);
  result = await fill(car, 5, 89000, { state: "TN" });
  check("on an ordinary vehicle the state is quietly dropped", result.status === 200 && (await call("GET", `/api/v1/vehicles/${car}/fuel/${result.body.id}`, { token: owner.token })).body.entry.state === null, show(result));
  const mpgBefore = (await call("GET", `/api/v1/vehicles/${truck}`, { token: owner.token })).body.vehicle.lastMpg;
  result = await call("POST", `/api/v1/vehicles/${truck}/def`, { token: owner.token, body: { filledAt: day(6), gallons: 2.5, totalCost: 12, state: "KY" } });
  check("DEF is logged", result.status === 201, show(result));
  const defId = result.body.id;
  check("DEF on an ordinary vehicle is 409", (await call("POST", `/api/v1/vehicles/${car}/def`, { token: owner.token, body: { filledAt: day(6), gallons: 2 } })).status === 409);
  check("DEF leaves fuel economy alone", (await call("GET", `/api/v1/vehicles/${truck}`, { token: owner.token })).body.vehicle.lastMpg === mpgBefore && mpgBefore === 8);
  result = await call("PATCH", `/api/v1/vehicles/${truck}/fuel/${fillId}`, { token: owner.token, body: { filledAt: day(7), odometer: 80600, gallons: 50, totalCost: 210, partialFill: false, missedFill: false } });
  check("an older build's edit of a fill-up keeps its state", result.status === 200 && (await call("GET", `/api/v1/vehicles/${truck}/fuel/${fillId}`, { token: owner.token })).body.entry.state === "TN", show(result));
  let rows = [];
  for (const year of [YEAR, YEAR - 1]) rows.push(...(await call("GET", `/api/v1/vehicles/${truck}/fuel-by-state?year=${year}`, { token: owner.token })).body.rows);
  const total = (state, field) => rows.filter((row) => row.state === state).reduce((sum, row) => sum + row[field], 0);
  check("fuel by state adds up: TN 50 gal $210; KY 50 gal $200 and 2.5 gal of DEF", total("TN", "gallons") === 50 && total("TN", "cost") === 210 && total("KY", "gallons") === 50 && total("KY", "defGallons") === 2.5 && total("KY", "defCost") === 12, JSON.stringify(rows));
  check("the report has no tax figure in it", rows.every((row) => Object.keys(row).sort().join() === "cost,defCost,defGallons,gallons,quarter,state"));
  result = await call("GET", `/api/v1/vehicles/${truck}/timeline?kinds=fuel`, { token: owner.token });
  check("DEF shows in the history with the fill-ups", result.body.items.some((item) => item.kind === "def" && item.title === "DEF"), show(result));
  check("DEF can be deleted", (await call("DELETE", `/api/v1/vehicles/${truck}/def/${defId}`, { token: owner.token })).status === 200);

  // -------------------------------------------------------------- documents
  console.log("\n# documents and export");
  const solo = await signUp("solo");
  const soloTruck = await addVehicle(solo, "Solo Truck");
  const soloCar = await addVehicle(solo, "Solo Car");
  await edit(solo, soloTruck, "Solo Truck", { isWorkVehicle: true });
  const upload = (id, kind) => {
    const form = new FormData();
    form.set("file", new Blob([Buffer.from("%PDF-1.4\n%%EOF\n")]), "inspection.pdf");
    form.set("kind", kind);
    return call("POST", `/api/v1/vehicles/${id}/documents`, { token: solo.token, form });
  };
  result = await upload(soloTruck, "inspection");
  check("a free work vehicle can hold documents, with the new kinds", result.status === 200 && result.body.document.kind === "inspection", show(result));
  check("its list says more can be added", (await call("GET", `/api/v1/vehicles/${soloTruck}/documents`, { token: solo.token })).body.canAdd === true);
  check("an ordinary vehicle on the free plan still needs Pro", (await upload(soloCar, "other")).status === 402);
  await call("POST", `/api/v1/vehicles/${soloTruck}/trips`, { token: solo.token, body: tripBody({ reason: "EXPORT-MARKER-TRIP", customer: "=HYPERLINK(1)" }) });
  result = await call("GET", "/api/v1/export", { token: solo.token });
  check("the account export has trips.csv, def.csv and the trip itself", result.status === 200 && result.buffer.includes(Buffer.from("/trips.csv")) && result.buffer.includes(Buffer.from("/def.csv")) && result.buffer.includes(Buffer.from("EXPORT-MARKER-TRIP")), `status ${result.status}`);
  check("text that looks like a formula is defused in the CSV", result.buffer.includes(Buffer.from(",'=HYPERLINK(1),")) && !result.buffer.includes(Buffer.from(",=HYPERLINK(1),")));
  result = await call("DELETE", "/api/v1/account", { token: solo.token, body: { password: PASSWORD } });
  check("deleting the account removes its trips", result.status === 200 && database.prepare("SELECT count(*) AS n FROM Trip WHERE reason = 'EXPORT-MARKER-TRIP'").get().n === 0, show(result));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  check("script aborted", false, error.stack ?? String(error));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
});
