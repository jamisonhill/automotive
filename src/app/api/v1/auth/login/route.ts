import bcrypt from "bcryptjs";

import { prisma } from "@/lib/db";
import { issueTokenPair } from "@/lib/mobile-auth";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";
import { loginSchema } from "@/lib/validators";

// POST /api/v1/auth/login  { email, password } → { accessToken, refreshToken, user }
// Public. Generic error for both "no user" and "wrong password" (no enumeration).
export async function POST(req: Request): Promise<Response> {
  const ctx = getRequestContext(req);
  if (ctx.ip) {
    const limit = rateLimit(`login:ip:${ctx.ip}`, 20, 60 * 60 * 1000);
    if (!limit.ok) {
      return Response.json({ ok: false, message: "Too many attempts. Try later." },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
    }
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
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, passwordHash: true, sessionEpoch: true, emailVerifiedAt: true },
  });

  // Constant-ish time: always run a compare so timing doesn't reveal existence.
  const ok = user
    ? await bcrypt.compare(password, user.passwordHash)
    : await bcrypt.compare(password, "$2a$12$invalidinvalidinvalidinvalidinvali").then(() => false);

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
