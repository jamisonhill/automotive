// Pure helpers for the reminder sweep: no database, no clock, no runtime
// imports — so tests/ can load this file directly with `node --test`.
import type { ReminderStatus } from "@/lib/reminders";

/*
 * What is an "occurrence"?
 *
 * One thing worth telling a person about, exactly once:
 *     this reminder  +  the last-done it is counting from  +  how urgent
 *
 *   - Same reminder, same last-done, same level -> already told them; silent.
 *   - Level goes from due-soon to overdue        -> new occurrence, tell them.
 *   - The work gets done (last-done changes)     -> the next time it comes
 *     due is a new occurrence.
 *
 * The defect this replaces: the sweep used ONE key for the whole vehicle —
 * the joined list of everything due. Any change to that list made a brand-new
 * key, so finishing one of three due items re-sent the other two, and a
 * fourth coming due re-sent all four.
 *
 * Where the key is stored: NotificationLog has a unique index on
 * (userId, dedupeKey, channel). We write one row per occurrence per person
 * and put the string below in `dedupeKey` (and the reminder id in the
 * existing `reminderId` column). No schema change.
 */

/** The two levels that produce a notification. */
export type OccurrenceLevel = Extract<ReminderStatus, "due_soon" | "overdue">;

/** One due reminder, ready to be de-duplicated and listed in an email. */
export interface ReminderOccurrence {
  reminderId: string;
  label: string;
  level: OccurrenceLevel;
  /** Short status text for the email line, e.g. "overdue by 1,200 mi". */
  detail: string;
  /** Per-occurrence dedupe key (see occurrenceKey). */
  key: string;
  /** The key the OLD sweep would have used for this reminder. */
  legacyKey: string;
}

/**
 * The dedupe key for one occurrence.
 *
 * Example: reminder "r1", overdue, last done at 85,540 mi on 2026-06-01
 *   -> "reminder:r1:overdue:from:m85540:d2026-06-01"
 *
 * Unknown halves are written as "m-" / "d-". The date is cut to the calendar
 * day (UTC) so re-saving the same day at a different time is not "new".
 */
export function occurrenceKey(
  reminderId: string,
  level: OccurrenceLevel,
  lastDoneMiles: number | null,
  lastDoneAt: Date | null,
  lastDoneHours: number | null = null,
): string {
  const miles = lastDoneMiles != null ? `m${lastDoneMiles}` : "m-";
  const day = lastDoneAt != null ? `d${lastDoneAt.toISOString().slice(0, 10)}` : "d-";
  // Engine hours are added only for reminders that count them, so every key
  // made before hours existed stays exactly as it was.
  const hours = lastDoneHours != null ? `:h${lastDoneHours}` : "";
  return `reminder:${reminderId}:${level}:from:${miles}:${day}${hours}`;
}

/**
 * The per-reminder piece of the OLD roll-up key (keyed on the due target
 * rather than the last-done). Only used to recognize notifications that were
 * sent before this change, so deploying it does not re-send everything that
 * is currently due. Example: "reminder:r1:overdue:m90540".
 */
export function legacyOccurrenceKey(
  reminderId: string,
  level: OccurrenceLevel,
  dueMiles: number | null,
  dueDate: Date | null,
): string {
  const dueKey =
    dueMiles != null ? `m${dueMiles}` : dueDate ? `d${dueDate.toISOString().slice(0, 10)}` : "unknown";
  return `reminder:${reminderId}:${level}:${dueKey}`;
}

/**
 * Old log rows hold several legacy keys joined with "|" (one row per roll-up
 * email). Split them back into the individual per-reminder keys.
 */
export function splitLegacyKeys(dedupeKeys: string[]): Set<string> {
  const keys = new Set<string>();
  for (const joined of dedupeKeys) {
    for (const key of joined.split("|")) keys.add(key);
  }
  return keys;
}

/** The text of one roll-up notification. */
export interface Rollup {
  kind: "reminder_overdue" | "reminder_due";
  title: string;
  body: string;
}

/**
 * Build ONE notification for a vehicle from the occurrences that have not
 * been announced yet. Pass only the new ones: anything in the list appears in
 * the email. Returns null for an empty list (nothing to send).
 *
 * Examples for a car called "Civic":
 *   [Oil change overdue]                  -> "Civic: Oil change is overdue"
 *   [Oil change due soon]                 -> "Civic: Oil change is due soon"
 *   [Oil overdue, Tires due soon, ...]    -> "Civic: 3 services overdue"
 * The body has one line per item, e.g. "• Oil change (overdue by 1,200 mi)".
 */
export function buildRollup(vehicleName: string, fresh: ReminderOccurrence[]): Rollup | null {
  if (fresh.length === 0) return null;
  // The worst level in the batch sets the tone of the subject line.
  const anyOverdue = fresh.some((o) => o.level === "overdue");
  const title =
    fresh.length === 1
      ? `${vehicleName}: ${fresh[0]!.label} ${anyOverdue ? "is overdue" : "is due soon"}`
      : `${vehicleName}: ${fresh.length} services ${anyOverdue ? "overdue" : "due soon"}`;
  const body = fresh.map((o) => `• ${o.label} (${o.detail})`).join("\n");
  return { kind: anyOverdue ? "reminder_overdue" : "reminder_due", title, body };
}
