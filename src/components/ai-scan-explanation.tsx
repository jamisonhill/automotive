/*
 * AiScanExplanation — the ONE wording of what "AI scanning" does with a photo.
 *
 * Shown in two places that must say the same thing: the consent step in the
 * fuel form (before the first scan) and the "AI scanning" switch on /account
 * (where consent can be withdrawn). Keeping the text in one component means
 * the two can't drift apart.
 *
 * It must keep saying all four things: WHO receives the photo (Anthropic, a
 * third-party AI provider), WHAT is sent (only the photo being scanned), that
 * it is OPTIONAL, and WHERE to turn it off.
 *
 * No "use client": it is plain markup, so it works from both server and
 * client components.
 */
export function AiScanExplanation({ className }: { className?: string }) {
  return (
    <p className={className}>
      Scanning reads the numbers off a pump or receipt photo for you. To do
      that, the photo you scan is sent to Anthropic, a third-party AI
      provider. Only that photo is sent — nothing else from your account.
      Scanning is optional: you can always type a fill-up in yourself. You can
      turn it off any time on the Account page.
    </p>
  );
}
