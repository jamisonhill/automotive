/* Unit tests for the App Review window (src/lib/app-store/sandbox-window.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";

import { mayMovePurchase, parseSandboxWindow, purchaseEnds } from "../../src/lib/app-store/sandbox-window.ts";

const NOW = new Date("2027-01-05T12:00:00Z");
const END = new Date("2027-01-25T00:00:00Z");

test("the window is closed unless it holds a near, future, exact date", () => {
  for (const setting of [undefined, "", "  ", "true", "1", "2027-01-25", "2027-01-25T00:00:00", "January 25, 2027",
    "2027-13-45T00:00:00Z", "2027-01-05T12:00:00Z", "2026-12-01T00:00:00Z", "2072-01-25T00:00:00Z", "2027-02-20T00:00:00Z", "2027-02-30T00:00:00Z"]) {
    assert.equal(parseSandboxWindow(setting, NOW), null, String(setting));
  }
  assert.deepEqual(parseSandboxWindow(" 2027-01-25T00:00:00Z ", NOW), END);
});

test("what the window grants ends with it, Lifetime included", () => {
  const base = { environment: "Sandbox", isProductionServer: true, isReviewAccount: false, openUntil: END };
  assert.deepEqual(purchaseEnds({ ...base, expiresAt: null }), END);
  assert.deepEqual(purchaseEnds({ ...base, expiresAt: new Date("2028-01-01T00:00:00Z") }), END);
  const sooner = new Date("2027-01-06T00:00:00Z");
  assert.deepEqual(purchaseEnds({ ...base, expiresAt: sooner }), sooner);
});

test("real purchases, review accounts and development servers are not shortened", () => {
  const base = { environment: "Sandbox", isProductionServer: true, isReviewAccount: false, openUntil: END, expiresAt: null };
  assert.equal(purchaseEnds({ ...base, environment: "Production" }), null);
  assert.equal(purchaseEnds({ ...base, isReviewAccount: true }), null);
  assert.equal(purchaseEnds({ ...base, isProductionServer: false }), null);
});

test("only a test purchase moves between accounts, and only while the window is open", () => {
  assert.equal(mayMovePurchase({ recorded: "Sandbox", receipt: "Sandbox", openUntil: END }), true);
  assert.equal(mayMovePurchase({ recorded: "Sandbox", receipt: "Sandbox", openUntil: null }), false);
  assert.equal(mayMovePurchase({ recorded: "Production", receipt: "Production", openUntil: END }), false);
  assert.equal(mayMovePurchase({ recorded: "Production", receipt: "Sandbox", openUntil: END }), false);
  assert.equal(mayMovePurchase({ recorded: "Xcode", receipt: "Xcode", openUntil: END }), false);
});
