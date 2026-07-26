import { headers } from "next/headers";

import { getSession } from "@/lib/session";
import { verifyAccessToken } from "@/lib/mobile-auth";

/**
 * Dual-credential auth for /api/v1 routes. One set of endpoints serves both:
 *  - MOBILE: `Authorization: Bearer <accessToken>` → verified statelessly + epoch.
 *  - WEB: the httpOnly session cookie (via getSession), or the x-user-id header
 *    the proxy sets after verifying that cookie.
 *
 * Returns the userId on success, or a 401 Response the route returns directly:
 *
 *   const auth = await apiAuth();
 *   if (auth instanceof Response) return auth;
 *   // ...use auth.userId
 *
 * Note: the proxy lets /api/v1/* through WITHOUT requiring a cookie (mobile has
 * none), so authentication happens HERE, not at the edge.
 */
export async function apiAuth(): Promise<{ userId: string } | Response> {
  const h = await headers();

  const authz = h.get("authorization");
  if (authz && authz.toLowerCase().startsWith("bearer ")) {
    const token = authz.slice(7).trim();
    const verified = await verifyAccessToken(token);
    if (verified) return { userId: verified.userId };
    return unauthorized(); // a Bearer was presented but is bad — don't fall through
  }

  // Web: proxy-set header (fast path) …
  const fromHeader = h.get("x-user-id");
  if (fromHeader) return { userId: fromHeader };

  // … or verify the cookie directly.
  const session = await getSession();
  if (session) return { userId: session.userId };

  return unauthorized();
}

function unauthorized(): Response {
  return Response.json(
    { ok: false, message: "Authentication required." },
    { status: 401 },
  );
}
