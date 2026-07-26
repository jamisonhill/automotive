import { resolveVehicleAccess } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { computeReminderStatus } from "@/lib/reminders";
import { buildTimeline } from "@/lib/timeline";

/**
 * GET /api/v1/vehicles/:vehicleId → the vehicle-detail payload: the spec, the
 * current mileage / last MPG, every active reminder with its computed status,
 * and the merged activity timeline for this one vehicle. Any access level
 * (owner/member/viewer) can read; a stranger gets 404 (never 403 — don't leak
 * that the id exists). Auth: Bearer or cookie.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Any role can view. No access → 404, identical to a nonexistent id.
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const vehicle = await prisma.vehicle.findUnique({
    where: { id: vehicleId },
    include: {
      odometerReadings: { orderBy: { recordedAt: "desc" }, take: 1 },
      fuelEntries: { orderBy: { filledAt: "desc" }, take: 1 },
      reminders: { where: { isActive: true } },
    },
  });
  if (!vehicle) return new Response("Not found", { status: 404 });

  const currentMiles = vehicle.odometerReadings[0]?.miles ?? null;
  const lastMpg = vehicle.fuelEntries[0]?.tripMpg ?? null;
  const now = new Date();

  // Every active reminder with its status, worst-first, so the detail screen can
  // list them all (the summary card only shows the single most-pressing one).
  const rank = { overdue: 3, due_soon: 2, ok: 1, no_data: 0 } as const;
  const reminders = vehicle.reminders
    .map((r) => {
      const computed = computeReminderStatus(r, [], currentMiles, now);
      return {
        id: r.id,
        label: r.label,
        status: computed.status,
        detail: detailFor(computed.milesRemaining, computed.daysRemaining),
      };
    })
    .sort((a, b) => rank[b.status] - rank[a.status]);

  const timeline = await buildTimeline([vehicleId], 50);

  return Response.json({
    vehicle: {
      id: vehicle.id,
      nickname: vehicle.nickname,
      year: vehicle.year,
      make: vehicle.make,
      model: vehicle.model,
      trim: vehicle.trim,
      currentMiles,
      lastMpg,
      role: access.role,
    },
    reminders,
    timeline,
  });
}

/** Human-friendly "in 320 mi" / "overdue by 2 wks" — matches the list route. */
function detailFor(milesRemaining: number | null, daysRemaining: number | null): string {
  if (milesRemaining != null && milesRemaining < 0) return `overdue by ${Math.abs(milesRemaining)} mi`;
  if (daysRemaining != null && daysRemaining < 0) return `overdue by ${Math.abs(daysRemaining)} d`;
  if (milesRemaining != null && (daysRemaining == null || milesRemaining < daysRemaining * 30)) {
    return `in ${milesRemaining} mi`;
  }
  if (daysRemaining != null) return `in ${daysRemaining} d`;
  return "due";
}
