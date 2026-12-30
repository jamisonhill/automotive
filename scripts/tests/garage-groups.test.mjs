/* Unit tests for a person's own grouping of the garage list (src/lib/garage-groups.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";

import { garageGroupsBodySchema, MAX_GROUPS, parseStoredGroups, visibleGroups } from "../../src/lib/garage-groups.ts";

const ok = (groups) => garageGroupsBodySchema.safeParse({ groups }).success;
const group = (name, ...vehicleIds) => ({ name, vehicleIds });

test("names must be present, short and different", () => {
  assert.equal(ok([group("Mine", "a"), group("Kids")]), true);
  assert.equal(ok([group("   ")]), false);
  assert.equal(ok([group("x".repeat(41))]), false);
  assert.equal(ok([group("Mine"), group(" MINE ")]), false);
  assert.equal(ok(Array.from({ length: MAX_GROUPS + 1 }, (_, i) => group(`g${i}`))), false);
});

test("only visible cars are kept; a car can be in several groups, once in each", () => {
  assert.deepEqual(visibleGroups([group("Mine", "b", "gone", "b"), group("Kids", "b", "a")], ["a", "b"]), [group("Mine", "b"), group("Kids", "b", "a")]);
});

test("missing or damaged stored groups read as none", () => {
  for (const stored of [null, undefined, "", "not json", "{}", '[{"name":""}]']) assert.deepEqual(parseStoredGroups(stored), []);
  assert.deepEqual(parseStoredGroups(JSON.stringify([group("Mine", "a")])), [group("Mine", "a")]);
});
