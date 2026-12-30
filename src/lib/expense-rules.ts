import { z } from "zod";

import { EXPENSE_CATEGORIES } from "./cost-core";

/* The body of an "other cost" request. Pure, so it can be unit-tested. */

const text = (max: number) =>
  z.preprocess((value) => (typeof value === "string" && value.trim() === "" ? null : value), z.string().trim().max(max).nullable()).optional();
const date = z
  .string()
  .trim()
  .min(1, "A date is required.")
  .pipe(z.coerce.date({ errorMap: () => ({ message: "Invalid date." }) }))
  .refine((value) => value.getTime() >= Date.UTC(1990, 0, 1), "That date is too far in the past.");

export const expenseBodySchema = z
  .object({
    category: z.enum(EXPENSE_CATEGORIES),
    label: text(80),
    amount: z.number().positive("Enter an amount.").max(1_000_000),
    incurredAt: date,
    repeatsMonthly: z.boolean().default(false),
    /** For a monthly cost that has stopped. Null or absent = still running. */
    endedAt: date.nullable().optional(),
    notes: text(1000),
  })
  .strict()
  .superRefine((expense, context) => {
    // A one-time cost can't be in the future; a monthly one starts on its first payment.
    if (expense.incurredAt.getTime() > Date.now() + 86_400_000) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["incurredAt"], message: "That date is in the future." });
    }
    if (expense.endedAt && !expense.repeatsMonthly) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["endedAt"], message: "Only a monthly cost has an end date." });
    }
    if (expense.endedAt && expense.endedAt.getTime() < expense.incurredAt.getTime()) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["endedAt"], message: "The end date is before the first payment." });
    }
  });

/** The most costs one vehicle can hold. Far beyond real use; stops a script. */
export const MAX_EXPENSES_PER_VEHICLE = 5_000;
