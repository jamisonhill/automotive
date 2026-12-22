import { ChevronLeft } from "lucide-react";
import Link from "next/link";

import { LegalDocument } from "@/components/legal-document";
import { SUPPORT_MARKDOWN } from "@/content/legal/support";

/*
 * /support — help and how to reach us.
 *
 * Public page (listed in PUBLIC_PATHS in src/proxy.ts): the App Store listing
 * needs a support address that anyone can open, and someone locked out of
 * their account must still be able to read how to get back in.
 *
 * The wording lives in src/content/legal/support.ts; this file is layout only.
 */

export const metadata = {
  title: "Help",
};

export default function SupportPage() {
  return (
    <main className="mx-auto max-w-md px-4 py-6">
      <Link
        href="/"
        className="-ml-2 mb-4 inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-sm text-accent active:bg-bg-elevated"
      >
        <ChevronLeft className="h-5 w-5" aria-hidden="true" />
        Garage
      </Link>

      <LegalDocument markdown={SUPPORT_MARKDOWN} />

      <p className="mt-10 border-t border-border-subtle pt-4 text-center text-xs text-fg-muted">
        See also our{" "}
        <Link href="/terms" className="text-accent hover:underline">
          Terms of Service
        </Link>{" "}
        and{" "}
        <Link href="/privacy" className="text-accent hover:underline">
          Privacy Policy
        </Link>
        .
      </p>
    </main>
  );
}
