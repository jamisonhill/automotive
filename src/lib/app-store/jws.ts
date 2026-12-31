import { X509Certificate } from "node:crypto";

import { compactVerify, decodeProtectedHeader } from "jose";

/**
 * Verifies a purchase receipt from Apple's StoreKit 2.
 *
 * When someone buys in the iPhone app, Apple hands the app a "signed
 * transaction": a JWS (three base64 parts joined by dots: header.payload.signature).
 * The app forwards it here. We must not believe it just because the app sent
 * it — anyone can call our API — so we check that Apple really signed it:
 *
 *   1. The header carries a chain of three certificates (`x5c`): a leaf that
 *      signed this receipt, an intermediate that vouches for the leaf, and a
 *      root that vouches for the intermediate.
 *   2. The root must be byte-for-byte Apple's Root CA G3, which we ship with the
 *      app (AppleRootCA-G3.pem). That's the anchor of trust.
 *   3. Each certificate must be signed by the next one up and be in date, and
 *      the leaf and intermediate must carry Apple's marker extensions that say
 *      "this certificate is for App Store receipts".
 *   4. The receipt's signature must verify against the leaf's public key.
 *
 * Only then do we read the payload (which product, when it expires…).
 *
 * Apple signs two kinds of thing this way, and both are checked by the same
 * code (`verifyAppleSignature` below):
 *   - a transaction ("this person bought this"), which the app sends us, and
 *   - a server notification ("something happened to a purchase": a renewal, a
 *     refund…), which Apple's servers POST to /api/webhooks/app-store. A
 *     notification is an envelope: it is signed, and inside it sits a
 *     transaction that is signed again in its own right.
 *
 * This file imports nothing from the app (no database, no "@/…" paths) so the
 * check script can load and test it directly.
 */

/** The fields of a verified transaction that we use. */
export interface StoreTransaction {
  transactionId: string;
  /** Stable across renewals of one subscription; identifies "this purchase". */
  originalTransactionId: string;
  productId: string;
  bundleId: string;
  /** "Production", "Sandbox" (TestFlight and App Review) or "Xcode" (local testing). */
  environment: string;
  purchaseDate: Date;
  /** When a subscription period ends. Null for a one-time purchase. */
  expiresDate: Date | null;
  /** Set when Apple refunded or revoked the purchase. */
  revocationDate: Date | null;
  /**
   * When Apple signed THIS copy of the receipt. Apple re-signs a transaction
   * whenever its state changes (a refund, for example), so of two receipts
   * for the same purchase the one with the later signedDate is the newer
   * truth. Null only if the receipt didn't carry one (Apple's always do).
   */
  signedDate: Date | null;
}

/**
 * May a receipt from this App Store environment give someone Pro on this
 * server?
 *
 * Apple has three environments. "Production" is real money. "Sandbox" is play
 * money: TestFlight builds, App Review, and anyone with a sandbox Apple ID buy
 * there for free — and those receipts are signed by Apple just like real ones,
 * so signature checking alone cannot tell them apart. "Xcode" is the local
 * test store on a developer's Mac.
 *
 * The rule:
 *   - Production receipts: always fine.
 *   - Sandbox receipts: fine on a development server. On the PRODUCTION server
 *     only for accounts flagged `isReviewAccount` (the App Review demo login,
 *     which must be able to "buy" during review), or for everyone while the
 *     review window is open (sandbox-window.ts). Otherwise people would be
 *     getting Pro for free.
 *   - Xcode receipts: never on the production server.
 *   - Anything else (a value Apple adds later): refused until we decide.
 *
 * This is a plain function of its inputs — it reads no environment variables
 * and no database — so the check script can test the production rule without
 * running a production server.
 */
export function environmentMayGrantPro(input: {
  /** The receipt's `environment` field. */
  environment: string;
  /** Is this the live server (NODE_ENV === "production")? */
  isProductionServer: boolean;
  /** User.isReviewAccount for the signed-in account. */
  isReviewAccount: boolean;
  /** When the review window closes; null when it isn't open (sandbox-window.ts). */
  sandboxOpenUntil: Date | null;
}): boolean {
  switch (input.environment) {
    case "Production":
      return true;
    case "Sandbox":
      return !input.isProductionServer || input.isReviewAccount || input.sandboxOpenUntil !== null;
    case "Xcode":
      return !input.isProductionServer;
    default:
      return false;
  }
}

export class StoreVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreVerificationError";
  }
}

export interface VerifyOptions {
  /** Apple Root CA G3 as PEM text. The one certificate we trust outright. */
  trustedRootPem: string;
  /** Our app's bundle ID. A receipt for some other app is refused. */
  bundleId: string;
  /** "Now", for certificate date checks. Tests pass a fixed time. */
  now?: Date;
  /**
   * Development only: accept receipts from Xcode's local test store, which are
   * signed by a throwaway local certificate and cannot chain to Apple. Such a
   * receipt always says environment "Xcode"; nothing else is let through.
   * NEVER enable in production: it would let anyone grant themselves Pro.
   */
  allowXcodeEnvironment?: boolean;
}

// Apple's marker extensions, as they appear in a certificate's raw bytes
// (DER: tag 06 = object identifier, length 0A, then the encoded number).
// 1.2.840.113635.100.6.11.1 — on the leaf: "signs App Store receipts".
const LEAF_MARKER = Buffer.from("060a2a864886f76364060b01", "hex");
// 1.2.840.113635.100.6.2.1 — on the intermediate: "Apple Worldwide Developer Relations".
const INTERMEDIATE_MARKER = Buffer.from("060a2a864886f76364060201", "hex");

/**
 * The shared check: is this JWS really signed by Apple's App Store?
 *
 * Runs steps 1-4 from the top of this file and returns the decoded JSON
 * payload. It knows nothing about what the payload means; the callers below
 * turn it into a transaction or a notification.
 *
 * `what` is only used to word the error for unreadable input ("transaction"
 * or "notification").
 * @throws StoreVerificationError with a reason when anything doesn't check out.
 */
async function verifyAppleSignature(
  jws: string,
  options: { trustedRootPem: string; now?: Date },
  what: string,
): Promise<unknown> {
  const now = options.now ?? new Date();

  // Could go wrong: not a JWS at all (garbage, truncated, wrong encoding).
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(jws);
  } catch {
    throw new StoreVerificationError(`Not a signed ${what}.`);
  }

  if (header.alg !== "ES256") {
    throw new StoreVerificationError("Unexpected signing algorithm.");
  }
  const chain = header.x5c;
  if (!Array.isArray(chain) || chain.length !== 3) {
    throw new StoreVerificationError("Expected a chain of three certificates.");
  }

  let leaf: X509Certificate, intermediate: X509Certificate, root: X509Certificate;
  let trustedRoot: X509Certificate;
  try {
    [leaf, intermediate, root] = chain.map((der) => new X509Certificate(Buffer.from(der, "base64")));
    trustedRoot = new X509Certificate(options.trustedRootPem);
  } catch {
    throw new StoreVerificationError("A certificate in the chain couldn't be read.");
  }

  // 2. The root in the receipt must BE Apple's root, not merely look like it.
  if (root.fingerprint256 !== trustedRoot.fingerprint256) {
    throw new StoreVerificationError("The certificate chain doesn't lead to Apple.");
  }

  // 3. Each certificate is signed by the one above it…
  const leafSigned = leaf.checkIssued(intermediate) && leaf.verify(intermediate.publicKey);
  const intermediateSigned =
    intermediate.checkIssued(trustedRoot) && intermediate.verify(trustedRoot.publicKey);
  if (!leafSigned || !intermediateSigned) {
    throw new StoreVerificationError("The certificate chain is broken.");
  }
  // …is in date…
  for (const certificate of [leaf, intermediate, trustedRoot]) {
    if (now < new Date(certificate.validFrom) || now > new Date(certificate.validTo)) {
      throw new StoreVerificationError("A certificate in the chain is out of date.");
    }
  }
  // …and is the right KIND of Apple certificate. Without this, any certificate
  // Apple ever issued under this root (there are many kinds) could sign receipts.
  if (!leaf.raw.includes(LEAF_MARKER) || !intermediate.raw.includes(INTERMEDIATE_MARKER)) {
    throw new StoreVerificationError("The certificates aren't App Store receipt certificates.");
  }

  // 4. The receipt itself was signed by the leaf.
  let payloadBytes: Uint8Array;
  try {
    const verified = await compactVerify(jws, leaf.publicKey, { algorithms: ["ES256"] });
    payloadBytes = verified.payload;
  } catch {
    throw new StoreVerificationError("The signature doesn't match.");
  }

  // Could go wrong: properly signed, but the contents aren't JSON. Apple never
  // does this; refuse rather than crash.
  try {
    return JSON.parse(Buffer.from(payloadBytes).toString("utf8"));
  } catch {
    throw new StoreVerificationError(`The ${what} couldn't be read.`);
  }
}

/**
 * Verify a signed transaction and return its contents.
 * @throws StoreVerificationError with a reason when anything doesn't check out.
 */
export async function verifySignedTransaction(
  jws: string,
  options: VerifyOptions,
): Promise<StoreTransaction> {
  // Could go wrong: not a JWS at all. Checked before the Xcode shortcut so
  // garbage gets the same answer whether or not Xcode receipts are allowed.
  assertLooksLikeJws(jws, "transaction");

  // Local testing: Xcode's receipts can't be verified against Apple. Accept
  // them only when explicitly allowed, and only if they say they're from Xcode.
  if (options.allowXcodeEnvironment) {
    const unverified = parsePayload(readUnverifiedJson(jws, "transaction"));
    if (unverified.environment === "Xcode") {
      return checkBundle(unverified, options.bundleId);
    }
    // Anything else falls through to full verification.
  }

  const transaction = parsePayload(await verifyAppleSignature(jws, options, "transaction"));
  // A verified receipt must never claim to be from Xcode.
  if (transaction.environment === "Xcode") {
    throw new StoreVerificationError("Unexpected environment.");
  }
  return checkBundle(transaction, options.bundleId);
}

/** The fields of a verified App Store Server Notification (version 2) that we use. */
export interface StoreNotification {
  /** What happened: "DID_RENEW", "REFUND", "TEST"… (see notification-types.ts). */
  notificationType: string;
  /** Extra detail for some types ("GRACE_PERIOD", "VOLUNTARY"…). Null when absent. */
  subtype: string | null;
  /** Apple's unique ID for this notification. A retry carries the same one. */
  notificationUUID: string;
  /** When Apple signed the notification. Null if it didn't say. */
  signedDate: Date | null;
  /**
   * `data.bundleId`: which app this is about. Null for the few notification
   * types that carry no `data` object (none of which we act on).
   */
  bundleId: string | null;
  /** `data.environment`: "Production" or "Sandbox" ("Xcode" only in local tests). */
  environment: string | null;
  /**
   * `data.signedTransactionInfo`: the transaction this is about, as a JWS of
   * its own. It is NOT trusted just because the envelope was: the caller
   * passes it to verifySignedTransaction.
   */
  signedTransactionInfo: string | null;
  /**
   * `data.signedRenewalInfo`: subscription renewal settings, also a JWS.
   * Carried through but not used today (see the grace-period note in
   * notification-types.ts).
   */
  signedRenewalInfo: string | null;
}

/**
 * Verify the `signedPayload` of an App Store Server Notification and return
 * its contents. Exactly the same certificate and signature checks as a
 * transaction.
 *
 * A notification for another app's bundle ID is refused. One with no bundle
 * ID at all comes back with `bundleId: null`; the caller must not act on it.
 * @throws StoreVerificationError with a reason when anything doesn't check out.
 */
export async function verifySignedNotification(
  jws: string,
  options: VerifyOptions,
): Promise<StoreNotification> {
  assertLooksLikeJws(jws, "notification");

  // Local testing only, same rule as for transactions: an unverifiable
  // notification is let through only if it says it is from Xcode's local test
  // store and the server opted in. (Xcode itself never sends notifications;
  // this exists so the check script can exercise the endpoint.)
  if (options.allowXcodeEnvironment) {
    const unverified = parseNotificationPayload(readUnverifiedJson(jws, "notification"));
    if (unverified.environment === "Xcode") {
      return checkNotificationBundle(unverified, options.bundleId);
    }
  }

  const notification = parseNotificationPayload(await verifyAppleSignature(jws, options, "notification"));
  // A verified notification must never claim to be from Xcode.
  if (notification.environment === "Xcode") {
    throw new StoreVerificationError("Unexpected environment.");
  }
  return checkNotificationBundle(notification, options.bundleId);
}

function checkNotificationBundle(notification: StoreNotification, bundleId: string): StoreNotification {
  if (notification.bundleId !== null && notification.bundleId !== bundleId) {
    throw new StoreVerificationError("This notification is for a different app.");
  }
  return notification;
}

/**
 * Turn the decoded JSON of a notification (Apple calls it
 * `responseBodyV2DecodedPayload`) into our typed shape, refusing anything
 * malformed. Does no signature checking: call it only on a payload that
 * verifyAppleSignature returned, or in tests.
 */
export function parseNotificationPayload(raw: unknown): StoreNotification {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StoreVerificationError("The notification is empty.");
  }
  const body = raw as Record<string, unknown>;

  // A required piece of text, with a length cap so nothing absurd is stored or logged.
  const requiredText = (source: Record<string, unknown>, key: string, maxLength = 200): string => {
    const value = source[key];
    if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
      throw new StoreVerificationError(`The notification is missing ${key}.`);
    }
    return value;
  };
  // An optional piece of text: absent is fine, the wrong type is not.
  const optionalText = (source: Record<string, unknown>, key: string, maxLength = 200): string | null => {
    const value = source[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
      throw new StoreVerificationError(`The notification has a bad ${key}.`);
    }
    return value;
  };

  // Apple sends dates as milliseconds since 1970.
  let signedDate: Date | null = null;
  if (body.signedDate !== undefined && body.signedDate !== null) {
    if (typeof body.signedDate !== "number" || !Number.isFinite(body.signedDate) || body.signedDate <= 0) {
      throw new StoreVerificationError("The notification has a bad signedDate.");
    }
    signedDate = new Date(body.signedDate);
  }

  // `data` holds the app and the transaction. A few notification types have
  // no `data` (they carry `summary` or another object in its place).
  let data: Record<string, unknown> = {};
  if (body.data !== undefined && body.data !== null) {
    if (typeof body.data !== "object" || Array.isArray(body.data)) {
      throw new StoreVerificationError("The notification has a bad data.");
    }
    data = body.data as Record<string, unknown>;
  }

  return {
    notificationType: requiredText(body, "notificationType"),
    subtype: optionalText(body, "subtype"),
    notificationUUID: requiredText(body, "notificationUUID"),
    signedDate,
    bundleId: optionalText(data, "bundleId"),
    environment: optionalText(data, "environment"),
    // A signed transaction is a few thousand characters (three certificates).
    signedTransactionInfo: optionalText(data, "signedTransactionInfo", 20_000),
    signedRenewalInfo: optionalText(data, "signedRenewalInfo", 20_000),
  };
}

/** Refuse input that isn't even shaped like a JWS, before doing any real work. */
function assertLooksLikeJws(jws: string, what: string): void {
  try {
    decodeProtectedHeader(jws);
  } catch {
    throw new StoreVerificationError(`Not a signed ${what}.`);
  }
}

/** Read a JWS payload WITHOUT verifying. Only for the Xcode-testing paths above. */
function readUnverifiedJson(jws: string, what: string): unknown {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new StoreVerificationError(`Not a signed ${what}.`);
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new StoreVerificationError(`The ${what} couldn't be read.`);
  }
}

function checkBundle(transaction: StoreTransaction, bundleId: string): StoreTransaction {
  if (transaction.bundleId !== bundleId) {
    throw new StoreVerificationError("This purchase is for a different app.");
  }
  return transaction;
}

/** Turn Apple's JSON into our typed shape, refusing anything malformed. */
function parsePayload(raw: unknown): StoreTransaction {
  if (typeof raw !== "object" || raw === null) {
    throw new StoreVerificationError("The transaction is empty.");
  }
  const data = raw as Record<string, unknown>;

  const text = (key: string): string => {
    const value = data[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 200) {
      throw new StoreVerificationError(`The transaction is missing ${key}.`);
    }
    return value;
  };
  // Apple sends dates as milliseconds since 1970.
  const date = (key: string): Date | null => {
    const value = data[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new StoreVerificationError(`The transaction has a bad ${key}.`);
    }
    return new Date(value);
  };

  const purchaseDate = date("purchaseDate");
  if (!purchaseDate) throw new StoreVerificationError("The transaction is missing purchaseDate.");

  return {
    transactionId: text("transactionId"),
    originalTransactionId: text("originalTransactionId"),
    productId: text("productId"),
    bundleId: text("bundleId"),
    environment: text("environment"),
    purchaseDate,
    expiresDate: date("expiresDate"),
    revocationDate: date("revocationDate"),
    signedDate: date("signedDate"),
  };
}
