import { RefreshError, rotateRefreshToken } from "@/lib/mobile-auth";

// POST /api/v1/auth/refresh { refreshToken } → { accessToken, refreshToken }
// Public. Rotates the refresh token; reuse of a rotated token revokes the whole
// family and returns 401 (forces re-login).
export async function POST(req: Request): Promise<Response> {
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const refreshToken = (body as { refreshToken?: unknown })?.refreshToken;
  if (typeof refreshToken !== "string" || !refreshToken) {
    return Response.json({ ok: false, message: "Missing refresh token." }, { status: 400 });
  }

  try {
    const tokens = await rotateRefreshToken(refreshToken);
    return Response.json({ ok: true, ...tokens });
  } catch (err) {
    if (err instanceof RefreshError) {
      // All refresh failures look the same to the client: re-authenticate.
      return Response.json({ ok: false, message: "Session expired." }, { status: 401 });
    }
    throw err;
  }
}
