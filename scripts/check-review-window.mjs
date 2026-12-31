#!/usr/bin/env node
// Checks the App Review window for test purchases against a real database.
// Makes its own throwaway SQLite file, and needs no server:
//
//   node scripts/check-review-window.mjs
//
// The rules themselves are tested one by one in scripts/tests/sandbox-window.test.mjs;
// this proves what they do to stored purchases and plans.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");
const folder = mkdtempSync(join(tmpdir(), "review-window-"));
process.env.DATABASE_URL = `file:${join(folder, "check.sqlite")}`;
delete process.env.SANDBOX_PURCHASES_UNTIL;
execFileSync("npx", ["prisma", "migrate", "deploy"], { cwd: root, stdio: "ignore", env: process.env });

// Node runs TypeScript directly, but doesn't know the app's "@/" shortcut or
// that ".ts" may be left off.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) specifier = pathToFileURL(join(root, "src", specifier.slice(2))).href;
    try {
      return next(specifier, context);
    } catch (error) {
      if (/^(\.|file:)/.test(specifier) && !specifier.endsWith(".ts")) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});
const { prisma } = await import(join(root, "src/lib/db.ts"));
const { recordTransactions, refreshTestPurchasePlans, activeFleetSize } = await import(join(root, "src/lib/app-store/purchases.ts"));
process.env.NODE_ENV = "production";

const LIFETIME = "com.obedworks.domelight.pro.lifetime";
const person = (email, extra = {}) => prisma.user.create({ data: { email, passwordHash: "x", ...extra } });
const plan = (user) => prisma.user.findUnique({ where: { id: user.id }, select: { plan: true, planSource: true, planExpiresAt: true } });
const receipt = (id, environment, extra = {}) => ({
  transactionId: id, originalTransactionId: id, productId: LIFETIME, bundleId: "b", environment,
  purchaseDate: new Date(), expiresDate: null, revocationDate: null, signedDate: new Date(), ...extra,
});
/** What the app's sync does. */
const sync = (user, ...receipts) => recordTransactions(user.id, receipts, { mayMoveTestPurchases: true });
const DAY = 86_400_000;
const end = new Date(Date.now() + 20 * DAY);
end.setUTCMilliseconds(0);
const open = () => { process.env.SANDBOX_PURCHASES_UNTIL = end.toISOString().replace(".000Z", "Z"); };
const close = () => { delete process.env.SANDBOX_PURCHASES_UNTIL; };

let passed = 0;
async function check(name, body) {
  await body();
  passed += 1;
  console.log(`ok    ${name}`);
}

try {
  const [ann, ben, founder, given] = [
    await person("ann@example.com"), await person("ben@example.com"),
    await person("founder@example.com", { isFounder: true, plan: "pro", planSource: "grandfathered" }),
    await person("given@example.com", { plan: "pro", planSource: "manual" }),
  ];
  const test = receipt("1", "Sandbox");

  await check("closed: a test Lifetime gives nothing", async () => {
    await sync(ann, test);
    assert.equal((await plan(ann)).plan, "free");
  });
  await check("open: it gives Pro, ending with the window", async () => {
    open();
    await sync(ann, test);
    assert.deepEqual(await plan(ann), { plan: "pro", planSource: "store", planExpiresAt: end });
  });
  await check("a test purchase follows the person using it, but only through the app's sync", async () => {
    assert.equal((await recordTransactions(ben.id, [test])).conflicts, 1);
    assert.equal((await sync(ben, test)).conflicts, 0);
    assert.equal((await plan(ann)).plan, "free");
    assert.equal((await plan(ben)).plan, "pro");
  });
  await check("closing early and restarting ends it for people who never sync again", async () => {
    close();
    assert.equal(await refreshTestPurchasePlans(), 1);
    assert.equal((await plan(ben)).plan, "free");
  });
  await check("Fleet follows the same window", async () => {
    open();
    await sync(ben, receipt("9", "Sandbox", { productId: "com.obedworks.domelight.fleet5.annual", expiresDate: new Date(Date.now() + DAY) }));
    assert.equal(await activeFleetSize(ben.id), 5);
    close();
    assert.equal(await activeFleetSize(ben.id), 0);
    open();
  });
  await check("a real purchase lasts, and never moves", async () => {
    const real = receipt("2", "Production");
    await sync(ann, real);
    assert.deepEqual(await plan(ann), { plan: "pro", planSource: "store", planExpiresAt: null });
    assert.equal((await sync(ben, real)).conflicts, 1);
    assert.equal((await plan(ann)).planExpiresAt, null);
  });
  await check("a test receipt with the same number can't overwrite a real purchase", async () => {
    const later = new Date(Date.now() + 1000);
    assert.equal((await sync(ann, receipt("2", "Sandbox", { purchaseDate: later, signedDate: later }))).conflicts, 1);
    assert.equal((await sync(ben, receipt("2", "Sandbox", { purchaseDate: later, signedDate: later }))).conflicts, 1);
    assert.equal((await plan(ann)).planExpiresAt, null);
  });
  await check("a real purchase takes the place of a test one with the same number", async () => {
    const cal = await person("cal@example.com");
    assert.equal((await sync(cal, receipt("1", "Production"))).conflicts, 0);
    assert.equal((await plan(cal)).planExpiresAt, null);
  });
  await check("a test purchase leaves founders and Pro given by hand alone", async () => {
    await sync(founder, receipt("3", "Sandbox"));
    await sync(given, receipt("4", "Sandbox"));
    assert.equal((await plan(founder)).planSource, "grandfathered");
    assert.deepEqual(await plan(given), { plan: "pro", planSource: "manual", planExpiresAt: null });
  });
  console.log(`\n${passed} passed, 0 failed`);
} finally {
  await prisma.$disconnect();
  rmSync(folder, { recursive: true, force: true });
}
