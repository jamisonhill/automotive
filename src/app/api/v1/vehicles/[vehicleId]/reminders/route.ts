import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody, reminderBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { initialLastDone } from "@/lib/reminder-advance";
import { loadVehicleReminderStatus } from "@/lib/reminder-status";
import { reminderJson } from "@/lib/reminders";

type RouteContext = { params: Promise<{ vehicleId: string }> };

/**
 * GET /api/v1/vehicles/:vehicleId/reminders → EVERY reminder on the vehicle,
 * paused ones included, for the reminders management screen. Any role.
 *
 * Status comes from loadVehicleReminderStatus() — the same loader the garage
 * card, the vehicle-detail route, the web pages and the email sweep use — so
 * no two screens can disagree about one reminder. Each item is shaped by
 * reminderJson() (src/lib/reminders.ts lists every field).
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

  const { reminders } = await loadVehicleReminderStatus(vehicleId);

  return Response.json({ reminders: reminders.map(reminderJson) });
}

/**
 * POST /api/v1/vehicles/:vehicleId/reminders → create a reminder. Member+.
 * Mirrors the web createReminder action. A reminder needs at least one
 * interval (miles or months) or it has no schedule — that's a 400.
 *
 * If the reminder has a serviceType and a matching service entry already
 * exists, last-done is seeded from the latest one (see initialLastDone).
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

  // Start counting from the latest matching service entry already on file,
  // unless the caller sent something more recent. Without this, a reminder
  // created after the work was logged would start as "last done unknown".
  const lastDone = await initialLastDone(vehicleId, input.serviceType, {
    miles: input.lastDoneMiles ?? null,
    at: input.lastDoneAt ?? null,
  });

  const reminder = await prisma.reminder.create({
    data: {
      vehicleId,
      createdByUserId: auth.userId,
      label: input.label,
      serviceType: input.serviceType ?? null,
      intervalMiles: input.intervalMiles ?? null,
      intervalMonths: input.intervalMonths ?? null,
      intervalHours: input.intervalHours ?? null,
      lastDoneHours: input.lastDoneHours ?? null,
      lastDoneMiles: lastDone.miles,
      lastDoneAt: lastDone.at,
      isActive: input.isActive,
      notes: input.notes ?? null,
    },
    select: { id: true },
  });

  return Response.json({ ok: true, id: reminder.id }, { status: 201 });
}
