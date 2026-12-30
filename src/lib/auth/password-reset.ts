import { dropPendingEmailChange } from "@/lib/auth/account-changes";
import bcrypt from "bcryptjs";

import { prisma } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { hashToken, mintToken, truncateIpForStorage } from "@/lib/tokens";

/**
 * Password reset — the real self-serve flow that replaces the manual SSH
 * bcrypt update. Two entry points (request, confirm) plus a non-consuming
 * token check. Both the web server action and the mobile API route call these,
 * so the logic lives here, once.
 *
 * Security properties, and where each is enforced:
 *  - Anti-enumeration: request() ALWAYS returns the same result whether or not
 *    the account exists (mirrors the existing signIn posture).
 *  - Single-use + expiry: confirm() claims the token atomically (updateMany
 *    returning count === 1), so two concurrent requests can't both succeed.
 *  - Full revocation: confirm() bumps the user's sessionEpoch inside the same
 *    transaction, invalidating every existing session on every device, AND
 *    revokes every mobile refresh token (see the comment in confirm() on why
 *    the epoch bump alone is not enough for phones).
 *  - No plaintext token at rest: only sha256(token) is stored.
 */

const RESET_TTL_MS = 60 * 60 * 1000; // 60 minutes
const BCRYPT_COST = 12; // matches signUp

/** Where the reset link points. Override via env for the mobile/prod domains. */
function resetUrl(rawToken: string): string {
  const base = process.env.APP_PUBLIC_URL ?? "https://domelight.obedworks.com";
  return `${base}/reset?token=${encodeURIComponent(rawToken)}`;
}

export interface RequestContext {
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Step 1 — request a reset. Idempotent and non-revealing.
 *
 * Returns nothing meaningful on purpose: the caller always shows the same
 * "if that email exists, we sent a link" message. Rate limiting is applied by
 * the caller (route/action) BEFORE calling this, keyed on hashed email + IP.
 */
export async function requestPasswordReset(
  email: string,
  ctx: RequestContext = {},
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true },
  });

  // No account → do nothing, but the caller still returns the generic success.
  // (A future OAuth-only user with no password would branch here to send a
  // "you sign in with Apple" email instead; passwordHash is non-null today.)
  if (!user) return;

  // Invalidate any outstanding tokens so only the newest link works. Prevents
  // the "I clicked the old email" ticket and shrinks the live-token window.
  await prisma.passwordResetToken.updateMany({
    where: { userId: user.id, usedAt: null },
    data: { usedAt: new Date() },
  });

  const { raw, hash } = mintToken();
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hash,
      expiresAt: new Date(Date.now() + RESET_TTL_MS),
      requestIp: truncateIpForStorage(ctx.ip),
      requestUa: ctx.userAgent?.slice(0, 400) ?? undefined,
    },
  });

  const url = resetUrl(raw);
  await sendEmail({
    to: user.email,
    subject: "Reset your Domelight password",
    text: [
      "Someone (hopefully you) asked to reset your Domelight password.",
      "",
      `Open this link to choose a new password: ${url}`,
      "",
      "This link expires in 60 minutes and can only be used once.",
      "If you didn't request this, you can ignore this email — nothing has changed.",
    ].join("\n"),
  });
}

/**
 * Step 1.5 — check a token without consuming it, so the reset screen can show
 * "this link expired" before the user types a new password.
 */
export async function checkResetToken(
  rawToken: string,
): Promise<{ valid: boolean; expiresAt?: Date }> {
  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: { usedAt: true, expiresAt: true },
  });
  if (!row || row.usedAt || row.expiresAt <= new Date()) {
    return { valid: false };
  }
  return { valid: true, expiresAt: row.expiresAt };
}

export class InvalidResetTokenError extends Error {
  constructor() {
    super("This reset link is invalid or has expired.");
    this.name = "InvalidResetTokenError";
  }
}

/**
 * Step 2 — confirm the reset. Atomic single-use claim, then password update +
 * full session revocation in one transaction.
 *
 * Returns the userId and the NEW session epoch so the caller can immediately
 * issue a fresh session for this device only (every other device is now
 * revoked by the epoch bump).
 */
export async function confirmPasswordReset(
  rawToken: string,
  newPassword: string,
): Promise<{ userId: string; newEpoch: number }> {
  const tokenHash = hashToken(rawToken);

  // Atomic claim: flip usedAt from null→now only if still valid. count === 1
  // means we won the race; anything else means already-used/expired/unknown.
  const claim = await prisma.passwordResetToken.updateMany({
    where: { tokenHash, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (claim.count !== 1) throw new InvalidResetTokenError();

  const token = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    select: { userId: true },
  });
  // The claim proved a row exists; this is a belt-and-suspenders lookup.
  if (!token) throw new InvalidResetTokenError();

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);

  // One transaction: set the new password, stamp the change, bump the epoch
  // (revokes all sessions), mark email verified (receiving the mail proved
  // control of the address), and burn any other outstanding reset tokens.
  const updated = await prisma.$transaction(async (tx) => {
    const user = await tx.user.update({
      where: { id: token.userId },
      data: {
        passwordHash,
        lastPasswordChangeAt: new Date(),
        sessionEpoch: { increment: 1 },
        emailVerifiedAt: (
          await tx.user.findUnique({
            where: { id: token.userId },
            select: { emailVerifiedAt: true },
          })
        )?.emailVerifiedAt
          ? undefined // already verified — leave it
          : new Date(),
      },
      select: { id: true, sessionEpoch: true, email: true },
    });

    await tx.passwordResetToken.updateMany({
      where: { userId: token.userId, usedAt: null },
      data: { usedAt: new Date() },
    });

    // Sign out every phone. The epoch bump above kills web cookies and the
    // short-lived mobile ACCESS tokens, but a phone also holds a long-lived
    // REFRESH token (a RefreshToken row). Refreshing mints a new access token
    // at whatever the epoch is NOW, so without this line a stolen phone (or an
    // attacker who took over the account) would simply refresh and carry on
    // with the old password's session. Revoking the rows makes the next
    // refresh fail with 401, which sends the app back to the sign-in screen.
    // Done inside the transaction so the password and the sign-out can never
    // disagree: either both happen or neither does.
    await tx.refreshToken.updateMany({
      where: { userId: token.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    // And cancel any email change that was waiting: whoever knew the old
    // password could have started one, and must not be able to finish it.
    await dropPendingEmailChange(tx, token.userId);

    return user;
  });

  // Notify the account that its password changed. This is the only signal a
  // victim gets, so it is non-optional and goes to the current address.
  await sendEmail({
    to: updated.email,
    subject: "Your Domelight password was changed",
    text: [
      "Your Domelight password was just changed, and you were signed out on all devices.",
      "",
      "If this was you, no action is needed.",
      "If this WASN'T you, reset your password immediately and contact support.",
    ].join("\n"),
  });

  return { userId: updated.id, newEpoch: updated.sessionEpoch };
}
