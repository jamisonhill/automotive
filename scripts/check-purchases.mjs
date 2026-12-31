#!/usr/bin/env node
// Checks for App Store purchases (src/lib/app-store, /api/v1/purchases/sync)
// and App Store Server Notifications (/api/webhooks/app-store).
//
// Part 1 needs nothing running. It builds a pretend Apple: a root certificate,
// an intermediate and a leaf (with openssl), signs receipts with them, and
// confirms the verifier accepts a good receipt and refuses every kind of bad
// one — including a perfectly signed receipt that doesn't lead to the REAL
// Apple root.
//
// Part 2 runs only when BASE_URL is set, against a dev server started with
// APP_STORE_ALLOW_XCODE=1 (apps/ios/Scripts/dev-server.sh does this). It
// creates throwaway accounts and exercises the endpoints and the plan rules.
//
// About the notification checks in Part 2: a dev server trusts only the REAL
// Apple root, and nobody but Apple can sign for that. So, exactly like the
// receipts above, the notifications that are meant to be ACCEPTED say
// environment "Xcode" (the unverifiable local-test kind a dev server lets
// through), and the ones meant to be REFUSED are signed with the pretend chain
// and say "Sandbox". That the signature check itself works on notifications —
// tampering, wrong chain, expired certificates — is proven in Part 1, where
// the verifier is told to trust the pretend root.
//
//   node scripts/check-purchases.mjs
//   BASE_URL=http://localhost:3999 node scripts/check-purchases.mjs

import { execFileSync } from "node:child_process";
import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CompactSign } from "jose";

// Node runs TypeScript files directly (it strips the types).
import { APPLE_ROOT_CA_G3_PEM } from "../src/lib/app-store/apple-root.ts";
import {
  environmentMayGrantPro,
  StoreVerificationError,
  verifySignedNotification,
  verifySignedTransaction,
} from "../src/lib/app-store/jws.ts";

const BUNDLE = "com.obedworks.domelight";
const MONTHLY = "com.obedworks.domelight.pro.monthly";
const ANNUAL = "com.obedworks.domelight.pro.annual";
const LIFETIME = "com.obedworks.domelight.pro.lifetime";

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// A pretend Apple certificate chain
// ---------------------------------------------------------------------------
const work = mkdtempSync(join(tmpdir(), "purchase-check-"));
const openssl = (...args) => execFileSync("openssl", args, { cwd: work, stdio: ["ignore", "pipe", "pipe"] });

/** Make an EC key + certificate. `markerOid` adds one of Apple's marker extensions. */
function makeCertificate({ name, issuer, markerOid, isAuthority, days = 30 }) {
  openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
  const extensions = [
    `basicConstraints=critical,CA:${isAuthority ? "TRUE" : "FALSE"}`,
    ...(markerOid ? [`${markerOid}=DER:0500`] : []),
  ];
  writeFileSync(join(work, `${name}.ext`), extensions.join("\n") + "\n");
  if (!issuer) {
    openssl("req", "-x509", "-new", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-days", String(days),
      "-out", `${name}.pem`, "-addext", "basicConstraints=critical,CA:TRUE");
  } else {
    openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-out", `${name}.csr`);
    openssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`,
      "-CAcreateserial", "-days", String(days), "-extfile", `${name}.ext`, "-out", `${name}.pem`);
  }
  const pem = readFileSync(join(work, `${name}.pem`), "utf8");
  return {
    pem,
    der: new X509Certificate(pem).raw.toString("base64"),
    key: createPrivateKey(readFileSync(join(work, `${name}.key`), "utf8")),
  };
}

const LEAF_OID = "1.2.840.113635.100.6.11.1";
const INTERMEDIATE_OID = "1.2.840.113635.100.6.2.1";

const root = makeCertificate({ name: "root", isAuthority: true });
const intermediate = makeCertificate({ name: "intermediate", issuer: "root", markerOid: INTERMEDIATE_OID, isAuthority: true });
const leaf = makeCertificate({ name: "leaf", issuer: "intermediate", markerOid: LEAF_OID });
// Variations used to prove each check matters.
const plainLeaf = makeCertificate({ name: "plainleaf", issuer: "intermediate" });               // no marker
const otherRoot = makeCertificate({ name: "otherroot", isAuthority: true });
const strayLeaf = makeCertificate({ name: "strayleaf", issuer: "otherroot", markerOid: LEAF_OID }); // not signed by our intermediate

const DAY = 24 * 60 * 60 * 1000;

function payload(overrides = {}) {
  const now = Date.now();
  return {
    transactionId: randomUUID(),
    originalTransactionId: randomUUID(),
    bundleId: BUNDLE,
    productId: MONTHLY,
    environment: "Sandbox",
    purchaseDate: now,
    expiresDate: now + 30 * DAY,
    ...overrides,
  };
}

/** Sign a receipt the way Apple does: ES256, certificate chain in the header. */
async function sign(body, { signer = leaf, chain = [leaf, intermediate, root], alg = "ES256" } = {}) {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(body)))
    .setProtectedHeader({ alg, x5c: chain.map((certificate) => certificate.der) })
    .sign(signer.key);
}

/** The reason a receipt is refused, or null if it's accepted. */
async function refusal(jws, options = {}) {
  try {
    await verifySignedTransaction(jws, { trustedRootPem: root.pem, bundleId: BUNDLE, ...options });
    return null;
  } catch (err) {
    if (err instanceof StoreVerificationError) return err.message;
    throw err;
  }
}

console.log("\nVerifier");
{
  const body = payload();
  const good = await sign(body);
  const result = await verifySignedTransaction(good, { trustedRootPem: root.pem, bundleId: BUNDLE });
  check("a properly signed receipt is accepted", result.originalTransactionId === body.originalTransactionId);
  check("dates come back as dates", result.expiresDate instanceof Date && result.expiresDate.getTime() === body.expiresDate);
  check("a one-time purchase has no expiry",
    (await verifySignedTransaction(await sign(payload({ productId: LIFETIME, expiresDate: undefined })),
      { trustedRootPem: root.pem, bundleId: BUNDLE })).expiresDate === null);

  // The important one: correctly signed, but not by Apple.
  check("refused when the chain doesn't lead to the trusted root",
    (await refusal(good, { trustedRootPem: APPLE_ROOT_CA_G3_PEM })) === "The certificate chain doesn't lead to Apple.");

  // Change one character of the payload: the signature no longer matches.
  const [header, body64, signature] = good.split(".");
  const altered = Buffer.from(JSON.stringify({ ...body, productId: LIFETIME })).toString("base64url");
  check("refused when the contents were altered", (await refusal(`${header}.${altered}.${signature}`)) === "The signature doesn't match.");
  check("refused when the signature is cut short", (await refusal(`${header}.${body64}.${signature.slice(0, -6)}`)) !== null);

  check("refused when signed by a key that isn't the leaf's",
    (await refusal(await sign(body, { signer: plainLeaf }))) === "The signature doesn't match.");
  check("refused when the leaf isn't a receipt-signing certificate",
    (await refusal(await sign(body, { signer: plainLeaf, chain: [plainLeaf, intermediate, root] })))
      === "The certificates aren't App Store receipt certificates.");
  check("refused when the leaf wasn't issued by the intermediate",
    (await refusal(await sign(body, { signer: strayLeaf, chain: [strayLeaf, intermediate, root] })))
      === "The certificate chain is broken.");
  check("refused when the root in the receipt is a different one",
    (await refusal(await sign(body, { chain: [leaf, intermediate, otherRoot] })))
      === "The certificate chain doesn't lead to Apple.");
  check("refused with a short chain", (await refusal(await sign(body, { chain: [leaf, root] }))) === "Expected a chain of three certificates.");
  check("refused once the certificates have expired",
    (await refusal(good, { now: new Date(Date.now() + 400 * DAY) })) === "A certificate in the chain is out of date.");
  check("refused for another app's bundle ID",
    (await refusal(await sign(payload({ bundleId: "com.example.other" })))) === "This purchase is for a different app.");
  check("refused when a field is missing",
    (await refusal(await sign(payload({ originalTransactionId: undefined })))) !== null);
  check("refused for plain garbage", (await refusal("not-a-receipt")) === "Not a signed transaction.");
  check("a verified receipt may not claim to be from Xcode",
    (await refusal(await sign(payload({ environment: "Xcode" })))) === "Unexpected environment.");

  // Xcode's local receipts: accepted only when the server opts in.
  const xcode = await sign(payload({ environment: "Xcode" }), { signer: otherRoot, chain: [otherRoot] });
  check("an Xcode test receipt is refused by default", (await refusal(xcode)) !== null);
  check("an Xcode test receipt is accepted when allowed", (await refusal(xcode, { allowXcodeEnvironment: true })) === null);
  // Opting in must not open a door for forged "real" receipts.
  const forgedSandbox = await sign(payload({ environment: "Sandbox" }), { signer: otherRoot, chain: [otherRoot] });
  check("allowing Xcode receipts doesn't let an unverifiable Sandbox one through",
    (await refusal(forgedSandbox, { allowXcodeEnvironment: true })) !== null);
}

// ---------------------------------------------------------------------------
// Which App Store environments may grant Pro
// ---------------------------------------------------------------------------
// Sandbox purchases are free (TestFlight, App Review, sandbox Apple IDs) and
// Apple signs them exactly like real ones. On the production server they must
// only count for the App Review demo account. The rule is a plain function, so
// it can be tested here for "production" without running a production server.
console.log("\nEnvironment rule");
{
  const allowed = (environment, isProductionServer, isReviewAccount, sandboxOpenUntil = null) =>
    environmentMayGrantPro({ environment, isProductionServer, isReviewAccount, sandboxOpenUntil });
  const soon = new Date(Date.now() + 86_400_000);
  check("review window open: a Sandbox receipt grants Pro to an ordinary account", allowed("Sandbox", true, false, soon) === true);
  check("review window open: an Xcode receipt is still refused in production", allowed("Xcode", true, false, soon) === false);
  check("production server: a Production receipt grants Pro", allowed("Production", true, false) === true);
  check("production server: a Sandbox receipt does NOT grant Pro to an ordinary account", allowed("Sandbox", true, false) === false);
  check("production server: a Sandbox receipt grants Pro to an App Review account", allowed("Sandbox", true, true) === true);
  check("production server: an Xcode receipt is never accepted, review account or not",
    allowed("Xcode", true, false) === false && allowed("Xcode", true, true) === false);
  check("development server: Sandbox and Xcode receipts are accepted",
    allowed("Sandbox", false, false) === true && allowed("Xcode", false, false) === true);
  check("development server: a Production receipt is accepted", allowed("Production", false, false) === true);
  check("an environment we have never heard of is refused everywhere",
    allowed("Staging", true, true) === false && allowed("Staging", false, false) === false && allowed("", false, true) === false);

  // The verifier hands the environment and Apple's signing time through.
  const signedAt = Date.now() - 5000;
  const parsed = await verifySignedTransaction(await sign(payload({ environment: "Sandbox", signedDate: signedAt })),
    { trustedRootPem: root.pem, bundleId: BUNDLE });
  check("the verifier reports the receipt's environment and signedDate",
    parsed.environment === "Sandbox" && parsed.signedDate instanceof Date && parsed.signedDate.getTime() === signedAt);
  check("a receipt without signedDate is still read (signedDate is null)",
    (await verifySignedTransaction(await sign(payload()), { trustedRootPem: root.pem, bundleId: BUNDLE })).signedDate === null);
}

// ---------------------------------------------------------------------------
// Server notifications: the same checks, on the envelope
// ---------------------------------------------------------------------------
/**
 * Build what Apple POSTs to our webhook: a signed notification whose
 * `data.signedTransactionInfo` is itself a signed transaction.
 *
 *   type         notificationType ("DID_RENEW", "REFUND"…)
 *   transaction  fields for the transaction inside (see payload()); pass null
 *                for a notification with no transaction (TEST)
 *   subtype, uuid, signedDate, bundleId, environment: the envelope's fields.
 *                `environment` defaults to the transaction's.
 *   signing      { signer, chain } for the envelope; `innerSigning` for the
 *                transaction (defaults to the same).
 * Returns { signedPayload, uuid, body } — `body` is the envelope before signing.
 */
async function buildNotification(type, transaction = {}, {
  subtype, uuid = randomUUID(), signedDate = Date.now(), bundleId = BUNDLE, environment,
  signing = {}, innerSigning = signing, omitData = false,
} = {}) {
  const inner = transaction === null ? null : payload(transaction);
  const body = {
    notificationType: type,
    ...(subtype ? { subtype } : {}),
    notificationUUID: uuid,
    version: "2.0",
    signedDate,
    ...(omitData ? {} : {
      data: {
        bundleId,
        environment: environment ?? inner?.environment ?? "Sandbox",
        ...(inner ? { signedTransactionInfo: await sign(inner, innerSigning) } : {}),
      },
    }),
  };
  return { signedPayload: await sign(body, signing), uuid, body };
}

/** The reason a notification is refused, or null if it's accepted. */
async function notificationRefusal(jws, options = {}) {
  try {
    await verifySignedNotification(jws, { trustedRootPem: root.pem, bundleId: BUNDLE, ...options });
    return null;
  } catch (err) {
    if (err instanceof StoreVerificationError) return err.message;
    throw err;
  }
}

console.log("\nNotification verifier");
{
  const trust = { trustedRootPem: root.pem, bundleId: BUNDLE };
  const original = randomUUID();
  const good = await buildNotification("DID_RENEW", { originalTransactionId: original }, { subtype: "BILLING_RECOVERY" });
  const decoded = await verifySignedNotification(good.signedPayload, trust);
  check("a properly signed notification is accepted",
    decoded.notificationType === "DID_RENEW" && decoded.subtype === "BILLING_RECOVERY" && decoded.notificationUUID === good.uuid);
  check("…with its bundle ID, environment and signing date",
    decoded.bundleId === BUNDLE && decoded.environment === "Sandbox" && decoded.signedDate.getTime() === good.body.signedDate);
  const innerTransaction = await verifySignedTransaction(decoded.signedTransactionInfo, trust);
  check("the transaction inside verifies on its own", innerTransaction.originalTransactionId === original);

  check("refused when the chain doesn't lead to the trusted root (the real Apple root)",
    (await notificationRefusal(good.signedPayload, { trustedRootPem: APPLE_ROOT_CA_G3_PEM })) === "The certificate chain doesn't lead to Apple.");

  // Tampering: swap the type for another without re-signing.
  const [header, , signature] = good.signedPayload.split(".");
  const altered = Buffer.from(JSON.stringify({ ...good.body, notificationType: "REFUND_REVERSED" })).toString("base64url");
  check("refused when the notification was altered",
    (await notificationRefusal(`${header}.${altered}.${signature}`)) === "The signature doesn't match.");
  check("refused when signed by a key that isn't the leaf's",
    (await notificationRefusal((await buildNotification("DID_RENEW", {}, { signing: { signer: plainLeaf }, innerSigning: {} })).signedPayload))
      === "The signature doesn't match.");
  check("refused when the root in the notification is a different one",
    (await notificationRefusal((await buildNotification("DID_RENEW", {}, { signing: { chain: [leaf, intermediate, otherRoot] }, innerSigning: {} })).signedPayload))
      === "The certificate chain doesn't lead to Apple.");
  check("refused when the leaf isn't a receipt-signing certificate",
    (await notificationRefusal((await buildNotification("DID_RENEW", {}, { signing: { signer: plainLeaf, chain: [plainLeaf, intermediate, root] }, innerSigning: {} })).signedPayload))
      === "The certificates aren't App Store receipt certificates.");
  check("refused once the certificates have expired",
    (await notificationRefusal(good.signedPayload, { now: new Date(Date.now() + 400 * DAY) })) === "A certificate in the chain is out of date.");
  check("refused for another app's bundle ID",
    (await notificationRefusal((await buildNotification("DID_RENEW", {}, { bundleId: "com.example.other" })).signedPayload))
      === "This notification is for a different app.");
  check("refused when it has no type",
    (await notificationRefusal((await buildNotification(undefined)).signedPayload)) !== null);
  check("refused for plain garbage", (await notificationRefusal("not-a-notification")) === "Not a signed notification.");
  check("a verified notification may not claim to be from Xcode",
    (await notificationRefusal((await buildNotification("DID_RENEW", {}, { environment: "Xcode" })).signedPayload)) === "Unexpected environment.");

  const test = await verifySignedNotification((await buildNotification("TEST", null)).signedPayload, trust);
  check("a TEST notification (no transaction inside) is accepted", test.notificationType === "TEST" && test.signedTransactionInfo === null);
  const summary = await verifySignedNotification((await buildNotification("RENEWAL_EXTENSION", null, { subtype: "SUMMARY", omitData: true })).signedPayload, trust);
  check("a notification with no data object is read, with no bundle ID to act on", summary.bundleId === null);

  // The unverifiable local-test kind: only when the server opts in, only if it says Xcode.
  const selfSigned = { signer: otherRoot, chain: [otherRoot] };
  const xcode = await buildNotification("DID_RENEW", { environment: "Xcode" }, { signing: selfSigned });
  check("an Xcode test notification is refused by default", (await notificationRefusal(xcode.signedPayload)) !== null);
  check("an Xcode test notification is accepted when allowed",
    (await notificationRefusal(xcode.signedPayload, { allowXcodeEnvironment: true })) === null);
  const forgedSandbox = await buildNotification("DID_RENEW", { environment: "Sandbox" }, { signing: selfSigned });
  check("allowing Xcode notifications doesn't let an unverifiable Sandbox one through",
    (await notificationRefusal(forgedSandbox.signedPayload, { allowXcodeEnvironment: true })) !== null);
}

// ---------------------------------------------------------------------------
// The endpoint and the plan rules (needs a dev server)
// ---------------------------------------------------------------------------
const BASE_URL = process.env.BASE_URL;
if (!BASE_URL) {
  console.log("\nEndpoint checks skipped (set BASE_URL to a dev server started with APP_STORE_ALLOW_XCODE=1).");
} else {
  console.log(`\nEndpoint (${BASE_URL})`);

  // One pretend client address per run, so the per-IP signup limit (10 an
  // hour) is not used up by running this script a few times. Only a server
  // that is not behind Cloudflare believes this header — i.e. local dev.
  const runIp = `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;

  async function call(method, path, { token, body, ip = runIp } = {}) {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        "cf-connecting-ip": ip,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }

  async function newAccountFrom(ip) {
    const email = `purchase-check-${randomUUID()}@example.com`;
    const result = await call("POST", "/api/v1/auth/signup", { ip, body: { email, password: "check-purchases-pass-1" } });
    if (!result.data.accessToken) throw new Error(`Couldn't create a test account: ${result.status} ${JSON.stringify(result.data)}`);
    return result.data.accessToken;
  }

  const newAccount = () => newAccountFrom(runIp);

  // A local-test receipt, as Xcode's StoreKit testing produces (unverifiable).
  const xcodeReceipt = (overrides) => sign(payload({ environment: "Xcode", ...overrides }), { signer: otherRoot, chain: [otherRoot] });
  const sync = (token, transactions) => call("POST", "/api/v1/purchases/sync", { token, body: { transactions } });
  const me = async (token) => (await call("GET", "/api/v1/me", { token })).data;

  const alice = await newAccount();
  check("needs sign-in", (await sync(null, [])).status === 401);
  check("a new account is free", (await me(alice)).plan === "free");

  const empty = await sync(alice, []);
  check("an empty sync is fine and changes nothing", empty.status === 200 && empty.data.plan === "free");
  check("garbage is refused", (await sync(alice, ["this-is-not-a-receipt-at-all"])).status === 400);
  check("a forged Sandbox receipt is refused",
    (await sync(alice, [await sign(payload())])).data.code === "verification_failed");
  check("…and didn't grant anything", (await me(alice)).plan === "free");

  // Buy monthly.
  const subscription = randomUUID();
  const expires = Date.now() + 30 * DAY;
  const bought = await sync(alice, [await xcodeReceipt({ originalTransactionId: subscription, expiresDate: expires })]);
  check("a subscription makes the account Pro", bought.status === 200 && bought.data.plan === "pro");
  const afterBuy = await me(alice);
  check("profile shows the store as the source", afterBuy.planSource === "store");
  check("profile shows when the period ends", new Date(afterBuy.planExpiresAt).getTime() === expires);

  // Sending the same receipt again is harmless.
  const again = await sync(alice, [await xcodeReceipt({ originalTransactionId: subscription, expiresDate: expires })]);
  check("syncing again changes nothing", again.data.plan === "pro" && again.data.conflict === false);

  // Renewal: a newer receipt for the same subscription extends it.
  const renewed = Date.now() + 60 * DAY;
  await sync(alice, [await xcodeReceipt({ originalTransactionId: subscription, purchaseDate: Date.now() + 1000, expiresDate: renewed })]);
  check("a renewal extends the period", new Date((await me(alice)).planExpiresAt).getTime() === renewed);

  // An old receipt arriving late must not shorten it.
  await sync(alice, [await xcodeReceipt({ originalTransactionId: subscription, purchaseDate: Date.now() - 40 * DAY, expiresDate: Date.now() - 10 * DAY })]);
  check("an older receipt arriving late doesn't roll it back", new Date((await me(alice)).planExpiresAt).getTime() === renewed);

  // The same Apple purchase can't unlock a second account.
  const bob = await newAccount();
  const stolen = await sync(bob, [await xcodeReceipt({ originalTransactionId: subscription, expiresDate: renewed })]);
  check("the same purchase on a second account is flagged", stolen.status === 200 && stolen.data.conflict === true);
  check("…and the second account stays free", (await me(bob)).plan === "free");
  check("…and the first account keeps Pro", (await me(alice)).plan === "pro");

  // Refund: Apple revokes it; with nothing else active, back to free.
  await sync(alice, [await xcodeReceipt({ originalTransactionId: subscription, purchaseDate: Date.now() + 2000, expiresDate: renewed, revocationDate: Date.now() })]);
  const refunded = await me(alice);
  check("a refunded purchase ends Pro", refunded.plan === "free" && refunded.planSource === "none");

  // Replay: the phone (or anyone who kept it) still has the copy of the receipt
  // from BEFORE the refund — same transaction, same purchase date, no
  // revocation date. Sending it again must not bring Pro back.
  {
    const erin = await newAccount();
    const purchase = randomUUID();
    const transactionId = randomUUID();
    const boughtAt = Date.now() - 3 * DAY;
    const ends = Date.now() + 27 * DAY;
    const original = { originalTransactionId: purchase, transactionId, purchaseDate: boughtAt, expiresDate: ends, signedDate: boughtAt };
    // What Apple issues on refund: the same transaction, re-signed later, with revocationDate.
    const refundedCopy = { ...original, revocationDate: Date.now() - 1 * DAY, signedDate: Date.now() - 1 * DAY };

    check("(replay) the purchase makes the account Pro", (await sync(erin, [await xcodeReceipt(original)])).data.plan === "pro");
    check("(replay) the refund ends Pro", (await sync(erin, [await xcodeReceipt(refundedCopy)])).data.plan === "free");
    const replayed = await sync(erin, [await xcodeReceipt(original)]);
    check("(replay) the pre-refund copy sent again does NOT restore Pro", replayed.status === 200 && replayed.data.plan === "free", JSON.stringify(replayed.data));
    check("(replay) …and the profile agrees", (await me(erin)).plan === "free");
    // A re-signed copy that still has no revocation date (newer signedDate, same purchase) doesn't either.
    await sync(erin, [await xcodeReceipt({ ...original, signedDate: Date.now() })]);
    check("(replay) a later-signed copy of the refunded transaction doesn't restore Pro either", (await me(erin)).plan === "free");
    // Both copies in ONE request, stale one listed last: the later-signed refund wins.
    await sync(erin, [await xcodeReceipt(refundedCopy), await xcodeReceipt(original)]);
    check("(replay) refund + stale copy in one request, stale listed last: still free", (await me(erin)).plan === "free");

    // The same pair arriving together on a fresh account, in either order.
    for (const [label, order] of [["refund first", [refundedCopy, original]], ["refund last", [original, refundedCopy]]]) {
      const fresh = await newAccount();
      const id = randomUUID();
      const result = await sync(fresh, await Promise.all(order.map((receipt) => xcodeReceipt({ ...receipt, originalTransactionId: id }))));
      check(`(replay) first sync carries both copies, ${label}: the later-signed refund wins`, result.data.plan === "free", JSON.stringify(result.data));
    }

    // Not a replay: the person subscribes again after the refund. Apple reuses
    // the original transaction ID; the new period was bought AFTER the refund.
    const again = await sync(erin, [await xcodeReceipt({ originalTransactionId: purchase, purchaseDate: Date.now(), expiresDate: Date.now() + 30 * DAY, signedDate: Date.now() })]);
    check("(replay) a genuinely new purchase made after the refund does give Pro again", again.data.plan === "pro", JSON.stringify(again.data));
  }

  // An expired subscription gives nothing.
  const carol = await newAccount();
  await sync(carol, [await xcodeReceipt({ purchaseDate: Date.now() - 40 * DAY, expiresDate: Date.now() - 10 * DAY })]);
  check("an expired subscription is not Pro", (await me(carol)).plan === "free");

  // Lifetime never expires, and outlasts a subscription.
  await sync(carol, [
    await xcodeReceipt({ productId: ANNUAL, expiresDate: Date.now() + 365 * DAY }),
    await xcodeReceipt({ productId: LIFETIME, expiresDate: undefined }),
  ]);
  const lifetime = await me(carol);
  check("lifetime is Pro with no end date", lifetime.plan === "pro" && lifetime.planExpiresAt === null);

  // A product we don't sell is ignored.
  const dave = await newAccount();
  const unknown = await sync(dave, [await xcodeReceipt({ productId: "com.obedworks.domelight.something.else" })]);
  check("an unknown product grants nothing", unknown.status === 200 && unknown.data.plan === "free");

  // Pro actually lifts a limit: a third vehicle.
  const vehicle = (token, n) => call("POST", "/api/v1/vehicles", { token, body: { year: 2020, make: "Test", model: `Car ${n}`, currentMileage: 1000 } });
  await vehicle(dave, 1);
  await vehicle(dave, 2);
  check("free: the third vehicle is refused", (await vehicle(dave, 3)).status === 402);
  await sync(dave, [await xcodeReceipt({ expiresDate: Date.now() + 30 * DAY })]);
  const third = await vehicle(dave, 3);
  check("Pro: the third vehicle is allowed", third.status === 200 || third.status === 201, `status ${third.status}`);

  check("too many receipts in one request is refused",
    (await sync(alice, Array.from({ length: 26 }, () => "x".repeat(30)))).status === 400);

  // -------------------------------------------------------------------------
  // App Store Server Notifications: POST /api/webhooks/app-store
  // -------------------------------------------------------------------------
  console.log("\nNotifications endpoint");
  {
    const selfSigned = { signer: otherRoot, chain: [otherRoot] };
    /** An acceptable (Xcode-environment) notification; see the note at the top. */
    const xcodeNotification = (type, transaction, extra = {}) =>
      buildNotification(type, transaction === null ? null : { environment: "Xcode", ...transaction },
        { environment: "Xcode", signing: selfSigned, ...extra });
    /** POST it the way Apple does: no sign-in, just the signed payload. */
    const notify = (signedPayload, ip = runIp) => fetch(`${BASE_URL}/api/webhooks/app-store`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ signedPayload }),
    }).then(async (response) => ({ status: response.status, data: await response.json().catch(() => ({})) }));
    const deliver = async (type, transaction, extra) => notify((await xcodeNotification(type, transaction, extra)).signedPayload);
    const expiry = async (token) => new Date((await me(token)).planExpiresAt).getTime();
    // This part signs up eight more accounts; the signup limit is ten an hour
    // per address, so they come from a second pretend address.
    const signupIp = `10.201.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
    const newAccount = () => newAccountFrom(signupIp);

    // --- Renewal for someone who isn't opening the app -----------------------
    const frank = await newAccount();
    const subscription = randomUUID();
    const firstStart = Date.now() - 29 * DAY;
    const firstEnd = Date.now() + 1 * DAY;
    await sync(frank, [await xcodeReceipt({ originalTransactionId: subscription, purchaseDate: firstStart, expiresDate: firstEnd })]);
    check("(setup) the app synced a subscription once", (await expiry(frank)) === firstEnd);

    const renewalEnd = firstEnd + 30 * DAY;
    const renewal = await xcodeNotification("DID_RENEW", { originalTransactionId: subscription, purchaseDate: firstEnd, expiresDate: renewalEnd });
    const renewed = await notify(renewal.signedPayload);
    check("DID_RENEW is accepted with no sign-in", renewed.status === 200 && renewed.data.ok === true && renewed.data.result === "processed", JSON.stringify(renewed));
    check("…and extends planExpiresAt without the app syncing", (await expiry(frank)) === renewalEnd);

    // --- The same notification again; and an older one arriving late ---------
    const repeated = await notify(renewal.signedPayload);
    check("the same notification again answers 200 as a duplicate", repeated.status === 200 && repeated.data.result === "duplicate", JSON.stringify(repeated));
    check("…and changes nothing", (await expiry(frank)) === renewalEnd && (await me(frank)).plan === "pro");
    const late = await deliver("SUBSCRIBED", { originalTransactionId: subscription, purchaseDate: firstStart, expiresDate: firstEnd }, { subtype: "INITIAL_BUY" });
    check("an older notification arriving after a newer one doesn't move the date back", late.status === 200 && (await expiry(frank)) === renewalEnd);

    // --- Types that change nothing -------------------------------------------
    const status = await deliver("DID_CHANGE_RENEWAL_STATUS",
      { originalTransactionId: subscription, purchaseDate: firstEnd + 1000, expiresDate: Date.now() - DAY }, { subtype: "AUTO_RENEW_DISABLED" });
    check("DID_CHANGE_RENEWAL_STATUS answers 200 and changes no plan", status.status === 200 && status.data.result === "ignored" && (await expiry(frank)) === renewalEnd);
    const testNotification = await deliver("TEST", null);
    check("TEST answers 200", testNotification.status === 200 && testNotification.data.ok === true && testNotification.data.result === "ignored", JSON.stringify(testNotification));
    const future = await deliver("SOMETHING_APPLE_ADDS_LATER", { originalTransactionId: subscription, purchaseDate: firstEnd + 1000, revocationDate: Date.now() });
    check("an unknown future type answers 200 and changes nothing", future.status === 200 && future.data.result === "ignored" && (await me(frank)).plan === "pro");

    // --- A purchase no account has -------------------------------------------
    const orphan = randomUUID();
    const unknown = await deliver("DID_RENEW", { originalTransactionId: orphan, expiresDate: Date.now() + 30 * DAY });
    check("an unknown original transaction answers 200", unknown.status === 200 && unknown.data.result === "unknown_purchase", JSON.stringify(unknown));
    // Nothing was recorded: the purchase is still free for its real owner to sync, with no conflict.
    const gina = await newAccount();
    const claimed = await sync(gina, [await xcodeReceipt({ originalTransactionId: orphan, expiresDate: Date.now() + 30 * DAY })]);
    check("…and recorded nothing (its owner can still sync it, no conflict)", claimed.data.plan === "pro" && claimed.data.conflict === false);

    // --- Refused, and nothing changes ----------------------------------------
    // Each of these tries to REFUND frank's subscription. If any were believed he would drop to Free.
    const refundFrank = { originalTransactionId: subscription, purchaseDate: firstEnd, expiresDate: renewalEnd, revocationDate: Date.now() };
    const stillPro = async () => (await me(frank)).plan === "pro" && (await expiry(frank)) === renewalEnd;

    const untrusted = await buildNotification("REFUND", refundFrank); // pretend-Apple chain, says Sandbox
    const untrustedResult = await notify(untrusted.signedPayload);
    check("signed by a chain that isn't Apple's: refused", untrustedResult.status === 400 && untrustedResult.data.ok === false, JSON.stringify(untrustedResult));
    check("…the refusal says nothing about why", JSON.stringify(untrustedResult.data) === JSON.stringify({ ok: false }));
    check("…and nothing changed", await stillPro());

    const [head, , tail] = untrusted.signedPayload.split(".");
    const alteredBody = Buffer.from(JSON.stringify({ ...untrusted.body, notificationUUID: randomUUID() })).toString("base64url");
    check("a tampered payload is refused and changes nothing",
      (await notify(`${head}.${alteredBody}.${tail}`)).status === 400 && await stillPro());

    const otherApp = await deliver("REFUND", refundFrank, { bundleId: "com.example.other" });
    check("a notification for another bundle ID is refused and changes nothing", otherApp.status === 400 && await stillPro());
    const otherAppInside = await deliver("REFUND", { ...refundFrank, bundleId: "com.example.other" });
    check("…also when only the transaction inside is for another app", otherAppInside.status === 400 && await stillPro());

    // An acceptable envelope wrapped around a transaction that isn't: the inside is checked too.
    const badInside = await buildNotification("REFUND", { ...refundFrank, environment: "Sandbox" }, { environment: "Xcode", signing: selfSigned, innerSigning: {} });
    check("an unverifiable transaction inside an accepted envelope is refused", (await notify(badInside.signedPayload)).status === 400 && await stillPro());
    const mismatched = await buildNotification("REFUND", { ...refundFrank, environment: "Xcode" }, { environment: "Sandbox", signing: selfSigned });
    check("an envelope that isn't from Xcode can't carry an Xcode transaction", (await notify(mismatched.signedPayload)).status === 400 && await stillPro());
    const empty = await deliver("REFUND", null);
    check("a REFUND with no transaction inside is refused", empty.status === 400 && await stillPro());

    check("garbage is refused", (await notify("this-is-not-a-notification-at-all")).status === 400);
    const noBody = await fetch(`${BASE_URL}/api/webhooks/app-store`, { method: "POST", headers: { "cf-connecting-ip": runIp }, body: "{}" });
    check("a body without signedPayload is refused", noBody.status === 400);
    const oversized = await notify("x".repeat(70_000));
    check("an oversized body is refused", oversized.status === 413 || oversized.status === 400);

    // --- Expiry ---------------------------------------------------------------
    // Apple says the period ended: the transaction's expiry date is in the past.
    const expired = await deliver("EXPIRED", { originalTransactionId: subscription, purchaseDate: firstEnd, expiresDate: Date.now() - 60_000 }, { subtype: "VOLUNTARY" });
    const afterExpiry = await me(frank);
    check("EXPIRED with an expiry date in the past returns the plan to free",
      expired.data.result === "processed" && afterExpiry.plan === "free" && afterExpiry.planSource === "none" && afterExpiry.planExpiresAt === null, JSON.stringify(afterExpiry));
    const recovered = await deliver("DID_RENEW", { originalTransactionId: subscription, purchaseDate: firstEnd + 1000, expiresDate: firstEnd + 30 * DAY }, { subtype: "BILLING_RECOVERY" });
    check("a later DID_RENEW makes them Pro again", recovered.status === 200 && (await me(frank)).plan === "pro");

    // Failed charge: Pro lasts exactly as long as the transaction says, grace period or not.
    for (const [type, subtype] of [["DID_FAIL_TO_RENEW", "GRACE_PERIOD"], ["DID_FAIL_TO_RENEW", undefined], ["GRACE_PERIOD_EXPIRED", undefined]]) {
      const account = await newAccount();
      const id = randomUUID();
      const start = Date.now() - 20 * DAY;
      await sync(account, [await xcodeReceipt({ originalTransactionId: id, purchaseDate: start, expiresDate: Date.now() + 10 * DAY })]);
      const stillPaid = await deliver(type, { originalTransactionId: id, purchaseDate: start, expiresDate: Date.now() + 10 * DAY }, { subtype });
      const paidUp = (await me(account)).plan === "pro";
      const lapsed = await deliver(type, { originalTransactionId: id, purchaseDate: start, expiresDate: Date.now() - 60_000 }, { subtype });
      check(`${type}${subtype ? `/${subtype}` : ""}: Pro until the transaction's expiry date, free after it`,
        stillPaid.status === 200 && paidUp && lapsed.status === 200 && (await me(account)).plan === "free");
    }

    // --- Lifetime: refund, replay, reversal -----------------------------------
    const hana = await newAccount();
    const lifetimeId = randomUUID();
    const boughtAt = Date.now() - 3 * DAY;
    const lifetimePurchase = { productId: LIFETIME, originalTransactionId: lifetimeId, transactionId: lifetimeId, purchaseDate: boughtAt, expiresDate: undefined, signedDate: boughtAt };
    await sync(hana, [await xcodeReceipt(lifetimePurchase)]);
    const charge = await xcodeNotification("ONE_TIME_CHARGE", lifetimePurchase, { signedDate: boughtAt });
    const charged = await notify(charge.signedPayload);
    const owned = await me(hana);
    check("ONE_TIME_CHARGE for the lifetime purchase: Pro with no end date",
      charged.data.result === "processed" && owned.plan === "pro" && owned.planExpiresAt === null);

    const refundedAt = Date.now() - 1 * DAY;
    const refund = await xcodeNotification("REFUND", { ...lifetimePurchase, revocationDate: refundedAt, signedDate: refundedAt }, { signedDate: refundedAt });
    const refundResult = await notify(refund.signedPayload);
    const afterRefund = await me(hana);
    check("REFUND on the lifetime purchase removes Pro",
      refundResult.data.result === "processed" && afterRefund.plan === "free" && afterRefund.planSource === "none", JSON.stringify(afterRefund));

    check("replaying the earlier ONE_TIME_CHARGE notification does not bring Pro back",
      (await notify(charge.signedPayload)).data.result === "duplicate" && (await me(hana)).plan === "free");
    // The same content under a NEW notification ID gets past the ledger; the transaction's dates still stop it.
    const recharge = await deliver("ONE_TIME_CHARGE", lifetimePurchase, { signedDate: boughtAt });
    check("…nor does the same purchase re-sent under a new notification ID", recharge.data.result === "processed" && (await me(hana)).plan === "free");
    check("…nor does the app syncing its old copy", (await sync(hana, [await xcodeReceipt(lifetimePurchase)])).data.plan === "free");

    const reversedAt = Date.now();
    const reversal = await xcodeNotification("REFUND_REVERSED", { ...lifetimePurchase, signedDate: reversedAt }, { signedDate: reversedAt });
    const reversalResult = await notify(reversal.signedPayload);
    const restored = await me(hana);
    check("REFUND_REVERSED restores Pro",
      reversalResult.data.result === "processed" && restored.plan === "pro" && restored.planSource === "store" && restored.planExpiresAt === null, JSON.stringify(restored));

    check("Apple retrying the old REFUND (same ID) after the reversal changes nothing",
      (await notify(refund.signedPayload)).data.result === "duplicate" && (await me(hana)).plan === "pro");
    await deliver("REFUND", { ...lifetimePurchase, revocationDate: refundedAt, signedDate: refundedAt }, { signedDate: refundedAt });
    check("…and the reversed refund under a new notification ID doesn't take Pro away again", (await me(hana)).plan === "pro");

    // A second, separate refund after the reversal is real and applies.
    const secondRefundAt = Date.now() + 5000;
    await deliver("REFUND", { ...lifetimePurchase, revocationDate: secondRefundAt, signedDate: secondRefundAt });
    check("a new refund after the reversal does remove Pro", (await me(hana)).plan === "free");
    check("replaying the old REFUND_REVERSED does not undo the new refund",
      (await notify(reversal.signedPayload)).data.result === "duplicate" && (await me(hana)).plan === "free");
    await deliver("REFUND_REVERSED", { ...lifetimePurchase, signedDate: reversedAt }, { signedDate: reversedAt });
    check("…not even under a new notification ID (it was signed before the new refund)", (await me(hana)).plan === "free");

    // The reversal arrives although we never heard about the refund, then the refund turns up late.
    const ivy = await newAccount();
    const ivyPurchase = { ...lifetimePurchase, originalTransactionId: randomUUID(), transactionId: randomUUID() };
    await sync(ivy, [await xcodeReceipt(ivyPurchase)]);
    await deliver("REFUND_REVERSED", { ...ivyPurchase, signedDate: Date.now() });
    await deliver("REFUND", { ...ivyPurchase, revocationDate: refundedAt, signedDate: refundedAt }, { signedDate: refundedAt });
    check("a refund delivered only after its reversal is not recorded", (await me(ivy)).plan === "pro");

    // REVOKE (Family Sharing ended) carries a revocation date like a refund.
    const jo = await newAccount();
    const joId = randomUUID();
    await sync(jo, [await xcodeReceipt({ originalTransactionId: joId, purchaseDate: boughtAt, expiresDate: Date.now() + 20 * DAY })]);
    await deliver("REVOKE", { originalTransactionId: joId, purchaseDate: boughtAt, expiresDate: Date.now() + 20 * DAY, revocationDate: Date.now() });
    check("REVOKE removes Pro", (await me(jo)).plan === "free");

    // --- Rate limit -----------------------------------------------------------
    // 60 per ten minutes per address. Uses its own pretend address so it can't
    // affect the checks above, and garbage so nothing costly runs.
    const floodIp = `10.200.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
    const statuses = [];
    for (let i = 0; i < 61; i += 1) statuses.push((await notify("this-is-not-a-notification-at-all", floodIp)).status);
    check("the 61st request from one address in ten minutes is rate-limited",
      statuses.slice(0, 60).every((code) => code === 400) && statuses[60] === 429, `last: ${statuses[60]}`);
    check("…other addresses are not affected", (await deliver("TEST", null)).status === 200);
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
