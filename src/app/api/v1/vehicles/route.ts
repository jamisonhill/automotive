import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { computeReminderStatus } from "@/lib/reminders";

/**
 * GET /api/v1/vehicles → the caller's garage as VehicleSummary[] (owned +
 * household + shared). Each row is pre-computed for the Garage home card:
 * current mileage, last MPG, and the single most-pressing reminder. Auth:
 * Bearer (mobile) or cookie (web).
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const vehicles = await prisma.vehicle.findMany({
    where: accessibleVehicleWhere(auth.userId),
    distinct: ["id"],
    orderBy: { createdAt: "asc" },
    include: {
      odometerReadings: { orderBy: { recordedAt: "desc" }, take: 1 },
      fuelEntries: { orderBy: { filledAt: "desc" }, take: 1 },
      reminders: { where: { isActive: true } },
    },
  });

  const now = new Date();
  const summaries = vehicles.map((v) => {
    const currentMiles = v.odometerReadings[0]?.miles ?? null;
    const lastMpg = v.fuelEntries[0]?.tripMpg ?? null;

    // Most-pressing reminder: worst status, then soonest. Reuse the engine.
    let nextDue: { label: string; status: "ok" | "due_soon" | "overdue"; detail: string } | null = null;
    let worstRank = -1;
    const rank = { overdue: 3, due_soon: 2, ok: 1, no_data: 0 } as const;
    for (const r of v.reminders) {
      const computed = computeReminderStatus(r, [], currentMiles, now);
      if (computed.status === "no_data") continue;
      const thisRank = rank[computed.status];
      if (thisRank > worstRank) {
        worstRank = thisRank;
        nextDue = {
          label: r.label,
          status: computed.status,
          detail: detailFor(computed.milesRemaining, computed.daysRemaining),
        };
      }
    }

    return {
      id: v.id,
      nickname: v.nickname,
      year: v.year,
      make: v.make,
      model: v.model,
      currentMiles,
      lastMpg,
      nextDue,
    };
  });

  return Response.json({ vehicles: summaries });
}

/** Human-friendly "in 320 mi" / "overdue by 2 wks" from the computed remainders. */
function detailFor(milesRemaining: number | null, daysRemaining: number | null): string {
  if (milesRemaining != null && milesRemaining < 0) return `overdue by ${Math.abs(milesRemaining)} mi`;
  if (daysRemaining != null && daysRemaining < 0) return `overdue by ${Math.abs(daysRemaining)} d`;
  if (milesRemaining != null && (daysRemaining == null || milesRemaining < daysRemaining * 30)) {
    return `in ${milesRemaining} mi`;
  }
  if (daysRemaining != null) return `in ${daysRemaining} d`;
  return "due";
}
