"use server";

import { createHash } from "node:crypto";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";

import { checkPasswordInConstantTime } from "@/lib/account";
import { prisma } from "@/lib/db";
import { sendVerificationEmail } from "@/lib/auth/email-verification";
import { requestPasswordReset } from "@/lib/auth/password-reset";
import { authPagePath, safeInviteReturn } from "@/lib/invite-return";
import { rateLimit } from "@/lib/rate-limit";
import { clientIpFromHeaders, ipRateLimitKey } from "@/lib/request-context";
import {
  clearSessionCookie,
  setSessionCookie,
} from "@/lib/session";
import {
  formDataToObject,
  loginSchema,
  requestPasswordResetSchema,
  signupSchema,
} from "@/lib/validators";

/*
 * Auth server actions — phase 9a.
 *
 * Three actions:
 *   signUp  — create a new account + log in immediately
 *   signIn  — verify credentials + issue a session
 *   signOut — clear the session cookie
 *
 * Return shape: { error: string } on failure, redirect on success.
 * Pages render the error via `?error=<message>` search param so we don't
 * need useFormState wiring for the MVP. Once we have a heavier form
 * we can swap to useFormState/useActionState.
 *
 * Security notes (paranoid by design — friends will use this):
 *   - bcrypt cost 12 (≈250 ms per hash on the NAS). Slow enough to make
 *     brute-force impractical, fast enough that login still feels instant.
 *   - signIn returns a single generic "Invalid email or password" for both
 *     "no such email" and "wrong password" branches. Prevents account
 *     enumeration via the login form.
 *   - signUp DOES leak that an email is taken — the registration form has
 *     to tell the user something useful, and an attacker can probe the
 *     same info via signup anyway. Acceptable trade-off for UX.
 *   - Email is normalized (trim + lowercase) at the validator layer so
 *     case-folding doesn't create duplicate accounts.
 */

const BCRYPT_COST = 12;

const ONE_HOUR_MS = 60 * 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const TOO_MANY = "Too many attempts. Try again later.";

/**
 * The per-IP part of a rate-limit key for the current request. Never empty:
 * a request with no known address shares the "unknown" bucket instead of
 * escaping the limit (see lib/request-context.ts).
 */
async function currentIpKey(): Promise<string> {
  return ipRateLimitKey(clientIpFromHeaders(await headers()));
}

/** Hash an email for a rate-limit key, so the limiter never holds real addresses. */
function emailKeyFor(email: string): string {
  return createHash("sha256").update(email).digest("hex");
}

// -----------------------------------------------------------------------------
// signUp
// -----------------------------------------------------------------------------
export async function signUp(formData: FormData) {
  // Set when they came from an invite link: where to go back to afterwards.
  // Checked here because a hidden form field can hold anything.
  const next = safeInviteReturn(formData.get("next"));
  const parsed = signupSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    // First error wins for the redirect — full per-field errors will come
    // in 9b when the page can render them inline.
    const message = parsed.error.issues[0]?.message ?? "Invalid input";
    redirect(authPagePath("/signup", { error: message, next }));
  }

  const { email, password } = parsed.data;

  // Rate limits, checked BEFORE the expensive password hash below. Without
  // them this form could be used to create accounts in bulk, to burn CPU
  // (each bcrypt hash is ~250 ms), or to test long lists of emails for "is
  // this one registered?". Same keys and numbers as the mobile signup route
  // (10 an hour per IP) so both front ends share one budget, plus 5 an hour
  // for any single email address.
  const ipLimit = rateLimit(`signup:ip:${await currentIpKey()}`, 10, ONE_HOUR_MS);
  if (!ipLimit.ok) redirect(authPagePath("/signup", { error: TOO_MANY, next }));
  const emailLimit = rateLimit(`signup:email:${emailKeyFor(email)}`, 5, ONE_HOUR_MS);
  if (!emailLimit.ok) redirect(authPagePath("/signup", { error: TOO_MANY, next }));

  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);

  let userId: string;
  let epoch: number;
  try {
    const user = await prisma.user.create({
      data: { email, passwordHash },
      select: { id: true, sessionEpoch: true },
    });
    userId = user.id;
    epoch = user.sessionEpoch;
  } catch (err) {
    // P2002 = unique constraint violation. The User.email index is the
    // only unique field on this model, so any P2002 here is a dup email.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      redirect(
        authPagePath("/signup", {
          error: "An account with that email already exists",
          next,
        }),
      );
    }
    throw err;
  }

  // Send the verification email, but never block signup on it — a delivery
  // hiccup must not fail account creation. Unverified accounts are fully
  // usable (see email-verification.ts on why: App Review must be able to sign
  // in immediately).
  try {
    await sendVerificationEmail(userId);
  } catch (err) {
    console.error("[signUp] verification email failed:", err);
  }

  await setSessionCookie(userId, epoch);
  redirect(next ?? "/");
}

// -----------------------------------------------------------------------------
// requestPasswordResetAction — web "Forgot password?" form entry.
// Mirrors the mobile POST /api/v1/auth/password-reset/request: always redirects
// to the same confirmation regardless of whether the account exists.
//
// Rate limiting uses the SAME keys and limits as that API route, so the web
// form and the mobile app share one budget (10 requests/hour per IP, 3/hour
// per email). Without it this form would be an open "send email" button.
// Every limited request still lands on the same confirmation — a visitor
// can't tell a throttled request from a sent one.
// -----------------------------------------------------------------------------
export async function requestPasswordResetAction(formData: FormData) {
  // Behind Cloudflare the real client address is in cf-connecting-ip (see
  // lib/request-context.ts). May be null; the limiter key below never is.
  const requestHeaders = await headers();
  const clientIp = clientIpFromHeaders(requestHeaders);

  const parsed = requestPasswordResetSchema.safeParse(
    formDataToObject(formData),
  );
  // Even on invalid input we show the generic confirmation — no enumeration,
  // no field-level "that's not an email" that differs from the success path.
  const done = "/login?reset=requested";
  if (!parsed.success) redirect(done);

  const ipLimit = rateLimit(`pwreset:req:ip:${ipRateLimitKey(clientIp)}`, 10, ONE_HOUR_MS);
  if (!ipLimit.ok) redirect(done);

  // Hash the email for the limiter key so the in-memory limiter never holds
  // a list of real addresses.
  const emailLimit = rateLimit(`pwreset:req:email:${emailKeyFor(parsed.data.email)}`, 3, ONE_HOUR_MS);
  if (!emailLimit.ok) redirect(done);

  try {
    await requestPasswordReset(parsed.data.email, {
      ip: clientIp,
      userAgent: requestHeaders.get("user-agent"),
    });
  } catch (err) {
    console.error("[requestPasswordResetAction] failed:", err);
  }
  redirect(done);
}

// -----------------------------------------------------------------------------
// signIn
// -----------------------------------------------------------------------------
export async function signIn(formData: FormData) {
  // Set when they came from an invite link (see signUp).
  const next = safeInviteReturn(formData.get("next"));
  const parsed = loginSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "Invalid input";
    redirect(authPagePath("/login", { error: message, next }));
  }

  const { email, password } = parsed.data;

  // Single generic error message for both "no user" and "wrong password" so
  // the login form can't be used to probe which emails are registered.
  const GENERIC = "Invalid email or password";

  // Rate limits — the web form had none, so passwords could be guessed here
  // as fast as the server could answer. Same keys and numbers as the mobile
  // login route (api/v1/auth/login), so the two share one budget:
  //   - 20 attempts an hour per client IP
  //   - 10 attempts per 15 minutes per email (works even if the attacker
  //     spreads the guesses over many IPs)
  // Counted for every attempt, whether or not the account exists, so being
  // limited says nothing about which emails are registered.
  const ipLimit = rateLimit(`login:ip:${await currentIpKey()}`, 20, ONE_HOUR_MS);
  if (!ipLimit.ok) redirect(authPagePath("/login", { error: TOO_MANY, next }));
  const emailLimit = rateLimit(`login:email:${emailKeyFor(email)}`, 10, FIFTEEN_MINUTES_MS);
  if (!emailLimit.ok) redirect(authPagePath("/login", { error: TOO_MANY, next }));

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, passwordHash: true, sessionEpoch: true },
  });

  // Always run one full-cost bcrypt comparison, against a real dummy hash
  // when the account doesn't exist, so the response time is the same either
  // way. Otherwise an attacker can time "lookup failed (fast)" against
  // "lookup hit + bcrypt compare (slow)" to learn which emails have accounts.
  const ok = await checkPasswordInConstantTime(password, user?.passwordHash);
  if (!user || !ok) {
    redirect(authPagePath("/login", { error: GENERIC, next }));
  }

  await setSessionCookie(user.id, user.sessionEpoch);
  redirect(next ?? "/");
}

// -----------------------------------------------------------------------------
// signOut
// -----------------------------------------------------------------------------
export async function signOut() {
  await clearSessionCookie();
  redirect("/login");
}
