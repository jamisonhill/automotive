import { applyWorkFields, WorkError, workErrorResponse } from "@/lib/work";
import { resolveVehicleAccess } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody, vehicleUpdateBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { personName } from "@/lib/households";
import { odometerJson } from "@/lib/odometer";
import { loadVehicleReminderStatus } from "@/lib/reminder-status";
import { reminderJson } from "@/lib/reminders";
import { buildTimeline } from "@/lib/timeline";

/**
 * GET /api/v1/vehicles/:vehicleId → the vehicle-detail payload: the spec, the
 * odometer (last reading + today's estimate) / last MPG, every active
 * reminder with its computed status (see reminderJson for the fields),
 * and the merged activity timeline for this one vehicle. Any access level
 * (owner/member/viewer) can read; a stranger gets 404 (never 403 — don't leak
 * that the id exists). Auth: Bearer or cookie.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Any role can view. No access → 404, identical to a nonexistent id.
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const vehicle = await prisma.vehicle.findUnique({
    where: { id: vehicleId },
    include: {
      fuelEntries: { orderBy: { filledAt: "desc" }, take: 1 },
      user: { select: { displayName: true, email: true } },
    },
  });
  if (!vehicle) return new Response("Not found", { status: 404 });

  const lastMpg = vehicle.fuelEntries[0]?.tripMpg ?? null;

  // Every active reminder with its status, worst-first, plus the odometer
  // estimate they were computed from. Same loader as the garage list, the
  // reminders list, the web and the email sweep.
  const { odometer, reminders, engineHours } = await loadVehicleReminderStatus(vehicleId, { activeOnly: true });

  const timeline = await buildTimeline([vehicleId], 50);

  return Response.json({
    vehicle: {
      id: vehicle.id,
      nickname: vehicle.nickname,
      year: vehicle.year,
      make: vehicle.make,
      model: vehicle.model,
      trim: vehicle.trim,
      // The VIN stays with the vehicle's owner: people it is shared with get null.
      vin: access.role === "owner" ? vehicle.vin : null,
      // currentMiles (last valid reading), odometerReadAt, estimatedMiles,
      // mileageIsEstimate, odometerConfidence — see odometerJson().
      ...odometerJson(odometer),
      lastMpg,
      role: access.role,
      // Whether the household can see it, and whose it is if not the caller's.
      isShared: vehicle.householdId != null,
      // "vehicle" or "trailer", and for a trailer, what usually pulls it.
      kind: vehicle.kind,
      towedByVehicleId: vehicle.towedByVehicleId,
      // The newest engine-hours reading, or null when none has been recorded.
      engineHours,
      // Used for work, and the unit's details (null when not filled in).
      work: {
        isWorkVehicle: vehicle.isWorkVehicle,
        unitNumber: vehicle.unitNumber,
        gvwrLbs: vehicle.gvwrLbs,
        payloadLbs: vehicle.payloadLbs,
        axleCount: vehicle.axleCount,
        fuelType: vehicle.fuelType,
        tireSize: vehicle.tireSize,
        dotNumber: vehicle.dotNumber,
        plateState: vehicle.plateState,
      },
      sharedBy: access.role === "owner" ? null : personName(vehicle.user),
    },
    reminders: reminders.map(reminderJson),
    timeline,
  });
}

/**
 * PATCH /api/v1/vehicles/:vehicleId → edit the vehicle's basic identity
 * (nickname, year, make, model, trim). OWNER only (the person who added it,
 * not the household's owner) — a member or viewer gets
 * the same 404 a stranger does, matching the web updateVehicle action.
 *
 * Writes those five columns and, when the request carries them, the work
 * fields (isWorkVehicle, unitNumber, gvwrLbs, payloadLbs, axleCount, fuelType,
 * tireSize, dotNumber, plateState) and `vin`. Everything else on the vehicle (
 * plate, purchase info, photo, notes…) is untouched; those are edited on the
 * web. An empty string or null clears a text field.
 *
 * 402 { ok: false, code: "work_vehicle_limit", message, current, max } when
 * marking it as used for work would pass the plan's limit. Nothing is saved.
 */
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || access.role !== "owner") return new Response("Not found", { status: 404 });

  const input = await parseJsonBody(req, vehicleUpdateBodySchema);
  if (input instanceof Response) return input;

  const { nickname, year, make, model, trim, vin, ...work } = input;
  // What pulls a trailer must be one of the owner's own vehicles.
  if (work.towedByVehicleId) {
    const tractor = await prisma.vehicle.findFirst({
      where: { id: work.towedByVehicleId, userId: access.vehicle.userId, isActive: true, kind: "vehicle" },
      select: { id: true },
    });
    if (!tractor || access.vehicle.kind !== "trailer") {
      return Response.json({ ok: false, message: "Choose one of your own vehicles to pull it." }, { status: 400 });
    }
  }
  // A trailer is never a work vehicle itself: it rides on the one that pulls it.
  if (access.vehicle.kind === "trailer" && work.isWorkVehicle) {
    return Response.json({ ok: false, message: "A trailer can't be marked as used for work." }, { status: 400 });
  }
  try {
    // One transaction: the work-vehicle limit is counted and the change
    // written together (see applyWorkFields).
    await prisma.$transaction((tx) =>
      applyWorkFields(tx, access.vehicle.userId, vehicleId, {
        nickname: nickname ?? null,
        year,
        make,
        model,
        trim: trim ?? null,
        // Left alone when the request doesn't mention it (every build before 9).
        ...(vin === undefined ? {} : { vin: vin || null }),
        // Only the work fields the request actually carried.
        ...Object.fromEntries(Object.entries(work).filter(([, value]) => value !== undefined)),
      }),
    );
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }

  return Response.json({ ok: true });
}

/**
 * DELETE /api/v1/vehicles/:vehicleId → ARCHIVE the vehicle. OWNER only.
 *
 * Despite the HTTP verb, nothing is deleted: this flips `isActive` to false,
 * exactly like the web archiveVehicle action, so every fill-up, service
 * entry, reminder and photo is kept. Archived vehicles drop out of every
 * access check (accessibleVehicleWhere / resolveVehicleAccess both require
 * isActive), which is why the garage list, the timeline, and this vehicle's
 * own routes stop returning it — a second DELETE is therefore a 404.
 */
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || access.role !== "owner") return new Response("Not found", { status: 404 });

  await prisma.vehicle.update({
    where: { id: vehicleId },
    // A work vehicle that is removed keeps its place for a while, the same as
    // one that is switched off (lib/entitlements.ts workVehicleCount).
    data: { isActive: false, ...(access.vehicle.isWorkVehicle ? { workEndedAt: new Date() } : {}) },
  });

  return Response.json({ ok: true });
}
