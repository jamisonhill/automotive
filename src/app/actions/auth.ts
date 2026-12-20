"use server";

import { createHash } from "node:crypto";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { sendVerificationEmail } from "@/lib/auth/email-verification";
import { requestPasswordReset } from "@/lib/auth/password-reset";
import { rateLimit } from "@/lib/rate-limit";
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

// -----------------------------------------------------------------------------
// signUp
// -----------------------------------------------------------------------------
export async function signUp(formData: FormData) {
  const parsed = signupSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    // First error wins for the redirect — full per-field errors will come
    // in 9b when the page can render them inline.
    const message = parsed.error.issues[0]?.message ?? "Invalid input";
    redirect(`/signup?error=${encodeURIComponent(message)}`);
  }

  const { email, password } = parsed.data;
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
        `/signup?error=${encodeURIComponent(
          "An account with that email already exists"
        )}`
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
  redirect("/");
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
  const ONE_HOUR_MS = 60 * 60 * 1000;

  // Same header order as lib/request-context.ts: behind Cloudflare the real
  // client address is in cf-connecting-ip. May be null in local dev.
  const requestHeaders = await headers();
  const clientIp =
    requestHeaders.get("cf-connecting-ip") ??
    requestHeaders.get("x-real-ip") ??
    requestHeaders.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;

  const parsed = requestPasswordResetSchema.safeParse(
    formDataToObject(formData),
  );
  // Even on invalid input we show the generic confirmation — no enumeration,
  // no field-level "that's not an email" that differs from the success path.
  const done = "/login?reset=requested";
  if (!parsed.success) redirect(done);

  if (clientIp) {
    const ipLimit = rateLimit(`pwreset:req:ip:${clientIp}`, 10, ONE_HOUR_MS);
    if (!ipLimit.ok) redirect(done);
  }

  // Hash the email for the limiter key so the in-memory limiter never holds
  // a list of real addresses.
  const emailKey = createHash("sha256").update(parsed.data.email).digest("hex");
  const emailLimit = rateLimit(`pwreset:req:email:${emailKey}`, 3, ONE_HOUR_MS);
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
  const parsed = loginSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "Invalid input";
    redirect(`/login?error=${encodeURIComponent(message)}`);
  }

  const { email, password } = parsed.data;

  // Single generic error message for both "no user" and "wrong password" so
  // the login form can't be used to probe which emails are registered.
  const GENERIC = encodeURIComponent("Invalid email or password");

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, passwordHash: true, sessionEpoch: true },
  });

  // Hash a dummy value when the user doesn't exist to keep response time
  // roughly constant — otherwise an attacker can time the difference between
  // "lookup failed (fast)" and "lookup hit + bcrypt compare (slow)" to
  // enumerate accounts. Constant-time is overkill but cheap to add.
  if (!user) {
    await bcrypt.compare(password, "$2a$12$invalidinvalidinvalidinvalidinvali");
    redirect(`/login?error=${GENERIC}`);
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    redirect(`/login?error=${GENERIC}`);
  }

  await setSessionCookie(user.id, user.sessionEpoch);
  redirect("/");
}

// -----------------------------------------------------------------------------
// signOut
// -----------------------------------------------------------------------------
export async function signOut() {
  await clearSessionCookie();
  redirect("/login");
}
