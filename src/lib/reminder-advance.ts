import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { latestServiceEntry, mergeLastDone, type LastDone } from "@/lib/reminders";

/*
 * advanceMatchingReminders — when a ServiceEntry is created or updated,
 * persistently advance any active Reminder that tracks the same
 * serviceType. We update lastDoneMiles and lastDoneAt only when the new
 * value is strictly greater than what's stored, so a service-entry edit
 * that lowers mileage or backdates the time can never regress a reminder.
 *
 * Why two updateMany calls instead of one:
 *   Each dimension (miles vs at) needs its own forward-only filter.
 *   Prisma's updateMany can't express a per-row CASE that mixes both
 *   conditions, so we run them as two single-statement updates. Doing the
 *   forward-only check in SQL (rather than read-then-write) avoids a race
 *   window when two saves happen in quick succession.
 *
 * Custom service entries are skipped: every "custom" entry refers to a
 * different thing, so no reminder will ever match by serviceType anyway.
 */
export async function advanceMatchingReminders(
  vehicleId: string,
  serviceType: string,
  odometer: number,
  performedAt: Date,
  // Accept a transaction client so the caller can make the service write +
  // odometer write + reminder advance atomic (Phase 6 concurrency fix, C.2b).
  // Defaults to the shared client for standalone calls. Safe on SQLite and
  // Postgres alike — both honor transactions.
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<void> {
  // Custom entries don't share a serviceType with anything else.
  if (serviceType === "custom") return;

  // Bump lastDoneMiles forward only.
  await db.reminder.updateMany({
    where: {
      vehicleId,
      serviceType,
      isActive: true,
      OR: [{ lastDoneMiles: null }, { lastDoneMiles: { lt: odometer } }],
    },
    data: { lastDoneMiles: odometer },
  });

  // Bump lastDoneAt forward only.
  await db.reminder.updateMany({
    where: {
      vehicleId,
      serviceType,
      isActive: true,
      OR: [{ lastDoneAt: null }, { lastDoneAt: { lt: performedAt } }],
    },
    data: { lastDoneAt: performedAt },
  });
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
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<LastDone> {
  if (!serviceType || serviceType === "custom") return supplied;
  const entries = await db.serviceEntry.findMany({
    where: { vehicleId, serviceType },
    select: { performedAt: true, odometer: true },
  });
  const merged = mergeLastDone(supplied, latestServiceEntry(entries));
  return { miles: merged.miles, at: merged.at };
}
