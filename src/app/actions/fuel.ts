"use server";

import { requireEntryChange } from "@/lib/access";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { hasAiConsent } from "@/lib/account";
import { prisma } from "@/lib/db";
import { type FormState, validationFailure } from "@/lib/form-state";
import {
  findDuplicateFuelEntry,
  removeFuelEntry,
  saveFuelEntryEdit,
  saveNewFuelEntry,
} from "@/lib/fuel";
import { pumpOcr, type PumpOcrResult } from "@/lib/ocr";
import { releaseOcrScan, reserveOcrScan } from "@/lib/ocr-quota";
import {
  findOdometerSuspect,
  odometerConfirmed,
  odometerSuspectFormState,
} from "@/lib/odometer-check";
import { requireVehicleOwnership } from "@/lib/queries";
import { rateLimit } from "@/lib/rate-limit";
import { clientIpFromHeaders, ipRateLimitKey } from "@/lib/request-context";
import { requireUserId } from "@/lib/session";
import {
  fuelSchema,
  formDataToObject,
  odometerSchema,
} from "@/lib/validators";

/*
 * Server actions for fuel entries and manual odometer readings.
 *
 * Conventions:
 *   - All writes also append to OdometerReading so the canonical mileage
 *     timeline stays current with no extra effort.
 *   - After a write that affects MPG (create/update/delete fuel entry),
 *     the vehicle's tripMpg values are recomputed so historical numbers stay
 *     accurate even when entries are added out of order.
 *   - The actual saving is done by src/lib/fuel.ts — the SAME functions the
 *     phone API calls. They round the money fields the one shared way
 *     (deriveFuelAmounts) and do the entry + odometer row + MPG recompute in
 *     one transaction. This file used to do its own `totalCost / gallons`
 *     with no rounding, so $40.00 over 13.3 gallons was stored as
 *     3.007518796992481 on the web and 3.008 from the phone.
 *   - An odometer reading that doesn't fit its neighbors by date sends the
 *     form back with a "save anyway" checkbox instead of saving
 *     (src/lib/odometer-check.ts).
 */

// -----------------------------------------------------------------------------
// Create fuel entry
// -----------------------------------------------------------------------------
export async function createFuelEntry(
  vehicleId: string,
  _previousState: FormState,
  formData: FormData
): Promise<FormState> {
  await requireVehicleOwnership(vehicleId);
  // safeParse (not parse) so bad input comes back to the form as a
  // message instead of throwing and replacing the page with an error.
  const result = fuelSchema.safeParse(formDataToObject(formData));
  if (!result.success) return validationFailure(result.error);
  const parsed = result.data;

  // A double-submitted form (same minute, odometer and gallons) is the same
  // fill-up, not a second one — go straight to the list.
  const duplicateId = await findDuplicateFuelEntry(vehicleId, parsed);

  if (!duplicateId) {
    if (!odometerConfirmed(formData)) {
      const suspect = await findOdometerSuspect({
        vehicleId,
        miles: parsed.odometer,
        recordedAt: parsed.filledAt,
        source: "fuel",
      });
      if (suspect) return odometerSuspectFormState(suspect);
    }

    // Entry + odometer row + MPG recompute, all or nothing.
    const entryId = await saveNewFuelEntry(vehicleId, { ...parsed, octane: parsed.octane ?? null });
    // Who logged it: decides who may change it later.
    await prisma.fuelEntry.update({ where: { id: entryId }, data: { createdByUserId: await requireUserId() } });
  }

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/fuel`);
  redirect(`/vehicles/${vehicleId}/fuel`);
}

// -----------------------------------------------------------------------------
// Update fuel entry
// -----------------------------------------------------------------------------
export async function updateFuelEntry(
  vehicleId: string,
  entryId: string,
  _previousState: FormState,
  formData: FormData
): Promise<FormState> {
  await requireVehicleOwnership(vehicleId);
  // safeParse (not parse) so bad input comes back to the form as a
  // message instead of throwing and replacing the page with an error.
  const result = fuelSchema.safeParse(formDataToObject(formData));
  if (!result.success) return validationFailure(result.error);
  const parsed = result.data;

  // Find the original first so a bad id is a clear error.
  const original = await prisma.fuelEntry.findUnique({
    where: { id: entryId },
  });
  if (!original || original.vehicleId !== vehicleId) {
    throw new Error("Fuel entry not found");
  }
  // A member may change only what they logged; the owner, anything.
  await requireEntryChange(vehicleId, original.createdByUserId);

  // Only question the odometer when this edit changes the reading or its
  // date — fixing a price on an old entry shouldn't raise a warning.
  const readingChanged =
    parsed.odometer !== original.odometer ||
    parsed.filledAt.getTime() !== original.filledAt.getTime();
  if (readingChanged && !odometerConfirmed(formData)) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: parsed.odometer,
      recordedAt: parsed.filledAt,
      source: "fuel",
      ownSourceId: entryId,
    });
    if (suspect) return odometerSuspectFormState(suspect);
  }

  // Entry + odometer row + MPG recompute, all or nothing. The web form shows
  // octane, so a blank there means "clear it" (null), not "leave it".
  await saveFuelEntryEdit(vehicleId, entryId, {
    ...parsed,
    octane: parsed.octane ?? null,
  });

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/fuel`);
  redirect(`/vehicles/${vehicleId}/fuel`);
}

// -----------------------------------------------------------------------------
// Delete fuel entry
// -----------------------------------------------------------------------------
export async function deleteFuelEntry(vehicleId: string, entryId: string) {
  await requireVehicleOwnership(vehicleId);
  const entry = await prisma.fuelEntry.findUnique({ where: { id: entryId } });
  if (!entry || entry.vehicleId !== vehicleId) {
    throw new Error("Fuel entry not found");
  }
  await requireEntryChange(vehicleId, entry.createdByUserId);

  // One transaction: the entry, its odometer reading (keeping it would
  // leave a dangling row pointing nowhere) and the MPG recompute.
  await removeFuelEntry(vehicleId, entryId);

  revalidatePath(`/vehicles/${vehicleId}`);
  revalidatePath(`/vehicles/${vehicleId}/fuel`);
  redirect(`/vehicles/${vehicleId}/fuel`);
}

// -----------------------------------------------------------------------------
// OCR a pump-screen photo. Returns the extracted values for the client to
// review before saving the actual fuel entry. Photo is NOT persisted.
//
// The scan sends the photo to Anthropic (a third-party AI provider), so it is
// only allowed once the person has explicitly agreed (User.aiConsentAt) — the
// same rule POST /api/v1/ocr/fuel enforces for the phone app. Without consent
// this returns `code: "ai_consent_required"` and NOTHING is sent anywhere; the
// fuel form turns that into its consent step. Enforced here on the server, not
// just in the form, so a stale tab or a hand-made request can't skip it.
//
// Each scan costs real money, so the web follows the same limits as the phone:
// one shared monthly quota per person (free 3 / Pro 200, see lib/ocr-quota)
// and one shared hourly limit per IP address. Scanning on both devices draws
// from the same allowance.
// -----------------------------------------------------------------------------
export async function extractPumpData(formData: FormData): Promise<
  | { ok: true; data: PumpOcrResult }
  | { ok: false; error: string; code?: "ai_consent_required" }
> {
  // OCR doesn't read or write user-scoped data, but it does consume our
  // Anthropic budget. Require a session so anonymous traffic can't drain it.
  const userId = await requireUserId();

  // Consent check FIRST — before the photo is even read out of the request.
  if (!(await hasAiConsent(userId))) {
    return {
      ok: false,
      code: "ai_consent_required",
      error: "Scanning sends your photo to Anthropic. Allow scanning to use it.",
    };
  }

  // Burst limit per IP address. The key and numbers match POST
  // /api/v1/ocr/fuel, so the website and the phone app share one budget.
  const ipKey = ipRateLimitKey(clientIpFromHeaders(await headers()));
  if (!rateLimit(`ocr:ip:${ipKey}`, 30, 60 * 60 * 1000).ok) {
    return { ok: false, error: "Too many scans. Try again later, or type the numbers in." };
  }

  const file = formData.get("photo");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: "No photo uploaded." };
  }

  // Cap incoming bytes — we already resize on the client to ~1280px JPEG,
  // so this is just a defensive ceiling for malformed clients.
  if (file.size > 8 * 1024 * 1024) {
    return { ok: false, error: "Photo too large for OCR (8MB max)." };
  }

  const allowed: Array<"image/jpeg" | "image/png" | "image/webp"> = [
    "image/jpeg",
    "image/png",
    "image/webp",
  ];
  const mediaType = allowed.find((m) => m === file.type);
  if (!mediaType) {
    return {
      ok: false,
      error: `Unsupported image type: ${file.type}. Use JPEG, PNG, or WebP.`,
    };
  }

  // Reserve one scan BEFORE the paid model call. Counting and recording happen
  // in one transaction, so several requests sent at once can't all slip under
  // the limit. This comes after the file checks so a bad file costs nothing.
  const reservation = await reserveOcrScan(userId);
  if (!reservation.ok) {
    return {
      ok: false,
      error: `You've used all ${reservation.limit} of your scans for this month. You can still type the numbers in.`,
    };
  }

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const base64 = buffer.toString("base64");
    const result = await pumpOcr(base64, mediaType);
    return { ok: true, data: result };
  } catch (err) {
    // The scan failed (model outage, unreadable reply), so give the
    // reservation back: a failure must not use up someone's quota.
    await releaseOcrScan(reservation.reservationId);
    const message = err instanceof Error ? err.message : "OCR failed.";
    return { ok: false, error: message };
  }
}

// -----------------------------------------------------------------------------
// Manual odometer reading (between fills/services)
// -----------------------------------------------------------------------------
//
// Not wired to a form today (no page calls it), but kept working and held to
// the same rules as the API's POST /odometer: validated, and a reading that
// doesn't fit its neighbors by date is refused unless the form carries
// confirmOdometer=on. What could go wrong: it throws on bad input (there is
// no form to hand a message back to), which shows the app's error screen.
export async function logOdometer(vehicleId: string, formData: FormData) {
  await requireVehicleOwnership(vehicleId);
  const parsed = odometerSchema.parse(formDataToObject(formData));

  if (!odometerConfirmed(formData)) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: parsed.miles,
      recordedAt: parsed.recordedAt,
      source: "manual",
    });
    if (suspect) throw new Error(suspect.message);
  }

  await prisma.odometerReading.create({
    data: {
      vehicleId,
      miles: parsed.miles,
      recordedAt: parsed.recordedAt,
      source: "manual",
    },
  });

  revalidatePath(`/vehicles/${vehicleId}`);
}
