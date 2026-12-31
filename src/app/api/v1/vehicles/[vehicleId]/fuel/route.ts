import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { fuelCreateBodySchema, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { fuelSummary } from "@/lib/fuel-core";
import {
  findDuplicateFuelEntry,
  isUniqueViolation,
  repairFuelEntry,
  saveNewFuelEntry,
} from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";

/**
 * POST /api/v1/vehicles/:vehicleId/fuel — create a fill-up (the phone's
 * offline outbox sends these). Member+ access. Auth: Bearer or cookie.
 *
 * Answers:
 *   200 { ok: true, id, deduped: false }   saved
 *   200 { ok: true, id, deduped: true }    we already had this entry (see below)
 *   400 { ok: false, message }             a field is invalid
 *   400 { ok: false, code: "odometer_suspect", ... }
 *                                          the odometer doesn't fit the
 *                                          readings around it; send the same
 *                                          body again with
 *                                          "confirmOdometer": true to save it
 *                                          anyway (src/lib/odometer-check.ts)
 *
 * "Already had it" is decided two ways:
 *   - Same clientId (the phone's own id for the entry). A retry after a lost
 *     response lands here. We don't just answer "fine": we first make sure the
 *     entry's odometer row exists and the MPG numbers are current, repairing
 *     them if an earlier attempt died halfway.
 *   - No clientId, but an entry with the same minute, odometer and gallons
 *     exists on this vehicle. That is a double-submit, not a second fill-up.
 *
 * The entry, its odometer row and the MPG recompute are saved in one
 * transaction (src/lib/fuel.ts), so a failure leaves nothing half-written.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Member+ on the target vehicle (viewers can't write).
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  if (access.vehicle.kind === "trailer") {
    return Response.json({ ok: false, code: "is_trailer", message: "A trailer has no fuel to log." }, { status: 409 });
  }

  const body = await parseJsonBody(req, fuelCreateBodySchema);
  if (body instanceof Response) return body;
  const { clientId, confirmOdometer, state, ...input } = body;

  // Idempotency: a prior push with this clientId already created the row.
  // Verify and repair it before saying so.
  const alreadySaved = async (): Promise<Response | null> => {
    if (!clientId) return null;
    const existing = await prisma.fuelEntry.findUnique({
      where: { vehicleId_clientId: { vehicleId, clientId } },
      select: { id: true },
    });
    if (!existing) return null;
    await repairFuelEntry(vehicleId, existing.id);
    return Response.json({ ok: true, id: existing.id, deduped: true, ...(await economyAfter(vehicleId, existing.id)) });
  };
  const earlier = await alreadySaved();
  if (earlier) return earlier;

  // No clientId to go by: is this an exact repeat of an existing entry?
  if (!clientId) {
    const duplicateId = await findDuplicateFuelEntry(vehicleId, input);
    if (duplicateId) return Response.json({ ok: true, id: duplicateId, deduped: true });
  }

  // Odometer sanity, unless the caller already confirmed the reading.
  if (!confirmOdometer) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: input.odometer,
      recordedAt: input.filledAt,
      source: "fuel",
    });
    if (suspect) return odometerSuspectResponse(suspect, input.odometer);
  }

  try {
    const id = await saveNewFuelEntry(vehicleId, input, clientId ?? null);
    // Who logged it (decides who may change it later), and for a work
    // vehicle, where it was bought.
    await prisma.fuelEntry.update({
      where: { id },
      data: { createdByUserId: auth.userId, ...(state && access.vehicle.isWorkVehicle ? { state } : {}) },
    });
    return Response.json({ ok: true, id, deduped: false, ...(await economyAfter(vehicleId, id)) });
  } catch (error) {
    // Two requests with the same clientId raced and the other one won: the
    // database's unique rule rejected ours. Return the winner.
    if (isUniqueViolation(error)) {
      const winner = await alreadySaved();
      if (winner) return winner;
    }
    throw error;
  }
}

/**
 * What this fill-up says about fuel economy, for the app's "Fill-Up Saved"
 * line: `mpg` is this tank's (null until two full tanks measure one) and
 * `averageMpg` the vehicle's over all its measured tanks. Added 2026-12-31.
 */
async function economyAfter(vehicleId: string, entryId: string): Promise<{ mpg: number | null; averageMpg: number | null }> {
  try {
    const rows = await prisma.fuelEntry.findMany({
      where: { vehicleId },
      orderBy: [{ filledAt: "asc" }, { createdAt: "asc" }],
      select: { id: true, tripMpg: true, filledAt: true, odometer: true, gallons: true, totalCost: true, partialFill: true, missedFill: true },
    });
    const mpg = rows.find((row) => row.id === entryId)?.tripMpg ?? null;
    const average = fuelSummary(rows).avgMpg;
    const oneDecimal = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
    return { mpg: oneDecimal(mpg), averageMpg: oneDecimal(average) };
  } catch (error) {
    // Could go wrong: the database was busy. The fill-up is saved, and this is
    // only a nicety, so never turn a save that worked into an error.
    console.error("[fuel] couldn't work out the economy line:", error);
    return { mpg: null, averageMpg: null };
  }
}
