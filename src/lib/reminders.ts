// Type-only imports: they vanish when the file is compiled, so this file has
// NO runtime imports at all. That is deliberate — it lets the unit tests in
// tests/ load it directly with `node --test` (no bundler, no database).
// Keep it that way: do not add a normal `import ... from "@/..."` here.
import type { Reminder, ServiceEntry } from "@prisma/client";

import type { OdometerConfidence } from "@/lib/odometer";

/*
 * Reminder status — the ONE place the rules live.
 *
 * A Reminder describes a service that recurs on an interval (miles and/or
 * months). Both dimensions are independent — whichever runs out first
 * triggers the reminder.
 *
 * Everything that shows or acts on a reminder (the web pages, the phone API,
 * the email sweep) gets its answer from computeReminderStatus() below, fed by
 * loadReminderStatuses() in src/lib/reminder-status.ts. Do not compute a
 * status any other way, or the screens will start to disagree again.
 *
 * ── Rule 1: what "last done" means ──────────────────────────────────────────
 * A reminder counts from its last-done point (a mileage and a date). There are
 * two sources:
 *   a. the values saved on the reminder row (lastDoneMiles / lastDoneAt) —
 *      typed in by the user or stamped by "Mark Done";
 *   b. the LATEST (by date) service entry with the same serviceType.
 * The effective last-done is whichever of the two is more recent, compared by
 * calendar day (UTC). On the same day the service entry wins, because it is
 * the more detailed record. See mergeLastDone().
 *
 * ── Rule 2: which mileage is "now" ──────────────────────────────────────────
 * The caller passes the odometer ESTIMATE (src/lib/odometer.ts), not a raw
 * reading:
 *   observed  — a reading from the last 14 days: used as-is.
 *   projected — an older reading pushed forward at the car's usual pace: used,
 *               and the result is flagged as an estimate.
 *   stale     — too old to project. The old reading is only a FLOOR (the real
 *               odometer is at least that). If the floor alone already makes
 *               the reminder due soon / overdue, that is certain and is
 *               reported. Otherwise the mileage side is "unknown" — it is NOT
 *               reported as a comfortable "in 3,000 mi".
 *
 * ── Status buckets ──────────────────────────────────────────────────────────
 *   "overdue"  — at least one dimension has hit zero
 *   "due_soon" — within DUE_SOON_DAYS or DUE_SOON_MILES of due
 *   "ok"       — every known dimension still has runway
 *   "no_data"  — nothing can be computed. This status never alerts and no due
 *                date is invented; `noDataReason` says why so the apps can ask
 *                the user the right question (see ReminderComputed).
 */

/** Within 30 days = "due soon" — about a month, the canonical buffer. */
export const DUE_SOON_DAYS = 30;
/** Within 500 mi = "due soon" — roughly a week of normal driving. */
export const DUE_SOON_MILES = 500;
/** "Due soon" for a reminder counted in engine hours. */
export const DUE_SOON_HOURS = 25;
/**
 * Exchange rate used only to compare the two dimensions with each other
 * ("which runs out first?"): about 30 miles of driving per day.
 */
const MILES_PER_DAY_EQUIVALENT = 30;
/** The same idea for engine hours: about two hours of running a day. */
const HOURS_PER_DAY_EQUIVALENT = 2;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type ReminderStatus = "overdue" | "due_soon" | "ok" | "no_data";

/** Which dimension produced the status (null for "no_data"). */
export type ReminderTrigger = "miles" | "date" | "hours";

/** Where the effective last-done came from (null = there is none). */
export type LastDoneSource = "service" | "manual";

/**
 * Why a reminder has status "no_data":
 *   last_done_unknown — we don't know when/at what mileage it was last done.
 *                       Ask the user "When was this last done?".
 *   odometer_unknown  — mileage-only reminder and the vehicle has no odometer
 *                       reading at all. Ask for a reading.
 *   odometer_stale    — mileage-only reminder and the last reading is too old
 *                       to trust. Ask for a fresh reading.
 */
export type NoDataReason = "last_done_unknown" | "odometer_unknown" | "odometer_stale";

/** The mileage the reminder math should use, and how much to trust it. */
export interface ReminderOdometer {
  /** Estimated current mileage; null when the vehicle has no readings. */
  miles: number | null;
  confidence: OdometerConfidence;
}

/** The minimum a service entry needs to carry for reminder math. */
export type ServicePoint = Pick<ServiceEntry, "performedAt" | "odometer"> & {
  /** Engine hours noted on the entry, when it has them. */
  engineHours?: number | null;
};

/** A last-done point. Either half may be unknown. */
export interface LastDone {
  miles: number | null;
  at: Date | null;
}

export interface ReminderComputed {
  reminder: Reminder;
  /** Effective last-done miles (rule 1 above). */
  lastDoneMiles: number | null;
  /** Effective last-done date (rule 1 above). */
  lastDoneAt: Date | null;
  /** Which source won rule 1: a service entry or the value on the reminder. */
  lastDoneSource: LastDoneSource | null;
  /** Mileage at which this reminder is due, or null if not computable. */
  dueMiles: number | null;
  /** Date at which this reminder is due, or null if not computable. */
  dueDate: Date | null;
  /** Miles to go (negative = overdue). Null when not computable. */
  milesRemaining: number | null;
  /** Days to go (negative = overdue). Null when not computable. */
  daysRemaining: number | null;
  /** Engine hours it was last done at, when the reminder counts hours. */
  lastDoneHours: number | null;
  /** Engine hours at which it is due, or null if not computable. */
  dueHours: number | null;
  /** Engine hours to go (negative = overdue). Null when not computable. */
  hoursRemaining: number | null;
  status: ReminderStatus;
  /** Which dimension the status (and the `detail` text) is based on. */
  trigger: ReminderTrigger | null;
  /**
   * True when an interval is set but its starting point is missing (a miles
   * interval with no last-done miles, or a months interval with no last-done
   * date). That dimension is silent until the user answers "When was this
   * last done?". Can be true even when the other dimension gives a status.
   */
  needsLastDone: boolean;
  /** Set only when status is "no_data". */
  noDataReason: NoDataReason | null;
  /**
   * How trustworthy the mileage behind this reminder is. Null when the
   * reminder has no mileage side at all (months-only, or no last-done miles).
   */
  odometerConfidence: OdometerConfidence | null;
  /**
   * True when the mileage side of this reminder rests on a projected or stale
   * odometer rather than a recent reading — show it with a caveat.
   */
  mileageIsEstimate: boolean;
  /**
   * Set when the mileage side had to be left out: "stale" = the last reading
   * is too old, "unknown" = there is no reading. The sweep uses this to send
   * an "update your mileage" prompt instead of staying silent.
   */
  mileageBlocked: "stale" | "unknown" | null;
}

/**
 * Add calendar months to a date. Same behavior as addMonths in
 * src/lib/warranties.ts (duplicated here only so this file stays free of
 * runtime imports): JS rolls an impossible day forward, so Jan 31 + 1 month
 * lands in early March. A day or two of slack is fine for maintenance.
 */
function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}

/** Whole days since 1970 in UTC — lets us compare two dates by calendar day. */
function utcDay(date: Date): number {
  return Math.floor(date.getTime() / MS_PER_DAY);
}

/**
 * The most recent service entry: latest date wins; if two share the exact
 * same time, the higher odometer wins. Null for an empty list.
 *
 * Note this is "latest by DATE", not "highest mileage" — a mistyped 185,540
 * on an old entry must not beat last week's real 85,540.
 */
export function latestServiceEntry(entries: ServicePoint[]): ServicePoint | null {
  let latest: ServicePoint | null = null;
  for (const entry of entries) {
    if (
      latest == null ||
      entry.performedAt.getTime() > latest.performedAt.getTime() ||
      (entry.performedAt.getTime() === latest.performedAt.getTime() && entry.odometer > latest.odometer)
    ) {
      latest = entry;
    }
  }
  return latest;
}

/**
 * Rule 1: pick the effective last-done from the value saved on the reminder
 * and the latest matching service entry.
 *
 *   - No service entry            -> the saved value (source "manual").
 *   - Nothing saved               -> the service entry (source "service").
 *   - Both                        -> the more recent by calendar day (UTC);
 *                                    same day -> the service entry.
 *   - Saved value has miles but no date -> the service entry wins unless its
 *     odometer is lower than the saved miles.
 * When the winner is missing one half (say a manual date with no mileage),
 * that half is filled from the other source rather than left blank.
 *
 * Examples:
 *   saved (80,000 on Jan 5), entry (85,540 on Mar 1)  -> 85,540 / Mar 1, service
 *   saved (90,000 on Jun 1, "Mark Done"), entry (85,540 on Mar 1)
 *                                                     -> 90,000 / Jun 1, manual
 */
export function mergeLastDone(
  saved: LastDone,
  latestEntry: ServicePoint | null,
): LastDone & { source: LastDoneSource | null } {
  const hasSaved = saved.miles != null || saved.at != null;
  if (latestEntry == null) {
    return { miles: saved.miles, at: saved.at, source: hasSaved ? "manual" : null };
  }
  const fromEntry = { miles: latestEntry.odometer, at: latestEntry.performedAt, source: "service" as const };
  if (!hasSaved) return fromEntry;

  const savedIsNewer =
    saved.at != null
      ? utcDay(saved.at) > utcDay(latestEntry.performedAt)
      : // No saved date to compare: fall back to comparing mileage.
        saved.miles != null && saved.miles > latestEntry.odometer;
  if (!savedIsNewer) return fromEntry;

  return {
    miles: saved.miles ?? latestEntry.odometer,
    at: saved.at ?? latestEntry.performedAt,
    source: "manual",
  };
}

/**
 * Effective last-done for a reminder given ALL its matching service entries.
 * (Kept as a named helper because callers usually have the full list.)
 */
export function resolveLastDone(
  reminder: Pick<Reminder, "lastDoneMiles" | "lastDoneAt">,
  matchingServiceEntries: ServicePoint[],
): LastDone & { source: LastDoneSource | null } {
  return mergeLastDone(
    { miles: reminder.lastDoneMiles ?? null, at: reminder.lastDoneAt ?? null },
    latestServiceEntry(matchingServiceEntries),
  );
}

/**
 * What to SAVE on a reminder after a matching service entry was created,
 * edited or deleted. This is what lets a correction undo its damage.
 *
 * The defect it fixes: an oil change typed as 185,540 instead of 85,540 used
 * to push the reminder to 185,540 for good — fixing or deleting the entry
 * never pulled it back, so a 5,000-mile reminder stayed quiet for 100,000
 * miles.
 *
 * @param saved     what is on the reminder row right now
 * @param remaining the matching service entries as they are AFTER the change
 *                  (for an edit this includes the corrected entry)
 * @param removed   the entry as it was BEFORE an edit/delete; null on create
 *
 * The rule:
 *   1. If the saved value came from the entry that was just changed/removed,
 *      throw the saved value away.
 *   2. Then apply mergeLastDone(): the more recent of {what is still saved,
 *      the latest remaining entry}.
 *
 * "Came from that entry" has to be guessed, because the table has one pair of
 * last-done columns and no record of who wrote them. The guess:
 *   - the saved date is exactly the old entry's date, OR
 *   - the saved miles equal the old entry's odometer AND the saved date is
 *     not later than the old entry's date.
 * The second half is there so "Mark Done" a week after a service (which
 * stamps the same mileage with a LATER date) is still recognized as the
 * user's own mark and survives.
 *
 * Limits of guessing (what could go wrong):
 *   - A value the user typed that happens to equal the entry exactly is
 *     treated as coming from the entry and is dropped with it.
 *   - Whatever the user had typed BEFORE the entry overwrote it is gone; with
 *     no other entry left, the reminder goes back to "last done unknown"
 *     instead of that older value. Keeping it would need two new columns
 *     (manualLastDoneMiles / manualLastDoneAt) — a schema change.
 */
export function lastDoneAfterServiceChange(
  saved: LastDone,
  remaining: ServicePoint[],
  removed: ServicePoint | null,
): LastDone {
  let keep: LastDone = saved;
  if (removed != null) {
    const sameInstant = saved.at != null && saved.at.getTime() === removed.performedAt.getTime();
    const sameMilesNotLater =
      saved.miles != null &&
      saved.miles === removed.odometer &&
      (saved.at == null || saved.at.getTime() <= removed.performedAt.getTime());
    if (sameInstant || sameMilesNotLater) keep = { miles: null, at: null };
  }
  const merged = mergeLastDone(keep, latestServiceEntry(remaining));
  return { miles: merged.miles, at: merged.at };
}

/**
 * Decide which dimension is the pressing one, given the two remainders.
 *   1. An overdue dimension beats one that is not; if both are overdue, the
 *      one that is further past due wins (at ~30 mi per day).
 *   2. Otherwise a dimension inside its "due soon" window beats one outside.
 *   3. Otherwise (and for ties above) the one expected to run out first wins.
 * Returns null when neither remainder is known.
 */
export function pickTrigger(
  milesRemaining: number | null,
  daysRemaining: number | null,
  hoursRemaining: number | null = null,
): ReminderTrigger | null {
  if (hoursRemaining != null) {
    // Hours against whichever of the other two would have won, by the same
    // rules: the more urgent class first, then the one that runs out sooner.
    const other = pickTrigger(milesRemaining, daysRemaining);
    if (other == null) return "hours";
    const otherClass =
      other === "miles"
        ? milesRemaining! <= 0 ? 2 : milesRemaining! <= DUE_SOON_MILES ? 1 : 0
        : daysRemaining! <= 0 ? 2 : daysRemaining! <= DUE_SOON_DAYS ? 1 : 0;
    const hoursClass = hoursRemaining <= 0 ? 2 : hoursRemaining <= DUE_SOON_HOURS ? 1 : 0;
    if (hoursClass !== otherClass) return hoursClass > otherClass ? "hours" : other;
    const otherDays = other === "miles" ? milesRemaining! / MILES_PER_DAY_EQUIVALENT : daysRemaining!;
    // `<` keeps miles or the date as the tie-break, so a reminder that also
    // counts hours never changes what an existing one says.
    return hoursRemaining / HOURS_PER_DAY_EQUIVALENT < otherDays ? "hours" : other;
  }
  if (milesRemaining == null && daysRemaining == null) return null;
  if (milesRemaining == null) return "date";
  if (daysRemaining == null) return "miles";

  // Urgency class per dimension: 2 = overdue, 1 = due soon, 0 = fine.
  const milesClass = milesRemaining <= 0 ? 2 : milesRemaining <= DUE_SOON_MILES ? 1 : 0;
  const daysClass = daysRemaining <= 0 ? 2 : daysRemaining <= DUE_SOON_DAYS ? 1 : 0;
  if (milesClass !== daysClass) return milesClass > daysClass ? "miles" : "date";
  // Same class: compare on one scale. `<=` keeps miles as the tie-break, as
  // the old code did.
  return milesRemaining <= daysRemaining * MILES_PER_DAY_EQUIVALENT ? "miles" : "date";
}

/**
 * Compute the full status of one reminder. Pure function: the caller fetches
 * the matching service entries (same serviceType) and the odometer estimate.
 * Pass `now` explicitly in tests to keep results deterministic.
 *
 * Worked example: interval 5,000 mi, last done at 85,540, odometer 89,300
 * observed -> due at 90,540, 1,240 mi remaining, status "ok".
 */
export function computeReminderStatus(
  reminder: Reminder,
  matchingServiceEntries: ServicePoint[],
  odometer: ReminderOdometer,
  now: Date = new Date(),
  /** The vehicle's current engine hours, when it has a reading. */
  engineHours: number | null = null,
): ReminderComputed {
  const lastDone = resolveLastDone(reminder, matchingServiceEntries);
  const lastDoneMiles = lastDone.miles;
  const lastDoneAt = lastDone.at;

  // Due points — computable only when we have both an interval and a
  // starting point ("last done") for that dimension.
  const dueMiles =
    reminder.intervalMiles != null && lastDoneMiles != null
      ? lastDoneMiles + reminder.intervalMiles
      : null;
  const dueDate =
    reminder.intervalMonths != null && lastDoneAt != null
      ? addMonths(lastDoneAt, reminder.intervalMonths)
      : null;

  // Miles remaining also needs a mileage for "now" (rule 2 in the header).
  let milesRemaining: number | null = null;
  let mileageBlocked: "stale" | "unknown" | null = null;
  if (dueMiles != null) {
    if (odometer.miles == null) {
      mileageBlocked = "unknown";
    } else {
      const remaining = dueMiles - odometer.miles;
      if (odometer.confidence === "stale" && remaining > DUE_SOON_MILES) {
        // The old reading says "plenty of miles left", but the car has been
        // driven an unknown distance since. Refuse to say "you're fine".
        mileageBlocked = "stale";
      } else {
        // Fresh/projected mileage — or a stale reading that is ALREADY in the
        // due window, which can only have gotten worse since.
        milesRemaining = remaining;
      }
    }
  }

  const daysRemaining =
    dueDate != null ? Math.round((dueDate.getTime() - now.getTime()) / MS_PER_DAY) : null;

  // Engine hours: last done is the later of what the reminder holds and the
  // hours noted on the newest matching service entry (hours only go up).
  const serviceHours = latestServiceEntry(matchingServiceEntries)?.engineHours ?? null;
  const knownHours = [reminder.lastDoneHours, serviceHours].filter((value): value is number => value != null);
  const lastDoneHours = knownHours.length > 0 ? Math.max(...knownHours) : null;
  const dueHours =
    reminder.intervalHours != null && lastDoneHours != null ? lastDoneHours + reminder.intervalHours : null;
  // Rounded to a tenth: meters read in tenths, and 39.999 would be noise.
  const hoursRemaining =
    dueHours != null && engineHours != null ? Math.round((dueHours - engineHours) * 10) / 10 : null;

  // Status decision: overdue beats due_soon beats ok. "no_data" only when
  // neither dimension produced a remaining number.
  let status: ReminderStatus;
  if (milesRemaining == null && daysRemaining == null && hoursRemaining == null) {
    status = "no_data";
  } else if (
    (milesRemaining != null && milesRemaining <= 0) ||
    (daysRemaining != null && daysRemaining <= 0) ||
    (hoursRemaining != null && hoursRemaining <= 0)
  ) {
    status = "overdue";
  } else if (
    (milesRemaining != null && milesRemaining <= DUE_SOON_MILES) ||
    (daysRemaining != null && daysRemaining <= DUE_SOON_DAYS) ||
    (hoursRemaining != null && hoursRemaining <= DUE_SOON_HOURS)
  ) {
    status = "due_soon";
  } else {
    status = "ok";
  }

  // An interval with no starting point: that side can't be computed until the
  // user tells us when the work was last done.
  const needsLastDone =
    (reminder.intervalMiles != null && lastDoneMiles == null) ||
    (reminder.intervalMonths != null && lastDoneAt == null) ||
    (reminder.intervalHours != null && lastDoneHours == null);

  let noDataReason: NoDataReason | null = null;
  if (status === "no_data") {
    if (mileageBlocked === "stale") noDataReason = "odometer_stale";
    else if (mileageBlocked === "unknown") noDataReason = "odometer_unknown";
    else noDataReason = "last_done_unknown";
  }

  return {
    reminder,
    lastDoneMiles,
    lastDoneAt,
    lastDoneSource: lastDone.source,
    dueMiles,
    dueDate,
    milesRemaining,
    daysRemaining,
    lastDoneHours,
    dueHours,
    hoursRemaining,
    status,
    trigger: pickTrigger(milesRemaining, daysRemaining, hoursRemaining),
    needsLastDone,
    noDataReason,
    odometerConfidence: dueMiles != null ? odometer.confidence : null,
    mileageIsEstimate: dueMiles != null && odometer.confidence !== "observed",
    mileageBlocked,
  };
}

/**
 * Sort key for "most urgent first" ordering on the reminders list.
 * Mirrors warranties.ts/expirationSortKey: combine days + miles into
 * one comparable scalar by treating ~10 mi as equivalent to 1 day.
 */
export function urgencySortKey(
  c: Pick<ReminderComputed, "milesRemaining" | "daysRemaining"> & { hoursRemaining?: number | null },
): number {
  const m = c.milesRemaining;
  const d = c.daysRemaining;
  // A reminder counted only in engine hours: about two hours to a day.
  if (m == null && d == null && c.hoursRemaining != null) return c.hoursRemaining / HOURS_PER_DAY_EQUIVALENT;
  if (m != null && d != null) return Math.min(d, m / 10);
  if (d != null) return d;
  if (m != null) return m / 10 + 10000;
  return Number.POSITIVE_INFINITY;
}

/**
 * Ordering weight for a status: higher = more pressing. Shared by every API
 * route that sorts or picks reminders so "worst first" means the same thing
 * on the garage card, the vehicle-detail screen, and the reminders list.
 */
export const REMINDER_STATUS_RANK: Record<ReminderStatus, number> = {
  overdue: 3,
  due_soon: 2,
  ok: 1,
  no_data: 0,
};

/**
 * "Worst first" comparison used by every list of reminders: paused ones sink
 * to the bottom, then by status, then by least runway, then by label so the
 * order never shuffles between two identical requests.
 */
export function compareByUrgency(a: ReminderComputed, b: ReminderComputed): number {
  if (a.reminder.isActive !== b.reminder.isActive) return a.reminder.isActive ? -1 : 1;
  const byStatus = REMINDER_STATUS_RANK[b.status] - REMINDER_STATUS_RANK[a.status];
  if (byStatus !== 0) return byStatus;
  const byUrgency = urgencySortKey(a) - urgencySortKey(b);
  // Infinity - Infinity is NaN (two "no_data" rows); fall through to the label.
  if (Number.isFinite(byUrgency) && byUrgency !== 0) return byUrgency;
  return a.reminder.label.localeCompare(b.reminder.label);
}

/** 1200 -> "1,200". Fixed to US English so the server's locale can't change it. */
function withThousands(value: number): string {
  return Math.abs(value).toLocaleString("en-US");
}

/**
 * A number of days in the words a person would use: "1 day", "14 days",
 * "3 months", "1 year", "2 years". Days up to two months, where the exact
 * number is useful for planning; rounded to months, then to years, beyond
 * that, where "in 365 d" only made people do arithmetic.
 */
export function daysInWords(days: number): string {
  const count = Math.abs(days);
  const plural = (value: number, unit: string) => `${value.toLocaleString("en-US")} ${unit}${value === 1 ? "" : "s"}`;
  if (count < 60) return plural(count, "day");
  const months = Math.round(count / 30.44); // the average month
  if (months < 12) return plural(months, "month");
  if (months < 24) return months === 12 ? "1 year" : plural(months, "month");
  return plural(Math.round(count / 365.25), "year");
}

/**
 * Human-friendly one-liner for a reminder, e.g. "in 320 mi",
 * "overdue by 1,200 mi", "overdue by 14 days", or "due now" when exactly zero
 * is left. Built from the remainders computeReminderStatus() returns and
 * describes the SAME dimension as `trigger`, so the text and the numbers the
 * API sends can never point at different things.
 *
 * This is the legacy display string older phone builds show as-is. Newer
 * clients should format the numeric fields themselves (see reminderJson).
 *
 * When neither remainder is known (status "no_data") the text says what is
 * missing instead of the old, misleading "due".
 */
export function reminderDetail(
  milesRemaining: number | null,
  daysRemaining: number | null,
  noDataReason: NoDataReason | null = null,
  hoursRemaining: number | null = null,
): string {
  const trigger = pickTrigger(milesRemaining, daysRemaining, hoursRemaining);
  if (trigger === "hours" && hoursRemaining != null) {
    const hours = Math.abs(hoursRemaining).toLocaleString("en-US", { maximumFractionDigits: 1 });
    if (hoursRemaining < 0) return `overdue by ${hours} hr`;
    if (hoursRemaining === 0) return "due now";
    return `in ${hours} hr`;
  }
  if (trigger === "miles" && milesRemaining != null) {
    if (milesRemaining < 0) return `overdue by ${withThousands(milesRemaining)} mi`;
    if (milesRemaining === 0) return "due now";
    return `in ${withThousands(milesRemaining)} mi`;
  }
  if (trigger === "date" && daysRemaining != null) {
    if (daysRemaining < 0) return `overdue by ${daysInWords(daysRemaining)}`;
    if (daysRemaining === 0) return "due now";
    return `in ${daysInWords(daysRemaining)}`;
  }
  if (noDataReason === "odometer_stale" || noDataReason === "odometer_unknown") {
    return "update odometer";
  }
  return "last done unknown";
}

/** The JSON the API sends for one reminder. See reminderJson(). */
export interface ReminderJson {
  id: string;
  label: string;
  serviceType: string | null;
  isActive: boolean;
  notes: string | null;
  status: ReminderStatus;
  detail: string;
  intervalMiles: number | null;
  intervalMonths: number | null;
  lastDoneMiles: number | null;
  lastDoneAt: string | null;
  lastDoneSource: LastDoneSource | null;
  dueMiles: number | null;
  dueDate: string | null;
  milesRemaining: number | null;
  daysRemaining: number | null;
  // Engine hours (added 2026-12-30). All null for a reminder that doesn't count hours.
  intervalHours: number | null;
  lastDoneHours: number | null;
  dueHours: number | null;
  hoursRemaining: number | null;
  trigger: ReminderTrigger | null;
  needsLastDone: boolean;
  noDataReason: NoDataReason | null;
  odometerConfidence: OdometerConfidence | null;
  mileageIsEstimate: boolean;
}

/**
 * Shape one computed reminder for the API. Every endpoint that returns a
 * reminder (garage list `nextDue`, vehicle detail `reminders[]`, the
 * reminders list, mark-done) uses this, so the phone sees one shape.
 *
 * Dates are ISO-8601 strings; unknown values are null (never omitted).
 * `lastDoneMiles` / `lastDoneAt` are the EFFECTIVE values (rule 1 in the
 * header) — the ones the status was actually counted from.
 */
export function reminderJson(c: ReminderComputed): ReminderJson {
  return {
    id: c.reminder.id,
    label: c.reminder.label,
    serviceType: c.reminder.serviceType,
    isActive: c.reminder.isActive,
    notes: c.reminder.notes,
    status: c.status,
    detail: reminderDetail(c.milesRemaining, c.daysRemaining, c.noDataReason, c.hoursRemaining),
    intervalMiles: c.reminder.intervalMiles,
    intervalMonths: c.reminder.intervalMonths,
    lastDoneMiles: c.lastDoneMiles,
    lastDoneAt: c.lastDoneAt?.toISOString() ?? null,
    lastDoneSource: c.lastDoneSource,
    dueMiles: c.dueMiles,
    dueDate: c.dueDate?.toISOString() ?? null,
    milesRemaining: c.milesRemaining,
    daysRemaining: c.daysRemaining,
    intervalHours: c.reminder.intervalHours ?? null,
    lastDoneHours: c.lastDoneHours,
    dueHours: c.dueHours,
    hoursRemaining: c.hoursRemaining,
    trigger: c.trigger,
    needsLastDone: c.needsLastDone,
    noDataReason: c.noDataReason,
    odometerConfidence: c.odometerConfidence,
    mileageIsEstimate: c.mileageIsEstimate,
  };
}

/**
 * The single most pressing ACTIVE reminder for a vehicle card: worst status
 * first, then least runway. "no_data" reminders are never picked (there is
 * nothing to say about them on a one-line card). Null when nothing qualifies.
 */
export function pickNextDue(computed: ReminderComputed[]): ReminderComputed | null {
  const candidates = computed
    .filter((c) => c.reminder.isActive && c.status !== "no_data")
    .sort(compareByUrgency);
  return candidates[0] ?? null;
}
