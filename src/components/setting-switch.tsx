"use client";

import { useId } from "react";
import { useFormStatus } from "react-dom";

import { cn } from "@/lib/utils";

/*
 * SettingSwitch — one on/off setting, saved the moment it is tapped.
 *
 * It is a tiny <form> whose only button looks like an iOS switch. Tapping it
 * submits the form to a server action with two hidden fields:
 *
 *   setting = the name passed in (so one action can serve several switches)
 *   enabled = "true" | "false" — the state to switch TO
 *
 * The action saves and revalidates the page, and the page re-renders with the
 * new `checked` value. Because the state always comes back from the server,
 * the switch can never show "on" for something that failed to save.
 *
 * Accessibility: the button has role="switch" with aria-checked, and is
 * labelled and described by the text next to it, so a screen reader says
 * "Service reminders, switch, on".
 *
 * What could go wrong: if saving fails on the server the action throws and
 * the app-level error page (src/app/error.tsx) is shown.
 */

interface SettingSwitchProps {
  /** Server action that receives the `setting` and `enabled` form fields. */
  action: (formData: FormData) => Promise<void>;
  /** Value sent as the `setting` field. */
  name: string;
  /** Current saved state. */
  checked: boolean;
  label: string;
  description?: React.ReactNode;
  /** Show the switch but don't let it be changed (e.g. it depends on another setting). */
  disabled?: boolean;
}

export function SettingSwitch({
  action,
  name,
  checked,
  label,
  description,
  disabled = false,
}: SettingSwitchProps) {
  // Unique ids tying the visible text to the switch for screen readers.
  const labelId = useId();
  const descriptionId = useId();

  return (
    <form action={action} className="flex items-start gap-3">
      <input type="hidden" name="setting" value={name} />
      {/* The state to switch TO — the opposite of what is showing now. */}
      <input type="hidden" name="enabled" value={checked ? "false" : "true"} />
      <div className="min-w-0 flex-1">
        <p id={labelId} className="text-sm font-medium text-fg-primary">
          {label}
        </p>
        {description && (
          <p id={descriptionId} className="mt-0.5 text-xs text-fg-muted">
            {description}
          </p>
        )}
      </div>
      <SwitchButton
        checked={checked}
        disabled={disabled}
        labelId={labelId}
        descriptionId={description ? descriptionId : undefined}
      />
    </form>
  );
}

/*
 * The switch itself. A separate component because useFormStatus only reports
 * on the <form> it is rendered INSIDE — it tells us a save is in flight so we
 * can ignore a second tap.
 */
function SwitchButton({
  checked,
  disabled,
  labelId,
  descriptionId,
}: {
  checked: boolean;
  disabled: boolean;
  labelId: string;
  descriptionId?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      disabled={disabled || pending}
      // h-11 gives the 44pt touch target; the visible track inside is smaller.
      className={cn(
        "flex h-11 shrink-0 items-center rounded-md px-1",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        "disabled:opacity-40"
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex h-7 w-12 items-center rounded-full border p-0.5 transition-colors duration-150",
          checked
            ? "border-accent bg-accent"
            : "border-border-strong bg-bg-overlay"
        )}
      >
        <span
          className={cn(
            "h-5 w-5 rounded-full transition-transform duration-150",
            checked ? "translate-x-5 bg-accent-fg" : "translate-x-0 bg-fg-secondary"
          )}
        />
      </span>
    </button>
  );
}
