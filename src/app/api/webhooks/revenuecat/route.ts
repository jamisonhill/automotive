import { timingSafeEqual } from "node:crypto";

import { prisma } from "@/lib/db";
import { syncEntitlementFromEvent, type RcEvent } from "@/lib/revenuecat";

/**
 * POST /api/webhooks/revenuecat
 *
 * Server-to-server webhook from RevenueCat. Authenticated by a shared secret in
 * the Authorization header (constant-time compared), NOT a user session — so
 * it's on the proxy allowlist. Idempotent via WebhookEvent.providerEventId.
 *
 * Always returns 200 after recording the event (except on bad auth) so
 * RevenueCat doesn't hammer us — we own the retry via the unprocessed-event
 * sweep. The full raw-payload audit + REST reconciliation is Phase 6 (Postgres).
 */
export async function POST(req: Request): Promise<Response> {
  const secret = process.env.RC_WEBHOOK_SECRET;
  if (!secret) {
    // Refuse rather than run an unauthenticated webhook.
    return new Response("not configured", { status: 503 });
  }

  // (1) Raw body first — never re-serialize before any signature check.
  const raw = await req.text();

  // (2) Shared-secret auth, constant-time.
  const provided = req.headers.get("authorization") ?? "";
  if (!safeEqual(provided, secret)) {
    return new Response("unauthorized", { status: 401 });
  }

  let event: RcEvent;
  try {
    event = (JSON.parse(raw) as { event: RcEvent }).event;
    if (!event?.id) throw new Error("missing event id");
  } catch {
    return new Response("bad request", { status: 400 });
  }

  // (3) Idempotency — a unique-constraint collision means already seen.
  try {
    await prisma.webhookEvent.create({
      data: {
        providerEventId: event.id,
        type: event.type,
        appUserId: event.app_user_id,
      },
    });
  } catch (err) {
    if (isUnique(err)) return new Response(null, { status: 200 }); // duplicate
    throw err;
  }

  // (4) Refresh authoritative state from the event's snapshot.
  try {
    await syncEntitlementFromEvent(event);
    await prisma.webhookEvent.update({
      where: { providerEventId: event.id },
      data: { processedAt: new Date() },
    });
  } catch (err) {
    // Leave processedAt null; a sweep retries. Still 200 so RC backs off.
    console.error("[revenuecat webhook] processing failed:", err);
    await prisma.webhookEvent.update({
      where: { providerEventId: event.id },
      data: { processingError: String(err).slice(0, 500) },
    });
  }

  return new Response(null, { status: 200 });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isUnique(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "P2002";
}
