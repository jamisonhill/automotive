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
 * Zod schemas for forms.
 *
 * FormData fields all arrive as strings (or undefined). These helpers
 * normalize them:
 *
 *   blankToUndef → empty strings and nulls become undefined, so .optional()
 *                  Just Works on every field where the user might leave it blank.
 *
 *   z.coerce.number / z.coerce.date → handle string-to-typed conversion for
 *                                     the actual value once it's not blank.
 *
 * Schemas are used both server-side (in server actions) so client and server
 * stay in lockstep.
 *
 * The LIMITS (largest odometer, gallons, cost, octane range, "not in the
 * future") come from ./field-rules, which the phone API's schemas in
 * api-validators.ts use too — so the web and the phone accept and refuse
 * exactly the same values.
 *
 * DATES. The date inputs on the fuel, service, tire, pressure and tread forms
 * are converted to a full UTC instant in the BROWSER before submit (see
 * src/components/local-date-field.tsx), and `whenField` below refuses a
 * date-time that has no time zone. The server never has to guess which zone
 * "2026-12-20T23:00" was typed in.
 */

const blankToUndef = (v: unknown) =>
  typeof v === "string" && v.trim() === "" ? undefined : v ?? undefined;

const optStr = z.preprocess(blankToUndef, z.string().optional());
// Every whole-number column in the database is a 32-bit integer (max about
// 2.1 billion). Without an upper bound a typo like 99999999999 passes
// validation and then crashes the save. 5,000,000 is far above any real
// mileage, month count or rating and far below the column's limit.
const optInt = z.preprocess(
  blankToUndef,
  z.coerce.number().int().min(-LIMITS.maxOdometer).max(LIMITS.maxOdometer).optional()
);
const optNonNegInt = z.preprocess(
  blankToUndef,
  z.coerce.number().int().min(0).max(LIMITS.maxOdometer).optional()
);
const optFloat = z.preprocess(blankToUndef, z.coerce.number().optional());
// Dollar amounts with no more specific rule (purchase price, tire-set cost).
const MAX_DOLLARS = 10_000_000;
const optNonNegFloat = z.preprocess(
  blankToUndef,
  z.coerce.number().min(0).max(MAX_DOLLARS).optional()
);
const optDate = z.preprocess(blankToUndef, z.coerce.date().optional());

// A required whole-mile reading. Blank becomes "missing" first: on its own,
// z.coerce.number() turns "" into 0 and would happily save an odometer of 0.
const reqMiles = z.preprocess(blankToUndef, odometerRule(z.coerce.number()));
// Optional service-entry cost ($0 allowed, capped).
const optServiceCost = z.preprocess(
  blankToUndef,
  serviceCostRule(z.coerce.number()).optional()
);
// A required "when did this happen": a zoned instant, at most a day ahead.
const whenField = z.preprocess(blankToUndef, eventDate);

// =============================================================================
// Vehicle
// =============================================================================
export const vehicleSchema = z.object({
  nickname: optStr,
  // Required. Coerce handles the string → number conversion from FormData.
  year: z.coerce.number().int().min(1900).max(2100),
  make: z.string().min(1, "Make is required"),
  model: z.string().min(1, "Model is required"),
  trim: optStr,
  vin: optStr,
  engine: optStr,
  transmission: optStr,
  drivetrain: z.preprocess(
    blankToUndef,
    z.enum(["FWD", "RWD", "AWD", "4WD"]).optional()
  ),
  color: optStr,
  licensePlate: optStr,
  purchaseDate: optDate,
  purchaseMileage: optNonNegInt,
  purchasePrice: optNonNegFloat,
  notes: optStr,
});

export type VehicleInput = z.infer<typeof vehicleSchema>;

// =============================================================================
// Baseline (used-car snapshot)
// =============================================================================

const conditionEnum = z.preprocess(
  blankToUndef,
  z.enum(["new", "good", "fair", "poor", "unknown"]).optional()
);

const rotorConditionEnum = z.preprocess(
  blankToUndef,
  z.enum(["good", "lipped", "scored", "warped", "replace"]).optional()
);

// Tread depth: 0–20 (32nds of an inch). Higher than 20 isn't physically real.
const optTread = z.preprocess(
  blankToUndef,
  z.coerce.number().int().min(0).max(20).optional()
);

// Brake pad: 0–20 mm.
const optPadMm = z.preprocess(
  blankToUndef,
  z.coerce.number().min(0).max(20).optional()
);

export const baselineSchema = z.object({
  // The only required field — everything else can be filled in later.
  mileageAtBaseline: reqMiles,

  // Tires
  treadFL: optTread,
  treadFR: optTread,
  treadRL: optTread,
  treadRR: optTread,
  tireBrand: optStr,
  tireModel: optStr,
  tireDotDate: optStr,

  // Brakes
  brakePadFront: optPadMm,
  brakePadRear: optPadMm,
  rotorConditionFront: rotorConditionEnum,
  rotorConditionRear: rotorConditionEnum,

  // Battery
  batteryAgeMonths: z.preprocess(
    blankToUndef,
    z.coerce.number().int().min(0).max(360).optional()
  ),
  batteryCca: z.preprocess(
    blankToUndef,
    z.coerce.number().int().min(0).max(2000).optional()
  ),
  batteryBrand: optStr,

  // Fluids
  oilCondition: conditionEnum,
  coolantCondition: conditionEnum,
  brakeFluidCondition: conditionEnum,
  transFluidCondition: conditionEnum,
  diffFluidCondition: conditionEnum,
  powerSteeringCondition: conditionEnum,

  // Belts/hoses
  beltsCondition: conditionEnum,
  hosesCondition: conditionEnum,

  // Free text
  knownIssues: optStr,
  recentService: optStr,
  notes: optStr,
});

export type BaselineInput = z.infer<typeof baselineSchema>;

// =============================================================================
// Fuel
// =============================================================================
export const fuelSchema = z.object({
  // Required.
  filledAt: whenField,
  odometer: reqMiles,
  gallons: z.preprocess(blankToUndef, gallonsRule(z.coerce.number())),

  // Optional cost fields. The form auto-derives the third from the other two
  // (if you fill in any two), but we accept whatever the user gave us.
  // Blank = unknown. A typed 0 is refused (see fuelCostRule for why).
  totalCost: z.preprocess(blankToUndef, fuelCostRule(z.coerce.number()).optional()),
  pricePerGallon: z.preprocess(
    blankToUndef,
    pricePerGallonRule(z.coerce.number()).optional()
  ),

  octane: z.preprocess(
    blankToUndef,
    octaneRule(z.coerce.number()).optional()
  ),
  station: optStr,

  // Checkboxes — Boolean coerce treats "on", "true", "1" as true.
  partialFill: z.preprocess(
    (v) => v === "on" || v === "true" || v === true,
    z.boolean()
  ),
  missedFill: z.preprocess(
    (v) => v === "on" || v === "true" || v === true,
    z.boolean()
  ),

  notes: optStr,
});

export type FuelInput = z.infer<typeof fuelSchema>;

// =============================================================================
// Odometer (manual reading between fills/services)
// =============================================================================
export const odometerSchema = z.object({
  miles: reqMiles,
  recordedAt: whenField,
});

export type OdometerInput = z.infer<typeof odometerSchema>;

// =============================================================================
// Service entry (routine maintenance, repairs, inspections, modifications)
// =============================================================================
export const serviceSchema = z
  .object({
    // Required identification
    category: z.enum([
      "routine",
      "repair",
      "inspection",
      "modification",
      "diagnostic",
    ]),
    serviceType: z.string().min(1, "Service type is required"),
    // Required when serviceType === "custom" — validated in superRefine below.
    customLabel: optStr,

    performedAt: whenField,
    odometer: reqMiles,

    // Part info
    partBrand: optStr,
    partNumber: optStr,
    partCondition: z.preprocess(
      blankToUndef,
      z.enum(["new", "reman", "used"]).optional()
    ),
    supplier: optStr,

    // Warranty (months OR miles, whichever expires first)
    warrantyMonths: optNonNegInt,
    warrantyMiles: optNonNegInt,

    // Costs
    partsCost: optServiceCost,
    laborCost: optServiceCost,
    totalCost: optServiceCost,

    // Where the work was done
    diy: z.preprocess(
      (v) => v === "on" || v === "true" || v === true,
      z.boolean()
    ),
    shopName: optStr,

    // Repair narrative
    symptoms: optStr,
    diagnosis: optStr,

    // Oil-change specific
    oilType: z.preprocess(
      blankToUndef,
      z.enum(OIL_TYPES).optional()
    ),
    oilViscosity: optStr,
    oilFilterPart: optStr,
    // Quarts of oil added. Blank = unknown; otherwise more than 0, at most 50.
    oilQuarts: z.preprocess(
      blankToUndef,
      oilQuartsRule(z.coerce.number()).optional()
    ),

    // Optional link from a repair back to the issue/diagnostic that prompted it
    resolvedIssueId: optStr,

    notes: optStr,
  })
  .superRefine((val, ctx) => {
    // Custom service-type requires a label so we don't end up with a row
    // that says "Custom" and nothing else.
    if (val.serviceType === "custom" && !val.customLabel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Custom label is required when service type is 'custom'.",
        path: ["customLabel"],
      });
    }
  });

export type ServiceInput = z.infer<typeof serviceSchema>;

// =============================================================================
// Issue / DTC log
// =============================================================================
export const issueSchema = z.object({
  // Required: a one-line symptom and a status
  symptom: z.string().min(1, "Symptom is required"),
  status: z.enum(["open", "monitoring", "resolved"]),

  // When the issue was first noticed
  reportedAt: z.coerce.date(),
  reportedMileage: optNonNegInt,

  // Diagnosis is free-text and optional. DTC codes come in as raw text
  // (comma- or whitespace-separated). The action normalizes them to a
  // canonical "P0301,P0302" form before save.
  diagnosis: optStr,
  dtcCodes: optStr,

  // Resolution — only meaningful when status === "resolved". The form lets
  // the user link to a ServiceEntry that fixed it; on save the action also
  // sets ServiceEntry.resolvedIssueId in the other direction.
  resolvedAt: optDate,
  resolvedServiceEntryId: optStr,

  notes: optStr,
});

export type IssueInput = z.infer<typeof issueSchema>;

// =============================================================================
// Tire set
// =============================================================================
export const tireSetSchema = z.object({
  // Required identification
  brand: z.string().min(1, "Brand is required"),
  model: z.string().min(1, "Model is required"),
  // Size like "225/65R17". We accept any non-empty string here — strict
  // format validation belongs at the UI hint level, not the schema.
  size: z.string().min(1, "Size is required"),

  // Optional spec fields
  loadIndex: optStr,
  speedRating: optStr,
  treadwear: optNonNegInt, // UTQG treadwear rating

  // Required install context
  installedAt: whenField,
  installMileage: reqMiles,

  // Optional purchase / financial info
  cost: optNonNegFloat,
  notes: optStr,

  // "Replacing my current tires" toggle (only used on create) — when on,
  // the create action auto-closes any active set with the new install
  // date/mileage so the user doesn't have to do it as a separate step.
  closePreviousSet: z.preprocess(
    (v) => v === "on" || v === "true" || v === true,
    z.boolean().default(false)
  ),
});

export type TireSetInput = z.infer<typeof tireSetSchema>;

// Form payload for the "mark this set as removed" action — separate from
// edit because it's a discrete event the user takes when they swap
// tires off the car (sold, worn out, switching seasonal, etc.).
export const tireSetRemovalSchema = z.object({
  removedAt: whenField,
  removeMileage: reqMiles,
  removeReason: z.preprocess(
    blankToUndef,
    z.enum(["worn", "damage", "upgrade", "seasonal"]).optional()
  ),
  removeNotes: optStr,
});

export type TireSetRemovalInput = z.infer<typeof tireSetRemovalSchema>;

// =============================================================================
// Tire pressure log (per-corner check / fill event)
// =============================================================================

// Cold-fill PSI for passenger cars typically lands in the 25–50 range; trucks
// and commercial vehicles climb higher. 0–150 is a generous outer bound — it
// catches obvious typos ("300") without rejecting legitimate values.
const optPsi = z.preprocess(
  blankToUndef,
  z.coerce.number().min(0).max(150).optional()
);

// Ambient °F: tire pressure is temperature-sensitive, so we record it. Bounds
// chosen to catch typos (e.g. "750") while accepting real-world conditions.
const optAmbientF = z.preprocess(
  blankToUndef,
  z.coerce.number().min(-50).max(150).optional()
);

export const pressureLogSchema = z
  .object({
    // Required: when this check happened
    recordedAt: whenField,

    // Optional outdoor temperature at the time of the reading. Cold-fill PSI
    // is the manufacturer spec, so ambient context is useful.
    ambientF: optAmbientF,

    // Optional link to a TireSet. The server action defaults to the vehicle's
    // currently-active set when this is blank, so the user usually doesn't
    // have to pick. Stays null only when there is no active set on file.
    tireSetId: optStr,

    // Before-fill PSI per corner. Independently optional, but at least one is
    // required (enforced in superRefine below) so the row has actual data.
    flBefore: optPsi,
    frBefore: optPsi,
    rlBefore: optPsi,
    rrBefore: optPsi,

    // After-fill PSI per corner. Independently optional — a check-only event
    // (no air added) leaves all four blank, which is fine.
    flAfter: optPsi,
    frAfter: optPsi,
    rlAfter: optPsi,
    rrAfter: optPsi,

    notes: optStr,
  })
  .superRefine((val, ctx) => {
    // A row with zero Before readings carries no information. Force the user
    // to enter at least one corner — the form UI defaults all four visible.
    const anyBefore =
      val.flBefore != null ||
      val.frBefore != null ||
      val.rlBefore != null ||
      val.rrBefore != null;
    if (!anyBefore) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Enter at least one Before PSI value (FL, FR, RL, or RR).",
        path: ["flBefore"],
      });
    }
  });

export type PressureLogInput = z.infer<typeof pressureLogSchema>;

// =============================================================================
// Tread depth log (per-corner reading at a known mileage)
// =============================================================================

// 32nds of an inch. Passenger tires start ~10/32 (some performance/winter at
// 11–12), legal-replace threshold is 2/32 in most US states. We allow 0–20
// to leave headroom for unusual tires; values above 20 are typos.
const reqTread = z.coerce.number().int().min(0).max(20);

export const treadDepthLogSchema = z.object({
  // Required: when this reading was taken. Mirrors the recordedAt pattern
  // used by every other event-style entity (fuel, service, pressure).
  recordedAt: whenField,

  // Required: odometer at time of measurement. Authoritative for the
  // replacement-projection regression — without a mileage we can't fit
  // the line. The action also mirrors this to the OdometerReading
  // timeline so the canonical mileage feed picks it up.
  mileage: reqMiles,

  // All 4 corners required. The DB model has them as non-null Ints, and
  // a partial reading would silently break the min-corner regression
  // (a missing corner could be the worst one). If the user only checked
  // one corner they should re-measure rather than save a half row.
  fl: reqTread,
  fr: reqTread,
  rl: reqTread,
  rr: reqTread,

  notes: optStr,
});

export type TreadDepthLogInput = z.infer<typeof treadDepthLogSchema>;

// =============================================================================
// Reminder (interval-based service due tracker)
// =============================================================================
export const reminderSchema = z
  .object({
    // Required: a human-readable label that shows up in the dashboard.
    // We don't auto-derive this from serviceType because the user might
    // want a more specific phrasing (e.g. "Front brakes" instead of
    // the generic "Brake pads").
    label: z.string().min(1, "Label is required"),

    // Optional link to a serviceType id. When set, ServiceEntry writes
    // with the same serviceType auto-advance lastDoneMiles/lastDoneAt
    // (handled in the service action, Phase 6b).
    serviceType: optStr,

    // Intervals — at least one must be set (validated below). Both
    // dimensions are independent: whichever expires first triggers.
    intervalMiles: optNonNegInt,
    intervalMonths: optNonNegInt,

    // Manual "last done" overrides — useful for seeding a reminder when
    // the user knows the work was done outside this app (e.g. before
    // they started tracking). Empty = engine falls back to matching
    // ServiceEntry rows.
    lastDoneMiles: optNonNegInt,
    lastDoneAt: optDate,

    // isActive lets the user pause a reminder without losing history.
    // Hidden form fields submit nothing, so we coerce missing → true:
    // a brand-new reminder is active by default.
    isActive: z.preprocess(
      (v) => {
        if (v === undefined || v === null) return true;
        return v === "on" || v === "true" || v === true;
      },
      z.boolean().default(true)
    ),

    notes: optStr,
  })
  .superRefine((val, ctx) => {
    // A reminder with no interval doesn't describe a schedule — it's
    // just a label sitting in the database with no due-date math.
    if (val.intervalMiles == null && val.intervalMonths == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Set at least one interval (miles or months).",
        path: ["intervalMiles"],
      });
    }
  });

export type ReminderInput = z.infer<typeof reminderSchema>;

// =============================================================================
// Auth (phase 9)
// =============================================================================
// Email gets lowercased + trimmed before parsing so "  Alice@Example.com "
// and "alice@example.com" collapse to the same canonical form. The unique
// index on User.email is case-sensitive in SQLite, so normalization must
// happen here (not just at the DB layer).
const emailField = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
  z.string().email("Enter a valid email address")
);

// 8-char minimum is the bare floor. We don't enforce character classes —
// research shows complexity rules push users toward predictable patterns
// (Password1!) rather than longer/random passwords. Length is what matters.
const passwordField = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password must be 128 characters or less");

export const signupSchema = z
  .object({
    email: emailField,
    password: passwordField,
    confirmPassword: z.string(),
  })
  .superRefine((val, ctx) => {
    if (val.password !== val.confirmPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Passwords don't match",
        path: ["confirmPassword"],
      });
    }
  });

export type SignupInput = z.infer<typeof signupSchema>;

export const loginSchema = z.object({
  email: emailField,
  // No min-length here — the schema must accept whatever the user typed so
  // a typo still reaches signIn, which returns the generic "invalid
  // credentials" error. Min-length validation would leak that an account
  // exists (rejected before the lookup vs. after).
  password: z.string().min(1, "Password is required"),
});

export type LoginInput = z.infer<typeof loginSchema>;

// -----------------------------------------------------------------------------
// Password reset + email verification schemas.
// Reuse emailField/passwordField so the reset flow enforces exactly the same
// rules as signup — one definition, no drift.
// -----------------------------------------------------------------------------
export { emailField, passwordField };

export const requestPasswordResetSchema = z.object({
  email: emailField,
});
export type RequestPasswordResetInput = z.infer<
  typeof requestPasswordResetSchema
>;

export const confirmPasswordResetSchema = z.object({
  // Opaque raw token from the email; validated server-side against its hash.
  token: z.string().min(1, "Missing reset token"),
  password: passwordField,
});
export type ConfirmPasswordResetInput = z.infer<
  typeof confirmPasswordResetSchema
>;

export const confirmEmailVerificationSchema = z.object({
  token: z.string().min(1, "Missing verification token"),
});
export type ConfirmEmailVerificationInput = z.infer<
  typeof confirmEmailVerificationSchema
>;

// Suppress unused-export warnings for helpers — they exist so future schemas
// can grab them without redefining the same coerce-with-blank pattern.
export { optInt, optFloat };

/**
 * Build a partial Zod input object from a FormData payload.
 * Server actions get FormData; this normalizes it before zod parsing.
 */
export function formDataToObject(formData: FormData): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [key, value] of formData.entries()) {
    // Skip File entries here — handle photos separately so we don't mix
    // binary blobs into the zod-validated object.
    if (value instanceof File) continue;
    obj[key] = value;
  }
  return obj;
}
