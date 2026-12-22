"use client";

import { AlertCircle } from "lucide-react";
import {
  createContext,
  startTransition,
  useActionState,
  useContext,
  useEffect,
  useRef,
} from "react";

import type { FormAction } from "@/lib/form-state";

/*
 * ActionForm — a drop-in replacement for `<form action={serverAction}>` that
 * can show validation errors WITHOUT losing what the person typed.
 *
 * How it works:
 *   1. `useActionState` wraps the server action. Whatever the action returns
 *      (a FormState describing the validation failure, see lib/form-state.ts)
 *      comes back to us as `state`.
 *   2. We submit the form ourselves in `handleSubmit` instead of letting React
 *      do it. That matters: when React runs a form action on its own it RESETS
 *      the form afterwards, wiping every uncontrolled input (and any chosen
 *      file). Calling the action manually leaves the inputs alone.
 *   3. On failure we render a summary at the top of the form, move keyboard
 *      focus to it (which also scrolls it into view and makes screen readers
 *      announce it), and flag each offending input with aria-invalid so it
 *      gets a red border.
 *
 * On success the server action calls `redirect()`, so the browser navigates
 * away and there is no success state to render here.
 *
 * What could go wrong: errors that are NOT validation failures (database
 * down, record deleted in another tab, ...) are still thrown by the action.
 * Those are caught by src/app/error.tsx, which shows a friendly error screen.
 */

// Field-level messages, shared with <FieldError> below via React context.
const FieldErrorsContext = createContext<Record<string, string>>({});

interface ActionFormProps {
  /** Server action with any leading ids already bound in by the page. */
  action: FormAction;
  className?: string;
  children: React.ReactNode;
}

export function ActionForm({ action, className, children }: ActionFormProps) {
  // `state` starts as null (nothing to report) and becomes the action's
  // return value after each submit. `isPending` is true while it runs.
  const [state, formAction, isPending] = useActionState(action, null);

  const formRef = useRef<HTMLFormElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    // Stop both the browser's native submit and React's automatic form-action
    // handling (React skips its own handling when the event is already
    // prevented) — that automatic path is the one that resets the form.
    event.preventDefault();

    // Ignore extra taps on Save while the first submit is still in flight,
    // otherwise a slow connection could create the same entry twice.
    if (isPending) return;

    // Snapshot the inputs (including any chosen file) and run the action
    // inside a transition, which is what useActionState requires.
    const formData = new FormData(event.currentTarget);
    startTransition(() => formAction(formData));
  }

  // After each failed submit: focus the summary and flag the bad inputs.
  useEffect(() => {
    const form = formRef.current;
    if (!state || !form) return;

    summaryRef.current?.focus();

    const flaggedInputs: HTMLElement[] = [];
    for (const fieldName of Object.keys(state.fieldErrors)) {
      // namedItem returns a list (not an element) when several inputs share a
      // name, e.g. a checkbox plus its hidden fallback — skip those.
      let input: Element | RadioNodeList | null = form.elements.namedItem(fieldName);
      // Date fields submit through a hidden input (see local-date-field.tsx);
      // the one to mark red is the visible input tagged with data-field.
      if (input instanceof HTMLInputElement && input.type === "hidden") {
        input = form.querySelector(`[data-field="${fieldName}"]`);
      }
      if (input instanceof HTMLElement) {
        input.setAttribute("aria-invalid", "true");
        flaggedInputs.push(input);
      }
    }

    // Cleanup runs before the next result is applied (or on unmount), so a
    // field that has been fixed doesn't stay red.
    return () => {
      for (const input of flaggedInputs) input.removeAttribute("aria-invalid");
    };
  }, [state]);

  return (
    // `action={formAction}` is the fallback for a submit that happens before
    // this component's JavaScript has loaded; once it has, handleSubmit wins.
    <form
      ref={formRef}
      action={formAction}
      onSubmit={handleSubmit}
      className={className}
      aria-busy={isPending}
    >
      {state && (
        <div
          ref={summaryRef}
          // tabIndex -1 lets us focus it from code without adding a tab stop.
          tabIndex={-1}
          role="alert"
          className="rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger focus:outline-none"
        >
          <p className="flex items-center gap-2 font-medium">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {state.message}
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-6">
            {state.errors.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {state.confirm && (
            // A warning the person may overrule (an odometer reading that
            // looks wrong but might be right). The checkbox is a real form
            // field, so ticking it and pressing Save again sends
            // `confirmOdometer=on` and the server action lets the entry
            // through. `key` ties it to this particular warning: a different
            // warning starts unticked again.
            <label
              key={state.errors.join("|")}
              className="mt-3 flex items-start gap-2 font-medium text-fg-primary"
            >
              <input
                type="checkbox"
                name={state.confirm.field}
                className="mt-0.5 h-5 w-5 accent-accent"
              />
              <span>{state.confirm.label}</span>
            </label>
          )}
        </div>
      )}
      <FieldErrorsContext.Provider value={state?.fieldErrors ?? {}}>
        {children}
      </FieldErrorsContext.Provider>
    </form>
  );
}

/*
 * FieldError — shows the validation message for one input, right where it is
 * placed. Renders nothing when that field is fine. Must be used inside an
 * <ActionForm>.
 *
 *   <Input name="intervalMiles" />
 *   <FieldError name="intervalMiles" />
 */
export function FieldError({ name }: { name: string }) {
  const fieldErrors = useContext(FieldErrorsContext);
  const message = fieldErrors[name];
  if (!message) return null;
  return <p className="mt-1 text-xs text-danger">{message}</p>;
}
