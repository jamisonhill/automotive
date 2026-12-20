/*
 * Privacy Policy — source text for the /privacy page.
 *
 * This is a VERBATIM copy of the owner's draft (PRIVACY-POLICY.md in the garage-mobile
 * store folder), kept as a string so it ships inside the app bundle with no
 * file reads at runtime. It is rendered by src/components/legal-document.tsx.
 *
 * To change the wording, edit the text between the backticks. It is a small
 * subset of Markdown: "# " and "## " headings, blank-line-separated
 * paragraphs, "- " bullet lists, and **bold**. Don't use a backtick or
 * dollar-brace inside it — those would end or break the string.
 */
export const PRIVACY_MARKDOWN = `# Garage — Privacy Policy

**DRAFT for Jamison's review. Not legal advice.** Have a lawyer or a reputable
generator review before publishing. Host it at a stable public URL
(garage.duski.org/privacy) and link it in both store listings and in-app.

**Last updated: [DATE]**

## Who we are

Garage ("we", "the app") is a car-maintenance tracker operated by
[Jamison Hill / your legal entity]. Contact: [support email].

## What we collect

- **Account:** your email address and a securely hashed password. We never store
  your password in readable form.
- **Vehicle data you enter:** vehicles, fuel fill-ups, service records, odometer
  readings, tire and brake condition, reminders, issues, and any notes or
  photos you add.
- **Photos:** vehicle, receipt, and fuel-pump photos you choose to add or scan.
- **Device/technical:** a device identifier for push notifications, app version,
  and basic diagnostics if error reporting is enabled.
- **Subscription status:** whether you have an active Pro subscription (managed
  through Apple/Google; we do not receive or store your payment card details).

We do **not** sell your data. We do **not** use it for advertising.

## How we use it

To provide the service: store and display your maintenance history, compute fuel
economy and service-due reminders, send you notifications you've opted into, and
manage your subscription and any household you share a garage with.

## Third parties who process your data (subprocessors)

- **Anthropic, PBC** — when you use the **Scan** feature, the photo you scan is
  sent to Anthropic's Claude AI to read the numbers on it, and the extracted
  values are returned to us. This happens **only** when you scan, and **only**
  after you have granted explicit in-app consent. You can withdraw that consent
  at any time in Settings, or never grant it and enter fill-ups by hand.
  Anthropic's handling of API data is governed by their terms; they do not use
  API inputs to train their models.
- **RevenueCat** — processes subscription status on our behalf.
- **[Hosting provider — Render]** — hosts the app and database.
- **[Object storage — Cloudflare R2]** — stores your photos.
- **[Email provider]** — delivers password-reset and verification emails.
- **Apple / Google** — process your subscription payment; we never see card data.

## Where your data lives and how long we keep it

Your data is stored on servers operated by our hosting and storage providers. We
keep it while your account is active. When you delete your account (see below),
we permanently delete your account and all associated vehicle history and
photos.

## Your choices and rights

- **Delete your account** any time in **Settings → Delete account**. This is
  permanent and removes all your data.
- **Export your data** from within the app (your full history, including
  photos), free.
- **Withdraw AI consent** in Settings; scanning stops sending photos to
  Anthropic.
- **Notifications** are opt-in and can be turned off in Settings or your OS.

If you are in the EEA/UK (GDPR) or California (CCPA/CPRA), you have rights to
access, correct, delete, and export your personal data, and to object to
certain processing. The in-app delete and export cover most of these directly;
for anything else, contact us at [support email].

## Children

Garage is not directed at children under 13 (or the equivalent minimum age in
your country) and we do not knowingly collect their data.

## Changes

We'll update this page and the "last updated" date when this policy changes.

## Contact

[support email]
`;
