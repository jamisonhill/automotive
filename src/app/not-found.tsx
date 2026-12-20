import { SearchX } from "lucide-react";
import Link from "next/link";

import { buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * App-level "not found" screen.
 *
 * Shown for any URL that doesn't match a page, and whenever a page calls
 * notFound() — which the vehicle pages do when a record doesn't exist or
 * belongs to someone else (we deliberately don't say which).
 *
 * Note: signed-out visitors never see this for unknown URLs. The proxy
 * (src/proxy.ts) redirects them to /login first.
 */

export const metadata = {
  title: "Not found",
};

export default function NotFound() {
  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <Card className="p-6 text-center">
        <SearchX className="mx-auto h-8 w-8 text-fg-muted" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-fg-primary">
          Page not found
        </h1>
        <p className="mt-1 text-sm text-fg-secondary">
          This page doesn&apos;t exist, or it was removed.
        </p>
        <Link
          href="/"
          className={buttonVariants({ size: "lg", className: "mt-6" })}
        >
          Back to Garage
        </Link>
      </Card>
    </main>
  );
}
