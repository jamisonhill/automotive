import { completeEmailChange } from "@/lib/auth/account-changes";
import { prisma } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { hashToken, mintToken } from "@/lib/tokens";

/**
 * Email verification.
 *
 * Design note that matters for the App Store: an unverified account must NOT
 * be a dead end. Apple's reviewers sign in immediately with the demo account
 * we provide and will reject the app if that account is stuck behind an email
 * gate they can't clear. So:
 *  - Verification is encouraged, not enforced, for core functionality. The app
 *    works unverified; verification unlocks things like security-sensitive
 *    emails and is surfaced as a gentle banner.
 *  - Review accounts (`isReviewAccount = true`) are treated as verified.
 * See research/05 A.2.
 */

const VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours — longer than reset; less sensitive

function verifyUrl(rawToken: string): string {
  const base = process.env.APP_PUBLIC_URL ?? "https://domelight.obedworks.com";
  return `${base}/verify-email?token=${encodeURIComponent(rawToken)}`;
}

/**
 * Send (or resend) a verification email for a user's current address. Safe to
 * call repeatedly; each call invalidates prior tokens for that address so only
 * the newest link works. No-op if the address is already verified.
 */
export async function sendVerificationEmail(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, emailVerifiedAt: true },
  });
  if (!user || user.emailVerifiedAt) return;

  await prisma.emailVerificationToken.updateMany({
    where: { userId: user.id, email: user.email, usedAt: null },
    data: { usedAt: new Date() },
  });

  const { raw, hash } = mintToken();
  await prisma.emailVerificationToken.create({
    data: {
      userId: user.id,
      email: user.email,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + VERIFY_TTL_MS),
    },
  });

  const url = verifyUrl(raw);
  await sendEmail({
    to: user.email,
    subject: "Confirm your email for Domelight",
    text: [
      "Welcome to Domelight. Confirm this email address to finish setting up your account.",
      "",
      `Confirm: ${url}`,
      "",
      "This link expires in 24 hours. If you didn't create a Domelight account, ignore this email.",
    ].join("\n"),
  });
}

export class InvalidVerificationTokenError extends Error {
  constructor() {
    super("This verification link is invalid or has expired.");
    this.name = "InvalidVerificationTokenError";
  }
}

/**
 * Confirm a verification token. Atomic single-use claim, then stamp
 * emailVerifiedAt. Idempotent-ish: a second click of the same link fails
 * cleanly (already used) rather than corrupting state.
 *
 * Guards against the stale-token-after-email-change case by binding the token
 * to the address it was minted for and only verifying if it still matches the
 * user's current email.
 */
export async function confirmEmailVerification(
  rawToken: string,
): Promise<{ userId: string }> {
  const tokenHash = hashToken(rawToken);

  const claim = await prisma.emailVerificationToken.updateMany({
    where: { tokenHash, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (claim.count !== 1) throw new InvalidVerificationTokenError();

  const token = await prisma.emailVerificationToken.findUnique({
    where: { tokenHash },
    select: { userId: true, email: true },
  });
  if (!token) throw new InvalidVerificationTokenError();

  // A link for a NEW address (an email change) rather than the current one:
  // moving the account to it is the confirmation.
  const user = await prisma.user.findUnique({
    where: { id: token.userId },
    select: { email: true, pendingEmail: true },
  });
  if (user && user.email !== token.email && user.pendingEmail === token.email) {
    if (!(await completeEmailChange(token.userId, token.email))) throw new InvalidVerificationTokenError();
    return { userId: token.userId };
  }

  // Only verify if the token's address still matches the user's current email.
  // If they changed it after requesting, this token is stale — reject.
  const result = await prisma.user.updateMany({
    where: { id: token.userId, email: token.email },
    data: { emailVerifiedAt: new Date() },
  });
  if (result.count !== 1) throw new InvalidVerificationTokenError();

  return { userId: token.userId };
}
