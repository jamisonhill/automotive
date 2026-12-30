import { garageVehicleWhere } from "@/lib/garage-view";
import { prisma } from "@/lib/db";
import { loadReminderStatuses } from "@/lib/reminder-status";
import { reminderDetail } from "@/lib/reminders";
import {
  buildRollup,
  legacyOccurrenceKey,
  occurrenceKey,
  splitLegacyKeys,
  type ReminderOccurrence,
} from "@/lib/notifications/reminder-occurrences";
import {
  sendEmailNotification,
  sendPushToUserDevices,
} from "@/lib/notifications/transport";

/**
 * Reminder sweep — the scheduled job that turns due reminders into
 * notifications. Triggered through the internal API route by a timer.
 *
 * How it decides:
 *  - Status comes from loadReminderStatuses() — the same loader the web pages
 *    and the phone API use — so an email can never disagree with the screen.
 *  - WHO: every person who can see the vehicle (owner, household member,
 *    direct share, minus any they hid — garageVehicleWhere), each according to their own
 *    notification settings. Each person has their own log rows, so nobody is
 *    told twice and one person's email never silences another's.
 *  - ONCE: each due reminder is an "occurrence" (reminder + the last-done it
 *    counts from + due-soon/overdue). An occurrence is announced to a person
 *    one time only. See reminder-occurrences.ts.
 *  - ROLL-UP: all NEW occurrences on a vehicle go out as one notification, so
 *    five things coming due together is one email, not five. Occurrences that
 *    were already announced are left out of it.
 *  - STALE ODOMETER: when a mileage reminder can't be judged because the
 *    odometer reading is too old or missing, send an "update your mileage"
 *    prompt instead of staying silent. (A stale reading that is ALREADY past
 *    the due point still alerts: the real odometer can only be higher.)
 *  - "no_data" reminders (last-done unknown) never alert. We do not invent a
 *    due date; the apps ask the user "When was this last done?" instead.
 */

export interface SweepResult {
  usersScanned: number;
  vehiclesScanned: number;
  notificationsSent: number;
  odometerPrompts: number;
}

/** Where (and whether) one person can be reached. */
interface Recipient {
  userId: string;
  /** Address for reminder email, or null when they turned email off. */
  email: string | null;
  /** How many active devices can take a push (0 when push is off). */
  deviceCount: number;
}

export async function runReminderSweep(now: Date = new Date()): Promise<SweepResult> {
  const result: SweepResult = {
    usersScanned: 0,
    vehiclesScanned: 0,
    notificationsSent: 0,
    odometerPrompts: 0,
  };

  // Kept as a simple per-user loop; at this scale that's fine, and each
  // user's work is independent. (A cursor/batch variant is a later
  // optimization.)
  const users = await prisma.user.findMany({
    select: {
      id: true,
      email: true,
      notificationPreference: true,
    },
  });

  for (const user of users) {
    // The user's notification settings. No row yet = the defaults, all on
    // (see lib/notifications/preferences.ts).
    const prefs = user.notificationPreference;
    // remindersEnabled = false → nothing at all for this user, on any channel
    // (that includes the "update your mileage" prompt, which only exists to
    // make reminders work). digestMode "off" means the same thing.
    if (prefs && (!prefs.remindersEnabled || prefs.digestMode === "off")) continue;
    // The two channels are switched independently:
    //   emailEnabled = false → no reminder email
    //   pushEnabled  = false → no push to their devices
    const emailEnabled = prefs?.emailEnabled ?? true;
    const pushEnabled = prefs?.pushEnabled ?? true;

    result.usersScanned += 1;

    // Every vehicle this person can SEE — their own, their household's, and
    // ones shared with them directly. (This used to be `where: { userId }`,
    // owner only, so household members never got a reminder.) `distinct`
    // guards against a vehicle reachable two ways being handled twice.
    const vehicles = await prisma.vehicle.findMany({
      where: await garageVehicleWhere(user.id),
      distinct: ["id"],
      select: { id: true, nickname: true, year: true, make: true, model: true },
    });
    if (vehicles.length === 0) continue;

    // With push switched off we treat the user as having no devices at all.
    const deviceCount = pushEnabled
      ? await prisma.device.count({ where: { userId: user.id, disabledAt: null } })
      : 0;
    const recipient: Recipient = {
      userId: user.id,
      email: emailEnabled ? user.email : null,
      deviceCount,
    };
    // No way to reach them at all → record nothing, so every occurrence is
    // still unannounced when a channel appears later.
    if (!recipient.email && recipient.deviceCount === 0) continue;

    // Active reminders only; one batch of queries for all of this person's
    // vehicles.
    const statuses = await loadReminderStatuses(
      vehicles.map((v) => v.id),
      { now, activeOnly: true },
    );

    for (const vehicle of vehicles) {
      const status = statuses.get(vehicle.id);
      // Respect the per-reminder "notify me" switch.
      const reminders = (status?.reminders ?? []).filter((c) => c.reminder.notifyEnabled);
      if (!status || reminders.length === 0) continue;
      result.vehiclesScanned += 1;

      const due: ReminderOccurrence[] = [];
      let mileageReminderBlocked = false;

      for (const computed of reminders) {
        const { reminder } = computed;
        // Snoozed → skip.
        if (reminder.snoozedUntil && reminder.snoozedUntil > now) continue;

        if (computed.status === "overdue" || computed.status === "due_soon") {
          due.push({
            reminderId: reminder.id,
            label: reminder.label,
            level: computed.status,
            detail: reminderDetail(computed.milesRemaining, computed.daysRemaining, null, computed.hoursRemaining),
            key: occurrenceKey(reminder.id, computed.status, computed.lastDoneMiles, computed.lastDoneAt, computed.lastDoneHours),
            legacyKey: legacyOccurrenceKey(reminder.id, computed.status, computed.dueMiles, computed.dueDate),
          });
        }
        // The mileage side of this reminder could not be judged (odometer too
        // old or missing). It may still be due by date — that is handled
        // above — but the person should be asked for a fresh reading.
        if (computed.mileageBlocked != null) mileageReminderBlocked = true;
      }

      const vehicleName =
        vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`;

      // --- Roll-up of everything NEWLY due on this vehicle ------------------
      if (due.length > 0) {
        const deepLink = `garage://vehicles/${vehicle.id}/reminders`;
        const fresh = await claimNewOccurrences(recipient.userId, vehicle.id, vehicleName, deepLink, due);
        const rollup = buildRollup(vehicleName, fresh);
        if (rollup) {
          await send(recipient, rollup.title, rollup.body, deepLink);
          result.notificationsSent += 1;
        }
      }

      // --- Odometer freshness prompt ---------------------------------------
      // At most once per vehicle per stale window; dedupe on the date of the
      // last reading so we don't nag daily.
      if (mileageReminderBlocked && (prefs?.odometerPromptsEnabled ?? true)) {
        const title = `Update ${vehicleName}'s mileage`;
        const body =
          "We can't tell if service is due without a recent odometer reading. Tap to add one.";
        const deepLink = `garage://vehicles/${vehicle.id}/odometer`;
        const claimed = await claim({
          userId: recipient.userId,
          vehicleId: vehicle.id,
          reminderId: null,
          kind: "odometer_stale",
          dedupeKey: `odometer_stale:${vehicle.id}:${status.odometer.asOf?.toISOString().slice(0, 10) ?? "none"}`,
          title,
          body,
          deepLink,
        });
        if (claimed) {
          await send(recipient, title, body, deepLink);
          result.odometerPrompts += 1;
        }
      }
    }
  }

  return result;
}

/**
 * From the occurrences due right now, return only those this person has NOT
 * been told about yet — and record them as told, in the same step.
 *
 * The NotificationLog unique index on (userId, dedupeKey, channel) is the
 * guarantee: we INSERT one row per occurrence first; if the insert collides,
 * that occurrence was already announced and is left out. Only what we
 * successfully inserted goes into the email. Two sweeps running at once can
 * therefore never both announce the same occurrence.
 *
 * Notifications sent before per-occurrence keys existed were logged as one
 * row per roll-up with the old keys joined by "|". Those are recognized too
 * (legacyKey), so the first sweep after this change does not re-send
 * everything that is currently due.
 *
 * What could go wrong: the rows are written before the email is sent. If the
 * send then fails, the occurrence is still marked as told and is not retried.
 * That is deliberate (it was the same before): a missed reminder email is
 * better than a retry storm every 15 minutes.
 */
async function claimNewOccurrences(
  userId: string,
  vehicleId: string,
  vehicleName: string,
  deepLink: string,
  due: ReminderOccurrence[],
): Promise<ReminderOccurrence[]> {
  // Old-style rows never set reminderId, which is how we pick them out.
  const legacyRows = await prisma.notificationLog.findMany({
    where: {
      userId,
      vehicleId,
      reminderId: null,
      kind: { in: ["reminder_due", "reminder_overdue"] },
    },
    select: { dedupeKey: true },
  });
  const legacyKeys = splitLegacyKeys(legacyRows.map((row) => row.dedupeKey));

  const fresh: ReminderOccurrence[] = [];
  for (const occurrence of due) {
    const overdue = occurrence.level === "overdue";
    const claimed = await claim({
      userId,
      vehicleId,
      reminderId: occurrence.reminderId,
      kind: overdue ? "reminder_overdue" : "reminder_due",
      dedupeKey: occurrence.key,
      title: `${vehicleName}: ${occurrence.label} ${overdue ? "is overdue" : "is due soon"}`,
      body: `• ${occurrence.label} (${occurrence.detail})`,
      deepLink,
    });
    // New row AND not already covered by an old-style notification → announce.
    // (When an old-style row covers it we still keep the new row, so the next
    // sweep recognizes it by its new key alone.)
    if (claimed && !legacyKeys.has(occurrence.legacyKey)) fresh.push(occurrence);
  }
  return fresh;
}

/**
 * Try to record "this person has been told about X". Returns true when the
 * row was inserted (first time), false when it already existed.
 *
 * The row is keyed on the "email" channel as the one canonical record per
 * occurrence; push piggybacks on the same record, so a person with both email
 * and devices gets exactly one email + one push per occurrence.
 */
async function claim(row: {
  userId: string;
  vehicleId: string;
  reminderId: string | null;
  kind: string;
  dedupeKey: string;
  title: string;
  body: string;
  deepLink: string;
}): Promise<boolean> {
  // Look first. The create below would also refuse a repeat (the unique
  // index), but Prisma prints every refused write as an error, and with the
  // sweep running every 15 minutes that filled the server log with "errors"
  // that were really just "already told". The catch stays as the safety net
  // for two sweeps running at the same moment.
  const already = await prisma.notificationLog.findFirst({
    where: { userId: row.userId, dedupeKey: row.dedupeKey, channel: "email" },
    select: { id: true },
  });
  if (already) return false;

  try {
    await prisma.notificationLog.create({ data: { ...row, channel: "email" } });
    return true;
  } catch (err) {
    // P2002 = unique index collision = already recorded → already told.
    if (isUniqueViolation(err)) return false;
    // Anything else (database down, disk full) is a real failure: let it
    // stop the sweep so the timer's log shows it.
    throw err;
  }
}

/** Send one notification on every channel the person has. */
async function send(recipient: Recipient, title: string, body: string, deepLink: string): Promise<void> {
  if (recipient.email) {
    try {
      await sendEmailNotification({ to: recipient.email, title, body });
    } catch (err) {
      // The email provider refused or was unreachable. Log it and carry on:
      // one failed send must not abort the sweep for every other user, and
      // the log rows already written stop us hammering the provider with
      // retries for this occurrence.
      console.error("[reminder-sweep] email send failed:", err);
    }
  }

  // Push to every active device the user has registered (real Expo transport
  // unless PUSH_TRANSPORT=stub). Dead tokens are disabled inside the helper.
  if (recipient.deviceCount > 0) {
    await sendPushToUserDevices({ userId: recipient.userId, title, body, deepLink });
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}
