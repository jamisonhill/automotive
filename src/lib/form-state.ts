import type { ZodError, ZodIssue } from "zod";

/*
 * Shared "form state" plumbing for server actions that validate a form.
 *
 * The problem this solves: server actions used to call `schema.parse()`, which
 * THROWS when the input is invalid. A thrown error inside a server action
 * replaces the whole page with an error screen and the person loses everything
 * they typed.
 *
 * The fix: actions call `schema.safeParse()` instead and, when validation
 * fails, RETURN a FormState describing what went wrong. The form (see
 * src/components/action-form.tsx) receives that state through React's
 * `useActionState` hook and shows the messages inline, leaving every input
 * exactly as the person left it.
 *
 * This file is deliberately NOT a "use server" file: those may only export
 * async functions, and we need to export types and a plain helper.
 */

/**
 * What a form action hands back to the form.
 *   - `null` means "nothing to report" (the initial state, before any submit).
 *   - Otherwise it describes a validation failure.
 *
 * A successful action never returns at all — it calls `redirect()`, which
 * navigates away — so there is no "success" variant.
 */
export type FormState = {
  /** One-line headline shown at the top of the form. */
  message: string;
  /** Human-readable lines, one per problem, e.g. "Odometer: enter a number." */
  errors: string[];
  /**
   * The same problems keyed by the input's `name`, so the form can mark the
   * matching input as invalid and show a message right next to it.
   */
  fieldErrors: Record<string, string>;
  /**
   * Set when the problem is a WARNING the person may overrule (today: an
   * odometer reading that doesn't fit its neighbors). The form shows a
   * checkbox with this `label`; ticking it and saving again submits
   * `field=on`, which tells the action to skip that check.
   */
  confirm?: { field: string; label: string };
} | null;

/**
 * The signature every validated form action has once any leading arguments
 * (vehicle id, entry id, ...) have been pre-filled with `.bind()`.
 * `useActionState` always passes the previous state first, then the FormData.
 */
export type FormAction = (
  previousState: FormState,
  formData: FormData
) => Promise<FormState>;

/*
 * Friendlier names for inputs whose `name` doesn't humanize well on its own.
 * Anything not listed here falls back to splitting the camelCase name
 * ("intervalMiles" → "Interval miles").
 */
const FIELD_LABELS: Record<string, string> = {
  filledAt: "When",
  performedAt: "Date",
  recordedAt: "Date",
  reportedAt: "Reported date",
  resolvedAt: "Resolved date",
  installedAt: "Install date",
  removedAt: "Removed date",
  lastDoneAt: "Last done date",
  pricePerGallon: "$ / gallon",
  ambientF: "Ambient °F",
  vin: "VIN",
  dtcCodes: "DTC codes",
  batteryCca: "Battery CCA",
  fl: "Front left",
  fr: "Front right",
  rl: "Rear left",
  rr: "Rear right",
  flBefore: "Front left (before)",
  frBefore: "Front right (before)",
  rlBefore: "Rear left (before)",
  rrBefore: "Rear right (before)",
  flAfter: "Front left (after)",
  frAfter: "Front right (after)",
  rlAfter: "Rear left (after)",
  rrAfter: "Rear right (after)",
  treadFL: "Tread front left",
  treadFR: "Tread front right",
  treadRL: "Tread rear left",
  treadRR: "Tread rear right",
};

/** "intervalMiles" → "Interval miles". Used when FIELD_LABELS has no entry. */
function humanizeFieldName(fieldName: string): string {
  if (FIELD_LABELS[fieldName]) return FIELD_LABELS[fieldName];
  const spaced = fieldName.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Turn one Zod issue into a plain-English sentence.
 *
 * Zod's built-in messages are written for developers ("Expected number,
 * received nan"), so the common cases are translated here and returned with
 * `nameField: true` — they are generic ("Enter a number.") and need the
 * field's name in front to make sense in the summary.
 *
 * Messages we wrote ourselves in validators.ts ("Make is required", "Set at
 * least one interval…") already name what they are about, so they pass
 * through untouched with `nameField: false`.
 */
function describeIssue(issue: ZodIssue): { text: string; nameField: boolean } {
  const generic = (text: string) => ({ text, nameField: true });
  const asWritten = { text: issue.message, nameField: false };

  switch (issue.code) {
    case "invalid_type":
      // A blank or non-numeric value coerced to a number arrives as NaN.
      if (issue.expected === "integer") return generic("Enter a whole number.");
      if (issue.expected === "number") return generic("Enter a number.");
      if (issue.received === "undefined") return generic("This is required.");
      return asWritten;
    case "invalid_date":
      return generic("Enter a valid date and time.");
    case "invalid_enum_value":
      return generic("Choose one of the listed options.");
    case "too_small":
      if (issue.type !== "number") return asWritten;
      return generic(
        issue.inclusive
          ? `Must be ${issue.minimum} or more.`
          : `Must be greater than ${issue.minimum}.`
      );
    case "too_big":
      if (issue.type !== "number") return asWritten;
      return generic(
        issue.inclusive
          ? `Must be ${issue.maximum} or less.`
          : `Must be less than ${issue.maximum}.`
      );
    default:
      return asWritten;
  }
}

/**
 * Build the FormState an action should return when `safeParse` fails.
 *
 * Usage inside a server action:
 *   const result = fuelSchema.safeParse(formDataToObject(formData));
 *   if (!result.success) return validationFailure(result.error);
 *   const parsed = result.data;
 */
export function validationFailure(error: ZodError): FormState {
  const errors: string[] = [];
  const fieldErrors: Record<string, string> = {};

  for (const issue of error.issues) {
    const fieldName =
      typeof issue.path[0] === "string" ? issue.path[0] : undefined;
    const { text, nameField } = describeIssue(issue);

    // Only keep the first problem per field — one clear message beats three.
    if (fieldName && fieldErrors[fieldName]) continue;
    if (fieldName) fieldErrors[fieldName] = text;

    // Summary line. Generic messages get the field's name in front
    // ("Odometer: enter a whole number."); our own messages stand alone.
    errors.push(
      fieldName && nameField
        ? `${humanizeFieldName(fieldName)}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`
        : text
    );
  }

  return {
    message:
      errors.length === 1
        ? "Not saved yet. Please fix this and try again:"
        : "Not saved yet. Please fix these and try again:",
    errors,
    fieldErrors,
  };
}
