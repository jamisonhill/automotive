import { jurisdiction, workVehicleFields } from "./work-rules";
import { z } from "zod";

import {
  eventDate,
  fuelCostRule,
  gallonsRule,
  LIMITS,
  octaneRule,
  odometerRule,
  OIL_TYPES,
  oilQuartsRule,
  pricePerGallonRule,
  serviceCostRule,
} from "./field-rules";

/*
 * Zod schemas for the JSON bodies of the mobile API (/api/v1/*).
 *
 * These sit alongside src/lib/validators.ts, which holds the FORM schemas the
 * web server actions use. The two are deliberately separate:
 *
 *   - Form fields all arrive as strings ("on", "42", ""), so the form schemas
 *     coerce. JSON already carries real numbers and booleans, so these schemas
 *     are strict — a string where a number belongs is a 400, not a guess.
 *   - In JSON an optional field may be left out OR sent as an explicit null.
 *     Both mean "no value" here (see `nullable` below).
 *
 * The rules (required fields, minimums, "custom needs a label", "a reminder
 * needs an interval") are the same ones the web forms enforce, and the LIMITS
 * (largest odometer, gallons, cost, octane range, "not in the future") come
 * from ./field-rules, which the web form schemas use too.
 *
 * `confirmOdometer` on the fuel, service and odometer bodies is the override
 * for the odometer sanity check — see src/lib/odometer-check.ts.
 */

// -----------------------------------------------------------------------------
// Building blocks
// -----------------------------------------------------------------------------

/** Largest odometer / mileage value we accept (same cap as POST /vehicles). */
const MAX_MILES = LIMITS.maxOdometer;

/**
 * Make a field optional AND treat an explicit JSON null as "not sent".
 * Swift's JSONEncoder (and many others) emit null for an empty optional, so
 * the API must not reject it.
 */
function nullable<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((value) => (value === null ? undefined : value), schema.optional());
}

/** A boolean flag that falls back to `fallback` when omitted or null. */
function flag(fallback: boolean) {
  return z.preprocess((value) => (value === null ? undefined : value), z.boolean().default(fallback));
}

/**
 * A date sent as an ISO 8601 string ("2026-03-01" or "2026-03-01T15:04:05Z").
 * We insist on a string first: plain z.coerce.date() would happily turn null
 * or `true` into a 1970 date, which is never what the caller meant.
 */
const isoDate = z
  .string({ required_error: "A date is required.", invalid_type_error: "Dates must be ISO 8601 strings." })
  .trim()
  .min(1, "A date is required.")
  .pipe(z.coerce.date({ errorMap: () => ({ message: "Invalid date." }) }));

/** Optional free text: trimmed, and a blank string counts as "no value". */
function optionalText(maxLength: number) {
  return z.preprocess(
    (value) => (value === null || (typeof value === "string" && value.trim() === "") ? undefined : value),
    z.string().trim().max(maxLength).optional(),
  );
}

const miles = odometerRule(z.number());
const serviceCost = serviceCostRule(z.number());

/**
 * `"confirmOdometer": true` = "I know this odometer reading looks wrong
 * (lower than the last one, or a huge jump) — save it anyway."
 */
const confirmOdometer = flag(false);

// -----------------------------------------------------------------------------
// Service entry — POST and PATCH bodies. Same fields and rules; POST adds
// `clientId` (the phone's own id for the entry, used to make retries safe).
// -----------------------------------------------------------------------------

/**
 * A "detail" field that can tell three cases apart, which the PATCH needs:
 *
 *   key absent from the body  -> undefined  ("I don't know this field" —
 *                                            leave the stored value alone)
 *   null, or a blank string   -> null       ("clear it")
 *   a value                   -> the value  ("replace it")
 *
 * Why not `optionalText` / `nullable` above: those turn null into undefined,
 * so "clear it" and "don't touch it" would look the same. An older build of
 * the phone app that has never heard of, say, `oilViscosity` simply doesn't
 * send the key, and must not wipe what the web form saved.
 *
 * On POST there is nothing stored yet, so undefined and null both end up as
 * null in the database.
 */
function clearable<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? null : value),
    schema.nullable().optional(),
  );
}

/** A clearable free-text detail field, trimmed, at most `maxLength` characters. */
const clearableText = (maxLength: number) => clearable(z.string().trim().max(maxLength));

/**
 * The six detail fields. Exported as a list so the routes and the tests name
 * them in one place.
 */
export const SERVICE_DETAIL_FIELDS = [
  "partBrand",
  "partNumber",
  "oilViscosity",
  "oilType",
  "oilFilterPart",
  "oilQuarts",
] as const;

const serviceFields = {
  serviceType: z.string().trim().min(1, "Service type is required").max(60),
  // Required when serviceType === "custom" — checked in requireCustomLabel below.
  customLabel: optionalText(120),
  performedAt: eventDate,
  odometer: miles,
  confirmOdometer,
  totalCost: nullable(serviceCost),
  partsCost: nullable(serviceCost),
  laborCost: nullable(serviceCost),
  diy: flag(false),
  shopName: optionalText(120),
  notes: optionalText(5000),

  // --- Detail fields (absent = leave alone, null/"" = clear, value = set) ---
  partBrand: clearableText(120),
  partNumber: clearableText(120),
  oilViscosity: clearableText(20), // e.g. "0W-20"
  // Only the types the web form's drop-down knows. Anything else would be
  // saved but then show as blank on the web, so it is refused here instead.
  oilType: clearable(
    z.enum(OIL_TYPES, {
      errorMap: () => ({ message: `Must be one of: ${OIL_TYPES.join(", ")}.` }),
    }),
  ),
  oilFilterPart: clearableText(120),
  oilQuarts: clearable(oilQuartsRule(z.number())),
  // The engine-hours meter when the work was done (optional; hours reminders
  // count from it).
  engineHours: clearable(z.number().min(0).max(1_000_000)),
};

/**
 * Same rule (and message) as the web form: a "custom" row with no label
 * would show up as just "Custom" with no clue what the work was.
 */
function requireCustomLabel(value: { serviceType: string; customLabel?: string }, ctx: z.RefinementCtx) {
  if (value.serviceType === "custom" && !value.customLabel) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Custom label is required when service type is 'custom'.",
      path: ["customLabel"],
    });
  }
}

/** PATCH body. (A `clientId` sent here is ignored — an entry's id never changes.) */
export const serviceBodySchema = z.object(serviceFields).superRefine(requireCustomLabel);

/** POST body: everything above plus the optional retry token. */
export const serviceCreateBodySchema = z
  .object({
    ...serviceFields,
    clientId: nullable(z.string().min(1).max(100)),
  })
  .superRefine(requireCustomLabel);

export type ServiceBody = z.infer<typeof serviceBodySchema>;

// -----------------------------------------------------------------------------
// Fuel entry — POST and PATCH bodies. Same fields and rules; POST adds the
// two things only a new entry has: `octane` (the phone's edit screen doesn't
// show it, so PATCH leaves the stored value alone) and `clientId` (the
// phone's own id for the entry, used to make retries safe).
// -----------------------------------------------------------------------------
const fuelFields = {
  filledAt: eventDate,
  odometer: miles,
  gallons: gallonsRule(z.number()),
  pricePerGallon: nullable(pricePerGallonRule(z.number())),
  totalCost: nullable(fuelCostRule(z.number())),
  station: optionalText(120),
  partialFill: flag(false),
  missedFill: flag(false),
  notes: optionalText(1000),
  confirmOdometer,
  // Where it was bought. Kept only for work vehicles; ignored otherwise.
  state: jurisdiction.optional(),
};

export const fuelUpdateBodySchema = z.object(fuelFields);

export const fuelCreateBodySchema = z.object({
  ...fuelFields,
  octane: nullable(octaneRule(z.number())),
  clientId: nullable(z.string().min(1).max(200)),
});

export type FuelUpdateBody = z.infer<typeof fuelUpdateBodySchema>;

// -----------------------------------------------------------------------------
// Reminder — POST and PATCH share one body
// -----------------------------------------------------------------------------
export const reminderBodySchema = z
  .object({
    label: z.string().trim().min(1, "Label is required").max(120),
    serviceType: optionalText(60),
    intervalMiles: nullable(z.number().int().min(1).max(MAX_MILES)),
    intervalMonths: nullable(z.number().int().min(1).max(1200)),
    // Engine hours between services, and the hours it was last done at.
    intervalHours: nullable(z.number().int().min(1).max(100_000)),
    lastDoneHours: nullable(z.number().min(0).max(1_000_000)),
    // Sent by app builds that know about hours: true or false says the hours
    // fields above are the whole truth. Absent (older builds) means "leave the
    // reminder's hours as they are" when it is edited.
    tracksHours: z.boolean().optional(),
    lastDoneMiles: nullable(miles),
    lastDoneAt: nullable(isoDate),
    isActive: flag(true),
    notes: optionalText(5000),
  })
  .superRefine((value, ctx) => {
    // A reminder with no interval has no due-date math — same rule and
    // message as the web form.
    if (value.intervalMiles == null && value.intervalMonths == null && value.intervalHours == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Set at least one interval (miles, months or hours).",
        path: ["intervalMiles"],
      });
    }
  });

export type ReminderBody = z.infer<typeof reminderBodySchema>;

/** POST .../reminders/:id/complete — both fields optional. */
export const reminderCompleteBodySchema = z.object({
  doneAt: nullable(isoDate),
  miles: nullable(miles),
});

// -----------------------------------------------------------------------------
// Manual odometer reading
// -----------------------------------------------------------------------------
export const odometerBodySchema = z.object({
  miles,
  recordedAt: nullable(eventDate),
  confirmOdometer,
});

/**
 * A VIN or serial number. Spaces and hyphens are dropped and letters are
 * upper-cased, so "1ft-fw1e5 0nfa" saves as "1FTFW1E50NFA". Up to 17 letters
 * and numbers: modern VINs are exactly 17, but older vehicles and many
 * trailers carry a shorter serial, so a shorter one is accepted.
 * Absent leaves the saved value alone; null or "" clears it.
 */
export const vinField = z.preprocess(
  (value) => (typeof value === "string" ? value.replace(/[\s-]/g, "").toUpperCase() : value),
  z
    .union([z.literal(""), z.string().regex(/^[A-Z0-9]{1,17}$/, "A VIN has up to 17 letters and numbers.")])
    .nullable()
    .optional(),
);

// -----------------------------------------------------------------------------
// Vehicle edit — only the five fields the mobile edit screen shows
// -----------------------------------------------------------------------------
export const vehicleUpdateBodySchema = z.object({
  // Empty string or null clears the nickname / trim (optionalText maps both
  // to undefined, and the route stores undefined as null).
  nickname: optionalText(60),
  year: z.number().int().min(1900).max(2100),
  make: z.string().trim().min(1, "Make is required").max(60),
  model: z.string().trim().min(1, "Model is required").max(60),
  trim: optionalText(60),
  vin: vinField,
  // For a trailer: the vehicle that usually pulls it. Absent leaves it alone;
  // null clears it. Checked against the owner's own vehicles in the route.
  towedByVehicleId: z.string().min(1).max(64).nullable().optional(),
  // The work fields (lib/work-rules.ts). Each is optional and left alone when
  // absent, which is how every build before 7 sends this request.
  ...workVehicleFields,
});

// -----------------------------------------------------------------------------
// Request helpers shared by the routes
// -----------------------------------------------------------------------------

/** The API's error envelope: `{ ok: false, message }` with the given status. */
export function apiError(message: string, status: 400 | 404): Response {
  return Response.json({ ok: false, message }, { status });
}

/**
 * Read the request body as JSON and validate it against `schema`.
 *
 * Returns the parsed data, or a ready-to-return 400 Response. Callers use the
 * same "instanceof Response" check as apiAuth():
 *
 *   const body = await parseJsonBody(req, serviceBodySchema);
 *   if (body instanceof Response) return body;
 *
 * What can go wrong: the body isn't JSON at all (empty, truncated, HTML from a
 * proxy) → "Invalid request."; or it is JSON but breaks a rule → the first
 * zod issue, prefixed with the field name so the client developer can tell
 * WHICH field was wrong ("odometer: Expected number, received string").
 *
 * `allowEmpty` is for endpoints whose body is entirely optional (reminder
 * "complete"): a missing body is treated as `{}` instead of an error.
 */
export async function parseJsonBody<Schema extends z.ZodTypeAny>(
  req: Request,
  schema: Schema,
  options: { allowEmpty?: boolean } = {},
): Promise<z.infer<Schema> | Response> {
  let raw: unknown;
  try {
    const text = await req.text();
    raw = text.trim() === "" && options.allowEmpty ? {} : JSON.parse(text);
  } catch {
    return apiError("Invalid request.", 400);
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // Our own superRefine messages already read as full sentences; zod's
    // built-in ones ("Required") need the field name to be useful.
    const field = issue?.path.join(".");
    const message = !issue
      ? "Invalid request."
      : issue.code === z.ZodIssueCode.custom || !field
        ? issue.message
        : `${field}: ${issue.message}`;
    return apiError(message, 400);
  }
  return parsed.data;
}
