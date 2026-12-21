/*
 * Terms of Service — source text for the /terms page.
 *
 * Kept as a string so it ships inside the app bundle with no file reads at
 * runtime. It is rendered by src/components/legal-document.tsx. The same text
 * is kept in the garage-mobile repo at store/TERMS.md; change both together.
 *
 * To change the wording, edit the text between the backticks. It is a small
 * subset of Markdown: "# " and "## " headings, blank-line-separated
 * paragraphs, "- " bullet lists, and **bold**. Don't use a backtick or
 * dollar-brace inside it — those would end or break the string.
 *
 * The page stays hidden on the production site while this text contains a
 * draft marker or a bracketed placeholder (see ./readiness.ts).
 */
export const TERMS_MARKDOWN = `# Domelight — Terms of Service

**Last updated: December 20, 2026**

These Terms are an agreement between you and Obed Works LLC, a North Carolina limited liability company ("Obed Works", "we", "us"), which makes Domelight. Domelight is an app for iPhone and iPad and a website at domelight.obedworks.com for keeping track of the vehicles in your household.

## 1. Acceptance

By creating an account or using Domelight, you agree to these Terms and to our Privacy Policy. If you don't agree, don't use Domelight.

## 2. The service

Domelight lets you record and track vehicle ownership: fuel fill-ups and fuel economy, service history, reminders, tires, costs, and related notes and photos. Most of Domelight is free to use. Some features require a paid **Pro** plan; the app shows you which ones, and the price, before you buy.

## 3. Your account

You need an account to use Domelight. You're responsible for keeping your password secure and for activity under your account. Use a real email address so we can deliver password resets and important notices. You must be at least 13 years old, or the minimum age in your country if it is higher.

## 4. Pro and billing

- Pro is sold through Apple's App Store as an auto-renewing subscription (monthly or annual) or a one-time purchase. **Payment, renewal, cancellation and refunds are handled by Apple** under Apple's terms, not by us. We never see your card details.
- A subscription renews automatically at the price shown when you bought it unless you cancel at least 24 hours before the end of the current period. A free trial, if one is offered, becomes a paid subscription unless you cancel at least 24 hours before it ends. You can manage or cancel a subscription in your Apple account settings.
- **We never delete or lock your records if Pro ends.** You keep full access to read and export everything you logged. You lose only the ability to add new items beyond the free limits until you renew.
- Exporting your own data is always free.

## 5. Your content

You own the data and photos you put into Domelight. You give us permission to store and process them only to provide the service to you. That includes sending a photo to our AI provider when, and only when, you use the scan feature and have agreed to it, as described in the Privacy Policy.

## 6. Sharing with a household

If you invite other people to a household, they can see the vehicles and history you share with them, and depending on the role you give them they can add or change records. You're responsible for whom you invite. You can remove someone, or leave a household, at any time.

## 7. Acceptable use

Don't misuse Domelight. Don't use it for anything illegal, don't try to break into it, overload it or reverse engineer it, don't access other people's accounts or data, and don't upload content you have no right to share.

## 8. AI scanning

The scan feature uses AI to read numbers from a photo, and it can make mistakes. Always check the values before you save them. We aren't responsible for decisions made on the basis of scanned values.

## 9. Not professional advice

Domelight is a record-keeping tool. Reminders, fuel economy figures and other calculations are estimates based on what you enter. They aren't professional automotive, safety or financial advice. Follow your vehicle manufacturer's guidance, and consult a qualified mechanic about the condition of your vehicle.

## 10. Disclaimers and limits on liability

Domelight is provided "as is" and "as available". To the fullest extent the law allows, we disclaim all warranties, whether express or implied, including that the service will be uninterrupted or free of errors. To the fullest extent the law allows, Obed Works is not liable for indirect, incidental, special or consequential damages, or for loss of data or profits, and our total liability for any claim relating to Domelight is limited to the greater of the amount you paid us in the twelve months before the claim or fifty US dollars. Some places don't allow these limits, so they may not apply to you.

We work to keep your records safe and backed up, but no service can promise that data will never be lost. Export a copy of anything you can't afford to lose.

## 11. Ending your account

You can delete your account at any time: in Settings in the iPhone app, or on the Account page on the website. Deleting your account permanently deletes your vehicles, history and photos. We may suspend or close an account that violates these Terms.

## 12. Changes

We may change Domelight and these Terms. If a change to these Terms is significant, we'll tell you in the app or by email before it takes effect. Using Domelight after a change takes effect means you accept the new Terms.

## 13. Governing law

These Terms are governed by the laws of the State of North Carolina, without regard to its conflict-of-law rules. This doesn't take away consumer protections you're entitled to where you live.

## 14. Contact

Obed Works LLC. Email: servant@obedworks.com
`;
