import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { LegalDocument } from "@/components/legal-document";
import { PRIVACY_MARKDOWN } from "@/content/legal/privacy";
import { legalPagesArePublished } from "@/content/legal/readiness";

/*
 * /privacy — Privacy Policy.
 *
 * Public page (listed in PUBLIC_PATHS in src/proxy.ts) so it can be read
 * without an account and linked from the app store listings.
 *
 * It deliberately does not check for a session: the back link goes to "/",
 * which shows the Garage when signed in and bounces to /login when not —
 * the right place either way.
 *
 * The wording lives in src/content/legal/privacy.ts; this file is layout only.
 */

export const metadata = {
  title: "Privacy Policy",
};

export default function PrivacyPolicyPage() {
  // Until the wording is final, the production site answers "not found"
  // instead of showing a draft. See src/content/legal/readiness.ts.
  if (!legalPagesArePublished()) notFound();

  return (
    <main className="mx-auto max-w-md px-4 py-6">
      <Link
        href="/"
        className="-ml-2 mb-4 inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-sm text-accent active:bg-bg-elevated"
      >
        <ChevronLeft className="h-5 w-5" aria-hidden="true" />
        Garage
      </Link>

      <LegalDocument markdown={PRIVACY_MARKDOWN} />

      <p className="mt-10 border-t border-border-subtle pt-4 text-center text-xs text-fg-muted">
        See also our{" "}
        <Link href="/terms" className="text-accent hover:underline">
          Terms of Service
        </Link>
        .
      </p>
    </main>
  );
}
