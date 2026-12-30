import { sweepOrphanedDocuments } from "@/lib/documents";
import { timingSafeEqual } from "node:crypto";

import { runReminderSweep } from "@/lib/notifications/reminder-sweep";

/**
 * POST /api/internal/notifications/sweep
 *
 * Triggered by the scheduler (Render Cron in Phase 7; a manual/external cron
 * today). Protected by a shared secret in the Authorization header — NOT a user
 * session — so it's on the proxy allowlist. Without CRON_SECRET set, it refuses
 * to run rather than exposing an open trigger.
 */
export async function POST(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return Response.json(
      { ok: false, message: "CRON_SECRET not configured" },
      { status: 503 },
    );
  }

  const provided = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!safeEqual(provided, secret)) {
    return new Response("unauthorized", { status: 401 });
  }

  const result = await runReminderSweep();
  // Housekeeping that rides along: clear document files no record points at.
  // Its failure must never stop reminders, so it is caught here.
  const orphanedDocuments = await sweepOrphanedDocuments().catch((error) => {
    console.error("[sweep] document cleanup failed:", error);
    return 0;
  });
  return Response.json({ ok: true, ...result, orphanedDocuments });
}

/** Constant-time compare that tolerates unequal lengths without leaking them. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
