/*
 * Unit tests for the shared field rules: the web form schemas
 * (src/lib/validators.ts) and the phone API schemas (src/lib/api-validators.ts)
 * must accept and refuse the same values.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fuelCreateBodySchema, odometerBodySchema, serviceBodySchema } from "../../src/lib/api-validators.ts";
import { isUnambiguousDateString } from "../../src/lib/field-rules.ts";
import { fuelSchema, odometerSchema, serviceSchema } from "../../src/lib/validators.ts";

const NOW = new Date().toISOString();
const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

// A valid fill-up as each side receives it: strings on the web, real types in JSON.
const webFuel = (over = {}) => ({ filledAt: NOW, odometer: "85540", gallons: "12.5", ...over });
const apiFuel = (over = {}) => ({ filledAt: NOW, odometer: 85_540, gallons: 12.5, ...over });
const ok = (schema, value) => schema.safeParse(value).success;
const firstMessage = (schema, value) => schema.safeParse(value).error?.issues[0]?.message;

test("a valid fill-up passes on both sides", () => {
  assert.equal(ok(fuelSchema, webFuel()), true);
  assert.equal(ok(fuelCreateBodySchema, apiFuel()), true);
});

test("gallons: 500 is the most either side accepts (web used to take 5,000)", () => {
  assert.equal(ok(fuelSchema, webFuel({ gallons: "500" })), true);
  assert.equal(ok(fuelSchema, webFuel({ gallons: "5000" })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ gallons: 500 })), true);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ gallons: 5000 })), false);
});

test("odometer: capped at 5,000,000 on both (web used to pass 3,000,000,000 on to a 32-bit column)", () => {
  assert.equal(ok(fuelSchema, webFuel({ odometer: "3000000000" })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ odometer: 3_000_000_000 })), false);
  assert.equal(ok(serviceSchema, { category: "routine", serviceType: "oil_change", performedAt: NOW, odometer: "3000000000" }), false);
  assert.equal(ok(odometerSchema, { miles: "3000000000", recordedAt: NOW }), false);
  assert.equal(ok(odometerBodySchema, { miles: 3_000_000_000 }), false);
});

test("odometer: a blank web field is 'missing', not 0", () => {
  assert.equal(ok(fuelSchema, webFuel({ odometer: "" })), false);
});

test("fuel cost must be positive on both sides; blank / absent means unknown", () => {
  assert.equal(ok(fuelSchema, webFuel({ totalCost: "0" })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ totalCost: 0 })), false);
  assert.equal(ok(fuelSchema, webFuel({ totalCost: "" })), true);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ totalCost: null })), true);
  assert.equal(ok(fuelSchema, webFuel({ totalCost: "10001" })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ totalCost: 10_001 })), false);
  assert.equal(ok(fuelSchema, webFuel({ pricePerGallon: "101" })), false);
});

test("octane: 70-120 on both sides (web used to take 50)", () => {
  for (const [octane, expected] of [[69, false], [70, true], [87, true], [120, true], [121, false]]) {
    assert.equal(ok(fuelSchema, webFuel({ octane: String(octane) })), expected, `web ${octane}`);
    assert.equal(ok(fuelCreateBodySchema, apiFuel({ octane })), expected, `api ${octane}`);
  }
  assert.equal(fuelSchema.parse(webFuel({ octane: "" })).octane, undefined); // blank stays blank
});

test("dates more than a day in the future are refused on both sides", () => {
  assert.equal(ok(fuelSchema, webFuel({ filledAt: inDays(0.5) })), true);
  assert.equal(ok(fuelSchema, webFuel({ filledAt: inDays(2) })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ filledAt: inDays(2) })), false);
  assert.equal(firstMessage(fuelCreateBodySchema, apiFuel({ filledAt: inDays(2) })), "That date is in the future.");
  assert.equal(ok(serviceBodySchema, { serviceType: "oil_change", performedAt: inDays(2), odometer: 1 }), false);
  assert.equal(ok(odometerBodySchema, { miles: 1, recordedAt: inDays(2) }), false);
  assert.equal(ok(odometerSchema, { miles: "1", recordedAt: inDays(2) }), false);
});

test("fuel POST: a null date is refused, not turned into 1970", () => {
  // The old schema used a bare z.coerce.date(): new Date(null) is 1970-01-01.
  assert.equal(new Date(null).getUTCFullYear(), 1970);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ filledAt: null })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ filledAt: true })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ filledAt: 0 })), false);
});

test("a date-time with no time zone is refused; a zone or a bare date is fine", () => {
  assert.equal(isUnambiguousDateString("2026-12-20T23:00"), false);
  assert.equal(isUnambiguousDateString("2026-12-20T23:00:00Z"), true);
  assert.equal(isUnambiguousDateString("2026-12-20T23:00:00-05:00"), true);
  assert.equal(isUnambiguousDateString("2026-12-20"), true);
  // This is the raw value of <input type="datetime-local">: the web schema
  // must not accept it (the browser converts it first).
  assert.equal(ok(fuelSchema, webFuel({ filledAt: "2026-12-20T23:00" })), false);
  assert.equal(ok(fuelCreateBodySchema, apiFuel({ filledAt: "2026-12-20T23:00" })), false);
  assert.equal(
    fuelSchema.parse(webFuel({ filledAt: "2026-12-20T23:00:00-05:00" })).filledAt.toISOString(),
    "2026-12-21T04:00:00.000Z",
  );
});

test("service costs: $0 is allowed, negatives and over $1,000,000 are not — same on both", () => {
  const web = (totalCost) => ({ category: "routine", serviceType: "oil_change", performedAt: NOW, odometer: "100", totalCost });
  const api = (totalCost) => ({ serviceType: "oil_change", performedAt: NOW, odometer: 100, totalCost });
  assert.equal(ok(serviceSchema, web("0")), true);
  assert.equal(ok(serviceBodySchema, api(0)), true);
  assert.equal(ok(serviceSchema, web("-1")), false);
  assert.equal(ok(serviceBodySchema, api(-1)), false);
  assert.equal(ok(serviceSchema, web("1000001")), false);
  assert.equal(ok(serviceBodySchema, api(1_000_001)), false);
});

test("confirmOdometer defaults to false and accepts true", () => {
  assert.equal(fuelCreateBodySchema.parse(apiFuel()).confirmOdometer, false);
  assert.equal(fuelCreateBodySchema.parse(apiFuel({ confirmOdometer: true })).confirmOdometer, true);
  assert.equal(odometerBodySchema.parse({ miles: 5, confirmOdometer: true }).confirmOdometer, true);
});
