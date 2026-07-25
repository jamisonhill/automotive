/**
 * Email delivery — a thin, provider-agnostic seam.
 *
 * We deliberately do NOT hardcode a provider here. Which transactional
 * provider Garage uses (Resend / Postmark / SES / …) is still an open
 * decision, and it needs an API key only Jamison can supply. So this module
 * defines the interface and ships a safe default transport (console) that
 * lets every auth flow be built and tested end-to-end today. Swapping in a
 * real provider later is one function, in one file, changing nothing that
 * calls it.
 *
 * Requirements the real transport must honor (from research/05 A.1):
 *  - Click tracking OFF on auth templates. Providers rewrite links to their
 *    own domain, which (a) breaks iOS universal links so the app won't open
 *    and (b) leaks the token to the provider.
 *  - SPF + DKIM + DMARC on a dedicated sending subdomain (e.g. mail.garage…),
 *    so a marketing-mail deliverability problem can't poison auth mail.
 *  - A plain-text alternative containing the full URL (some clients strip the
 *    HTML anchor).
 */

export interface EmailMessage {
  to: string;
  subject: string;
  /** Plain-text body — REQUIRED. Always include the full URL in here. */
  text: string;
  /** Optional HTML body. */
  html?: string;
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<void>;
}

/**
 * Default transport: log to the server console. Used in dev and until a real
 * provider is wired. It never throws, so a missing provider can't break the
 * flow it's part of — the reset row is still created, the generic success
 * response is still returned, and the link is visible in the server logs for
 * local testing.
 */
class ConsoleEmailTransport implements EmailTransport {
  async send(message: EmailMessage): Promise<void> {
    // eslint-disable-next-line no-console -- this IS the transport in dev
    console.log(
      `\n[email:console] → ${message.to}\n  subject: ${message.subject}\n  ${message.text.replace(/\n/g, "\n  ")}\n`,
    );
  }
}

/**
 * Select the transport from the environment. When EMAIL_PROVIDER is set to a
 * real provider AND its key is present, construct that transport here. Until
 * then, the console transport keeps everything working.
 *
 * Kept as a factory (not a module-level singleton constant) so tests can
 * inject their own transport and so a config change doesn't require a restart
 * of anything importing this at module load.
 */
export function getEmailTransport(): EmailTransport {
  // TODO(when Jamison picks a provider + supplies a key):
  //   if (process.env.EMAIL_PROVIDER === "resend" && process.env.RESEND_API_KEY) {
  //     return new ResendEmailTransport(process.env.RESEND_API_KEY);
  //   }
  return new ConsoleEmailTransport();
}

/** Convenience: send via the currently-selected transport. */
export async function sendEmail(message: EmailMessage): Promise<void> {
  await getEmailTransport().send(message);
}
