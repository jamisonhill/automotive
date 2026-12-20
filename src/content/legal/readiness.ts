import { PRIVACY_MARKDOWN } from "./privacy";
import { TERMS_MARKDOWN } from "./terms";

/*
 * A safety catch for the Terms and Privacy pages.
 *
 * The text in terms.ts and privacy.ts started life as drafts: they carry an
 * internal "DRAFT for … review" note and bracketed placeholders such as
 * "[DATE]" and "[support email]". Publishing those to the public site by
 * accident would be embarrassing at best.
 *
 * So: on the production site the pages (and the links to them) stay hidden
 * until BOTH texts are final — no "DRAFT" marker, no "[placeholder]" left. In
 * development they always show, so the drafts can be read and edited in place.
 *
 * To publish: finish the wording in terms.ts and privacy.ts. Nothing else
 * needs switching on.
 */

/** True when a legal text still has a draft marker or an unfilled placeholder. */
export function isUnfinishedLegalText(text: string): boolean {
  // "[DATE]", "[support email]", "[Hosting provider — Render]" …
  const hasPlaceholder = /\[[^\]\n]+\]/.test(text);
  const hasDraftMarker = /\bDRAFT\b/.test(text);
  return hasPlaceholder || hasDraftMarker;
}

/**
 * Whether the Terms and Privacy pages should be reachable right now.
 * Always true in development; in production only once both texts are final.
 */
export function legalPagesArePublished(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  return (
    !isUnfinishedLegalText(TERMS_MARKDOWN) &&
    !isUnfinishedLegalText(PRIVACY_MARKDOWN)
  );
}
