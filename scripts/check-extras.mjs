#!/usr/bin/env node
/**
 * check-extras.mjs — trailers, engine hours, other costs and cost per mile,
 * and who may change a record, against a RUNNING dev server.
 *
 * Usage:
 *   API=http://localhost:3986 SCRATCH_DB=/path/dev.sqlite node scripts/check-extras.mjs
 *
 * SCRATCH_DB: plans are set straight in the scratch database. Never point it
 * at real data.
 */
const API = (process.env.API ?? "http://localhost:3986").replace(/\/$/, "");
const { SCRATCH_DB } = process.env;
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(API)) throw new Error("This script only runs against a local server.");

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failed += 1;
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${!condition && detail ? `  -> ${detail}` : ""}`);
}
async function call(method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${API}${route}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed };
}
const show = (result) => `${result.status} ${JSON.stringify(result.body)}`.slice(0, 280);
const PASSWORD = "Check-extras-9xQ!";
async function signUp(label) {
  const email = `extras-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: PASSWORD } });
  if (!result.body?.accessToken) throw new Error(`Signup failed: ${show(result)}`);
  return { email, token: result.body.accessToken, userId: result.body.user.id };
}
const basics = (model) => ({ year: 2020, make: "Test", model });
const add = (person, model, extra = {}) => call("POST", "/api/v1/vehicles", { token: person.token, body: { ...basics(model), ...extra } });
const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

async function main() {
  if (!SCRATCH_DB) throw new Error("Set SCRATCH_DB.");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(SCRATCH_DB);
  database.exec("PRAGMA busy_timeout = 5000");
  const makePro = (person) => database.prepare("UPDATE User SET plan = 'pro', planSource = 'store', emailVerifiedAt = ? WHERE id = ?").run(Date.now(), person.userId);
  console.log(`Checking ${API}\n`);

  // ---------------------------------------------------------------- trailers
  console.log("# trailers");
  const free = await signUp("free");
  const truck = (await add(free, "Truck", { currentMiles: 50000 })).body.vehicle.id;
  const car = (await add(free, "Car", { currentMiles: 20000 })).body.vehicle.id;
  let result = await add(free, "Third");
  check("the free plan still stops at two vehicles", result.status === 402 && result.body.code === "vehicle_limit", show(result));
  result = await add(free, "Flatbed", { kind: "trailer", towedByVehicleId: truck });
  check("a trailer is allowed on top of them", result.status === 201 && result.body.vehicle.kind === "trailer" && result.body.vehicle.towedByVehicleId === truck, show(result));
  const trailer = result.body.vehicle.id;
  result = await add(free, "Second Trailer", { kind: "trailer" });
  check("free covers one trailer; the second is 402", result.status === 402 && result.body.code === "trailer_limit" && result.body.max === 1, show(result));
  result = await call("GET", "/api/v1/vehicles", { token: free.token });
  check("the list says which is the trailer and what pulls it", result.body.vehicles.find((v) => v.id === trailer)?.kind === "trailer" && result.body.vehicles.find((v) => v.id === trailer)?.towedByVehicleId === truck && result.body.vehicles.find((v) => v.id === car)?.kind === "vehicle");
  const stranger = await signUp("stranger");
  const theirs = (await add(stranger, "Theirs")).body.vehicle.id;
  check("a trailer can't be hitched to someone else's vehicle, or to a trailer", (await add(stranger, "T", { kind: "trailer", towedByVehicleId: truck })).status === 400 && (await call("PATCH", `/api/v1/vehicles/${trailer}`, { token: free.token, body: { ...basics("Flatbed"), towedByVehicleId: theirs } })).status === 400);
  check("it can be moved to another of the owner's vehicles, and unhitched", (await call("PATCH", `/api/v1/vehicles/${trailer}`, { token: free.token, body: { ...basics("Flatbed"), towedByVehicleId: car } })).status === 200 && (await call("PATCH", `/api/v1/vehicles/${trailer}`, { token: free.token, body: { ...basics("Flatbed"), towedByVehicleId: null } })).status === 200 && (await call("GET", `/api/v1/vehicles/${trailer}`, { token: free.token })).body.vehicle.towedByVehicleId === null);
  result = await call("POST", `/api/v1/vehicles/${trailer}/fuel`, { token: free.token, body: { filledAt: day(1), odometer: 10, gallons: 5, partialFill: false, missedFill: false } });
  check("a trailer takes no fuel", result.status === 409 && result.body.code === "is_trailer", show(result));
  check("nor trips or DEF, and can't be marked as a work vehicle", (await call("POST", `/api/v1/vehicles/${trailer}/trips`, { token: free.token, body: { startedAt: day(1), startOdometer: 1, endOdometer: 2, purpose: "business" } })).status === 409 && (await call("POST", `/api/v1/vehicles/${trailer}/def`, { token: free.token, body: { filledAt: day(1), gallons: 1 } })).status === 409 && (await call("PATCH", `/api/v1/vehicles/${trailer}`, { token: free.token, body: { ...basics("Flatbed"), isWorkVehicle: true } })).status === 400);
  result = await call("POST", `/api/v1/vehicles/${trailer}/service`, { token: free.token, body: { serviceType: "wheel_bearing", performedAt: day(2), odometer: 0, diy: true } });
  check("but it has its own service history", result.status === 201 || result.status === 200, show(result));
  check("a service with no hub odometer (0) adds no mileage reading", (await call("GET", `/api/v1/vehicles/${trailer}`, { token: free.token })).body.vehicle.currentMiles === null);
  result = await call("POST", `/api/v1/vehicles/${trailer}/service`, { token: free.token, body: { serviceType: "tire_rotation", performedAt: day(1), odometer: 1200, diy: true } });
  check("one with a hub reading does", result.status === 201 && (await call("GET", `/api/v1/vehicles/${trailer}`, { token: free.token })).body.vehicle.currentMiles === 1200, show(result));
  result = await call("POST", `/api/v1/vehicles/${trailer}/service`, { token: free.token, body: { serviceType: "brake_pads", performedAt: new Date().toISOString(), odometer: 0, diy: true } });
  check("and a later one at 0 is not questioned or counted", result.status === 201 && (await call("GET", `/api/v1/vehicles/${trailer}`, { token: free.token })).body.vehicle.currentMiles === 1200, show(result));
  result = await call("GET", `/api/v1/vehicles/${trailer}/documents`, { token: free.token });
  check("and can hold documents without Pro", result.status === 200 && result.body.canAdd === true, show(result));
  check("a trailer doesn't use a work-vehicle place", (await call("GET", "/api/v1/me", { token: free.token })).body.workVehicleCount === 0);
  makePro(free);
  check("Pro covers two trailers", (await add(free, "Second Trailer", { kind: "trailer" })).status === 201 && (await add(free, "Third Trailer", { kind: "trailer" })).status === 402);

  // Five at the same moment, from someone whose plan covers one: only one may stay.
  const racer = await signUp("racer");
  const raced = await Promise.all([1, 2, 3, 4, 5].map((n) => add(racer, `Race ${n}`, { kind: "trailer" })));
  const kept = (await call("GET", "/api/v1/vehicles", { token: racer.token })).body.vehicles.filter((v) => v.kind === "trailer").length;
  check("trailers added at the same moment can't slip past the limit", kept === 1 && raced.filter((r) => r.status === 201).length === 1, `${kept} kept; ${raced.map((r) => r.status)}`);

  // A browser on another site, riding on a cookie, is turned away before anything else.
  const crossSite = await fetch(`${API}/api/v1/households/leave`, { method: "POST", headers: { "sec-fetch-site": "same-site" } });
  check("a state-changing request from another site is refused", crossSite.status === 403, String(crossSite.status));
  const sameOrigin = await fetch(`${API}/api/v1/households/leave`, { method: "POST", headers: { "sec-fetch-site": "same-origin" } });
  check("the site's own pages, and the app, are not", sameOrigin.status === 401 && (await call("GET", "/api/v1/me", { token: racer.token })).status === 200, String(sameOrigin.status));

  // ------------------------------------------------------------ engine hours
  console.log("\n# engine hours");
  const hours = (body, token = free.token, id = truck) => call("POST", `/api/v1/vehicles/${id}/hours`, { token, body });
  check("no reading yet: the vehicle says null", (await call("GET", `/api/v1/vehicles/${truck}`, { token: free.token })).body.vehicle.engineHours === null);
  check("a reading is recorded", (await hours({ hours: 1000 })).status === 201 && (await call("GET", `/api/v1/vehicles/${truck}`, { token: free.token })).body.vehicle.engineHours === 1000);
  result = await hours({ hours: 900 });
  check("a lower reading is questioned", result.status === 400 && result.body.code === "hours_lower" && result.body.previous === 1000, show(result));
  check("and accepted once confirmed, then set right again", (await hours({ hours: 900, confirmLower: true })).status === 201 && (await hours({ hours: 1000.5 })).status === 201);
  check("junk and strangers are refused", (await hours({ hours: -1 })).status === 400 && (await hours({ hours: 5, extra: 1 })).status === 400 && (await hours({ hours: 5 }, stranger.token)).status === 404 && (await hours({ hours: 5 }, null)).status === 401);
  const reminders = `/api/v1/vehicles/${truck}/reminders`;
  check("a reminder needs some interval; hours alone is enough", (await call("POST", reminders, { token: free.token, body: { label: "Nothing", isActive: true } })).status === 400 && (await call("POST", reminders, { token: free.token, body: { label: "Grease fittings", intervalHours: 250, lastDoneHours: 800, isActive: true, tracksHours: true } })).status === 201);
  const find = async (label) => (await call("GET", reminders, { token: free.token })).body.reminders.find((r) => r.label === label);
  let grease = await find("Grease fittings");
  check("due at 1,050 hours: 49.5 to go, fine", grease?.dueHours === 1050 && grease.hoursRemaining === 49.5 && grease.status === "ok" && grease.trigger === "hours" && grease.detail === "in 49.5 hr", JSON.stringify(grease));
  await hours({ hours: 1030 });
  grease = await find("Grease fittings");
  check("at 1,030 hours it is due soon", grease.status === "due_soon" && grease.hoursRemaining === 20, JSON.stringify(grease));
  await hours({ hours: 1060 });
  grease = await find("Grease fittings");
  check("at 1,060 hours it is overdue, and says by how much", grease.status === "overdue" && grease.detail === "overdue by 10 hr", JSON.stringify(grease));
  check("the garage card shows it as what's next", (await call("GET", "/api/v1/vehicles", { token: free.token })).body.vehicles.find((v) => v.id === truck)?.nextDue?.label === "Grease fittings");
  result = await call("PATCH", `${reminders}/${grease.id}`, { token: free.token, body: { label: "Grease fittings", intervalMonths: 12, isActive: true } });
  grease = await find("Grease fittings");
  check("an edit from an older build leaves its hours alone", result.status === 200 && grease.intervalHours === 250 && grease.lastDoneHours === 800, JSON.stringify(grease));
  result = await call("POST", `${reminders}/${grease.id}/complete`, { token: free.token, body: {} });
  grease = await find("Grease fittings");
  check("marking it done stamps the meter: 250 hours to go again", result.status === 200 && grease.lastDoneHours === 1060 && grease.hoursRemaining === 250 && grease.status === "ok", JSON.stringify(grease));
  result = await call("POST", `${reminders}/${grease.id}/complete`, { token: free.token, body: { restore: result.body.previous } });
  grease = await find("Grease fittings");
  check("Undo puts the hours back", grease.lastDoneHours === 800 && grease.status === "overdue", `${show(result)} ${JSON.stringify(grease)}`);
  result = await call("POST", `/api/v1/vehicles/${truck}/service`, { token: free.token, body: { serviceType: "oil_change", performedAt: new Date().toISOString(), odometer: 50000, diy: true, engineHours: 1070 } });
  check("hours noted on a service entry are a reading too", (result.status === 201 || result.status === 200) && (await call("GET", `/api/v1/vehicles/${truck}`, { token: free.token })).body.vehicle.engineHours === 1070, show(result));
  result = await call("PATCH", `${reminders}/${grease.id}`, { token: free.token, body: { label: "Grease fittings", intervalMonths: 12, isActive: true, tracksHours: false } });
  check("a build that knows about hours can take them off", (await find("Grease fittings")).intervalHours === null, show(result));

  // --------------------------------------------------------- costs per mile
  console.log("\n# other costs and cost per mile");
  const owner = await signUp("owner");
  const van = (await add(owner, "Van", { currentMiles: 30000 })).body.vehicle.id;
  // Driven 9,000 miles over the last ten months: the starting reading is moved back in time.
  database.prepare("UPDATE OdometerReading SET miles = 21000, recordedAt = ? WHERE vehicleId = ?").run(Date.now() - 300 * 86_400_000, van);
  await call("POST", `/api/v1/vehicles/${van}/odometer`, { token: owner.token, body: { miles: 30000 } });
  const fill = (n, odometer, cost) => call("POST", `/api/v1/vehicles/${van}/fuel`, { token: owner.token, body: { filledAt: day(n), odometer, gallons: 20, totalCost: cost, partialFill: false, missedFill: false, clientId: `f${n}` } });
  const firstFill = await fill(200, 24000, 700);
  check("the first tank can't measure an mpg, and says so", firstFill.body.mpg === null && firstFill.body.averageMpg === null, show(firstFill));
  const secondFill = await fill(100, 27000, 500);
  check("saving the second answers with its mpg and the average", secondFill.body.mpg === 150 && secondFill.body.averageMpg === 150, show(secondFill));
  await call("POST", `/api/v1/vehicles/${van}/service`, { token: owner.token, body: { serviceType: "brake_pads", performedAt: day(150), odometer: 25500, diy: false, partsCost: 250, laborCost: 200 } });
  const costs = `/api/v1/vehicles/${van}/expenses`;
  result = await call("POST", costs, { token: owner.token, body: { category: "registration", amount: 126, incurredAt: day(120), label: "Tags" } });
  check("a one-time cost is added", result.status === 201, show(result));
  const tags = result.body.id;
  // Monthly, first paid 75 days ago: three payments by today (days 75, ~45, ~15).
  result = await call("POST", costs, { token: owner.token, body: { category: "insurance", amount: 400, incurredAt: day(75), repeatsMonthly: true } });
  check("a monthly cost is added", result.status === 201, show(result));
  const insurance = result.body.id;
  check("bad costs are 400", (await call("POST", costs, { token: owner.token, body: { category: "insurance", amount: 0, incurredAt: day(1) } })).status === 400 && (await call("POST", costs, { token: owner.token, body: { category: "bribe", amount: 5, incurredAt: day(1) } })).status === 400 && (await call("POST", costs, { token: owner.token, body: { category: "toll", amount: 5, incurredAt: day(1), endedAt: day(0) } })).status === 400);
  result = await call("GET", costs, { token: owner.token });
  check("the list is newest first and hides who added each", result.body.expenses.length === 2 && result.body.expenses[0].id === insurance && !("createdByUserId" in result.body.expenses[0]), show(result));
  let insight = (await call("GET", "/api/v1/insights", { token: owner.token })).body.insights.find((v) => v.id === van);
  // $1,200 fuel + $450 service + $0 DEF + $126 + 3 x $400 other = $2,976 over 9,000 miles.
  // Per mile: the one measured tank ($500 over 3,000 miles, 16.7 cents) plus the other $1,776 over 9,000 (19.7 cents).
  check("total cost and cost per mile match the hand-worked figures", insight?.cost?.allTime.fuel === 1200 && insight.cost.allTime.service === 450 && insight.cost.allTime.other === 1326 && insight.cost.allTime.total === 2976 && insight.cost.allTime.miles === 9000 && insight.cost.allTime.perMile === 0.364, JSON.stringify(insight?.cost));
  check("the fuel-only figures older builds read are unchanged", insight.totalSpent === 1200 && "costPerMile" in insight && "allTime" in insight);
  result = await call("PATCH", `${costs}/${insurance}`, { token: owner.token, body: { category: "insurance", amount: 400, incurredAt: day(75), repeatsMonthly: true, endedAt: day(40) } });
  insight = (await call("GET", "/api/v1/insights", { token: owner.token })).body.insights.find((v) => v.id === van);
  check("ending the monthly cost after two payments lowers the total", result.status === 200 && insight.cost.allTime.other === 926, JSON.stringify(insight.cost.allTime));
  const empty = (await call("GET", "/api/v1/insights", { token: free.token })).body.insights.find((v) => v.id === car);
  check("a vehicle with one reading has costs but no cost per mile", empty.cost.allTime.perMile === null && empty.cost.allTime.miles === null, JSON.stringify(empty.cost));
  check("costs show in the history", (await call("GET", `/api/v1/vehicles/${van}/timeline?kinds=expense`, { token: owner.token })).body.items.some((item) => item.kind === "expense" && item.title === "Tags" && item.subtitle === "$126.00"));

  // ------------------------------------------------------------- authorship
  console.log("\n# who may change a record");
  makePro(owner);
  const member = await signUp("member");
  await call("POST", "/api/v1/households", { token: owner.token, body: { name: "Extras House", shareVehicleIds: [van] } });
  const invite = await call("POST", "/api/v1/households/invites", { token: owner.token, body: { role: "member" } });
  await call("POST", "/api/v1/invites/accept", { token: member.token, body: { token: new URL(invite.body.url).searchParams.get("token"), shareVehicleIds: [] } });
  const ownersFill = (await call("GET", `/api/v1/vehicles/${van}/timeline?kinds=fuel`, { token: owner.token })).body.items[0].entryId;
  const edit = (token, id, cost = 501) => call("PATCH", `/api/v1/vehicles/${van}/fuel/${id}`, { token, body: { filledAt: day(100), odometer: 27000, gallons: 20, totalCost: cost, partialFill: false, missedFill: false } });
  result = await edit(member.token, ownersFill);
  check("a member can't change the owner's fill-up", result.status === 403 && result.body.code === "not_yours", show(result));
  check("nor delete it", (await call("DELETE", `/api/v1/vehicles/${van}/fuel/${ownersFill}`, { token: member.token })).status === 403);
  result = await call("POST", `/api/v1/vehicles/${van}/fuel`, { token: member.token, body: { filledAt: day(50), odometer: 28500, gallons: 15, totalCost: 60, partialFill: false, missedFill: false, clientId: "m1" } });
  const membersFill = result.body.id;
  result = await call("PATCH", `/api/v1/vehicles/${van}/fuel/${membersFill}`, { token: member.token, body: { filledAt: day(50), odometer: 28500, gallons: 15, totalCost: 61, partialFill: false, missedFill: false } });
  check("but can change their own", result.status === 200, show(result));
  check("the owner can change anyone's", (await edit(owner.token, ownersFill)).status === 200 && (await call("PATCH", `/api/v1/vehicles/${van}/fuel/${membersFill}`, { token: owner.token, body: { filledAt: day(50), odometer: 28500, gallons: 15, totalCost: 62, partialFill: false, missedFill: false } })).status === 200);
  // An entry from before authorship existed has no author.
  database.prepare("UPDATE FuelEntry SET createdByUserId = NULL WHERE id = ?").run(membersFill);
  check("an older entry with no author is the owner's to change, not the member's", (await call("DELETE", `/api/v1/vehicles/${van}/fuel/${membersFill}`, { token: member.token })).status === 403 && (await call("DELETE", `/api/v1/vehicles/${van}/fuel/${membersFill}`, { token: owner.token })).status === 200);
  const service = (body, token) => call("POST", `/api/v1/vehicles/${van}/service`, { token, body: { serviceType: "wiper_blades", performedAt: day(10), odometer: 29500, diy: true, ...body } });
  const membersService = (await service({ clientId: "s1" }, member.token)).body.id;
  const ownersService = (await call("GET", `/api/v1/vehicles/${van}/timeline?kinds=service`, { token: owner.token })).body.items.find((item) => item.title === "Brake pads").entryId;
  const serviceBody = { serviceType: "brake_pads", performedAt: day(150), odometer: 25500, diy: false, partsCost: 251, laborCost: 200 };
  check("service entries follow the same rule", (await call("PATCH", `/api/v1/vehicles/${van}/service/${ownersService}`, { token: member.token, body: serviceBody })).status === 403 && (await call("DELETE", `/api/v1/vehicles/${van}/service/${ownersService}`, { token: member.token })).status === 403 && (await call("DELETE", `/api/v1/vehicles/${van}/service/${membersService}`, { token: member.token })).status === 200 && (await call("PATCH", `/api/v1/vehicles/${van}/service/${ownersService}`, { token: owner.token, body: serviceBody })).status === 200);
  check("and so do other costs", (await call("DELETE", `${costs}/${tags}`, { token: member.token })).status === 404 && (await call("POST", costs, { token: member.token, body: { category: "toll", amount: 4.5, incurredAt: day(3) } })).status === 201 && (await call("DELETE", `${costs}/${tags}`, { token: owner.token })).status === 200);
  // Reminders: a member changes only the ones they added; marking done stays open.
  const reminderBody = { label: "Grease fittings", intervalMonths: 6 };
  const remindersPath = `/api/v1/vehicles/${van}/reminders`;
  const ownersReminder = (await call("POST", remindersPath, { token: owner.token, body: reminderBody })).body.id;
  const membersReminder = (await call("POST", remindersPath, { token: member.token, body: { label: "Wash", intervalMonths: 1 } })).body.id;
  result = await call("PATCH", `${remindersPath}/${ownersReminder}`, { token: member.token, body: reminderBody });
  check("a member can't change the owner's reminder", result.status === 403 && result.body.code === "not_yours", show(result));
  check("nor delete it", (await call("DELETE", `${remindersPath}/${ownersReminder}`, { token: member.token })).status === 403);
  check("but can mark it done", (await call("POST", `${remindersPath}/${ownersReminder}/complete`, { token: member.token, body: {} })).status === 200);
  check("a member can change and delete their own reminder", (await call("PATCH", `${remindersPath}/${membersReminder}`, { token: member.token, body: { label: "Wash and wax", intervalMonths: 2 } })).status === 200 && (await call("DELETE", `${remindersPath}/${membersReminder}`, { token: member.token })).status === 200);
  check("the owner can change any reminder", (await call("PATCH", `${remindersPath}/${ownersReminder}`, { token: owner.token, body: reminderBody })).status === 200 && (await call("DELETE", `${remindersPath}/${ownersReminder}`, { token: owner.token })).status === 200);
  // VIN: saved tidy, kept with the owner, and left alone by requests that don't mention it.
  const vanPath = `/api/v1/vehicles/${van}`;
  const vanBody = { year: 2020, make: "Ford", model: "Transit" };
  result = await call("PATCH", vanPath, { token: owner.token, body: { ...vanBody, vin: "1ftbr1c8-0lka 12345" } });
  check("the owner can save a VIN, tidied to capitals with no spaces", result.status === 200 && (await call("GET", vanPath, { token: owner.token })).body.vehicle.vin === "1FTBR1C80LKA12345", show(result));
  check("a member sees the vehicle without its VIN", (await call("GET", vanPath, { token: member.token })).body.vehicle.vin === null);
  check("an edit that doesn't mention the VIN leaves it alone", (await call("PATCH", vanPath, { token: owner.token, body: vanBody })).status === 200 && (await call("GET", vanPath, { token: owner.token })).body.vehicle.vin === "1FTBR1C80LKA12345");
  check("a VIN that is too long or has symbols is refused", (await call("PATCH", vanPath, { token: owner.token, body: { ...vanBody, vin: "1FTBR1C80LKA123456" } })).status === 400 && (await call("PATCH", vanPath, { token: owner.token, body: { ...vanBody, vin: "ABC$123" } })).status === 400);
  check("an empty VIN clears it", (await call("PATCH", vanPath, { token: owner.token, body: { ...vanBody, vin: "" } })).status === 200 && (await call("GET", vanPath, { token: owner.token })).body.vehicle.vin === null);
  result = await call("POST", "/api/v1/vehicles", { token: member.token, body: { year: 2015, make: "Honda", model: "Fit", vin: "jhmge8h5xfc000001" } });
  check("a VIN can be given when adding a vehicle", result.status === 201 && (await call("GET", `/api/v1/vehicles/${result.body.vehicle.id}`, { token: member.token })).body.vehicle.vin === "JHMGE8H5XFC000001", show(result));
  result = await call("GET", `/api/v1/vehicles/${van}/service`, { token: member.token });
  check("the whole service history is listed, newest first, for the maintenance record", result.status === 200 && result.body.entries.length === 1 && result.body.entries[0].label === "Brake pads" && result.body.entries[0].partsCost === 251, show(result));
  check("a stranger can't list it", (await call("GET", `/api/v1/vehicles/${van}/service`, { token: stranger.token })).status === 404);
  check("a stranger can't read or add costs", (await call("GET", costs, { token: stranger.token })).status === 404 && (await call("POST", costs, { token: stranger.token, body: { category: "toll", amount: 1, incurredAt: day(1) } })).status === 404);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  check("script aborted", false, error.stack ?? String(error));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
});
