"use client";

import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import {
  localDateInputToIso,
  localDateTimeInputToIso,
  toLocalDateInput,
  toLocalDateTimeInput,
} from "@/lib/local-datetime";

/*
 * LocalDateField — a date (or date + time) input that submits a real instant.
 *
 * A plain <input type="datetime-local" name="filledAt"> submits a string like
 * "2026-12-20T23:00" with no time zone. The server then has to guess the
 * zone, guesses its own, and an entry typed at 11 pm in New York is stored as
 * 11 pm UTC — 5 hours early — and moves 5 more hours on every edit.
 *
 * This component renders TWO inputs:
 *   - the visible one the person types in. It has NO `name`, so the browser
 *     does not submit it;
 *   - a hidden one that carries `name` and holds the same moment as a UTC ISO
 *     string ("2026-12-21T04:00:00.000Z"), converted here in the browser —
 *     the only place that knows the person's time zone.
 *
 * `kind="datetime"` is for moments (a fill-up). `kind="date"` is for calendar
 * days (a service date); those are stored at local noon — see
 * src/lib/local-datetime.ts for why.
 *
 * The visible value starts EMPTY and is filled in by an effect after the
 * page loads. That is on purpose: the first render also runs on the server,
 * which would format the date in the SERVER's zone; the browser would then
 * disagree with the HTML it was sent.
 *
 * It can be used "uncontrolled" (just pass `defaultValue`) or "controlled"
 * (pass `value` + `onValueChange`, like the fuel form does so that snapping a
 * pump photo can set the time to now).
 *
 * What could go wrong: if JavaScript never runs, the hidden field stays empty
 * and the server answers "This is required" — an honest failure rather than a
 * silently wrong time.
 */

interface LocalDateFieldProps {
  /** The form field name the server action reads (e.g. "filledAt"). */
  name: string;
  kind: "datetime" | "date";
  /** The stored instant when editing; null/undefined for a blank field. */
  defaultValue?: Date | null;
  /** Start a NEW entry's field at the current moment (in the person's zone). */
  defaultToNow?: boolean;
  required?: boolean;
  className?: string;
  /** Controlled mode: the visible input's value ("yyyy-mm-ddThh:mm" or "yyyy-mm-dd"). */
  value?: string;
  onValueChange?: (value: string) => void;
}

export function LocalDateField({
  name,
  kind,
  defaultValue,
  defaultToNow = false,
  required,
  className,
  value,
  onValueChange,
}: LocalDateFieldProps) {
  const [ownValue, setOwnValue] = useState("");
  const controlled = value !== undefined;
  const visibleValue = controlled ? value : ownValue;
  const setVisibleValue = (next: string) => {
    if (onValueChange) onValueChange(next);
    if (!controlled) setOwnValue(next);
  };

  // Fill in the starting value once we are in the browser. Depends on the
  // stored time as a number so a re-render with an equal Date doesn't wipe
  // out what the person has typed since.
  const storedTime = defaultValue ? defaultValue.getTime() : null;
  useEffect(() => {
    const start = storedTime !== null ? new Date(storedTime) : defaultToNow ? new Date() : null;
    if (!start) return;
    setVisibleValue(kind === "datetime" ? toLocalDateTimeInput(start) : toLocalDateInput(start));
    // setVisibleValue is recreated every render; listing it would re-run this
    // effect on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedTime, defaultToNow, kind]);

  const isoValue =
    kind === "datetime" ? localDateTimeInputToIso(visibleValue) : localDateInputToIso(visibleValue);

  return (
    <>
      <Input
        type={kind === "datetime" ? "datetime-local" : "date"}
        required={required}
        className={className}
        value={visibleValue}
        onChange={(event) => setVisibleValue(event.target.value)}
        // Lets <ActionForm> find the visible input to mark it red.
        data-field={name}
      />
      <input type="hidden" name={name} value={isoValue} />
    </>
  );
}

/*
 * LocalDateText — show a stored instant as a date in the PERSON's time zone.
 *
 * Pages are rendered on the server, where `date.toLocaleDateString()` uses
 * the server's zone: a fill-up at 9 pm in New York is already "tomorrow" in
 * UTC. This renders the server's version first (so the page isn't blank) and
 * corrects it in the browser right after load.
 */
export function LocalDateText({ date }: { date: Date }) {
  const time = date.getTime();
  const [text, setText] = useState(() => formatShortDate(new Date(time)));
  useEffect(() => {
    setText(formatShortDate(new Date(time)));
  }, [time]);
  // suppressHydrationWarning: the server's text may legitimately differ.
  return <span suppressHydrationWarning>{text}</span>;
}

/** "Dec 20", or "Dec 20, 25" when it isn't this year. */
function formatShortDate(date: Date): string {
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "2-digit",
  });
}
