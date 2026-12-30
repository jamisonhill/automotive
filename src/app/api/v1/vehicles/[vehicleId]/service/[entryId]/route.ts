import { canMutateEntry, resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody, serviceBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { syncOdometerMirror, WRITE_TRANSACTION } from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";
import { deletePhotoFiles, serviceEntryPhotoFiles } from "@/lib/photo-service";
import { deleteReceiptFile } from "@/lib/receipts";
import { syncRemindersWithServiceHistory } from "@/lib/reminder-advance";
import { ENTRY_PHOTOS, serviceEntryJson } from "@/lib/service-entry-json";
import { getServiceTypeById } from "@/lib/service-types";

/*
 * /api/v1/vehicles/:vehicleId/service/:entryId — read, edit, delete one
 * service entry. Mirrors the web updateServiceEntry / deleteServiceEntry
 * actions in src/app/actions/service.ts.
 *
 * Two different 404s on purpose:
 *   - no access to the vehicle → plain "Not found" (identical to a vehicle
 *     that doesn't exist, so existence never leaks);
 *   - vehicle is fine but the entry id is unknown, or belongs to a DIFFERENT
 *     vehicle → `{ ok: false, message }`.
 */

type RouteContext = { params: Promise<{ vehicleId: string; entryId: string }> };

const ENTRY_NOT_FOUND = "Service entry not found.";

/**
 * GET → `{ entry }` for the edit screen. Any role can read.
 *
 * The entry's shape (including the part/oil details and the list of attached
 * photos) is built by serviceEntryJson — the same function GET .../service/last
 * uses, so the two always match.
 */
export async function GET(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  // Filtering on vehicleId as well as id is the cross-vehicle guard: an entry
  // id from someone else's vehicle simply isn't found.
  const entry = await prisma.serviceEntry.findFirst({
    where: { id: entryId, vehicleId },
    include: { photos: ENTRY_PHOTOS },
  });
  if (!entry) return apiError(ENTRY_NOT_FOUND, 404);

  return Response.json({ entry: serviceEntryJson(entry) });
}

/**
 * PATCH → edit the entry. Member+. The body is the same as POST (minus
 * `clientId`). Two groups of fields behave differently, on purpose:
 *
 *   - The original fields (customLabel, the three costs, diy, shopName,
 *     notes): the body REPLACES them — leaving one out, or sending null,
 *     clears that value.
 *   - The six detail fields (partBrand, partNumber, oilType, oilViscosity,
 *     oilFilterPart, oilQuarts): a key that is ABSENT leaves the stored value
 *     alone; null or "" clears it; a value replaces it. An older build of the
 *     phone app doesn't know these fields and so never sends them — it must
 *     not erase what the web form saved.
 *
 * Everything the mobile body does not carry at all — receipt, part condition,
 * supplier, warranty, symptoms/diagnosis, linked issue — is left untouched.
 *
 * The entry, its odometer reading and the reminder advance are saved in ONE
 * transaction, like POST: a failure between them used to leave the mileage
 * timeline or the reminder out of step with the entry.
 *
 * If the edit changes the odometer or the date and the new reading doesn't
 * fit the readings around it → 400 `code: "odometer_suspect"`; send
 * `"confirmOdometer": true` to save anyway.
 */
export async function PATCH(req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const input = await parseJsonBody(req, serviceBodySchema);
  if (input instanceof Response) return input;

  const original = await prisma.serviceEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!original) return apiError(ENTRY_NOT_FOUND, 404);
  // A member may change only what they logged; the owner, anything.
  if (!canMutateEntry(access.role, original.createdByUserId, auth.userId)) {
    return Response.json(
      { ok: false, code: "not_yours", message: "Only the person who logged this, or the vehicle's owner, can change it." },
      { status: 403 },
    );
  }

  // The client doesn't send a category. If the service type didn't change,
  // keep the stored category (the web form lets the user pick one that
  // differs from the catalog default — don't silently undo that). If the type
  // DID change, take the new type's catalog category.
  const category =
    input.serviceType === original.serviceType
      ? original.category
      : getServiceTypeById(input.serviceType)?.category ?? "routine";

  const readingChanged =
    input.odometer !== original.odometer || input.performedAt.getTime() !== original.performedAt.getTime();
  // A trailer's service logged at 0 has no odometer reading (see the create route).
  const noReading = access.vehicle.kind === "trailer" && input.odometer === 0;
  if (readingChanged && !input.confirmOdometer && !noReading) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: input.odometer,
      recordedAt: input.performedAt,
      source: "service",
      ownSourceId: entryId,
    });
    if (suspect) return odometerSuspectResponse(suspect, input.odometer);
  }

  await prisma.$transaction(async (tx) => {
    await tx.serviceEntry.update({
      where: { id: entryId },
      data: {
        category,
        serviceType: input.serviceType,
        customLabel: input.serviceType === "custom" ? input.customLabel ?? null : null,
        performedAt: input.performedAt,
        odometer: input.odometer,
        partsCost: input.partsCost ?? null,
        laborCost: input.laborCost ?? null,
        totalCost: input.totalCost ?? null,
        diy: input.diy,
        shopName: input.shopName ?? null,
        notes: input.notes ?? null,
        // Absent leaves the hours alone; null clears them.
        engineHours: input.engineHours,
        // Detail fields, passed through exactly as parsed (no `?? null`):
        // Prisma skips a column whose value is `undefined` (key absent from
        // the body), writes NULL for `null`, and saves anything else.
        partBrand: input.partBrand,
        partNumber: input.partNumber,
        oilType: input.oilType,
        oilViscosity: input.oilViscosity,
        oilFilterPart: input.oilFilterPart,
        oilQuarts: input.oilQuarts,
      },
    });

    // Keep the linked odometer reading in step with the new date/mileage
    // (and create it if an older, half-finished save never did).
    if (noReading) {
      await tx.odometerReading.deleteMany({ where: { sourceId: entryId, source: "service" } });
    } else {
      await syncOdometerMirror(tx, {
        vehicleId,
        source: "service",
        sourceId: entryId,
        miles: input.odometer,
        recordedAt: input.performedAt,
      });
    }

    // Re-derive the matching reminders from the corrected history, in the
    // same transaction. Passing the entry as it was BEFORE the edit is what
    // lets a fixed typo (185,540 -> 85,540) or a changed service type pull
    // the reminder back.
    await syncRemindersWithServiceHistory(
      vehicleId,
      {
        before: { serviceType: original.serviceType, odometer: original.odometer, performedAt: original.performedAt },
        after: { serviceType: input.serviceType, odometer: input.odometer, performedAt: input.performedAt },
      },
      tx,
    );
  }, WRITE_TRANSACTION);

  return Response.json({ ok: true });
}

/**
 * DELETE → remove the entry, its odometer reading, its attached photos (rows
 * and files) and its receipt file. Member+. Reminders that were counting from
 * this entry fall back to the latest remaining entry of the same type (or to
 * "last done unknown").
 */
export async function DELETE(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const entry = await prisma.serviceEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!entry) return apiError(ENTRY_NOT_FOUND, 404);
  if (!canMutateEntry(access.role, entry.createdByUserId, auth.userId)) {
    return Response.json(
      { ok: false, code: "not_yours", message: "Only the person who logged this, or the vehicle's owner, can change it." },
      { status: 403 },
    );
  }

  // Note the attached photos' file names while their rows still exist; the
  // files are removed further down, after the rows are gone.
  const photoFiles = await serviceEntryPhotoFiles(entryId);

  // Drop the linked odometer reading and the photo rows with the entry, in
  // one transaction, so a failure can't leave a reading or a photo that
  // points at nothing. (The database would remove the photo rows by itself —
  // Photo.serviceEntry is "onDelete: Cascade" — but saying it here keeps that
  // from depending on a database setting.)
  await prisma.$transaction([
    prisma.odometerReading.deleteMany({ where: { sourceId: entryId, source: "service" } }),
    prisma.photo.deleteMany({ where: { serviceEntryId: entryId } }),
    prisma.serviceEntry.delete({ where: { id: entryId } }),
  ]);

  // The entry is gone: any reminder that was counting from it must stop
  // (think of an entry logged on the wrong vehicle and then deleted).
  await syncRemindersWithServiceHistory(vehicleId, {
    before: { serviceType: entry.serviceType, odometer: entry.odometer, performedAt: entry.performedAt },
    after: null,
  });

  // Best-effort: remove the receipt file from disk (never throws).
  await deleteReceiptFile(entry.receiptPath);
  // Same for the photos' files. Before this they were left on the server for
  // good: the rows were gone, so nothing knew the files existed.
  await deletePhotoFiles(photoFiles);

  return Response.json({ ok: true });
}
