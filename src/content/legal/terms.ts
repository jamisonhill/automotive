/*
 * Terms of Service — source text for the /terms page.
 *
 * This is a VERBATIM copy of the owner's draft (TERMS.md in the garage-mobile
 * store folder), kept as a string so it ships inside the app bundle with no
 * file reads at runtime. It is rendered by src/components/legal-document.tsx.
 *
 * To change the wording, edit the text between the backticks. It is a small
 * subset of Markdown: "# " and "## " headings, blank-line-separated
 * paragraphs, "- " bullet lists, and **bold**. Don't use a backtick or
 * dollar-brace inside it — those would end or break the string.
 */
export const TERMS_MARKDOWN = `# Garage — Terms of Service

**DRAFT for Jamison's review. Not legal advice.** Review before publishing; host
at garage.duski.org/terms and link in both store listings and the paywall.

**Last updated: [DATE]**

## 1. Acceptance

By creating an account or using Garage, you agree to these Terms and to our
Privacy Policy. If you don't agree, don't use the app.

## 2. The service

Garage lets you record and track vehicle maintenance. Some features (unlimited
vehicles, photo scanning, reminders, household sharing, before/after photos,
export) require a **Pro** subscription.

## 3. Your account

You're responsible for keeping your login secure and for activity under your
account. Provide a real email so we can deliver password resets and important
notices.

## 4. Subscriptions and billing

- Pro is offered as an auto-renewing subscription (monthly or annual) and/or a
  one-time purchase, sold through the Apple App Store or Google Play. **Payment,
  renewal, and cancellation are handled by Apple/Google**, subject to their
  terms — not by us.
- A free trial, if offered, converts to a paid subscription unless you cancel at
  least 24 hours before it ends. Manage or cancel in your App Store / Play
  account settings.
- **We never delete or lock your maintenance history if your subscription
  lapses.** You keep full read and export access to everything you logged; you
  lose the ability to add new items beyond the free limits until you renew.

## 5. Your content

You own the data and photos you put into Garage. You grant us the limited right
to store and process them solely to provide the service (including sending a
scanned photo to our AI provider when, and only when, you use Scan and have
consented — see the Privacy Policy).

## 6. Acceptable use

Don't misuse the app: no illegal use, no attempts to break, overload, or reverse
the service, and no uploading content you don't have the right to.

## 7. AI scanning

The Scan feature uses AI to read photos and can make mistakes. Always review the
extracted values before saving. We're not liable for decisions you make based on
scanned data.

## 8. Disclaimers and liability

The app is provided "as is." To the fullest extent permitted by law, we disclaim
warranties and limit our liability. Garage is a record-keeping tool, not
professional automotive advice.

## 9. Termination

You can delete your account any time in Settings. We may suspend accounts that
violate these Terms.

## 10. Changes

We may update these Terms; continued use after an update means you accept it.

## 11. Contact

[support email]
`;
