import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, fuelUpdateBodySchema, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { computeTripStats, recomputeFuelMpgFrom } from "@/lib/fuel";
import { deriveFuelAmounts } from "@/lib/fuel-math";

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
    },
  });
}

/**
 * PATCH → edit the fill-up. Member+. The body replaces the fields it carries;
 * `octane` (not part of the mobile body) is left as it was.
 *
 * Changing a fill-up's date, odometer, or gallons changes its own MPG and can
 * change the MPG of every later fill-up (it may be their "last full tank"
 * anchor), so everything from the earlier of the old/new dates forward is
 * recomputed — the same thing the web action does.
 */
export async function PATCH(req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const input = await parseJsonBody(req, fuelUpdateBodySchema);
  if (input instanceof Response) return input;

  // Look the row up before any math so a bad id is a clean 404.
  const original = await prisma.fuelEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!original) return apiError(ENTRY_NOT_FOUND, 404);

  // Fill in the third money field from the other two. Uses the same
  // deriveFuelAmounts as the fuel POST route and the app itself, so creating
  // and editing a fill-up on the phone round identically.
  const amounts = deriveFuelAmounts({
    gallons: input.gallons,
    pricePerGallon: input.pricePerGallon ?? undefined,
    totalCost: input.totalCost ?? undefined,
  });

  // This entry's own MPG, measured from the previous full fill. The entry is
  // excluded from the history lookup so it can't be its own anchor.
  const stats = await computeTripStats({
    vehicleId,
    newOdometer: input.odometer,
    newGallons: input.gallons,
    newFilledAt: input.filledAt,
    partialFill: input.partialFill,
    missedFill: input.missedFill,
    excludeEntryId: entryId,
  });

  await prisma.fuelEntry.update({
    where: { id: entryId },
    data: {
      filledAt: input.filledAt,
      odometer: input.odometer,
      gallons: input.gallons,
      pricePerGallon: amounts.pricePerGallon ?? null,
      totalCost: amounts.totalCost ?? null,
      station: input.station ?? null,
      partialFill: input.partialFill,
      missedFill: input.missedFill,
      notes: input.notes ?? null,
      tripMiles: stats.tripMiles,
      tripMpg: stats.tripMpg,
    },
  });

  // Keep the linked odometer reading in step.
  await prisma.odometerReading.updateMany({
    where: { sourceId: entryId, source: "fuel" },
    data: { miles: input.odometer, recordedAt: input.filledAt },
  });

  // Recompute downstream from whichever is earlier — the original date or the
  // new one — so entries on both sides of a date move get corrected.
  const recomputeSince = original.filledAt < input.filledAt ? original.filledAt : input.filledAt;
  await recomputeFuelMpgFrom(vehicleId, recomputeSince);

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

  // Delete the linked odometer reading too — keeping it would leave a
  // dangling row pointing nowhere.
  await prisma.odometerReading.deleteMany({ where: { sourceId: entryId, source: "fuel" } });
  await prisma.fuelEntry.delete({ where: { id: entryId } });

  await recomputeFuelMpgFrom(vehicleId, entry.filledAt);

  return Response.json({ ok: true });
}
