/*
 * Unit tests for the pure parts of App Store Server Notifications:
 *   - src/lib/app-store/notification-types.ts  (which type does what)
 *   - src/lib/app-store/jws.ts                 (reading a notification's payload)
 *
 * The certificate-chain and signature checks need a forged Apple-like chain
 * made with openssl; those live in scripts/check-purchases.mjs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseNotificationPayload,
  StoreVerificationError,
  verifySignedNotification,
} from "../../src/lib/app-store/jws.ts";
import { notificationAction } from "../../src/lib/app-store/notification-types.ts";

const BUNDLE = "com.obedworks.domelight";

/** A notification payload shaped like Apple's responseBodyV2DecodedPayload. */
const payload = (overrides = {}, dataOverrides = {}) => ({
  notificationType: "DID_RENEW",
  notificationUUID: "0d5f8f0c-6d0b-4a0e-9d57-2f3f6f0f7a11",
  version: "2.0",
  signedDate: 1_800_000_000_000,
  data: {
    bundleId: BUNDLE,
    environment: "Sandbox",
    signedTransactionInfo: "aaa.bbb.ccc",
    signedRenewalInfo: "ddd.eee.fff",
    ...dataOverrides,
  },
  ...overrides,
});

/** Something JWS-shaped with NO real signature, as only the Xcode test path accepts. */
const unsigned = (body) =>
  [{ alg: "ES256" }, body].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".c2ln";

const refusedWith = (message) => (err) => err instanceof StoreVerificationError && err.message === message;

// ---------------------------------------------------------------------------
// Which notification type does what
// ---------------------------------------------------------------------------
test("types that carry a new truth about the purchase are applied", () => {
  for (const type of [
    "SUBSCRIBED", "DID_RENEW", "OFFER_REDEEMED", "DID_CHANGE_RENEWAL_PREF", "RENEWAL_EXTENDED",
    "ONE_TIME_CHARGE", "EXPIRED", "GRACE_PERIOD_EXPIRED", "DID_FAIL_TO_RENEW", "REFUND", "REVOKE",
  ]) {
    assert.deepEqual(notificationAction(type), { action: "apply", known: true }, type);
  }
});

test("REFUND_REVERSED is the only type allowed to clear a refund", () => {
  assert.deepEqual(notificationAction("REFUND_REVERSED"), { action: "refund-reversed", known: true });
});

test("TEST and renewal-setting changes are known and change nothing", () => {
  for (const type of ["TEST", "DID_CHANGE_RENEWAL_STATUS", "PRICE_INCREASE", "REFUND_DECLINED", "CONSUMPTION_REQUEST", "RENEWAL_EXTENSION"]) {
    assert.deepEqual(notificationAction(type), { action: "none", known: true }, type);
  }
});

test("a type Apple adds later changes nothing and is flagged as unknown", () => {
  assert.deepEqual(notificationAction("SOMETHING_NEW_IN_2028"), { action: "none", known: false });
  // Type names are matched exactly.
  assert.deepEqual(notificationAction("did_renew"), { action: "none", known: false });
  assert.deepEqual(notificationAction(""), { action: "none", known: false });
});

test("names that exist on every JavaScript object are not mistaken for types", () => {
  for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(notificationAction(type), { action: "none", known: false }, type);
  }
});

// ---------------------------------------------------------------------------
// Reading a notification's payload
// ---------------------------------------------------------------------------
test("a full notification is read into our shape", () => {
  const result = parseNotificationPayload(payload({ subtype: "BILLING_RECOVERY" }));
  assert.deepEqual(result, {
    notificationType: "DID_RENEW",
    subtype: "BILLING_RECOVERY",
    notificationUUID: "0d5f8f0c-6d0b-4a0e-9d57-2f3f6f0f7a11",
    signedDate: new Date(1_800_000_000_000),
    bundleId: BUNDLE,
    environment: "Sandbox",
    signedTransactionInfo: "aaa.bbb.ccc",
    signedRenewalInfo: "ddd.eee.fff",
  });
});

test("optional parts may be absent: subtype, signedDate, renewal info", () => {
  const result = parseNotificationPayload(payload({ signedDate: undefined }, { signedRenewalInfo: undefined }));
  assert.equal(result.subtype, null);
  assert.equal(result.signedDate, null);
  assert.equal(result.signedRenewalInfo, null);
});

test("a TEST notification (no transaction inside) is read", () => {
  const result = parseNotificationPayload(
    payload({ notificationType: "TEST" }, { signedTransactionInfo: undefined, signedRenewalInfo: undefined }),
  );
  assert.equal(result.notificationType, "TEST");
  assert.equal(result.signedTransactionInfo, null);
  assert.equal(result.bundleId, BUNDLE);
});

test("a notification with no data object has no bundle ID, environment or transaction", () => {
  const result = parseNotificationPayload(payload({ notificationType: "RENEWAL_EXTENSION", subtype: "SUMMARY", data: undefined }));
  assert.equal(result.bundleId, null);
  assert.equal(result.environment, null);
  assert.equal(result.signedTransactionInfo, null);
});

test("refused without a type or an ID", () => {
  assert.throws(() => parseNotificationPayload(payload({ notificationType: undefined })), refusedWith("The notification is missing notificationType."));
  assert.throws(() => parseNotificationPayload(payload({ notificationUUID: "" })), refusedWith("The notification is missing notificationUUID."));
});

test("refused when a field has the wrong type or an absurd size", () => {
  assert.throws(() => parseNotificationPayload(payload({ subtype: 7 })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({ signedDate: "yesterday" })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({ signedDate: -5 })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({ data: "nope" })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({ data: [] })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({}, { bundleId: 42 })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({ notificationUUID: "x".repeat(201) })), StoreVerificationError);
  assert.throws(() => parseNotificationPayload(payload({}, { signedTransactionInfo: "x".repeat(20_001) })), StoreVerificationError);
});

test("refused when the payload isn't an object at all", () => {
  for (const raw of [null, undefined, "text", 5, []]) {
    assert.throws(() => parseNotificationPayload(raw), StoreVerificationError);
  }
});

// ---------------------------------------------------------------------------
// verifySignedNotification, without a certificate chain
// ---------------------------------------------------------------------------
const options = { trustedRootPem: "unused on these paths", bundleId: BUNDLE };

test("garbage is not a notification", async () => {
  await assert.rejects(verifySignedNotification("not-a-notification", options), refusedWith("Not a signed notification."));
  await assert.rejects(verifySignedNotification("", options), refusedWith("Not a signed notification."));
});

test("an unsigned notification is refused, whatever it says", async () => {
  const xcode = unsigned(payload({}, { environment: "Xcode" }));
  await assert.rejects(verifySignedNotification(xcode, options), refusedWith("Expected a chain of three certificates."));
  // Allowing Xcode doesn't help one that claims to be from Sandbox or Production.
  for (const environment of ["Sandbox", "Production", undefined]) {
    const jws = unsigned(payload({}, { environment }));
    await assert.rejects(verifySignedNotification(jws, { ...options, allowXcodeEnvironment: true }), StoreVerificationError);
  }
});

test("development only: an Xcode-environment notification is read when the server opts in", async () => {
  const jws = unsigned(payload({ notificationType: "REFUND" }, { environment: "Xcode" }));
  const result = await verifySignedNotification(jws, { ...options, allowXcodeEnvironment: true });
  assert.equal(result.notificationType, "REFUND");
  assert.equal(result.environment, "Xcode");
});

test("a notification for another app is refused even on the Xcode path", async () => {
  const jws = unsigned(payload({}, { environment: "Xcode", bundleId: "com.example.other" }));
  await assert.rejects(
    verifySignedNotification(jws, { ...options, allowXcodeEnvironment: true }),
    refusedWith("This notification is for a different app."),
  );
});
