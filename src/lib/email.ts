/**
 * Email delivery — a thin, provider-agnostic seam.
 *
 * Everything that sends mail (password reset, email verification, reminder
 * notifications) calls sendEmail() and never talks to a provider directly.
 * Two transports sit behind it:
 *
 *   - console (the default): prints the message to the server log. Used in
 *     local dev and on any server where email isn't configured, so every
 *     flow still works end-to-end and the links are visible in the log.
 *   - Resend: real delivery, selected when EMAIL_PROVIDER=resend AND
 *     RESEND_API_KEY is set.
 *
 * Deliverability requirements for the real transport (from research/05 A.1) —
 * these are settings on the Resend DOMAIN, not something this code can do:
 *  - Click tracking OFF. Providers rewrite links to their own domain, which
 *    (a) breaks iOS universal links so the app won't open and (b) leaks the
 *    reset token to the provider.
 *  - SPF + DKIM + DMARC on the sending domain, so mail isn't marked as spam.
 *
 * And one this code does honor: every message carries a plain-text body with
 * the full URL (some mail clients strip the HTML link).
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
 * Default transport: log to the server console. Used in dev and on a server
 * with no provider configured. It never throws, so a missing provider can't break the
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

/** Sender used when EMAIL_FROM isn't set. */
const DEFAULT_EMAIL_FROM = "Domelight <servant@obedworks.com>";
/** Resend's API host. Overridable (RESEND_API_BASE) only so tests can point at a local stub. */
const DEFAULT_RESEND_API_BASE = "https://api.resend.com";
/** Give up on a send after this long rather than hanging the request that triggered it. */
const RESEND_TIMEOUT_MS = 10_000;

/**
 * Real delivery through Resend's HTTP API (no SDK — it is one POST).
 *
 * Follows https://resend.com/docs/api-reference/emails/send-email:
 *
 *   POST https://api.resend.com/emails
 *   Authorization: Bearer re_xxxxxxxxx
 *   Content-Type: application/json
 *   { "from": "Acme <onboarding@resend.dev>", "to": ["delivered@resend.dev"],
 *     "subject": "hello world", "html": "<p>it works!</p>" }
 *   → 200 { "id": "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" }
 *
 * `from`, `to` and `subject` are required; `text`, `html` and `reply_to` are
 * optional. Note the snake_case `reply_to` — the raw API's spelling.
 *
 * What could go wrong, and what happens:
 *   - Resend answers with an error (bad key → 401/403, unverified sending
 *     domain → 403, invalid address → 422, rate limit → 429, outage → 5xx):
 *     send() THROWS an Error whose message includes the HTTP status.
 *   - The network call fails or takes longer than 10 seconds: send() throws.
 *   Callers decide what a failure means (the password-reset endpoint, for
 *   example, logs it and still returns its generic "check your email").
 *
 * Privacy: the API key, the recipient and the message body are never logged —
 * a reset email's body contains a live sign-in link.
 */
class ResendEmailTransport implements EmailTransport {
  private readonly apiKey: string;
  private readonly from: string;
  private readonly apiBase: string;

  constructor(options: { apiKey: string; from: string; apiBase: string }) {
    this.apiKey = options.apiKey;
    this.from = options.from;
    // Drop a trailing slash so `${apiBase}/emails` never has two.
    this.apiBase = options.apiBase.replace(/\/+$/, "");
  }

  async send(message: EmailMessage): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.apiBase}/emails`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          // Only include html when there is one — otherwise Resend would be
          // sent an explicit null it doesn't expect.
          ...(message.html ? { html: message.html } : {}),
          // Replies go to the same address the mail came from.
          reply_to: this.from,
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      });
    } catch (error) {
      // DNS failure, connection refused, or our own 10-second timeout. Node's
      // fetch reports network trouble as a bare "TypeError: fetch failed" and
      // tucks the useful part (e.g. ECONNREFUSED) into `cause.code`, so prefer
      // that; a timeout arrives as an error named "TimeoutError".
      const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
      const reason =
        typeof cause?.code === "string"
          ? cause.code
          : error instanceof Error
            ? error.name
            : "unknown error";
      throw new Error(`Resend request failed before a response arrived (${reason}).`);
    }

    if (!response.ok) {
      // Resend's error body looks like { statusCode, name, message }. Its
      // `name` ("validation_error", "invalid_api_key", ...) is safe and
      // useful in a log; the rest of the body is not echoed.
      const errorBody = (await response.json().catch(() => null)) as
        | { name?: unknown }
        | null;
      const errorName =
        typeof errorBody?.name === "string" ? ` (${errorBody.name})` : "";
      throw new Error(`Resend rejected the email: HTTP ${response.status}${errorName}.`);
    }

    // Success. Log only Resend's message id — enough to look the send up in
    // their dashboard, with nothing private in our own logs.
    const result = (await response.json().catch(() => null)) as { id?: unknown } | null;
    // eslint-disable-next-line no-console -- an audit line per real send is deliberate
    console.log(
      `[email:resend] sent id=${typeof result?.id === "string" ? result.id : "unknown"}`,
    );
  }
}

/**
 * Select the transport from the environment:
 *
 *   EMAIL_PROVIDER=resend + RESEND_API_KEY set → Resend (real email)
 *   anything else                              → console (log only)
 *
 * Related settings, read only when Resend is selected:
 *   EMAIL_FROM       sender, default "Domelight <servant@obedworks.com>".
 *                    Its domain must be verified in Resend.
 *   RESEND_API_BASE  API host, default https://api.resend.com. Exists purely
 *                    so scripts/check-account.mjs can aim it at a local stub.
 *
 * Kept as a factory (not a module-level singleton constant) so tests can
 * inject their own transport and so a config change doesn't require a restart
 * of anything importing this at module load.
 */
export function getEmailTransport(): EmailTransport {
  const apiKey = process.env.RESEND_API_KEY;
  if (process.env.EMAIL_PROVIDER === "resend" && apiKey) {
    return new ResendEmailTransport({
      apiKey,
      // `||` rather than `??` so an empty value in the env file still falls
      // back to the default instead of producing a blank sender.
      from: process.env.EMAIL_FROM || DEFAULT_EMAIL_FROM,
      apiBase: process.env.RESEND_API_BASE || DEFAULT_RESEND_API_BASE,
    });
  }
  return new ConsoleEmailTransport();
}

/** Convenience: send via the currently-selected transport. */
export async function sendEmail(message: EmailMessage): Promise<void> {
  await getEmailTransport().send(message);
}
