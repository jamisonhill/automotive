import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { computeTrips, deriveFuelAmounts } from "@/lib/fuel-core";

/*
 * Fuel WRITES — the database side of fill-ups.
 *
 * The math (what a trip is, when MPG is null, cost per mile) lives in
 * src/lib/fuel-core.ts, which is pure and unit-tested. This file is the only
 * place that saves fill-ups, and both the phone API and the web forms call
 * it, so the two cannot drift apart.
 *
 * Saving a fill-up is really three writes:
 *   1. the FuelEntry row itself,
 *   2. its "mirror" row in OdometerReading (so current mileage stays right),
 *   3. tripMiles / tripMpg on this fill-up AND on others — inserting, moving
 *      or deleting one fill-up can change the trip of the fill-ups after it.
 *
 * All three happen inside ONE database transaction. Either all of them are
 * saved or none are. Before, they were three separate statements: if the
 * second failed, the phone got a 500, retried with the same clientId, was told
 * "already saved" and the odometer row and MPG were never written.
 *
 * What could go wrong:
 *   - The transaction takes too long and Prisma aborts it. The default limit
 *     is 5 seconds; a vehicle with thousands of fill-ups on a slow disk could
 *     get close, so WRITE_TRANSACTION raises it to 15. Nothing is saved when
 *     that happens and the caller sees an error — safe to retry.
 *   - SQLite allows one writer at a time. A second write waits (up to
 *     maxWait) for the first to finish instead of failing.
 */

/** A Prisma client that is inside a transaction. */
export type Tx = Prisma.TransactionClient;

/** Limits for the multi-step write transactions in this app. */
export const WRITE_TRANSACTION = { maxWait: 5_000, timeout: 15_000 } as const;

/** What the caller supplies for a fill-up, already validated. */
export interface FuelWriteInput {
  filledAt: Date;
  odometer: number;
  gallons: number;
  pricePerGallon?: number;
  totalCost?: number;
  /**
   * `undefined` on an UPDATE means "leave the stored octane alone" (the phone's
   * edit screen doesn't send it); `null` clears it.
   */
  octane?: number | null;
  station?: string;
  partialFill: boolean;
  missedFill: boolean;
  notes?: string;
}

// -----------------------------------------------------------------------------
// Building blocks (each takes the transaction it should run in)
// -----------------------------------------------------------------------------

/**
 * Recompute tripMiles / tripMpg for EVERY fill-up of a vehicle and store the
 * ones that changed.
 *
 * Recomputing the whole vehicle (instead of "from this date forward") is
 * simpler to get right, heals rows written under older rules the next time
 * anything is saved, and is cheap: one read plus an update only for rows whose
 * numbers actually moved — usually one or two.
 */
export async function recomputeFuelMpg(db: Tx, vehicleId: string): Promise<void> {
  const entries = await db.fuelEntry.findMany({
    where: { vehicleId },
    // createdAt breaks ties so two fills with the same timestamp always sort
    // the same way.
    orderBy: [{ filledAt: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      filledAt: true,
      odometer: true,
      gallons: true,
      totalCost: true,
      partialFill: true,
      missedFill: true,
      tripMiles: true,
      tripMpg: true,
    },
  });

  const trips = computeTrips(entries);
  for (let index = 0; index < entries.length; index += 1) {
    const stored = entries[index];
    const fresh = trips[index];
    if (stored.tripMiles === fresh.tripMiles && sameNumber(stored.tripMpg, fresh.tripMpg)) continue;
    await db.fuelEntry.update({
      where: { id: stored.id },
      data: { tripMiles: fresh.tripMiles, tripMpg: fresh.tripMpg },
    });
  }
}

/** Equal, allowing for the tiny rounding a float picks up in the database. */
function sameNumber(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) < 1e-9;
}

/**
 * Make sure a fill-up / service entry has exactly ONE odometer row that
 * matches it. Creates the row when it is missing (that is the repair for a
 * half-finished save from before writes were transactional), updates it when
 * it is stale, and removes extras.
 */
export async function syncOdometerMirror(
  db: Tx,
  mirror: { vehicleId: string; source: "fuel" | "service"; sourceId: string; miles: number; recordedAt: Date },
): Promise<void> {
  const rows = await db.odometerReading.findMany({
    where: { source: mirror.source, sourceId: mirror.sourceId },
    orderBy: { createdAt: "asc" },
    select: { id: true, vehicleId: true, miles: true, recordedAt: true },
  });

  if (rows.length === 0) {
    await db.odometerReading.create({ data: mirror });
    return;
  }
  const [keep, ...extras] = rows;
  if (
    keep.vehicleId !== mirror.vehicleId ||
    keep.miles !== mirror.miles ||
    keep.recordedAt.getTime() !== mirror.recordedAt.getTime()
  ) {
    await db.odometerReading.update({
      where: { id: keep.id },
      data: { vehicleId: mirror.vehicleId, miles: mirror.miles, recordedAt: mirror.recordedAt },
    });
  }
  if (extras.length > 0) {
    await db.odometerReading.deleteMany({ where: { id: { in: extras.map((row) => row.id) } } });
  }
}

/** The stored money fields, rounded the one shared way. */
function moneyFields(input: FuelWriteInput): { pricePerGallon: number | null; totalCost: number | null } {
  const amounts = deriveFuelAmounts({
    gallons: input.gallons,
    pricePerGallon: input.pricePerGallon ?? undefined,
    totalCost: input.totalCost ?? undefined,
  });
  return { pricePerGallon: amounts.pricePerGallon ?? null, totalCost: amounts.totalCost ?? null };
}

// -----------------------------------------------------------------------------
// The three writes
// -----------------------------------------------------------------------------

/**
 * Save a new fill-up. Returns its id.
 *
 * `clientId` is the phone's own id for the entry. The database refuses a
 * second row with the same (vehicle, clientId), which surfaces here as a
 * Prisma P2002 error for the caller to handle (see the fuel POST route).
 */
export async function saveNewFuelEntry(
  vehicleId: string,
  input: FuelWriteInput,
  clientId: string | null = null,
): Promise<string> {
  return prisma.$transaction(async (tx) => {
    // A trailer has no fuel to log, whichever door the fill-up comes through.
    const vehicle = await tx.vehicle.findUnique({ where: { id: vehicleId }, select: { kind: true } });
    if (vehicle?.kind === "trailer") throw new Error("A trailer has no fuel to log.");
    const created = await tx.fuelEntry.create({
      data: {
        vehicleId,
        filledAt: input.filledAt,
        odometer: input.odometer,
        gallons: input.gallons,
        ...moneyFields(input),
        octane: input.octane ?? null,
        station: input.station ?? null,
        partialFill: input.partialFill,
        missedFill: input.missedFill,
        notes: input.notes ?? null,
        clientId,
        // tripMiles / tripMpg are filled in by recomputeFuelMpg just below.
      },
      select: { id: true },
    });
    await syncOdometerMirror(tx, {
      vehicleId,
      source: "fuel",
      sourceId: created.id,
      miles: input.odometer,
      recordedAt: input.filledAt,
    });
    await recomputeFuelMpg(tx, vehicleId);
    return created.id;
  }, WRITE_TRANSACTION);
}

/** Save an edit to an existing fill-up (the caller has checked it exists). */
export async function saveFuelEntryEdit(vehicleId: string, entryId: string, input: FuelWriteInput): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.fuelEntry.update({
      where: { id: entryId },
      data: {
        filledAt: input.filledAt,
        odometer: input.odometer,
        gallons: input.gallons,
        ...moneyFields(input),
        // undefined = "don't touch this column" in Prisma.
        octane: input.octane,
        station: input.station ?? null,
        partialFill: input.partialFill,
        missedFill: input.missedFill,
        notes: input.notes ?? null,
      },
    });
    await syncOdometerMirror(tx, {
      vehicleId,
      source: "fuel",
      sourceId: entryId,
      miles: input.odometer,
      recordedAt: input.filledAt,
    });
    await recomputeFuelMpg(tx, vehicleId);
  }, WRITE_TRANSACTION);
}

/** Delete a fill-up, its odometer row, and fix the MPG of what remains. */
export async function removeFuelEntry(vehicleId: string, entryId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.odometerReading.deleteMany({ where: { sourceId: entryId, source: "fuel" } });
    await tx.fuelEntry.delete({ where: { id: entryId } });
    await recomputeFuelMpg(tx, vehicleId);
  }, WRITE_TRANSACTION);
}

/**
 * Check an already-saved fill-up and repair what is missing: its odometer
 * row and the vehicle's MPG numbers.
 *
 * Called when the phone re-sends an entry we already have (same clientId).
 * Answering "already saved" is only true if ALL of it was saved; an entry
 * created before writes were transactional may have lost its odometer row.
 */
export async function repairFuelEntry(vehicleId: string, entryId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const entry = await tx.fuelEntry.findFirst({
      where: { id: entryId, vehicleId },
      select: { odometer: true, filledAt: true },
    });
    if (!entry) return; // deleted in the meantime — nothing to repair
    await syncOdometerMirror(tx, {
      vehicleId,
      source: "fuel",
      sourceId: entryId,
      miles: entry.odometer,
      recordedAt: entry.filledAt,
    });
    await recomputeFuelMpg(tx, vehicleId);
  }, WRITE_TRANSACTION);
}

/**
 * Find a fill-up that is the SAME as the one about to be saved: same vehicle,
 * same minute, same odometer, same gallons. Used when there is no clientId to
 * go by (a double-tapped Save, a script retrying) so the second request
 * returns the first entry instead of creating a twin. Two real fill-ups can't
 * share an odometer reading and a minute.
 */
export async function findDuplicateFuelEntry(
  vehicleId: string,
  input: Pick<FuelWriteInput, "filledAt" | "odometer" | "gallons">,
): Promise<string | null> {
  const minuteStart = new Date(Math.floor(input.filledAt.getTime() / 60_000) * 60_000);
  const minuteEnd = new Date(minuteStart.getTime() + 60_000);
  const candidates = await prisma.fuelEntry.findMany({
    where: { vehicleId, odometer: input.odometer, filledAt: { gte: minuteStart, lt: minuteEnd } },
    select: { id: true, gallons: true },
  });
  // Gallons compared in code: a fraction can differ in its last binary digit
  // after a round trip through the database.
  const match = candidates.find((candidate) => Math.abs(candidate.gallons - input.gallons) < 1e-6);
  return match?.id ?? null;
}

/** True for Prisma's "unique constraint failed" error. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002";
}
