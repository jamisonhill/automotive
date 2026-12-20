"use client";

import { Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useFormStatus } from "react-dom";

import { Button } from "@/components/ui/button";

/*
 * ConfirmDelete — a two-step delete control for edit pages.
 *
 * Step 1: a quiet, small "Delete…" text button (not a big red bar sitting
 *         right under Save where a thumb can hit it by accident).
 * Step 2: tapping it reveals "Delete this fill-up? This can't be undone."
 *         with Cancel and a red Delete. Only that red button runs the delete.
 *
 * It's an inline reveal rather than a pop-up, so there is no focus trap or
 * backdrop to manage. Accessibility:
 *   - The trigger announces whether the confirmation is open (aria-expanded).
 *   - When the confirmation opens, focus moves to Cancel — the safe choice —
 *     and because the buttons sit in a labelled group, a screen reader reads
 *     the question out as focus arrives.
 *   - Escape or Cancel closes it and puts focus back on the trigger.
 *
 * What could go wrong: if the delete itself fails on the server (for example
 * the entry was already deleted in another tab) the action throws and the
 * app-level error page (src/app/error.tsx) is shown.
 */

interface ConfirmDeleteProps {
  /** Server action that performs the delete, with its ids already bound. */
  action: () => Promise<void>;
  /** What is being deleted, as it reads after "Delete this …", e.g. "fill-up". */
  itemName: string;
  /** Optional extra warning, e.g. what else gets removed along with it. */
  detail?: string;
}

export function ConfirmDelete({ action, itemName, detail }: ConfirmDeleteProps) {
  const [isConfirming, setIsConfirming] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Remembers that focus should return to the trigger after a cancel. We
  // can't focus it directly in cancel() because it isn't rendered yet.
  const shouldRestoreFocus = useRef(false);

  // Unique id linking the question text to the button group for screen readers.
  const questionId = useId();

  // Move focus whenever the control switches between its two steps.
  useEffect(() => {
    if (isConfirming) {
      cancelRef.current?.focus();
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
    <div className="mt-8 border-t border-border-subtle pt-4">
      {!isConfirming ? (
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="md"
          className="-ml-2 px-2 text-sm text-danger"
          aria-expanded={false}
          onClick={() => setIsConfirming(true)}
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          Delete {itemName}…
        </Button>
      ) : (
        <form
          action={action}
          role="group"
          aria-labelledby={questionId}
          className="rounded-md border border-danger/30 bg-danger/10 p-3"
          onKeyDown={(event) => {
            if (event.key === "Escape") cancel();
          }}
        >
          <p id={questionId} className="text-sm text-fg-primary">
            Delete this {itemName}? This can&apos;t be undone.
            {detail ? ` ${detail}` : ""}
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button
              ref={cancelRef}
              type="button"
              variant="secondary"
              onClick={cancel}
            >
              Cancel
            </Button>
            <DeleteSubmitButton />
          </div>
        </form>
      )}
    </div>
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
      {pending ? "Deleting…" : "Delete"}
    </Button>
  );
}
