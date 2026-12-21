"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import {
  deleteAccount,
  setAiConsent,
  verifyUserPassword,
} from "@/lib/account";
import type { FormState } from "@/lib/form-state";
import { updateNotificationSettings } from "@/lib/notifications/preferences";
import { rateLimit } from "@/lib/rate-limit";
import { clearSessionCookie, requireUserId } from "@/lib/session";

/*
 * Server actions for the /account page (and the consent step in the fuel
 * form): delete account, AI-scanning consent, notification switches.
 *
 * Every action starts with requireUserId(), which only ever returns the
 * signed-in person's own id — none of them accept a user id from the form, so
 * one account can't change another's settings.
 *
 * The real work lives in src/lib/account.ts and
 * src/lib/notifications/preferences.ts, shared with the mobile API.
 */

/** Build the "not deleted" state the delete form shows inline. */
function deleteRefused(reason: string, field?: "password"): FormState {
  return {
    message: "Your account was not deleted.",
    errors: [reason],
    fieldErrors: field ? { [field]: reason } : {},
  };
}

// -----------------------------------------------------------------------------
// Delete account
// -----------------------------------------------------------------------------

/**
 * Permanently delete the signed-in account — but only after the person
 * re-enters their password, so a phone left unlocked (or a stolen session
 * cookie) isn't enough to wipe everything.
 *
 * Returns a FormState for <ActionForm> to show inline when the delete is
 * refused: missing/wrong password, too many attempts, or the account owns a
 * household other people share. On success it clears the session cookie and
 * redirects to /login?deleted=1, so it never returns.
 */
export async function deleteAccountAction(
  _previousState: FormState,
  formData: FormData,
): Promise<FormState> {
  const userId = await requireUserId();

  const password = formData.get("password");
  if (typeof password !== "string" || password.length === 0) {
    return deleteRefused("Enter your password to confirm.", "password");
  }

  // Cap password guesses: 5 per 15 minutes per account. Without this, anyone
  // holding a signed-in session could use this form to brute-force the
  // password, which the login form's own limits wouldn't see.
  const attempts = rateLimit(`account:delete:${userId}`, 5, 15 * 60 * 1000);
  if (!attempts.ok) {
    return deleteRefused("Too many attempts. Wait a few minutes and try again.");
  }

  if (!(await verifyUserPassword(userId, password))) {
    return deleteRefused("That password isn't right.", "password");
  }

  const result = await deleteAccount(userId);
  if (!result.ok) {
    // owns_shared_household — the message already says what to do about it.
    return deleteRefused(result.message);
  }

  // The user row is gone, so the cookie is already useless; clearing it just
  // stops the browser sending it. Then land on a page that confirms it worked.
  await clearSessionCookie();
  redirect("/login?deleted=1");
}

// -----------------------------------------------------------------------------
// AI scanning consent
// -----------------------------------------------------------------------------

/**
 * Record consent from the consent step in the fuel form ("Allow scanning").
 * Returns a plain result instead of redirecting because the form carries
 * straight on with the scan the person asked for.
 */
export async function grantAiConsentAction(): Promise<{ ok: true }> {
  const userId = await requireUserId();
  await setAiConsent(userId, true);
  // The /account switch must show the new state next time it's opened.
  revalidatePath("/account");
  return { ok: true };
}

/**
 * The "AI scanning" switch on /account. The form posts enabled=true|false.
 * Anything other than the exact string "true" turns scanning OFF — when in
 * doubt, don't send photos to a third party.
 */
export async function setAiConsentAction(formData: FormData): Promise<void> {
  const userId = await requireUserId();
  await setAiConsent(userId, formData.get("enabled") === "true");
  revalidatePath("/account");
}

// -----------------------------------------------------------------------------
// Notification switches
// -----------------------------------------------------------------------------

/** The settings the web /account page has switches for. */
const WEB_NOTIFICATION_SETTINGS = ["remindersEnabled", "emailEnabled"] as const;
type WebNotificationSetting = (typeof WEB_NOTIFICATION_SETTINGS)[number];

/**
 * One notification switch on /account. The form posts
 *   setting = remindersEnabled | emailEnabled
 *   enabled = true | false
 *
 * What could go wrong: a hand-crafted post with an unknown setting name or a
 * value that isn't "true"/"false" — we throw rather than guess, which shows
 * the app's error page. The real switches can't produce either.
 */
export async function setNotificationSettingAction(
  formData: FormData,
): Promise<void> {
  const userId = await requireUserId();

  const setting = formData.get("setting");
  const enabled = formData.get("enabled");
  const isKnownSetting = (value: unknown): value is WebNotificationSetting =>
    (WEB_NOTIFICATION_SETTINGS as readonly unknown[]).includes(value);
  if (!isKnownSetting(setting) || (enabled !== "true" && enabled !== "false")) {
    throw new Error("Unknown notification setting.");
  }

  await updateNotificationSettings(userId, { [setting]: enabled === "true" });
  revalidatePath("/account");
}
