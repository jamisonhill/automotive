import type { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";

import { verifyUserPassword } from "@/lib/account";
import { prisma } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { issueTokenPair } from "@/lib/mobile-auth";
import { mintToken } from "@/lib/tokens";

/*
 * Changing the email address or password of a signed-in account.
 *
 * Both ask for the current password first: a signed-in phone left on a table
 * must not be enough to take an account over.
 *
 * Email: the address only changes after the link sent to the NEW address is
 * opened (confirmEmailVerification in email-verification.ts finishes it).
 * Until then it waits in User.pendingEmail. The OLD address is told at both
 * steps, because that is the only warning a victim would get.
 */

const BCRYPT_COST = 12; // the same cost signup and password reset use
const CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

function publicBase(): string {
  return process.env.APP_PUBLIC_URL ?? "https://domelight.obedworks.com";
}

export type EmailChangeResult =
  | { ok: true }
  | { ok: false; code: "wrong_password" | "same_email" | "notice_failed"; message: string };

/**
 * Start changing the account's email to `newEmail` (already trimmed and
 * lowercased by the caller's schema).
 *
 * If another account already uses that address, this still answers ok and
 * simply doesn't start anything: saying "taken" would let anyone with an
 * account find out who else has one. The owner of that address gets a note
 * instead.
 */
export async function requestEmailChange(
  userId: string,
  newEmail: string,
  password: string,
): Promise<EmailChangeResult> {
  if (!(await verifyUserPassword(userId, password))) {
    return { ok: false, code: "wrong_password", message: "That password isn't right." };
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  // Could go wrong: the account was deleted from another device a moment ago.
  if (!user) return { ok: false, code: "wrong_password", message: "That password isn't right." };
  if (user.email === newEmail) {
    return { ok: false, code: "same_email", message: "That's already your email address." };
  }

  // The current address is told FIRST, and nothing starts unless that notice
  // went out: it is the only warning the owner gets if this isn't them.
  try {
    await sendEmail({
      to: user.email,
      subject: "A change to your Domelight email was requested",
      text: [
        `Someone signed in to your Domelight account asked to change its email address to ${newEmail}.`,
        "",
        "Nothing changes until that new address is confirmed.",
        "If this WASN'T you, change your password now (Settings, then Password). That cancels this request and signs out every other device.",
      ].join("\n"),
    });
  } catch (error) {
    // Could go wrong: the mail service is down or refusing us.
    console.error("[account] could not send the email-change notice:", error);
    return { ok: false, code: "notice_failed", message: "We couldn't send email just now. Try again in a few minutes." };
  }

  const taken = await prisma.user.findUnique({ where: { email: newEmail }, select: { id: true } });
  if (taken) {
    // Looks exactly like a real pending change from the outside (GET /me shows
    // the address as pending), but no link exists, so it can never complete.
    await prisma.$transaction([
      prisma.emailVerificationToken.updateMany({
        where: { userId, usedAt: null, email: { not: user.email } },
        data: { usedAt: new Date() },
      }),
      prisma.user.update({ where: { id: userId }, data: { pendingEmail: newEmail } }),
    ]);
    await sendEmail({
      to: newEmail,
      subject: "Someone tried to use this email for Domelight",
      text: [
        "Someone asked to move a Domelight account to this email address, but it already has an account of its own, so nothing was changed.",
        "",
        "If that was you, sign in with this address instead, or use Forgot Password.",
        "If it wasn't, you can ignore this email.",
      ].join("\n"),
    });
    return { ok: true };
  }

  const { raw, hash } = mintToken();
  await prisma.$transaction([
    // Only the newest link works: links for an earlier pending address die.
    prisma.emailVerificationToken.updateMany({
      where: { userId, usedAt: null, email: { not: user.email } },
      data: { usedAt: new Date() },
    }),
    prisma.user.update({ where: { id: userId }, data: { pendingEmail: newEmail } }),
    prisma.emailVerificationToken.create({
      data: { userId, email: newEmail, tokenHash: hash, expiresAt: new Date(Date.now() + CHANGE_TTL_MS) },
    }),
  ]);

  await sendEmail({
    to: newEmail,
    subject: "Confirm your new email for Domelight",
    text: [
      "You asked to use this email address for your Domelight account.",
      "",
      `Confirm: ${publicBase()}/verify-email?token=${encodeURIComponent(raw)}`,
      "",
      "This link expires in 24 hours. Until you open it, your account keeps its current address.",
      "If you didn't ask for this, ignore this email.",
    ].join("\n"),
  });
  return { ok: true };
}

/**
 * The writes that cancel a pending email change, for use inside a transaction.
 * A password change or reset runs these too: someone who learned the old
 * password may have started a change, and "change your password" has to be
 * enough to stop it.
 */
export async function dropPendingEmailChange(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) return;
  await tx.emailVerificationToken.updateMany({
    where: { userId, usedAt: null, email: { not: user.email } },
    data: { usedAt: new Date() },
  });
  await tx.user.update({ where: { id: userId }, data: { pendingEmail: null } });
}

/** Give up on a pending change. Its link stops working. */
export async function cancelEmailChange(userId: string): Promise<void> {
  await prisma.$transaction((tx) => dropPendingEmailChange(tx, userId));
}

/**
 * Finish an email change: called by confirmEmailVerification once it has
 * claimed a token whose address is the account's pending one.
 *
 * @returns false when the change can no longer happen (canceled, replaced by
 *          a newer request, or the address was taken in the meantime).
 */
export async function completeEmailChange(userId: string, newEmail: string): Promise<boolean> {
  const before = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!before) return false;
  try {
    const changed = await prisma.$transaction(async (tx) => {
      // The condition makes this safe against a cancel or a newer request
      // racing with the click.
      const result = await tx.user.updateMany({
        where: { id: userId, pendingEmail: newEmail },
        data: { email: newEmail, pendingEmail: null, emailVerifiedAt: new Date() },
      });
      if (result.count !== 1) return false;
      // Password-reset links already mailed to the old address must not work
      // after the account has moved away from it.
      await tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });
      return true;
    });
    if (!changed) return false;
  } catch (error) {
    // Could go wrong: someone else signed up with that address after the link
    // was sent. The database's unique rule refuses the change.
    console.error("[account] email change could not be completed:", error);
    return false;
  }

  await sendEmail({
    to: before.email,
    subject: "Your Domelight email was changed",
    text: [
      `Your Domelight account now uses ${newEmail}. Sign in with that address from now on.`,
      "",
      "If this WASN'T you, contact support right away: servant@obedworks.com",
    ].join("\n"),
  });
  return true;
}

export type PasswordChangeResult =
  | { ok: true; tokens: { accessToken: string; refreshToken: string } }
  | { ok: false; code: "wrong_password"; message: string };

/**
 * Change the password of a signed-in account.
 *
 * Every session ends, exactly as after a password reset: web cookies and
 * access tokens through the epoch bump, phones through their refresh tokens.
 * The caller is then handed a fresh pair so the device that made the change
 * stays signed in.
 */
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<PasswordChangeResult> {
  if (!(await verifyUserPassword(userId, currentPassword))) {
    return { ok: false, code: "wrong_password", message: "Your current password isn't right." };
  }
  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);

  // One transaction, so the new password and the sign-outs can't disagree.
  const user = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: userId },
      data: { passwordHash, lastPasswordChangeAt: new Date(), sessionEpoch: { increment: 1 } },
      select: { email: true, sessionEpoch: true },
    });
    await tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });
    await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await dropPendingEmailChange(tx, userId);
    return updated;
  });

  const tokens = await issueTokenPair(userId, user.sessionEpoch);

  await sendEmail({
    to: user.email,
    subject: "Your Domelight password was changed",
    text: [
      "Your Domelight password was just changed in the app, and every other device was signed out.",
      "",
      "If this was you, no action is needed.",
      "If this WASN'T you, reset your password immediately and contact support.",
    ].join("\n"),
  });
  return { ok: true, tokens };
}
