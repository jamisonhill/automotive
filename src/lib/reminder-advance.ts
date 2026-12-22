import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import {
  lastDoneAfterServiceChange,
  latestServiceEntry,
  mergeLastDone,
  type LastDone,
  type ServicePoint,
} from "@/lib/reminders";

/*
 * Keeping a reminder's saved "last done" in step with service history.
 *
 * Whenever a service entry is created, edited or deleted, call
 * syncRemindersWithServiceHistory() AFTER the write. It re-derives the saved
 * last-done (miles and date) of every reminder that tracks the affected
 * service type from the entries that are left.
 *
 * It replaces advanceMatchingReminders(), which only ever moved a reminder
 * FORWARD. That made one typo permanent: an oil change logged at 185,540
 * instead of 85,540 pushed the reminder to 185,540, and correcting or deleting
 * the entry never pulled it back — the 5,000-mile reminder then stayed quiet
 * for 100,000 miles. Same story for an entry logged on the wrong vehicle and
 * then deleted.
 *
 * The decision itself (what to keep, what to throw away, and the limits of
 * guessing which values came from an entry) is the pure function
 * lastDoneAfterServiceChange() in src/lib/reminders.ts — read its comment.
 */

type Db = Prisma.TransactionClient | typeof prisma;

/** The parts of a service entry that matter to reminders. */
export interface ServiceSnapshot {
  serviceType: string;
  odometer: number;
  performedAt: Date;
}

/**
 * Re-derive saved last-done values after a service entry changed.
 *
 * @param vehicleId the vehicle the entry belongs to
 * @param change.before the entry as it was BEFORE the write (edit/delete);
 *                      null when the entry was just created
 * @param change.after  the entry as it is AFTER the write (create/edit);
 *                      null when it was just deleted
 * @param db pass the transaction client when the service write happens inside
 *           a transaction, so the entry write and the reminder update succeed
 *           or fail together
 *
 * Paused reminders are kept in step too, so they are right when un-paused.
 * "custom" entries are skipped: every custom entry is a different job, so no
 * reminder matches them by type.
 *
 * What could go wrong: two saves landing at the same moment could each read
 * the history before the other's write. The loser's reminder would be one
 * step behind until the next service change — and the status shown to users
 * is still right in the meantime, because reading a status always re-checks
 * the service history (see loadReminderStatuses).
 */
export async function syncRemindersWithServiceHistory(
  vehicleId: string,
  change: { before: ServiceSnapshot | null; after: ServiceSnapshot | null },
  db: Db = prisma,
): Promise<void> {
  // An edit can change the service type, so up to two types are affected:
  // the old one (which lost an entry) and the new one (which gained one).
  const affectedTypes = new Set<string>();
  if (change.before) affectedTypes.add(change.before.serviceType);
  if (change.after) affectedTypes.add(change.after.serviceType);
  affectedTypes.delete("custom");

  for (const serviceType of affectedTypes) {
    const reminders = await db.reminder.findMany({
      where: { vehicleId, serviceType },
      select: { id: true, lastDoneMiles: true, lastDoneAt: true },
    });
    if (reminders.length === 0) continue;

    // The matching entries as they stand NOW (after the caller's write).
    const remaining: ServicePoint[] = await db.serviceEntry.findMany({
      where: { vehicleId, serviceType },
      select: { performedAt: true, odometer: true },
    });

    // The old version of the entry only counts as "removed" from this type if
    // it used to be of this type.
    const removed: ServicePoint | null =
      change.before && change.before.serviceType === serviceType
        ? { performedAt: change.before.performedAt, odometer: change.before.odometer }
        : null;

    for (const reminder of reminders) {
      const saved: LastDone = { miles: reminder.lastDoneMiles, at: reminder.lastDoneAt };
      const next = lastDoneAfterServiceChange(saved, remaining, removed);
      const unchanged =
        next.miles === saved.miles && (next.at?.getTime() ?? null) === (saved.at?.getTime() ?? null);
      if (unchanged) continue;
      await db.reminder.update({
        where: { id: reminder.id },
        data: { lastDoneMiles: next.miles, lastDoneAt: next.at },
      });
    }
  }
}

/**
 * The last-done to save on a NEW reminder: the more recent of what the caller
 * supplied and the latest matching service entry already in the history.
 *
 * Why: a reminder created after the work was logged ("Oil change" added a
 * month after the oil change entry) used to start with no last-done at all,
 * so the phone and the emails treated it as "no data". Now it starts counting
 * from the service that is already on file.
 *
 * With no service type, or no matching entry, the supplied values come back
 * unchanged (possibly both null — "last done unknown").
 */
export async function initialLastDone(
  vehicleId: string,
  serviceType: string | null | undefined,
  supplied: LastDone,
  db: Db = prisma,
): Promise<LastDone> {
  if (!serviceType || serviceType === "custom") return supplied;
  const entries = await db.serviceEntry.findMany({
    where: { vehicleId, serviceType },
    select: { performedAt: true, odometer: true },
  });
  const merged = mergeLastDone(supplied, latestServiceEntry(entries));
  return { miles: merged.miles, at: merged.at };
}
