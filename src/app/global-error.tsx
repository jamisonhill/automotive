"use client";

import "./globals.css";

/*
 * Last-resort error screen.
 *
 * src/app/error.tsx handles errors inside pages. This file only takes over
 * when the ROOT LAYOUT itself fails, in which case there is no <html> or
 * <body> left on the page — so, unlike every other component, it has to
 * render its own. It is kept deliberately bare (no shared components, a
 * plain link instead of client-side navigation) so it has as few ways to
 * fail as possible.
 */
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-bg-base text-fg-primary antialiased">
        <main className="mx-auto max-w-sm px-4 py-12 text-center">
          <h1 className="text-lg font-semibold text-fg-primary">
            Something went wrong
          </h1>
          <p className="mt-1 text-sm text-fg-secondary">
            Domelight hit an unexpected problem. Anything you had already saved
            is safe.
          </p>
          <div className="mt-6 space-y-3">
            <button
              type="button"
              onClick={reset}
              className="h-14 w-full rounded-md bg-accent px-6 text-lg font-medium text-accent-fg"
            >
              Try again
            </button>
            {/* Plain <a>: a full page load is the most reliable way out. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              className="flex h-14 w-full items-center justify-center rounded-md border border-border-subtle bg-bg-elevated px-6 text-lg font-medium text-fg-primary"
            >
              Back to Garage
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
