import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";

import { sendVerificationEmail } from "@/lib/auth/email-verification";
import { prisma } from "@/lib/db";
import { issueTokenPair } from "@/lib/mobile-auth";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { signupSchema } from "@/lib/validators";

// POST /api/v1/auth/signup { email, password } → { accessToken, refreshToken, user }
// Public. Mirrors the web signUp: bcrypt cost 12, sends a verification email
// (non-blocking), returns a token pair so the app is logged in immediately.
const BCRYPT_COST = 12;

export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`signup:ip:${ctx.ipKey}`, 10, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many attempts. Try later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }

  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  // The mobile signup posts email + password (no confirmPassword field).
  const parsed = signupSchema
    .innerType()
    .pick({ email: true, password: true })
    .safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: parsed.error.issues[0]?.message ?? "Invalid input." }, { status: 400 });
  }

  const { email, password } = parsed.data;
  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);

  let user;
  try {
    user = await prisma.user.create({
      data: { email, passwordHash },
      select: { id: true, email: true, sessionEpoch: true },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return Response.json({ ok: false, message: "An account with that email already exists." }, { status: 409 });
    }
    throw err;
  }

  try { await sendVerificationEmail(user.id); } catch (e) { console.error("[signup] verify email:", e); }

  const tokens = await issueTokenPair(user.id, user.sessionEpoch);
  return Response.json({
    ok: true,
    ...tokens,
    user: { id: user.id, email: user.email, emailVerified: false },
  });
}
