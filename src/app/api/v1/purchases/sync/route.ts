import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { APPLE_ROOT_CA_G3_PEM } from "@/lib/app-store/apple-root";
import { StoreVerificationError, verifySignedTransaction, type StoreTransaction } from "@/lib/app-store/jws";
import { APP_BUNDLE_ID } from "@/lib/app-store/products";
import { recordTransactions } from "@/lib/app-store/purchases";
import { prisma } from "@/lib/db";
import { getEffectivePlan } from "@/lib/entitlements";
import { rateLimit } from "@/lib/rate-limit";

/**
 * POST /api/v1/purchases/sync   { transactions: string[] }
 *
 * The iPhone app sends the signed receipts Apple gave it (after a purchase, on
 * Restore Purchases, and each time it opens). The server checks each one really
 * came from Apple, records it, and answers with the plan the person now has.
 *
 * Sending an empty list is fine and changes nothing: "I have no purchases on
 * this phone" isn't proof there are none (they may have bought on another
 * device), so a plan only ends when its paid period runs out or Apple says it
 * was refunded.
 */
const schema = z.object({
  // A person has a handful of these at most; the cap just bounds the work.
  transactions: z.array(z.string().min(20).max(20_000)).max(25),
});

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Verifying signatures costs CPU; don't let one account hammer it.
  const limit = rateLimit(`purchases:sync:${auth.userId}`, 60, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many requests. Try again shortly." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }

  // Receipts from Xcode's local test store can't be verified against Apple.
  // They are accepted only on a development server that opts in — never in
  // production, where it would let anyone give themselves Pro.
  const allowXcodeEnvironment =
    process.env.NODE_ENV !== "production" && process.env.APP_STORE_ALLOW_XCODE === "1";

  const verified: StoreTransaction[] = [];
  let rejected = 0;
  for (const jws of parsed.data.transactions) {
    try {
      verified.push(
        await verifySignedTransaction(jws, {
          trustedRootPem: APPLE_ROOT_CA_G3_PEM,
          bundleId: APP_BUNDLE_ID,
          allowXcodeEnvironment,
        }),
      );
    } catch (err) {
      if (!(err instanceof StoreVerificationError)) throw err;
      rejected += 1;
      // Worth seeing in the log: either a bug in the app or someone probing.
      console.warn(`[purchases/sync] rejected a transaction for user ${auth.userId}: ${err.message}`);
    }
  }

  // Nothing usable in a non-empty request: tell the app plainly.
  if (parsed.data.transactions.length > 0 && verified.length === 0) {
    return Response.json(
      { ok: false, code: "verification_failed", message: "We couldn't verify that purchase with Apple." },
      { status: 400 },
    );
  }

  const result = await recordTransactions(auth.userId, verified);

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { planSource: true, planExpiresAt: true },
  });
  return Response.json({
    ok: true,
    plan: await getEffectivePlan(auth.userId),
    planSource: user?.planSource ?? "none",
    planExpiresAt: user?.planExpiresAt ?? null,
    rejected,
    // The purchase is already tied to a different Domelight account.
    conflict: result.conflicts > 0,
  });
}
