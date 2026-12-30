import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody, reminderBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";

/*
 * /api/v1/vehicles/:vehicleId/reminders/:reminderId — edit or delete one
 * reminder. Mirrors the web updateReminder / deleteReminder actions in
 * src/app/actions/reminders.ts. Member+ for both.
 *
 * 404s: no access to the vehicle → plain "Not found"; unknown reminder id (or
 * one from another vehicle) → `{ ok: false, message }`.
 */

type RouteContext = { params: Promise<{ vehicleId: string; reminderId: string }> };

const REMINDER_NOT_FOUND = "Reminder not found.";

/**
 * PATCH → replace the reminder's editable fields with the body (same body as
 * POST; an omitted/null optional field clears that value, and an omitted
 * `isActive` means true — send it explicitly to keep a reminder paused).
 * Notification settings and state are not part of the body and stay as-is.
 */
export async function PATCH(req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, reminderId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const input = await parseJsonBody(req, reminderBodySchema);
  if (input instanceof Response) return input;

  // Confirm the reminder belongs to THIS vehicle before letting the edit
  // through (the cross-vehicle guard).
  const original = await prisma.reminder.findFirst({
    where: { id: reminderId, vehicleId },
    select: { id: true },
  });
  if (!original) return apiError(REMINDER_NOT_FOUND, 404);

  await prisma.reminder.update({
    where: { id: reminderId },
    data: {
      label: input.label,
      serviceType: input.serviceType ?? null,
      intervalMiles: input.intervalMiles ?? null,
      intervalMonths: input.intervalMonths ?? null,
      // Untouched unless the request says it knows about hours (see the schema).
      ...(input.tracksHours !== undefined
        ? { intervalHours: input.intervalHours ?? null, lastDoneHours: input.lastDoneHours ?? null }
        : {}),
      lastDoneMiles: input.lastDoneMiles ?? null,
      lastDoneAt: input.lastDoneAt ?? null,
      isActive: input.isActive,
      notes: input.notes ?? null,
    },
  });

  return Response.json({ ok: true });
}

/** DELETE → remove the reminder. Service history is untouched. */
export async function DELETE(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, reminderId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const original = await prisma.reminder.findFirst({
    where: { id: reminderId, vehicleId },
    select: { id: true },
  });
  if (!original) return apiError(REMINDER_NOT_FOUND, 404);

  await prisma.reminder.delete({ where: { id: reminderId } });

  return Response.json({ ok: true });
}
