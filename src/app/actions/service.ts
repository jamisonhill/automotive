"use server";

import { requireUserId } from "@/lib/session";
import { requireEntryChange } from "@/lib/access";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { prisma } from "@/lib/db";
import { type FormState, validationFailure } from "@/lib/form-state";
import { syncOdometerMirror, WRITE_TRANSACTION } from "@/lib/fuel";
import {
  findOdometerSuspect,
  odometerConfirmed,
  odometerSuspectFormState,
} from "@/lib/odometer-check";
import { deletePhotoFiles, serviceEntryPhotoFiles } from "@/lib/photo-service";
import { requireVehicleOwnership } from "@/lib/queries";
import { deleteReceiptFile, saveReceiptUpload } from "@/lib/receipts";
import { syncRemindersWithServiceHistory } from "@/lib/reminder-advance";
import { formDataToObject, serviceSchema } from "@/lib/validators";

/*
 * Server actions for service entries (routine maintenance, repairs,
 * inspections, modifications, diagnostics).
 *
 * Conventions (mirrors fuel.ts):
 *   - Every write also appends to OdometerReading so the canonical
 *     mileage timeline stays current.
 *   - Receipts are uploaded as a "receipt" form file. We persist only the
 *     filename in receiptPath; the file lives under DATA_DIR/receipts.
 *   - For "custom" service types the user supplies customLabel; for
 *     catalog types we ignore whatever they typed in customLabel.
 */

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/**
 * Pull the receipt file (if any) out of the FormData. Empty file objects
 * (size 0) come from leaving the upload field blank — treat as no file.
 */
function extractReceiptFile(formData: FormData): File | null {
  const f = formData.get("receipt");
  if (!(f instanceof File) || f.size === 0) return null;
  return f;
}

// -----------------------------------------------------------------------------
// Create
// -----------------------------------------------------------------------------
export async function createServiceEntry(
  vehicleId: string,
  _previousState: FormState,
  formData: FormData
): Promise<FormState> {
  await requireVehicleOwnership(vehicleId);
  const actorId = await requireUserId();
  // safeParse (not parse) so bad input comes back to the form as a
  // message instead of throwing and replacing the page with an error.
  const result = serviceSchema.safeParse(formDataToObject(formData));
  if (!result.success) return validationFailure(result.error);
  const parsed = result.data;

  // Odometer sanity (before the receipt is written, so a refused save leaves
  // no orphan file). The form comes back with a "save anyway" checkbox.
  if (!odometerConfirmed(formData)) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: parsed.odometer,
      recordedAt: parsed.performedAt,
      source: "service",
    });
    if (suspect) return odometerSuspectFormState(suspect);
  }

  // Receipt upload is optional. If a file came through, write it before
  // the DB row so receiptPath is populated on the row from the start.
  const receipt = extractReceiptFile(formData);
  const receiptPath = receipt ? await saveReceiptUpload(receipt) : null;

  // Phase 6 (C.2a): the service entry, its odometer mirror, and the reminder
  // advance are three related writes. On SQLite they were serialized by the
  // writer lock; on Postgres (MVCC) a crash or concurrent write between them
  // could leave a service entry with no odometer reading or an un-advanced
  // reminder. Wrap them in one transaction so it's all-or-nothing on both.
  await prisma.$transaction(async (tx) => {
    const created = await tx.serviceEntry.create({
      data: {
        vehicleId,
        // Who logged it: decides who may change it later.
        createdByUserId: actorId,
        category: parsed.category,
        serviceType: parsed.serviceType,
        customLabel:
          parsed.serviceType === "custom" ? parsed.customLabel ?? null : null,
        performedAt: parsed.performedAt,
        odometer: parsed.odometer,

        partBrand: parsed.partBrand ?? null,
        partNumber: parsed.partNumber ?? null,
        partCondition: parsed.partCondition ?? null,
        supplier: parsed.supplier ?? null,

        warrantyMonths: parsed.warrantyMonths ?? null,
        warrantyMiles: parsed.warrantyMiles ?? null,

        partsCost: parsed.partsCost ?? null,
        laborCost: parsed.laborCost ?? null,
        totalCost: parsed.totalCost ?? null,

        diy: parsed.diy,
        shopName: parsed.shopName ?? null,

        symptoms: parsed.symptoms ?? null,
        diagnosis: parsed.diagnosis ?? null,

        oilType: parsed.oilType ?? null,
        oilViscosity: parsed.oilViscosity ?? null,
        oilFilterPart: parsed.oilFilterPart ?? null,
        oilQuarts: parsed.oilQuarts ?? null,

        resolvedIssueId: parsed.resolvedIssueId ?? null,
        notes: parsed.notes ?? null,
        receiptPath,
      },
    });

    // Mirror to the odometer timeline so other views see the latest mileage.
    await tx.odometerReading.create({
      data: {
        vehicleId,
        miles: parsed.odometer,
        recordedAt: parsed.performedAt,
        source: "service",
        sourceId: created.id,
      },
    });

    // Bring matching reminders in step with the history (see
    // src/lib/reminder-advance.ts; custom serviceTypes are skipped inside
    // the helper). Same transaction as the entry itself.
    await syncRemindersWithServiceHistory(
      vehicleId,
      {
        before: null,
        after: {
          serviceType: parsed.serviceType,
          odometer: parsed.odometer,
          performedAt: parsed.performedAt,
        },
      },
      tx
    );
  }, WRITE_TRANSACTION);

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/service`);
  revalidatePath(`/vehicles/${vehicleId}/reminders`);
  redirect(`/vehicles/${vehicleId}/service`);
}

// -----------------------------------------------------------------------------
// Update
// -----------------------------------------------------------------------------
export async function updateServiceEntry(
  vehicleId: string,
  entryId: string,
  _previousState: FormState,
  formData: FormData
): Promise<FormState> {
  await requireVehicleOwnership(vehicleId);
  // safeParse (not parse) so bad input comes back to the form as a
  // message instead of throwing and replacing the page with an error.
  const result = serviceSchema.safeParse(formDataToObject(formData));
  if (!result.success) return validationFailure(result.error);
  const parsed = result.data;

  const original = await prisma.serviceEntry.findUnique({
    where: { id: entryId },
  });
  if (!original || original.vehicleId !== vehicleId) {
    throw new Error("Service entry not found");
  }
  // A member may change only what they logged; the owner, anything.
  await requireEntryChange(vehicleId, original.createdByUserId);

  // Only question the odometer when this edit changes the reading or date.
  const readingChanged =
    parsed.odometer !== original.odometer ||
    parsed.performedAt.getTime() !== original.performedAt.getTime();
  if (readingChanged && !odometerConfirmed(formData)) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: parsed.odometer,
      recordedAt: parsed.performedAt,
      source: "service",
      ownSourceId: entryId,
    });
    if (suspect) return odometerSuspectFormState(suspect);
  }

  // Handle receipt: a new file replaces the old one; "remove" checkbox clears
  // it; otherwise leave the existing receiptPath untouched.
  const newReceipt = extractReceiptFile(formData);
  const removeReceipt = formData.get("removeReceipt") === "on";
  let receiptPath: string | null = original.receiptPath;
  if (newReceipt) {
    receiptPath = await saveReceiptUpload(newReceipt);
    await deleteReceiptFile(original.receiptPath);
  } else if (removeReceipt) {
    await deleteReceiptFile(original.receiptPath);
    receiptPath = null;
  }

  // The entry, its odometer reading and the reminder advance are saved in one
  // transaction (like create): all of it or none of it.
  await prisma.$transaction(async (tx) => {
    await tx.serviceEntry.update({
      where: { id: entryId },
      data: {
        category: parsed.category,
        serviceType: parsed.serviceType,
        customLabel:
          parsed.serviceType === "custom" ? parsed.customLabel ?? null : null,
        performedAt: parsed.performedAt,
        odometer: parsed.odometer,

        partBrand: parsed.partBrand ?? null,
        partNumber: parsed.partNumber ?? null,
        partCondition: parsed.partCondition ?? null,
        supplier: parsed.supplier ?? null,

        warrantyMonths: parsed.warrantyMonths ?? null,
        warrantyMiles: parsed.warrantyMiles ?? null,

        partsCost: parsed.partsCost ?? null,
        laborCost: parsed.laborCost ?? null,
        totalCost: parsed.totalCost ?? null,

        diy: parsed.diy,
        shopName: parsed.shopName ?? null,

        symptoms: parsed.symptoms ?? null,
        diagnosis: parsed.diagnosis ?? null,

        oilType: parsed.oilType ?? null,
        oilViscosity: parsed.oilViscosity ?? null,
        oilFilterPart: parsed.oilFilterPart ?? null,
        oilQuarts: parsed.oilQuarts ?? null,

        resolvedIssueId: parsed.resolvedIssueId ?? null,
        notes: parsed.notes ?? null,
        receiptPath,
      },
    });

    // Update the linked odometer reading to match the new performedAt/odometer
    // (and create it if an older, half-finished save never did).
    await syncOdometerMirror(tx, {
      vehicleId,
      source: "service",
      sourceId: entryId,
      miles: parsed.odometer,
      recordedAt: parsed.performedAt,
    });

    // Re-derive matching reminders from the corrected history, in the same
    // transaction. Passing the entry as it was BEFORE the edit is what lets a
    // fixed typo (185,540 -> 85,540) or a changed service type pull the
    // reminder back.
    await syncRemindersWithServiceHistory(
      vehicleId,
      {
        before: {
          serviceType: original.serviceType,
          odometer: original.odometer,
          performedAt: original.performedAt,
        },
        after: {
          serviceType: parsed.serviceType,
          odometer: parsed.odometer,
          performedAt: parsed.performedAt,
        },
      },
      tx
    );
  }, WRITE_TRANSACTION);

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/service`);
  revalidatePath(`/vehicles/${vehicleId}/reminders`);
  redirect(`/vehicles/${vehicleId}/service`);
}

// -----------------------------------------------------------------------------
// Delete
// -----------------------------------------------------------------------------
export async function deleteServiceEntry(vehicleId: string, entryId: string) {
  await requireVehicleOwnership(vehicleId);
  const entry = await prisma.serviceEntry.findUnique({
    where: { id: entryId },
  });
  if (!entry || entry.vehicleId !== vehicleId) {
    throw new Error("Service entry not found");
  }
  await requireEntryChange(vehicleId, entry.createdByUserId);

  // Note the file names of photos attached from the phone (receipts, before/
  // after shots) while their rows still exist; the files go further down.
  const photoFiles = await serviceEntryPhotoFiles(entryId);

  // Drop the linked odometer reading and the photo rows with the entry, in
  // one transaction, so a failure can't leave a reading or a photo that
  // points at nothing.
  await prisma.$transaction([
    prisma.odometerReading.deleteMany({
      where: { sourceId: entryId, source: "service" },
    }),
    prisma.photo.deleteMany({ where: { serviceEntryId: entryId } }),
    prisma.serviceEntry.delete({ where: { id: entryId } }),
  ]);

  // Any reminder that was counting from this entry falls back to the latest
  // remaining entry of the same type (or to "last done unknown").
  await syncRemindersWithServiceHistory(vehicleId, {
    before: {
      serviceType: entry.serviceType,
      odometer: entry.odometer,
      performedAt: entry.performedAt,
    },
    after: null,
  });

  // Best-effort: remove the receipt file from disk.
  await deleteReceiptFile(entry.receiptPath);
  // Same for the attached photos' files (never throws).
  await deletePhotoFiles(photoFiles);

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/service`);
  revalidatePath(`/vehicles/${vehicleId}/reminders`);
  redirect(`/vehicles/${vehicleId}/service`);
}
