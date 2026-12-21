import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody, reminderCompleteBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";

/**
 * POST /api/v1/vehicles/:vehicleId/reminders/:reminderId/complete → "I did
 * this" without logging a service entry. Member+.
 *
 * Sets the reminder's lastDoneAt / lastDoneMiles, which restarts its interval:
 *   - doneAt defaults to now;
 *   - miles defaults to the vehicle's current mileage (its latest odometer
 *     reading). If the vehicle has no reading at all and none was sent,
 *     lastDoneMiles is left as it was rather than guessed.
 *
 * Unlike advanceMatchingReminders (src/lib/reminder-advance.ts), which only
 * ever moves a reminder FORWARD, this writes exactly what was sent — it is an
 * explicit user action, so it can also be used to correct a wrong date.
 *
 * Notification / snooze fields (lastNotified*, snoozedUntil, snoozedAtMiles)
 * are deliberately NOT touched, because advanceMatchingReminders doesn't
 * touch them either when a matching service is logged. Nothing needs
 * clearing today: the notification sweep dedupes on the reminder's due
 * target, which changes as soon as lastDone* changes. If the helper ever
 * starts clearing them, do the same here.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string; reminderId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, reminderId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  // Both fields are optional, so an empty body is fine here.
  const input = await parseJsonBody(req, reminderCompleteBodySchema, { allowEmpty: true });
  if (input instanceof Response) return input;

  const reminder = await prisma.reminder.findFirst({
    where: { id: reminderId, vehicleId },
    select: { id: true },
  });
  if (!reminder) return apiError("Reminder not found.", 404);

  // Mileage to stamp: what the client sent, else the latest known reading.
  let doneMiles: number | null = input.miles ?? null;
  if (doneMiles == null) {
    const latestReading = await prisma.odometerReading.findFirst({
      where: { vehicleId },
      orderBy: { recordedAt: "desc" },
      select: { miles: true },
    });
    doneMiles = latestReading?.miles ?? null;
  }

  await prisma.reminder.update({
    where: { id: reminderId },
    data: {
      lastDoneAt: input.doneAt ?? new Date(),
      // Spread-in conditionally: with no mileage known, leave the column alone.
      ...(doneMiles != null ? { lastDoneMiles: doneMiles } : {}),
    },
  });

  return Response.json({ ok: true });
}
