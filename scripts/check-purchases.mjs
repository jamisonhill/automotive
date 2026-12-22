#!/usr/bin/env node
// Checks for App Store purchases (src/lib/app-store, /api/v1/purchases/sync).
//
// Part 1 needs nothing running. It builds a pretend Apple: a root certificate,
// an intermediate and a leaf (with openssl), signs receipts with them, and
// confirms the verifier accepts a good receipt and refuses every kind of bad
// one — including a perfectly signed receipt that doesn't lead to the REAL
// Apple root.
//
// Part 2 runs only when BASE_URL is set, against a dev server started with
// APP_STORE_ALLOW_XCODE=1 (apps/ios/Scripts/dev-server.sh does this). It
// creates throwaway accounts and exercises the endpoint and the plan rules.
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
import { environmentMayGrantPro, StoreVerificationError, verifySignedTransaction } from "../src/lib/app-store/jws.ts";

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
  const allowed = (environment, isProductionServer, isReviewAccount) =>
    environmentMayGrantPro({ environment, isProductionServer, isReviewAccount });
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

  async function call(method, path, { token, body } = {}) {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        "cf-connecting-ip": runIp,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  }

  async function newAccount() {
    const email = `purchase-check-${randomUUID()}@example.com`;
    const result = await call("POST", "/api/v1/auth/signup", { body: { email, password: "check-purchases-pass-1" } });
    if (!result.data.accessToken) throw new Error(`Couldn't create a test account: ${result.status} ${JSON.stringify(result.data)}`);
    return result.data.accessToken;
  }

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
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
