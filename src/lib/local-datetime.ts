/*
 * Converting between what a date/time <input> shows and a real instant.
 *
 * Pure functions, no imports — used by the browser (src/components/
 * local-date-field.tsx) and loaded directly by scripts/tests.
 *
 * THE PROBLEM THESE SOLVE. <input type="datetime-local"> gives a string like
 * "2026-12-20T23:00" with NO time zone. It means 11 pm where the PERSON is.
 * If that string is sent to the server as is, the server reads it as 11 pm
 * where the SERVER is. With the server on UTC and the person in New York
 * (UTC-5) the entry is stored 5 hours too early, and because the edit form
 * shows the stored instant in the person's zone again (6 pm), every re-save
 * moved it another 5 hours back.
 *
 * THE FIX. Only the browser knows the person's zone, so the browser converts
 * to a full UTC instant ("2026-12-21T04:00:00.000Z") BEFORE submitting, and
 * the server only ever accepts strings that carry a zone.
 *
 * Every function here uses the time zone of the machine it runs on. That is
 * the point in the browser; it is why they must not be called on the server
 * to prepare a form value.
 */

const pad = (n: number) => String(n).padStart(2, "0");

/** A Date → "yyyy-mm-ddThh:mm" in this machine's zone (datetime-local value). */
export function toLocalDateTimeInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * "yyyy-mm-ddThh:mm" typed in this machine's zone → UTC ISO string.
 * Returns "" for a blank or unreadable value so the server's "required" rule
 * reports it instead of us inventing a date.
 */
export function localDateTimeInputToIso(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!match) return "";
  const [, year, month, day, hour, minute, second] = match;
  // The multi-argument Date constructor always reads its numbers as LOCAL time.
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? 0));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/**
 * Calendar-day fields (service date, tire install date) have no time of day.
 * We store NOON local time on the chosen day: noon is at least 11 hours from
 * either midnight, so the stored instant falls on the same calendar day for
 * the person and for a server anywhere from UTC-11 to UTC+11.
 */
export function localDateInputToIso(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return "";
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day), 12, 0, 0);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/**
 * A stored instant → "yyyy-mm-dd" for an <input type="date">.
 *
 * Rows saved before this fix were stored at exactly midnight UTC of the
 * chosen day (that is how JavaScript reads a bare "2026-12-22"). West of
 * Greenwich that instant is still the evening BEFORE, so showing it in the
 * person's zone would display — and on save, store — the wrong day. For
 * those rows we show the UTC calendar day instead. New rows are stored at
 * local noon (never exactly midnight UTC except in a UTC+12 zone, where both
 * readings give the same day) and are shown in the person's zone.
 */
export function toLocalDateInput(date: Date): string {
  const isLegacyUtcMidnight =
    date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
  if (isLegacyUtcMidnight) {
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
