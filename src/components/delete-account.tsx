"use client";

import { Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useFormStatus } from "react-dom";

import { ActionForm, FieldError } from "@/components/action-form";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { FormAction } from "@/lib/form-state";

/*
 * DeleteAccount — the "Delete account" control at the bottom of /account.
 *
 * Same two-step pattern as <ConfirmDelete> (a quiet trigger that reveals an
 * inline confirmation — no pop-up, no focus trap), with two additions this
 * particular delete needs:
 *
 *   - a password field: the person must re-enter their password before
 *     anything is deleted;
 *   - inline errors: the form is an <ActionForm>, so "wrong password" or
 *     "you own a household others share" appears right here and the person
 *     stays on the page, instead of being thrown to the error screen.
 *
 * Accessibility follows ConfirmDelete: the trigger announces whether the
 * confirmation is open; when it opens, focus moves to the password field,
 * which sits in a group labelled by the warning so a screen reader reads the
 * warning out as focus arrives; Escape or Cancel closes it and returns focus
 * to the trigger.
 *
 * On success the server action redirects to /login?deleted=1, so there is no
 * success state to draw here.
 */

interface DeleteAccountProps {
  /** The deleteAccountAction server action. */
  action: FormAction;
}

export function DeleteAccount({ action }: DeleteAccountProps) {
  const [isConfirming, setIsConfirming] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  // Remembers that focus should return to the trigger after a cancel. We
  // can't focus it directly in cancel() because it isn't rendered yet.
  const shouldRestoreFocus = useRef(false);

  // Unique ids linking the warning text and the password field for screen readers.
  const warningId = useId();
  const passwordId = useId();

  // Move focus whenever the control switches between its two steps.
  useEffect(() => {
    if (isConfirming) {
      passwordRef.current?.focus();
    } else if (shouldRestoreFocus.current) {
      shouldRestoreFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [isConfirming]);

  function cancel() {
    shouldRestoreFocus.current = true;
    setIsConfirming(false);
  }

  return (
    <section className="mt-8 border-t border-border-subtle pt-4">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-secondary">
        Delete account
      </h2>
      {!isConfirming ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="md"
          className="-ml-2 mt-1 px-2 text-sm text-danger"
          aria-expanded={false}
          onClick={() => setIsConfirming(true)}
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          Delete account…
        </Button>
      ) : (
        <div
          role="group"
          aria-labelledby={warningId}
          className="mt-2 rounded-md border border-danger/30 bg-danger/10 p-3"
          onKeyDown={(event) => {
            if (event.key === "Escape") cancel();
          }}
        >
          <p id={warningId} className="text-sm text-fg-primary">
            Delete your account? This permanently deletes your account, all of
            your vehicles, their entire history (fuel, service, reminders,
            tires and issues) and every photo and receipt you uploaded. This
            can&apos;t be undone.
          </p>
          <p className="mt-2 text-xs text-fg-secondary">
            Want a copy first? Use &ldquo;Export my data&rdquo; above before
            you delete.
          </p>
          <ActionForm action={action} className="mt-3 space-y-3">
            <Field label="Enter your password to confirm" htmlFor={passwordId} required>
              <Input
                ref={passwordRef}
                id={passwordId}
                name="password"
                type="password"
                autoComplete="current-password"
                required
              />
              <FieldError name="password" />
            </Field>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={cancel}>
                Cancel
              </Button>
              <DeleteSubmitButton />
            </div>
          </ActionForm>
        </div>
      )}
    </section>
  );
}

/*
 * The red confirm button. It's a separate component because useFormStatus
 * only reports on the <form> it is rendered INSIDE — it tells us when the
 * delete is in flight so we can block a second tap.
 */
function DeleteSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="danger" disabled={pending}>
      {pending ? "Deleting…" : "Delete account"}
    </Button>
  );
}
