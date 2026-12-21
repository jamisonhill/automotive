import { prisma } from "@/lib/db";
import { estimateCurrentMiles } from "@/lib/odometer";
import { computeReminderStatus } from "@/lib/reminders";
import {
  sendEmailNotification,
  sendPushToUserDevices,
} from "@/lib/notifications/transport";

/**
 * Reminder sweep — the scheduled job that turns due reminders into
 * notifications. Runs periodically (Render Cron in Phase 7; triggered via the
 * internal API route today).
 *
 * Design decisions from research/05 A.3:
 *  - Build on the existing pure engine (computeReminderStatus) — do not
 *    reimplement due logic.
 *  - Roll up all due items for a vehicle into ONE notification, so a user with
 *    five things due doesn't get five pings (Simply Auto's documented bug).
 *  - De-dup via the DB: insert a NotificationLog row keyed by the occurrence;
 *    a unique-constraint collision means "already sent."
 *  - Never fire mileage alerts on a stale odometer; surface an odometer prompt
 *    instead.
 */

export interface SweepResult {
  usersScanned: number;
  vehiclesScanned: number;
  notificationsSent: number;
  odometerPrompts: number;
}

/**
 * The occurrence identity. When a reminder crosses into due_soon we notify
 * once; when it later becomes overdue that's a NEW occurrence (status changes),
 * so we notify again. After service advances the reminder, the due target
 * moves and the key changes, so the next cycle notifies afresh.
 */
function dedupeKeyFor(reminderId: string, status: string, dueKey: string): string {
  return `reminder:${reminderId}:${status}:${dueKey}`;
}

export async function runReminderSweep(now: Date = new Date()): Promise<SweepResult> {
  const result: SweepResult = {
    usersScanned: 0,
    vehiclesScanned: 0,
    notificationsSent: 0,
    odometerPrompts: 0,
  };

  // Users who have at least one active vehicle with active reminders. Kept as a
  // simple per-user loop; at this scale that's fine, and each user's work is
  // independent. (A cursor/batch variant is a later optimization.)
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

    const vehicles = await prisma.vehicle.findMany({
      where: { userId: user.id, isActive: true },
      select: {
        id: true,
        nickname: true,
        year: true,
        make: true,
        model: true,
        reminders: {
          where: { isActive: true, notifyEnabled: true },
        },
        odometerReadings: {
          select: { miles: true, recordedAt: true },
          orderBy: { recordedAt: "desc" },
          take: 200,
        },
      },
    });

    for (const vehicle of vehicles) {
      if (vehicle.reminders.length === 0) continue;
      result.vehiclesScanned += 1;

      const estimate = estimateCurrentMiles(
        vehicle.odometerReadings.map((r) => ({
          miles: r.miles,
          recordedAt: r.recordedAt,
        })),
        now,
      );

      // Only trust miles for alerting when the odometer is fresh enough.
      const milesForAlerts =
        estimate.confidence === "stale" ? null : estimate.miles;

      const due: {
        reminderId: string;
        label: string;
        status: string;
        dueKey: string;
      }[] = [];
      let hadMileageReminderBlockedByStaleOdo = false;

      for (const reminder of vehicle.reminders) {
        // Snoozed → skip.
        if (reminder.snoozedUntil && reminder.snoozedUntil > now) continue;

        // Matching service entries drive the auto-advance merge inside the
        // engine; pass an empty list here since reminders already carry
        // lastDone* (the engine also handles the merge when given entries — a
        // future refinement can pass them, but lastDone* is authoritative).
        const computed = computeReminderStatus(reminder, [], milesForAlerts, now);

        if (computed.status === "overdue" || computed.status === "due_soon") {
          // Occurrence key: the due target. Miles-based uses dueMiles; else date.
          const dueKey =
            computed.dueMiles != null
              ? `m${computed.dueMiles}`
              : computed.dueDate
                ? `d${computed.dueDate.toISOString().slice(0, 10)}`
                : "unknown";
          due.push({
            reminderId: reminder.id,
            label: reminder.label,
            status: computed.status,
            dueKey,
          });
        } else if (
          computed.status === "no_data" &&
          reminder.intervalMiles != null &&
          milesForAlerts == null
        ) {
          // A mileage reminder went quiet because the odometer is stale.
          hadMileageReminderBlockedByStaleOdo = true;
        }
      }

      const vehicleName =
        vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`;

      // --- Rollup notification for everything due on this vehicle -----------
      if (due.length > 0) {
        // The worst status in the batch drives the framing.
        const anyOverdue = due.some((d) => d.status === "overdue");
        const kind = anyOverdue ? "reminder_overdue" : "reminder_due";
        // One dedupe key for the whole rollup: sorted member occurrences.
        const rollupKey = due
          .map((d) => dedupeKeyFor(d.reminderId, d.status, d.dueKey))
          .sort()
          .join("|");

        const title =
          due.length === 1
            ? `${vehicleName}: ${due[0]!.label} ${anyOverdue ? "is overdue" : "is due soon"}`
            : `${vehicleName}: ${due.length} services ${anyOverdue ? "overdue" : "due soon"}`;
        const body = due.map((d) => `• ${d.label}`).join("\n");
        const deepLink = `garage://vehicles/${vehicle.id}/reminders`;

        const sent = await deliverOnce({
          userId: user.id,
          vehicleId: vehicle.id,
          kind,
          dedupeKey: rollupKey,
          title,
          body,
          deepLink,
          email: emailEnabled ? user.email : null,
          pushEnabled,
        });
        if (sent) result.notificationsSent += 1;
      }

      // --- Odometer freshness prompt ---------------------------------------
      // At most once per vehicle per stale window; dedupe on the asOf date so
      // we don't nag daily.
      if (
        hadMileageReminderBlockedByStaleOdo &&
        (prefs?.odometerPromptsEnabled ?? true)
      ) {
        const promptKey = `odometer_stale:${vehicle.id}:${estimate.asOf?.toISOString().slice(0, 10) ?? "none"}`;
        const sent = await deliverOnce({
          userId: user.id,
          vehicleId: vehicle.id,
          kind: "odometer_stale",
          dedupeKey: promptKey,
          title: `Update ${vehicleName}'s mileage`,
          body: "We can't tell if service is due without a recent odometer reading. Tap to add one.",
          deepLink: `garage://vehicles/${vehicle.id}/odometer`,
          email: emailEnabled ? user.email : null,
          pushEnabled,
        });
        if (sent) result.odometerPrompts += 1;
      }
    }
  }

  return result;
}

/**
 * Deliver a notification exactly once. The NotificationLog unique constraint on
 * (userId, dedupeKey, channel) is the guarantee: we try to insert the log row
 * FIRST; a collision (P2002) means we already sent this occurrence, so we skip.
 * Only after winning the insert do we actually send.
 *
 * Returns true if a new notification was sent this call.
 */
async function deliverOnce(params: {
  userId: string;
  vehicleId: string;
  kind: string;
  dedupeKey: string;
  title: string;
  body: string;
  deepLink: string;
  /** Where to email it, or null when the user has reminder emails off. */
  email: string | null;
  /** False when the user has push notifications off. */
  pushEnabled: boolean;
}): Promise<boolean> {
  // Email channel (works today). Push is added the same way once devices exist.
  // How many active devices could receive a push. Combined with the email
  // address, this tells us whether there's ANY channel — if not, skip entirely
  // so the occurrence stays un-locked for a later sweep once a channel exists.
  // With push switched off we treat the user as having no devices at all.
  const deviceCount = params.pushEnabled
    ? await prisma.device.count({
        where: { userId: params.userId, disabledAt: null },
      })
    : 0;
  if (!params.email && deviceCount === 0) return false;

  // Occurrence lock: insert the log row FIRST, keyed on the "email" channel as
  // the canonical per-occurrence key. Push piggybacks on the same lock, so a
  // user with both email and devices gets exactly one email + one push per
  // occurrence, never a retry storm. A P2002 means already handled → skip.
  const channel = "email";
  try {
    await prisma.notificationLog.create({
      data: {
        userId: params.userId,
        vehicleId: params.vehicleId,
        kind: params.kind,
        dedupeKey: params.dedupeKey,
        channel,
        title: params.title,
        body: params.body,
        deepLink: params.deepLink,
      },
    });
  } catch (err) {
    // P2002 = already logged this occurrence on this channel → already sent.
    if (isUniqueViolation(err)) return false;
    throw err;
  }

  // We won the insert; actually send on whatever channels the user has. A send
  // failure is logged but the row stays (it prevents a retry storm); for
  // reminders "sent intent recorded" is the important guarantee.
  if (params.email) {
    try {
      await sendEmailNotification({
        to: params.email,
        title: params.title,
        body: params.body,
      });
    } catch (err) {
      // The email provider refused or was unreachable. Log it and carry on:
      // one failed send must not abort the sweep for every other user, and
      // the log row above already stops us hammering the provider with
      // retries for this occurrence.
      console.error("[reminder-sweep] email send failed:", err);
    }
  }

  // Push to every active device the user has registered (real Expo transport
  // unless PUSH_TRANSPORT=stub). Dead tokens are disabled inside the helper.
  if (deviceCount > 0) {
    await sendPushToUserDevices({
      userId: params.userId,
      title: params.title,
      body: params.body,
      deepLink: params.deepLink,
    });
  }

  return true;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}
