import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { getEffectivePlan, FREE_LIMITS, PRO_LIMITS } from "@/lib/entitlements";

/**
 * OCR quota enforcement. Every scan costs real Anthropic API money, so the
 * expensive endpoint is metered per user per calendar month (research/03:
 * ~$0.0035/scan, Pro capped at 200/mo as an abuse guardrail, free at 3/mo as
 * the primary paywall trigger). This is separate from the vehicle cap.
 */

function startOfMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** How many scans this user has used this month, and their cap. */
export async function ocrUsage(userId: string): Promise<{
  used: number;
  limit: number;
  allowed: boolean;
}> {
  const plan = await getEffectivePlan(userId);
  const limit = plan === "pro" ? PRO_LIMITS.ocrScansPerMonth : FREE_LIMITS.ocrScansPerMonth;

  const used = await prisma.ocrUsage.count({
    where: { userId, createdAt: { gte: startOfMonth(new Date()) } },
  });

  return { used, limit, allowed: used < limit };
}

export type OcrReservation =
  | { ok: true; reservationId: string; used: number; limit: number }
  | { ok: false; used: number; limit: number };

/**
 * Reserve one scan BEFORE calling the model, or report that the quota is used
 * up.
 *
 * Why reserve first: the old flow was "count → slow model call → record". The
 * model call takes seconds, so ten requests sent together all counted "0 of 3
 * used", all passed, and all ten were scanned (and paid for). Here the count
 * and the insert of the usage row happen together in one database
 * transaction, so each request sees the rows of the ones before it and only
 * as many as the quota allows get through. If the scan then fails, the caller
 * gives the reservation back with releaseOcrScan().
 *
 * `used` in the result includes this reservation when ok is true.
 *
 * What could go wrong: two transactions collide and the database refuses one
 * (SQLite "busy", or a serialization failure on Postgres). That is retried a
 * few times; if it still fails the error is thrown and the route answers 500
 * — nothing was reserved and nothing was scanned.
 */
export async function reserveOcrScan(userId: string): Promise<OcrReservation> {
  const plan = await getEffectivePlan(userId);
  const limit = plan === "pro" ? PRO_LIMITS.ocrScansPerMonth : FREE_LIMITS.ocrScansPerMonth;
  const monthStart = startOfMonth(new Date());

  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx): Promise<OcrReservation> => {
          const used = await tx.ocrUsage.count({
            where: { userId, createdAt: { gte: monthStart } },
          });
          if (used >= limit) return { ok: false, used, limit };
          const row = await tx.ocrUsage.create({ data: { userId }, select: { id: true } });
          return { ok: true, reservationId: row.id, used: used + 1, limit };
        },
        // Serializable = "behave as if these transactions ran one after the
        // other". It is the only level SQLite has; naming it keeps the
        // guarantee if the database ever becomes Postgres, whose default
        // level would let two transactions both count before either inserts.
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      // Brief, slightly random pause so colliding requests don't retry in step.
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 30));
    }
  }
}

/**
 * Give back a reservation made by reserveOcrScan — the scan failed, so it
 * must not count against the person's quota. Best effort: if the delete
 * itself fails the person is short one scan this month, which is logged but
 * must not turn the failure reply into a crash.
 */
export async function releaseOcrScan(reservationId: string): Promise<void> {
  try {
    await prisma.ocrUsage.deleteMany({ where: { id: reservationId } });
  } catch (error) {
    console.error("[ocr-quota] could not release a scan reservation:", error);
  }
}

/**
 * Arithmetic plausibility check (research/02). A pump reading is internally
 * consistent when total ≈ gallons × pricePerGallon. When it holds, we trust
 * the extraction and (in the mobile hybrid flow) could even have skipped the
 * server call. When it doesn't, flag the fields as low-confidence so the app
 * highlights them for the user to confirm rather than silently saving wrong
 * numbers.
 *
 * Tolerance: pumps round to the cent, so allow a few cents of drift plus a
 * small relative margin.
 */
export function isPlausibleFillup(params: {
  gallons: number | null;
  pricePerGallon: number | null;
  totalCost: number | null;
}): boolean {
  const { gallons, pricePerGallon, totalCost } = params;
  // Not enough data to check → don't claim implausible.
  if (gallons == null || pricePerGallon == null || totalCost == null) return true;

  const expected = gallons * pricePerGallon;
  const drift = Math.abs(expected - totalCost);
  const tolerance = Math.max(0.05, totalCost * 0.02); // 5¢ or 2%, whichever is larger
  return drift <= tolerance;
}
