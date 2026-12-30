import type { Prisma } from "@prisma/client";

import { resolveVehicleAccess, roleAtLeast, type VehicleRole } from "@/lib/access";
import { prisma } from "@/lib/db";
import { workVehicleCount, workVehicleLimit } from "@/lib/entitlements";
import { WORK_SLOT_HOLD_DAYS } from "@/lib/work-rules";

/*
 * Work vehicles: the parts that touch the database. The rules themselves are
 * in work-rules.ts.
 */

/** The work fields of a vehicle, as every API reply shows them. */
export const workSelect = {
  isWorkVehicle: true,
  unitNumber: true,
  gvwrLbs: true,
  payloadLbs: true,
  axleCount: true,
  fuelType: true,
  tireSize: true,
  dotNumber: true,
  plateState: true,
} as const;

export class WorkError extends Error {
  status: 402 | 404 | 409;
  code: "not_found" | "work_vehicle_limit" | "not_work_vehicle";
  extra: Record<string, unknown>;
  constructor(status: 402 | 404 | 409, code: WorkError["code"], message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "WorkError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function workErrorResponse(error: WorkError): Response {
  if (error.status === 404) return new Response("Not found", { status: 404 });
  return Response.json({ ok: false, code: error.code, message: error.message, ...error.extra }, { status: error.status });
}

/**
 * Open a vehicle's work records for reading (`viewer`) or changing (`member`).
 *
 * A vehicle the person can't reach is "not found". Adding to one that isn't
 * marked as used for work answers 409, so the app can explain.
 */
export async function requireWorkVehicle(
  actorId: string,
  vehicleId: string,
  min: VehicleRole,
  // Only ADDING needs the vehicle to be a work vehicle right now. Records
  // already there stay readable, fixable and removable after it is switched
  // off: a limit never locks anyone out of what they entered.
  options: { adding?: boolean } = {},
): Promise<{ role: VehicleRole }> {
  const access = await resolveVehicleAccess(actorId, vehicleId);
  if (!access || !roleAtLeast(access.role, min)) throw new WorkError(404, "not_found", "Not found.");
  // A trailer has no engine and isn't driven on its own: no trips or DEF.
  if (options.adding && access.vehicle.kind === "trailer") {
    throw new WorkError(409, "not_work_vehicle", "Log this on the vehicle that pulls the trailer.");
  }
  if (options.adding && !access.vehicle.isWorkVehicle) {
    throw new WorkError(409, "not_work_vehicle", "Turn on Used for Work for this vehicle first.");
  }
  return { role: access.role };
}

/**
 * Change a vehicle's work fields. Call inside the transaction that saves the
 * rest of the edit.
 *
 * Marking a vehicle as used for work is where the plan's limit bites: counted
 * and written in one transaction, so two requests at once can't both squeeze
 * past. Turning it OFF, and editing a vehicle that is already a work vehicle,
 * are always allowed, whatever the plan: nothing is taken away when a plan ends.
 */
export async function applyWorkFields(
  tx: Prisma.TransactionClient,
  ownerId: string,
  vehicleId: string,
  fields: Prisma.VehicleUncheckedUpdateInput & { isWorkVehicle?: boolean },
): Promise<void> {
  const current = await tx.vehicle.findUnique({ where: { id: vehicleId }, select: { isWorkVehicle: true } });
  const turningOn = fields.isWorkVehicle === true && current?.isWorkVehicle === false;
  const turningOff = fields.isWorkVehicle === false && current?.isWorkVehicle === true;
  if (turningOn) {
    // This vehicle is left out of the count: switching the SAME vehicle back
    // on never needs a second place.
    const [count, limit] = [await workVehicleCount(ownerId, tx, vehicleId), await workVehicleLimit(ownerId, tx)];
    if (count >= limit) {
      const plan = limit === 1 ? "The free plan covers one work vehicle." : `Your plan covers ${limit} work vehicles.`;
      throw new WorkError(
        402,
        "work_vehicle_limit",
        `${plan} A place frees up ${WORK_SLOT_HOLD_DAYS} days after a vehicle with work records stops being used for work.`,
        { current: count, max: limit },
      );
    }
  }
  await tx.vehicle.update({
    where: { id: vehicleId },
    data: {
      ...fields,
      // Note when it stopped, for the hold on its place (see workVehicleCount).
      ...(turningOff ? { workEndedAt: new Date() } : turningOn ? { workEndedAt: null } : {}),
    },
  });
}

/** Limit and count for GET /me, so the app can say "2 of 5 work vehicles". */
export async function workAllowance(userId: string) {
  return { workVehicleLimit: await workVehicleLimit(userId), workVehicleCount: await workVehicleCount(userId, prisma) };
}
