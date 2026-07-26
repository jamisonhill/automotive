import { revokeRefreshToken } from "@/lib/mobile-auth";

// POST /api/v1/auth/logout { refreshToken } → revoke the session family. Public
// (idempotent; a bad token is a no-op).
export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try { body = await req.json(); } catch { body = {}; }
  const refreshToken = (body as { refreshToken?: unknown })?.refreshToken;
  if (typeof refreshToken === "string" && refreshToken) {
    await revokeRefreshToken(refreshToken);
  }
  return Response.json({ ok: true });
}
