import { prisma } from "@/lib/db";
import type { FormState } from "@/lib/form-state";
import { checkOdometerReading, type OdometerSuspect, type Reading } from "@/lib/odometer-sanity";

/*
 * Odometer sanity check — the database half.
 *
 * Looks up the readings on either side (by date) of a reading that is about
 * to be saved and asks the pure rule in odometer-sanity.ts whether the new
 * one fits. Used by every fuel, service and manual-odometer write, phone API
 * and web alike.
 *
 * A suspect reading is REFUSED, not silently fixed: the write returns
 * HTTP 400 with `code: "odometer_suspect"` (or, on the web, the form comes
 * back with a "Save anyway" checkbox). Sending the same request again with
 * `confirmOdometer: true` saves it. People do have legitimate reasons — a
 * replacement instrument cluster, or correcting an earlier mistake.
 *
 * What could go wrong: the check and the save are two steps, so two saves at
 * the same instant could each pass the check against the other's absence.
 * That is harmless — nothing breaks, the reading is merely unchecked.
 */

export const ODOMETER_SUSPECT_CODE = "odometer_suspect";

/** Name of the override flag: JSON body field and web form field alike. */
export const CONFIRM_ODOMETER_FIELD = "confirmOdometer";

interface CheckArgs {
  vehicleId: string;
  miles: number;
  recordedAt: Date;
  /** Where the new reading comes from ("fuel", "service", "manual"). */
  source: string;
  /**
   * When EDITING an entry: its id, so its own existing odometer row isn't
   * treated as a neighbor of itself.
   */
  ownSourceId?: string;
}

/** Returns null when the reading fits its neighbors, else what is wrong. */
export async function findOdometerSuspect(args: CheckArgs): Promise<OdometerSuspect | null> {
  // Skip the entry's own mirror row. Manual readings have no sourceId (null),
  // and in SQL "null is not equal to X" is neither true nor false, so they
  // have to be let through explicitly.
  const notOwnRow = args.ownSourceId
    ? { OR: [{ sourceId: null }, { sourceId: { not: args.ownSourceId } }] }
    : {};
  const select = { miles: true, recordedAt: true, source: true } as const;

  const [previous, next] = await Promise.all([
    prisma.odometerReading.findFirst({
      where: { vehicleId: args.vehicleId, recordedAt: { lte: args.recordedAt }, ...notOwnRow },
      orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
      select,
    }),
    prisma.odometerReading.findFirst({
      where: { vehicleId: args.vehicleId, recordedAt: { gt: args.recordedAt }, ...notOwnRow },
      orderBy: [{ recordedAt: "asc" }, { createdAt: "asc" }],
      select,
    }),
  ]);

  return checkOdometerReading(
    { miles: args.miles, recordedAt: args.recordedAt, source: args.source },
    previous,
    next,
  );
}

const readingJson = (reading: Reading | null) =>
  reading ? { miles: reading.miles, recordedAt: reading.recordedAt.toISOString() } : null;

/**
 * The API's answer for a suspect reading. HTTP 400 with:
 *
 *   {
 *     "ok": false,
 *     "code": "odometer_suspect",
 *     "reason": "lower_than_previous" | "higher_than_next" | "jump_too_large",
 *     "message": "That's lower than your last reading (85,540).",
 *     "odometer": 58540,
 *     "previous": { "miles": 85540, "recordedAt": "2026-12-01T15:00:00.000Z" } | null,
 *     "next": { "miles": ..., "recordedAt": "..." } | null
 *   }
 *
 * The client shows the message plus "Save anyway?" and, on yes, repeats the
 * request with "confirmOdometer": true.
 */
export function odometerSuspectResponse(suspect: OdometerSuspect, miles: number): Response {
  return Response.json(
    {
      ok: false,
      code: ODOMETER_SUSPECT_CODE,
      reason: suspect.reason,
      message: suspect.message,
      odometer: miles,
      previous: readingJson(suspect.previous),
      next: readingJson(suspect.next),
    },
    { status: 400 },
  );
}

/**
 * The web forms' answer for a suspect reading: the form comes back with the
 * message and a "Save anyway" checkbox (rendered by <ActionForm>).
 * `fieldName` is the input to mark red ("odometer" or "miles").
 */
export function odometerSuspectFormState(suspect: OdometerSuspect, fieldName = "odometer"): FormState {
  return {
    message: "Not saved yet. Please check the odometer:",
    errors: [suspect.message],
    fieldErrors: { [fieldName]: suspect.message },
    confirm: {
      field: CONFIRM_ODOMETER_FIELD,
      label: "This reading is correct — save anyway",
    },
  };
}

/** Reads the web forms' "Save anyway" checkbox. */
export function odometerConfirmed(formData: FormData): boolean {
  const value = formData.get(CONFIRM_ODOMETER_FIELD);
  return value === "on" || value === "true";
}
