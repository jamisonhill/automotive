/*
 * Privacy Policy — source text for the /privacy page.
 *
 * Kept as a string so it ships inside the app bundle with no file reads at
 * runtime. It is rendered by src/components/legal-document.tsx. The same text
 * is kept in the garage-mobile repo at store/PRIVACY-POLICY.md; change both together.
 *
 * To change the wording, edit the text between the backticks. It is a small
 * subset of Markdown: "# " and "## " headings, blank-line-separated
 * paragraphs, "- " bullet lists, and **bold**. Don't use a backtick or
 * dollar-brace inside it — those would end or break the string.
 *
 * The page stays hidden on the production site while this text contains a
 * draft marker or a bracketed placeholder (see ./readiness.ts).
 */
export const PRIVACY_MARKDOWN = `# Domelight — Privacy Policy

**Last updated: December 30, 2026**

## Who we are

Domelight is a vehicle record-keeping app for iPhone, with a website at domelight.obedworks.com. It is made and operated by Obed Works LLC, a North Carolina limited liability company ("Obed Works", "we", "us"). You can reach us at servant@obedworks.com.

## The short version

- We collect what you put into Domelight, and the little we need to run your account.
- We don't sell your data, and we don't use it for advertising. There are no ad or tracking tools in Domelight.
- You can export everything you've entered, and delete your account, whenever you like.

## What we collect

- **Account:** your email address and a securely hashed password. We never store your password in readable form.
- **What you enter:** your vehicles (including a VIN or license plate, if you add one), fuel fill-ups, service records, odometer and engine hour readings, tire and condition details, reminders, issues, other costs you record (such as insurance, loan payments, registration or tolls), and any notes you add.
- **Work vehicles:** if you mark a vehicle as used for work, the details you add about it (such as a unit number or DOT number), the trips you log (dates, places, purpose, miles, and any load, customer or revenue you record), and the state where fuel was bought.
- **Photos:** vehicle, receipt and fuel-pump photos you choose to add or scan.
- **Documents:** files you choose to keep with a vehicle, such as warranty papers, receipts and manuals. Only you can see a vehicle's documents, even when the vehicle is shared with your household.
- **Settings:** your choices about notifications and AI scanning, and when you made them.
- **Notifications:** reminder notifications on your iPhone are scheduled by the app on the device itself. We don't collect a notification token.
- **Appearance:** the colors and background you choose are kept on your iPhone. A photo you pick as a background stays on the iPhone and is never sent to us.
- **Purchases:** if you buy a Domelight plan, a record of the purchase from Apple: its transaction identifier, which plan it is, and the dates it was bought, renews, ends or was refunded. Apple handles payment; we never receive or store your card details.
- **Technical logs:** basic records of requests to our servers, such as IP address, time and the page or action requested. We use them to keep the service secure and working. When you ask for a password reset, we keep the IP address and browser details of that request with it for a short time, for security.
- **Support:** if you write to us for help, your message and your email address.
- **Feedback:** if you use Send Feedback, your message, the app version, and the kind of device you're using (your iPhone model and iOS version, or your browser and operating system). We don't attach your name, email address or account.

## How we use it

To provide the service: to store and show your records, work out fuel economy and when service is due, send the notifications you've asked for, manage your Pro plan and any household you share, keep the service secure, and reply to you when you write to us. We don't use your data for anything else.

## Sharing with a household

If you invite people to a household, they can see the vehicles and history you share with them, and depending on the role you give them they can add or change records. The people in your household also see your email address, so they know whose vehicles are whose. Nobody else using Domelight can see your data.

When you create or join a household, you choose which of your vehicles to share with it. Everyone in the household can see those vehicles and their history; the rest stay private. You can stop sharing a vehicle at any time, and all of yours stop being shared when you leave. Records and photos you add to a vehicle that someone else shares with you belong to that vehicle, and stay with it if you later delete your account.

## AI scanning

Scanning is optional. If you use it, the photo you scan is sent to **Anthropic, PBC**, a third-party AI provider, which reads the numbers on it and returns them to us. This happens only when you scan, and only after you have agreed to it in the app. You can turn scanning off at any time, or never turn it on and type your entries in.

Under Anthropic's commercial terms, Anthropic may not train its models on content sent this way. Anthropic states that it deletes such content from its systems within 30 days, except where it needs to keep it longer to enforce its usage policies or comply with the law.

## Companies that help us run Domelight

We share data only with the companies below, and only so they can provide their service to us.

- **Akamai (Linode)** hosts our server, in the United States.
- **Cloudflare** carries traffic between you and our server and helps protect it.
- **Backblaze** stores encrypted backup copies. The backups are encrypted before they leave our equipment.
- **Resend** delivers emails such as password resets, email verification and reminder emails.
- **Anthropic** reads photos you choose to scan, as described above.
- **Apple** processes Pro purchases.
- **GitHub** stores the messages you send with Send Feedback.

We may also disclose information if the law requires it, or to protect the rights and safety of our users and of Obed Works.

## Where your data is kept, and for how long

Your data is stored on our server in the United States. Encrypted backups are kept on equipment we control and with our backup provider. If you use Domelight from another country, your data is transferred to and stored in the United States.

We keep your data for as long as your account is open. When you delete your account, we delete your account, vehicles, history, photos and documents from our server. Copies can remain in encrypted backups for a limited time, until those backups expire. Technical logs are kept for a limited time.

## Your choices

- **Export your data.** You can download everything you've entered, including photos and documents, at any time and at no cost: in Settings in the iPhone app, or on the Account page on the website.
- **Delete your account.** In Settings in the iPhone app, or on the Account page on the website. Deletion is permanent.
- **AI scanning.** Turn it on or off in Settings in the iPhone app, or on the Account page on the website.
- **Notifications.** Choose reminder emails in the same places. Notifications on your iPhone can be turned off in the app's Settings or in your iPhone's settings.

Depending on where you live, including the European Economic Area, the United Kingdom and California, you may have legal rights to access, correct, delete and receive a copy of your personal data, and to object to or restrict certain uses of it. The export and delete tools above cover most of these directly. For anything else, or if you have a concern, write to servant@obedworks.com. You also have the right to complain to your local data protection authority.

## Security

We protect your data with encrypted connections, hashed passwords and encrypted backups, and we limit who can access our server. No system is perfectly secure, so we can't promise that nothing will ever go wrong. If something does and it affects your data, we will tell you.

## Children

Domelight is not directed at children under 13, or the minimum age in your country if it is higher, and we don't knowingly collect their data. If you believe a child has given us personal data, write to us and we will delete it.

## Changes

If we change this policy, we'll update this page and the date at the top. If a change is significant, we'll tell you in the app or by email.

## Contact

Obed Works LLC. Email: servant@obedworks.com
`;
