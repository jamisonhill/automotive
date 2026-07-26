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

/** Record one consumed scan. Call only after a successful extraction. */
export async function recordOcrScan(userId: string): Promise<void> {
  await prisma.ocrUsage.create({ data: { userId } });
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
