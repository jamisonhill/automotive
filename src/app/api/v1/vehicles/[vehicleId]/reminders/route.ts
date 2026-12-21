import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody, reminderBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import {
  computeReminderStatus,
  REMINDER_STATUS_RANK,
  reminderDetail,
  urgencySortKey,
} from "@/lib/reminders";

type RouteContext = { params: Promise<{ vehicleId: string }> };

/**
 * GET /api/v1/vehicles/:vehicleId/reminders → EVERY reminder on the vehicle,
 * paused ones included, for the reminders management screen. Any role.
 *
 * `status` and `detail` come from the same engine + helper the garage card
 * and vehicle-detail routes use (computeReminderStatus + reminderDetail), so
 * the three screens can't disagree about one reminder.
 *
 * Order: active reminders first, most urgent on top (overdue → due soon → ok
 * → no data, and within a status the one with the least runway left); paused
 * reminders last.
 */
export async function GET(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const [reminders, latestReading] = await Promise.all([
    prisma.reminder.findMany({ where: { vehicleId } }),
    // Current mileage = the most recent odometer reading (null if none yet,
    // in which case mileage-only reminders report "no_data").
    prisma.odometerReading.findFirst({
      where: { vehicleId },
      orderBy: { recordedAt: "desc" },
      select: { miles: true },
    }),
  ]);
  const currentMiles = latestReading?.miles ?? null;
  const now = new Date();

  const computed = reminders.map((reminder) => computeReminderStatus(reminder, [], currentMiles, now));
  computed.sort((a, b) => {
    // Paused reminders sink to the bottom regardless of status.
    if (a.reminder.isActive !== b.reminder.isActive) return a.reminder.isActive ? -1 : 1;
    const byStatus = REMINDER_STATUS_RANK[b.status] - REMINDER_STATUS_RANK[a.status];
    if (byStatus !== 0) return byStatus;
    const byUrgency = urgencySortKey(a) - urgencySortKey(b);
    // Infinity - Infinity is NaN (two "no_data" rows); fall back to the label
    // so the order is stable between requests.
    if (Number.isFinite(byUrgency) && byUrgency !== 0) return byUrgency;
    return a.reminder.label.localeCompare(b.reminder.label);
  });

  return Response.json({
    reminders: computed.map(({ reminder, status, milesRemaining, daysRemaining }) => ({
      id: reminder.id,
      label: reminder.label,
      serviceType: reminder.serviceType,
      intervalMiles: reminder.intervalMiles,
      intervalMonths: reminder.intervalMonths,
      lastDoneMiles: reminder.lastDoneMiles,
      lastDoneAt: reminder.lastDoneAt?.toISOString() ?? null,
      isActive: reminder.isActive,
      notes: reminder.notes,
      status,
      detail: reminderDetail(milesRemaining, daysRemaining),
    })),
  });
}

/**
 * POST /api/v1/vehicles/:vehicleId/reminders → create a reminder. Member+.
 * Mirrors the web createReminder action. A reminder needs at least one
 * interval (miles or months) or it has no schedule — that's a 400.
 */
export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const input = await parseJsonBody(req, reminderBodySchema);
  if (input instanceof Response) return input;

  const reminder = await prisma.reminder.create({
    data: {
      vehicleId,
      label: input.label,
      serviceType: input.serviceType ?? null,
      intervalMiles: input.intervalMiles ?? null,
      intervalMonths: input.intervalMonths ?? null,
      lastDoneMiles: input.lastDoneMiles ?? null,
      lastDoneAt: input.lastDoneAt ?? null,
      isActive: input.isActive,
      notes: input.notes ?? null,
    },
    select: { id: true },
  });

  return Response.json({ ok: true, id: reminder.id }, { status: 201 });
}
