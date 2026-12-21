"use client";

import { AlertTriangle } from "lucide-react";
import Link from "next/link";
import { useEffect } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * App-level error screen.
 *
 * Next.js shows this instead of its bare, unstyled error page whenever a page
 * or server action throws something unexpected (database unreachable, a
 * record that was deleted in another tab, a bug). It must be a client
 * component — Next requires that for error boundaries.
 *
 * Next passes two props:
 *   - error: the thrown error. In production the message is scrubbed for
 *     security and only `digest` (an id that matches the server log line)
 *     is safe to show.
 *   - reset: re-renders the page that failed, i.e. "Try again".
 *
 * Validation mistakes in forms do NOT come here — those are returned to the
 * form and shown inline (see src/components/action-form.tsx).
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // Log to the browser console so the detail isn't lost during development.
  useEffect(() => {
    console.error("[app error]", error);
  }, [error]);

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <Card className="p-6 text-center">
        <AlertTriangle
          className="mx-auto h-8 w-8 text-warning"
          aria-hidden="true"
        />
        <h1 className="mt-3 text-lg font-semibold text-fg-primary">
          Something went wrong
        </h1>
        <p className="mt-1 text-sm text-fg-secondary">
          Domelight hit an unexpected problem. Anything you had already saved is
          safe.
        </p>
        {error.digest && (
          <p className="mt-2 font-mono text-xs text-fg-muted">
            Reference: {error.digest}
          </p>
        )}
        <div className="mt-6 space-y-3">
          <Button size="lg" onClick={reset}>
            Try again
          </Button>
          <Link
            href="/"
            className={buttonVariants({ variant: "secondary", size: "lg" })}
          >
            Back to Garage
          </Link>
        </div>
      </Card>
    </main>
  );
}
