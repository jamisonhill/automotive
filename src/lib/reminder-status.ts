import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { estimateCurrentMiles, type OdometerEstimate, type OdometerPoint } from "@/lib/odometer";
import {
  compareByUrgency,
  computeReminderStatus,
  type ReminderComputed,
  type ServicePoint,
} from "@/lib/reminders";

/*
 * loadReminderStatuses — the one door every screen goes through.
 *
 * The web pages, the phone API and the email sweep all call this. It loads
 * everything reminder status depends on and hands it to the pure engine
 * (computeReminderStatus in src/lib/reminders.ts):
 *   - the reminders,
 *   - the service entries that match them (so "last done" follows history),
 *   - the odometer readings (so "current mileage" is the same estimate
 *     everywhere, with typos ignored and staleness made explicit).
 *
 * Before this existed the web passed service history to the engine while the
 * API and the sweep passed an empty list, so a reminder created after its
 * service history showed a due date on the web and "no data" on the phone —
 * and never sent an email. If you need reminder status somewhere new, call
 * this; do not call computeReminderStatus with hand-gathered inputs.
 */

/** How many of a vehicle's most recent readings the odometer math looks at. */
const ODOMETER_WINDOW = 200;

export interface VehicleReminderStatus {
  /** The vehicle's odometer estimate — the mileage every reminder used. */
  odometer: OdometerEstimate;
  /** Every requested reminder, most urgent first, paused ones last. */
  reminders: ReminderComputed[];
  /** The vehicle's newest engine-hours reading, or null when it has none. */
  engineHours: number | null;
}

export interface LoadReminderStatusOptions {
  /** Clock, injectable so callers that loop can use one consistent "now". */
  now?: Date;
  /** Skip paused reminders (the garage card and vehicle screen do). */
  activeOnly?: boolean;
  /** Pass a transaction client to read your own uncommitted writes. */
  db?: Prisma.TransactionClient | typeof prisma;
}

/**
 * Compute reminder status for one or more vehicles. Returns a Map with an
 * entry for EVERY id passed in (a vehicle with no reminders gets an empty
 * list and still gets its odometer estimate).
 *
 * Access control is the caller's job: only pass vehicle ids the current user
 * is allowed to see.
 *
 * Cost: three queries total, however many vehicles are passed.
 */
export async function loadReminderStatuses(
  vehicleIds: string[],
  options: LoadReminderStatusOptions = {},
): Promise<Map<string, VehicleReminderStatus>> {
  const now = options.now ?? new Date();
  const db = options.db ?? prisma;
  const result = new Map<string, VehicleReminderStatus>();
  if (vehicleIds.length === 0) return result;

  const [reminders, readings, hourReadings] = await Promise.all([
    db.reminder.findMany({
      where: {
        vehicleId: { in: vehicleIds },
        ...(options.activeOnly ? { isActive: true } : {}),
      },
    }),
    db.odometerReading.findMany({
      where: { vehicleId: { in: vehicleIds } },
      orderBy: { recordedAt: "desc" },
      select: { vehicleId: true, miles: true, recordedAt: true },
    }),
    // Engine hours: only the newest reading of each vehicle matters.
    db.engineHoursReading.findMany({
      where: { vehicleId: { in: vehicleIds } },
      orderBy: { recordedAt: "desc" },
      // One row per vehicle (its newest), however many readings it has.
      distinct: ["vehicleId"],
      select: { vehicleId: true, hours: true },
    }),
  ]);
  const hoursByVehicle = new Map<string, number>();
  for (const reading of hourReadings) {
    if (!hoursByVehicle.has(reading.vehicleId)) hoursByVehicle.set(reading.vehicleId, reading.hours);
  }

  // Only fetch service entries of the types some reminder actually tracks.
  // ("custom" never matches: every custom entry is a different job.)
  const trackedTypes = [
    ...new Set(
      reminders.map((r) => r.serviceType).filter((t): t is string => t != null && t !== "custom"),
    ),
  ];
  const serviceEntries =
    trackedTypes.length > 0
      ? await db.serviceEntry.findMany({
          where: { vehicleId: { in: vehicleIds }, serviceType: { in: trackedTypes } },
          select: { vehicleId: true, serviceType: true, performedAt: true, odometer: true, engineHours: true },
        })
      : [];

  // Group readings per vehicle, newest first, capped at the window.
  const readingsByVehicle = new Map<string, OdometerPoint[]>();
  for (const reading of readings) {
    const list = readingsByVehicle.get(reading.vehicleId) ?? [];
    if (list.length < ODOMETER_WINDOW) {
      list.push({ miles: reading.miles, recordedAt: reading.recordedAt });
    }
    readingsByVehicle.set(reading.vehicleId, list);
  }

  // Group service entries by "vehicle + service type" for O(1) lookup.
  const entriesByKey = new Map<string, ServicePoint[]>();
  for (const entry of serviceEntries) {
    const key = `${entry.vehicleId}\u0000${entry.serviceType}`;
    const list = entriesByKey.get(key) ?? [];
    list.push({ performedAt: entry.performedAt, odometer: entry.odometer, engineHours: entry.engineHours });
    entriesByKey.set(key, list);
  }

  for (const vehicleId of vehicleIds) {
    const odometer = estimateCurrentMiles(readingsByVehicle.get(vehicleId) ?? [], now);
    const computed = reminders
      .filter((r) => r.vehicleId === vehicleId)
      .map((r) =>
        computeReminderStatus(
          r,
          r.serviceType ? (entriesByKey.get(`${vehicleId}\u0000${r.serviceType}`) ?? []) : [],
          { miles: odometer.miles, confidence: odometer.confidence },
          now,
          hoursByVehicle.get(vehicleId) ?? null,
        ),
      )
      .sort(compareByUrgency);
    result.set(vehicleId, { odometer, reminders: computed, engineHours: hoursByVehicle.get(vehicleId) ?? null });
  }

  return result;
}

/** Convenience wrapper for the common one-vehicle case. */
export async function loadVehicleReminderStatus(
  vehicleId: string,
  options: LoadReminderStatusOptions = {},
): Promise<VehicleReminderStatus> {
  const all = await loadReminderStatuses([vehicleId], options);
  // loadReminderStatuses always fills an entry for each id it was given.
  return all.get(vehicleId)!;
}
