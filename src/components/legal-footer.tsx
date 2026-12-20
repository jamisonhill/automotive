import Link from "next/link";

import { cn } from "@/lib/utils";

/*
 * LegalFooter — the small "Terms · Privacy" line shown under the login card
 * and at the bottom of the account page. Both targets are public pages.
 */
export function LegalFooter({ className }: { className?: string }) {
  return (
    <nav
      aria-label="Legal"
      className={cn("mt-8 text-center text-xs text-fg-muted", className)}
    >
      <Link href="/terms" className="hover:text-fg-secondary hover:underline">
        Terms of Service
      </Link>
      <span aria-hidden="true" className="mx-2">
        ·
      </span>
      <Link href="/privacy" className="hover:text-fg-secondary hover:underline">
        Privacy Policy
      </Link>
    </nav>
  );
}
