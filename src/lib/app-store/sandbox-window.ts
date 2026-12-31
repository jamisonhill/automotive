/**
 * The review window: a period, set by hand, in which free test purchases
 * (Apple's "Sandbox") count on the production server for EVERY account.
 *
 * Why it exists: App Review buys with Sandbox purchases. Reviewers often make
 * an account of their own instead of using the demo login, and without this
 * their purchase would go through on Apple's side and then be refused by us,
 * which gets an app rejected.
 *
 * What keeps it from giving Pro away:
 *   - It is off unless SANDBOX_PURCHASES_UNTIL holds a date in the future.
 *   - A date more than 45 days away is ignored, so a typo ("2072") can't leave
 *     it open for years. (It would open 45 days before that date, so the
 *     server's log says at startup whether the window is open or ignored.)
 *   - Whatever it grants, Lifetime included, ends when the window does.
 *   - Only Apple can sign a Sandbox receipt, and only App Review, our own
 *     TestFlight testers and our own sandbox accounts can make one.
 *
 * The rules are plain functions of their inputs; only `sandboxOpenUntil`
 * reads the environment. No imports from the app, so tests can load this.
 */

/** The longest a window may still have to run. */
export const LONGEST_WINDOW_DAYS = 45;

/** When the window described by `setting` closes, or null when it is not open now. */
export function parseSandboxWindow(setting: string | undefined, now: Date): Date | null {
  const text = setting?.trim();
  // A full UTC timestamp only: "2027-01-31T00:00:00Z". A looser date would be
  // read differently depending on the server's time zone.
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(text)) return null;
  const end = new Date(text);
  if (Number.isNaN(end.getTime()) || end <= now) return null;
  // JavaScript reads February 30 as March 2. Refuse a day that doesn't exist.
  if (!end.toISOString().startsWith(text.slice(0, 16))) return null;
  if (end.getTime() - now.getTime() > LONGEST_WINDOW_DAYS * 86_400_000) return null;
  return end;
}

/** The window from this server's settings. Read on each call, so tests can change it. */
export function sandboxOpenUntil(now: Date = new Date()): Date | null {
  return parseSandboxWindow(process.env.SANDBOX_PURCHASES_UNTIL, now);
}

/**
 * When a purchase stops giving Pro. Null means never (a real Lifetime).
 *
 * A purchase that counts only because the window is open ends with the window,
 * or earlier if its own period runs out first.
 */
export function purchaseEnds(input: {
  expiresAt: Date | null;
  environment: string;
  isProductionServer: boolean;
  isReviewAccount: boolean;
  openUntil: Date | null;
}): Date | null {
  const onlyThroughWindow = input.environment === "Sandbox" && input.isProductionServer && !input.isReviewAccount;
  if (!onlyThroughWindow || !input.openUntil) return input.expiresAt;
  if (input.expiresAt && input.expiresAt < input.openUntil) return input.expiresAt;
  return input.openUntil;
}

/**
 * May a purchase already tied to one account move to the account using it now?
 *
 * Only a Sandbox purchase, and only while the window is open. A reviewer tries
 * the demo account and then their own with the same Apple Account, and would
 * otherwise be told the purchase belongs to someone else. A purchase paid for
 * with real money never moves.
 */
export function mayMovePurchase(input: { recorded: string; receipt: string; openUntil: Date | null }): boolean {
  return input.openUntil !== null && input.recorded === "Sandbox" && input.receipt === "Sandbox";
}
