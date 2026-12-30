import { ChevronLeft } from "lucide-react";
import Link from "next/link";

import { getSession } from "@/lib/session";

/**
 * The "‹ Garage" link at the top of the public pages (Terms, Privacy, Support).
 *
 * Shown only to someone signed in on the website. Anyone else — including a
 * person who opened the page from the iPhone app, where the website has no
 * session — would land on the website's sign-in page, which looks like the
 * link went nowhere. For them there is no link; the app or the browser's own
 * Done/Back button is the way out.
 */
export async function GarageBackLink() {
  // Could go wrong: an expired or tampered cookie. getSession answers null
  // for those, and the link is simply left out.
  const session = await getSession();
  if (!session) return null;

  return (
    <Link
      href="/"
      className="-ml-2 mb-4 inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-sm text-accent active:bg-bg-elevated"
    >
      <ChevronLeft className="h-5 w-5" aria-hidden="true" />
      Garage
    </Link>
  );
}
