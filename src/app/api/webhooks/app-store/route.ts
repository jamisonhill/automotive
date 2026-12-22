import { z } from "zod";

import { APPLE_ROOT_CA_G3_PEM } from "@/lib/app-store/apple-root";
import {
  StoreVerificationError,
  verifySignedNotification,
  verifySignedTransaction,
  type StoreNotification,
  type StoreTransaction,
} from "@/lib/app-store/jws";
import { notificationAction } from "@/lib/app-store/notification-types";
import { applyNotification } from "@/lib/app-store/notifications";
import { APP_BUNDLE_ID } from "@/lib/app-store/products";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";

/**
 * POST /api/webhooks/app-store   { signedPayload: "<JWS>" }
 *
 * App Store Server Notifications, version 2. Apple's servers call this URL
 * (set in App Store Connect) whenever something happens to a purchase: it
 * renewed, expired, was refunded… Until this existed the server only found
 * out when the person next opened the app, so a web-only subscriber could
 * drop to Free after a renewal, and a refund kept Pro until the next launch.
 *
 * There is no password or shared secret, and none is needed: anyone on the
 * internet can POST here, but the body is only believed if its signature
 * chains to Apple's root certificate (the same check as for receipts, see
 * lib/app-store/jws.ts). The notification is an envelope; the transaction
 * inside it is signed separately and is checked again.
 *
 * What Apple reads from our answer is only the status code:
 *   200  "got it" — Apple stops sending this notification. Used whenever we
 *        understood it, INCLUDING when we chose to do nothing (a test, a type
 *        we don't act on, a purchase no account has).
 *   4xx  not a notification we can believe (bad signature, another app…).
 *   5xx  our fault (database trouble): Apple retries later, which is what we want.
 * (Apple retries on 4xx too — up to five times over a few days — then gives up.)
 *
 * The body is deliberately tiny and says nothing about WHY something was
 * refused; the reason goes to the server log only.
 *
 * What each notification type does is tabled in lib/app-store/notification-types.ts.
 */

// A real notification is roughly 5-10 KB (two certificate chains plus the
// payloads). The caps only stop someone posting megabytes for us to parse.
const MAX_BODY_BYTES = 64 * 1024;
const schema = z.object({ signedPayload: z.string().min(20).max(60_000) });

const LOG = "[webhooks/app-store]";

/** Every refusal looks the same from outside. */
function refused(status = 400): Response {
  return Response.json({ ok: false }, { status });
}

export async function POST(req: Request): Promise<Response> {
  // Checking signatures costs CPU and this URL is open to the world, so limit
  // each address BEFORE doing any work. Apple sends this app a handful of
  // notifications a day, from many addresses (17.0.0.0/8); 60 in ten minutes
  // from one address is far more than it will ever need. If Apple did hit the
  // limit, it would simply retry later.
  const { ipKey } = getRequestContext(req);
  const limit = rateLimit(`webhooks:app-store:ip:${ipKey}`, 60, 10 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  // Could go wrong: an enormous or non-JSON body. Refuse cheaply.
  // (Content-Length is what the sender claims, so the text is measured too.)
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return refused(413);
  let body: unknown;
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return refused(413);
    body = JSON.parse(text);
  } catch {
    return refused();
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return refused();

  // Notifications that can't be verified against Apple (environment "Xcode")
  // are accepted only on a development server that opts in — never in
  // production, where it would let anyone grant or remove Pro. Same switch as
  // the purchases/sync route.
  const isProductionServer = process.env.NODE_ENV === "production";
  const allowXcodeEnvironment = !isProductionServer && process.env.APP_STORE_ALLOW_XCODE === "1";
  const verifyOptions = {
    trustedRootPem: APPLE_ROOT_CA_G3_PEM,
    bundleId: APP_BUNDLE_ID,
    allowXcodeEnvironment,
  };

  // 1. The envelope: signed by Apple, and for this app?
  let notification: StoreNotification;
  try {
    notification = await verifySignedNotification(parsed.data.signedPayload, verifyOptions);
  } catch (err) {
    if (!(err instanceof StoreVerificationError)) throw err;
    // Worth seeing in the log: someone probing, or (unlikely) Apple changing format.
    console.warn(`${LOG} rejected a notification: ${err.message}`);
    return refused();
  }
  const label = `${notification.notificationType}${notification.subtype ? `/${notification.subtype}` : ""} ${notification.notificationUUID}`;

  // 2. Is it a type we act on? (TEST, renewal-setting changes, and anything
  //    Apple invents later: answer 200 and change nothing.)
  const { action, known } = notificationAction(notification.notificationType);
  if (action === "none") {
    if (known) console.log(`${LOG} ${label}: nothing to do for this type`);
    else console.warn(`${LOG} ${label}: UNKNOWN notification type, ignored — decide what it should do`);
    return Response.json({ ok: true, result: "ignored" });
  }

  // 3. The transaction inside: it must be there, be signed by Apple in its
  //    own right, be for this app, and come from the same environment the
  //    envelope claims.
  if (notification.bundleId === null || notification.signedTransactionInfo === null) {
    console.warn(`${LOG} ${label}: rejected, no bundle ID or no transaction inside`);
    return refused();
  }
  let transaction: StoreTransaction;
  try {
    transaction = await verifySignedTransaction(notification.signedTransactionInfo, verifyOptions);
  } catch (err) {
    if (!(err instanceof StoreVerificationError)) throw err;
    console.warn(`${LOG} ${label}: rejected the transaction inside: ${err.message}`);
    return refused();
  }
  if (transaction.environment !== notification.environment) {
    console.warn(`${LOG} ${label}: rejected, the envelope and the transaction disagree about the environment`);
    return refused();
  }

  // 4. Record it and recompute the plan.
  try {
    const { outcome, detail } = await applyNotification({
      notification,
      transaction,
      action,
      isProductionServer,
    });
    console.log(`${LOG} ${label}: ${outcome} (${detail}) purchase ${transaction.originalTransactionId}`);
    return Response.json({ ok: true, result: outcome });
  } catch (err) {
    // Could go wrong: the database is unavailable. 500 makes Apple try again later.
    console.error(`${LOG} ${label}: failed while recording`, err);
    return refused(500);
  }
}
