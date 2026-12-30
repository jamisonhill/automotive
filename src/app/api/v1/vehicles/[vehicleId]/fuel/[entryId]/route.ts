import { canMutateEntry, resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, fuelUpdateBodySchema, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { removeFuelEntry, saveFuelEntryEdit } from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";

/*
 * /api/v1/vehicles/:vehicleId/fuel/:entryId — read, edit, delete one fill-up.
 * Mirrors the web updateFuelEntry / deleteFuelEntry actions in
 * src/app/actions/fuel.ts. (Creating a fill-up is POST on the parent route.)
 *
 * 404s: no access to the vehicle → plain "Not found"; unknown entry id (or an
 * id from another vehicle) → `{ ok: false, message }`.
 */

type RouteContext = { params: Promise<{ vehicleId: string; entryId: string }> };

const ENTRY_NOT_FOUND = "Fuel entry not found.";

/** GET → `{ entry }` for the edit screen. Any role can read. */
export async function GET(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const entry = await prisma.fuelEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!entry) return apiError(ENTRY_NOT_FOUND, 404);

  return Response.json({
    entry: {
      id: entry.id,
      filledAt: entry.filledAt.toISOString(),
      odometer: entry.odometer,
      gallons: entry.gallons,
      pricePerGallon: entry.pricePerGallon,
      totalCost: entry.totalCost,
      station: entry.station,
      partialFill: entry.partialFill,
      missedFill: entry.missedFill,
      notes: entry.notes,
      tripMpg: entry.tripMpg,
      // Where it was bought (work vehicles), or null.
      state: entry.state,
    },
  });
}

/**
 * PATCH → edit the fill-up. Member+. The body replaces the fields it carries;
 * `octane` (not part of the mobile body) is left as it was.
 *
 * Changing a fill-up's date, odometer, or gallons changes its own MPG and can
 * change the MPG of every later fill-up (it may be their "last full tank"
 * anchor). The edit, its odometer row and the MPG recompute are saved in one
 * transaction — the same code the web form uses (src/lib/fuel.ts).
 *
 * If the edit CHANGES the odometer or the date and the new reading doesn't
 * fit the readings around it, the answer is 400 with
 * `code: "odometer_suspect"`; send `"confirmOdometer": true` to save anyway.
 * An edit that leaves both alone (fixing the price, adding a note) is never
 * questioned, even on an old entry whose reading already looked odd.
 */
export async function PATCH(req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const body = await parseJsonBody(req, fuelUpdateBodySchema);
  if (body instanceof Response) return body;
  const { confirmOdometer, state, ...input } = body;

  // Look the row up before anything else so a bad id is a clean 404.
  const original = await prisma.fuelEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!original) return apiError(ENTRY_NOT_FOUND, 404);
  // A member may change only what they logged; the owner, anything.
  if (!canMutateEntry(access.role, original.createdByUserId, auth.userId)) {
    return Response.json(
      { ok: false, code: "not_yours", message: "Only the person who logged this, or the vehicle's owner, can change it." },
      { status: 403 },
    );
  }

  const readingChanged =
    input.odometer !== original.odometer || input.filledAt.getTime() !== original.filledAt.getTime();
  if (readingChanged && !confirmOdometer) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: input.odometer,
      recordedAt: input.filledAt,
      source: "fuel",
      ownSourceId: entryId,
    });
    if (suspect) return odometerSuspectResponse(suspect, input.odometer);
  }

  await saveFuelEntryEdit(vehicleId, entryId, input);
  // Where it was bought. Left alone when the request doesn't mention it (older
  // app builds); null clears it. Work vehicles only.
  if (state !== undefined && access.vehicle.isWorkVehicle) {
    await prisma.fuelEntry.update({ where: { id: entryId }, data: { state } });
  }

  return Response.json({ ok: true });
}

/**
 * DELETE → remove the fill-up and its odometer reading, then recompute the MPG
 * of later fill-ups (the next one now measures from an earlier anchor).
 * Member+.
 */
export async function DELETE(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const entry = await prisma.fuelEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!entry) return apiError(ENTRY_NOT_FOUND, 404);
  if (!canMutateEntry(access.role, entry.createdByUserId, auth.userId)) {
    return Response.json(
      { ok: false, code: "not_yours", message: "Only the person who logged this, or the vehicle's owner, can change it." },
      { status: 403 },
    );
  }

  // One transaction: the entry, its odometer reading (keeping it would leave
  // a dangling row pointing nowhere) and the MPG recompute.
  await removeFuelEntry(vehicleId, entryId);

  return Response.json({ ok: true });
}
