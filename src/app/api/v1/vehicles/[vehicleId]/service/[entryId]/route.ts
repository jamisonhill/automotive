import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody, serviceBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { syncOdometerMirror, WRITE_TRANSACTION } from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";
import { deleteReceiptFile } from "@/lib/receipts";
import { syncRemindersWithServiceHistory } from "@/lib/reminder-advance";
import { getServiceTypeById, serviceLabel } from "@/lib/service-types";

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

/** GET → `{ entry }` for the edit screen. Any role can read. */
export async function GET(_req: Request, { params }: RouteContext): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  // Filtering on vehicleId as well as id is the cross-vehicle guard: an entry
  // id from someone else's vehicle simply isn't found.
  const entry = await prisma.serviceEntry.findFirst({ where: { id: entryId, vehicleId } });
  if (!entry) return apiError(ENTRY_NOT_FOUND, 404);

  return Response.json({
    entry: {
      id: entry.id,
      serviceType: entry.serviceType,
      // Human label: the catalog label, or what the user typed for "custom".
      label: serviceLabel(entry.serviceType, entry.customLabel),
      category: entry.category,
      customLabel: entry.customLabel,
      performedAt: entry.performedAt.toISOString(),
      odometer: entry.odometer,
      totalCost: entry.totalCost,
      partsCost: entry.partsCost,
      laborCost: entry.laborCost,
      diy: entry.diy,
      shopName: entry.shopName,
      notes: entry.notes,
    },
  });
}

/**
 * PATCH → edit the entry. Member+. The body is the same as POST and REPLACES
 * the fields it carries (an omitted/null optional field clears that value).
 * Everything the mobile body does NOT carry — receipt, part brand/number,
 * warranty, oil details, symptoms/diagnosis, linked issue — is left untouched.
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
  if (readingChanged && !input.confirmOdometer) {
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
      },
    });

    // Keep the linked odometer reading in step with the new date/mileage
    // (and create it if an older, half-finished save never did).
    await syncOdometerMirror(tx, {
      vehicleId,
      source: "service",
      sourceId: entryId,
      miles: input.odometer,
      recordedAt: input.performedAt,
    });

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
 * DELETE → remove the entry, its odometer reading, and its receipt file.
 * Member+. Reminders that were counting from this entry fall back to the
 * latest remaining entry of the same type (or to "last done unknown").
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

  // Drop the linked odometer reading with the entry, in one transaction, so
  // a failure can't leave a reading that points at nothing.
  await prisma.$transaction([
    prisma.odometerReading.deleteMany({ where: { sourceId: entryId, source: "service" } }),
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

  return Response.json({ ok: true });
}
