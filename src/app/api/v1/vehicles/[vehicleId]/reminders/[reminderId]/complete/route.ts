import { z } from "zod";

import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody, reminderCompleteBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { loadVehicleReminderStatus } from "@/lib/reminder-status";
import { reminderJson } from "@/lib/reminders";

/**
 * POST /api/v1/vehicles/:vehicleId/reminders/:reminderId/complete → "I did
 * this" without logging a service entry. Member+.
 *
 * REQUEST — a JSON body, every field optional (an empty body is fine):
 *   { "doneAt": "2026-12-20T15:00:00Z",   // when; default = now
 *     "miles": 85540 }                    // odometer then; default below
 * or, to UNDO a mark-done, send back the `previous` object from its response:
 *   { "restore": { "lastDoneMiles": 80500, "lastDoneAt": "2026-06-01T00:00:00.000Z" } }
 *   (both keys required; either may be null to put "unknown" back)
 *
 * Rules:
 *   - doneAt may not be in the future (one day of slack for time zones).
 *   - miles, when omitted, defaults to the same odometer ESTIMATE the reminder
 *     math uses (a recent reading as-is; an older one projected forward). The
 *     response says which via `applied.milesSource` — when it is "stale" or
 *     "projected" the phone should offer to correct the number. With no
 *     reading at all the saved miles are left alone ("unchanged").
 *   - `restore` cannot be combined with doneAt/miles.
 *
 * RESPONSE 200:
 *   { "ok": true,
 *     "previous": { "lastDoneMiles": 80500, "lastDoneAt": "2026-06-01T00:00:00.000Z" },
 *     "applied":  { "lastDoneMiles": 85540, "lastDoneAt": "2026-12-20T15:00:00.000Z",
 *                   "milesSource": "provided" },
 *     "reminder": { ...the reminder as GET /reminders returns it, after the change } }
 *   `previous` is what was SAVED on the reminder before this call — exactly
 *   what `restore` writes back. milesSource is one of "provided" | "observed"
 *   | "projected" | "stale" | "unchanged" | "restored".
 *
 * Heads-up for clients: a reminder's effective last-done is the more recent
 * of this saved mark and the latest matching service entry (rule 1 in
 * src/lib/reminders.ts). Marking done with a date OLDER than (or the same day
 * as) the latest logged service saves fine but does not change the status —
 * read `reminder` in the response to see what is in effect.
 *
 * Notification / snooze fields (lastNotified*, snoozedUntil, snoozedAtMiles)
 * are deliberately not touched. Nothing needs clearing: the sweep dedupes on
 * the last-done a reminder counts from, which changes as soon as this writes.
 */

// The shared schema covers doneAt/miles. `restore` is added here, in the
// route, because it only exists for this endpoint.
const restoreSchema = z.object({
  lastDoneMiles: z.number().int().min(0).max(5_000_000).nullable(),
  lastDoneAt: z
    .string({ invalid_type_error: "Dates must be ISO 8601 strings." })
    .trim()
    .min(1, "A date is required.")
    .pipe(z.coerce.date({ errorMap: () => ({ message: "Invalid date." }) }))
    .nullable(),
  // Optional: older builds don't send it, and then the hours are left alone.
  lastDoneHours: z.number().min(0).max(1_000_000).nullable().optional(),
});
const bodySchema = reminderCompleteBodySchema.extend({
  restore: z.preprocess((value) => (value === null ? undefined : value), restoreSchema.optional()),
});

/** How far past "now" a doneAt may be before we call it a mistake. */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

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

  // Every field is optional, so an empty body is fine here.
  const input = await parseJsonBody(req, bodySchema, { allowEmpty: true });
  if (input instanceof Response) return input;

  const now = new Date();
  if (input.restore && (input.doneAt != null || input.miles != null)) {
    return apiError("Send either restore, or doneAt/miles — not both.", 400);
  }
  // A date well in the future is a typo (2027 for 2026); saved as-is it would
  // keep the reminder quiet for an extra year.
  if (input.doneAt && input.doneAt.getTime() > now.getTime() + FUTURE_SLACK_MS) {
    return apiError("doneAt: The date can't be in the future.", 400);
  }

  const reminder = await prisma.reminder.findFirst({
    where: { id: reminderId, vehicleId },
    select: { id: true, lastDoneMiles: true, lastDoneAt: true, intervalHours: true, lastDoneHours: true },
  });
  if (!reminder) return apiError("Reminder not found.", 404);

  // What is saved right now — returned so the phone can offer Undo.
  const previous = {
    lastDoneMiles: reminder.lastDoneMiles,
    lastDoneAt: reminder.lastDoneAt?.toISOString() ?? null,
    // For Undo. Null for a reminder that doesn't count engine hours.
    lastDoneHours: reminder.lastDoneHours,
  };

  // A reminder that counts engine hours is done "at the hours the meter shows
  // now". Undo puts back what was there.
  let nextHours = reminder.lastDoneHours;
  if (input.restore) {
    if (input.restore.lastDoneHours !== undefined) nextHours = input.restore.lastDoneHours;
  } else if (reminder.intervalHours != null) {
    const { engineHours } = await loadVehicleReminderStatus(vehicleId, { now });
    if (engineHours != null) nextHours = engineHours;
  }

  let nextMiles: number | null;
  let nextAt: Date | null;
  let milesSource: "provided" | "observed" | "projected" | "stale" | "unchanged" | "restored";

  if (input.restore) {
    // Undo: write back exactly what the caller was given as `previous`.
    nextMiles = input.restore.lastDoneMiles;
    nextAt = input.restore.lastDoneAt;
    milesSource = "restored";
  } else {
    nextAt = input.doneAt ?? now;
    if (input.miles != null) {
      nextMiles = input.miles;
      milesSource = "provided";
    } else {
      // No mileage sent: use the same odometer estimate the reminder math
      // uses, and say how trustworthy it is.
      const { odometer } = await loadVehicleReminderStatus(vehicleId, { now });
      if (odometer.miles != null) {
        nextMiles = odometer.miles;
        milesSource = odometer.confidence;
      } else {
        // No reading at all: don't guess, leave the saved miles as they were.
        nextMiles = reminder.lastDoneMiles;
        milesSource = "unchanged";
      }
    }
  }

  await prisma.reminder.update({
    where: { id: reminderId },
    data: { lastDoneAt: nextAt, lastDoneMiles: nextMiles, lastDoneHours: nextHours },
  });

  // Re-read through the shared loader so the response shows the status the
  // phone will see everywhere else.
  const after = await loadVehicleReminderStatus(vehicleId, { now });
  const computed = after.reminders.find((c) => c.reminder.id === reminderId);

  return Response.json({
    ok: true,
    previous,
    applied: {
      lastDoneMiles: nextMiles,
      lastDoneAt: nextAt?.toISOString() ?? null,
      milesSource,
    },
    reminder: computed ? reminderJson(computed) : null,
  });
}
