/* Unit tests for hiding shared vehicles and for the household request bodies. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { keepHiddenMembers } from "../../src/lib/garage-groups.ts";
import { MAX_HIDDEN, parseHiddenVehicles, withHidden } from "../../src/lib/hidden-vehicles.ts";
import {
  acceptInviteSchema, changeRoleSchema, createHouseholdSchema, createInviteSchema, setHiddenSchema, setSharedSchema,
} from "../../src/lib/sharing-schemas.ts";

const ok = (schema, body) => schema.safeParse(body).success;

test("hiding and showing a vehicle", () => {
  const one = withHidden(null, "a", true);
  assert.deepEqual(parseHiddenVehicles(one), ["a"]);
  assert.deepEqual(parseHiddenVehicles(withHidden(one, "a", true)), ["a"], "no repeats");
  assert.equal(withHidden(one, "a", false), null);
  assert.equal(withHidden(null, "a", false), null);
  const full = JSON.stringify(Array.from({ length: MAX_HIDDEN }, (_, i) => `v${i}`));
  const after = parseHiddenVehicles(withHidden(full, "new", true));
  assert.equal(after.length, MAX_HIDDEN);
  assert.equal(after.at(-1), "new");
});

test("a damaged hidden list reads as nothing hidden", () => {
  for (const stored of [null, undefined, "", "nope", "{}", "[1]", '[""]']) assert.deepEqual(parseHiddenVehicles(stored), []);
});

test("saving groups keeps the place of cars that are hidden", () => {
  const before = [{ name: "Mine", vehicleIds: ["a", "hid"] }, { name: "Kids", vehicleIds: ["b", "gone"] }];
  assert.deepEqual(
    keepHiddenMembers([{ name: "mine ", vehicleIds: ["b"] }, { name: "New", vehicleIds: ["a"] }], before, ["hid"]),
    [{ name: "mine ", vehicleIds: ["b", "hid"] }, { name: "New", vehicleIds: ["a"] }],
  );
});

test("build 4's bodies are still accepted, and mean share everything", () => {
  assert.equal(createHouseholdSchema.parse({ name: "Home" }).shareVehicleIds, undefined);
  assert.equal(acceptInviteSchema.parse({ token: "t" }).shareVehicleIds, undefined);
  assert.deepEqual(acceptInviteSchema.parse({ token: "t", shareVehicleIds: [] }).shareVehicleIds, []);
});

test("a misspelled or malformed field is refused, never read as missing", () => {
  assert.equal(ok(acceptInviteSchema, { token: "t", shareVehicleIDs: [] }), false);
  assert.equal(ok(acceptInviteSchema, { token: "t", shareVehicleIds: null }), false);
  assert.equal(ok(acceptInviteSchema, { token: "t", shareVehicleIds: "a" }), false);
  assert.equal(ok(createHouseholdSchema, { name: "Home", vehicleIds: [] }), false);
  assert.equal(ok(setSharedSchema, { shared: "false" }), false);
  assert.equal(ok(setHiddenSchema, {}), false);
});

test("only the two member roles can be handed out", () => {
  for (const role of ["owner", "Viewer", "", undefined, null]) {
    assert.equal(ok(createInviteSchema, { role }), false, String(role));
    assert.equal(ok(changeRoleSchema, { userId: "u", role }), false, String(role));
  }
  assert.equal(ok(createInviteSchema, { role: "viewer" }), true);
  assert.equal(ok(changeRoleSchema, { userId: "u", role: "member" }), true);
});
