import { createHash } from "node:crypto";

import { checkPasswordInConstantTime } from "@/lib/account";
import { prisma } from "@/lib/db";
import { issueTokenPair } from "@/lib/mobile-auth";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { loginSchema } from "@/lib/validators";

// POST /api/v1/auth/login  { email, password } → { accessToken, refreshToken, user }
// Public. Generic error for both "no user" and "wrong password" (no enumeration).
//
// Two limits, both answering 429 with a Retry-After header:
//   - per client IP: 20 attempts an hour (stops one machine trying many accounts)
//   - per email:     10 attempts per 15 minutes (stops many machines — or one
//     that lies about its IP — guessing one account's password)
// The web sign-in form (app/actions/auth.ts) uses the SAME keys, so the two
// front ends share one budget and an attacker can't double it by alternating.
export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`login:ip:${ctx.ipKey}`, 20, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many attempts. Try later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }

  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Invalid email or password." }, { status: 400 });
  }

  const { email, password } = parsed.data;

  // Per-account limit. The email is hashed so the in-memory limiter never
  // holds a list of real addresses. Counted for every attempt, existing
  // account or not, so the limit itself doesn't reveal which emails exist.
  // Trade-off to know about: someone can lock a person out of SIGNING IN for
  // up to 15 minutes by guessing wrong on purpose. Phones that are already
  // signed in are unaffected (they refresh, they don't log in).
  const emailKey = createHash("sha256").update(email).digest("hex");
  const emailLimit = rateLimit(`login:email:${emailKey}`, 10, 15 * 60 * 1000);
  if (!emailLimit.ok) {
    return Response.json({ ok: false, message: "Too many attempts. Try later." },
      { status: 429, headers: { "Retry-After": String(emailLimit.retryAfterSeconds) } });
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, passwordHash: true, sessionEpoch: true, emailVerifiedAt: true },
  });

  // Always run one full-cost bcrypt comparison — against the account's hash,
  // or against a real dummy hash when there is no account — so the response
  // time doesn't reveal whether the email is registered.
  const ok = await checkPasswordInConstantTime(password, user?.passwordHash);

  if (!user || !ok) {
    return Response.json({ ok: false, message: "Invalid email or password." }, { status: 401 });
  }

  const tokens = await issueTokenPair(user.id, user.sessionEpoch);
  return Response.json({
    ok: true,
    ...tokens,
    user: { id: user.id, email: user.email, emailVerified: user.emailVerifiedAt != null },
  });
}
