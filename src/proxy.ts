import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE_NAME, verifySession } from "@/lib/session-edge";

/*
 * Edge proxy — runs before every matched request.
 * (Next.js 16 renamed this convention from "middleware" to "proxy"; same idea.)
 *
 * Phase 9c: replaced Cloudflare Access JWT verification with our own
 * session cookie. Every request to a gated route must carry a valid
 * `auto_session` cookie. Missing or invalid → redirect to /login.
 *
 * Public paths (no session required):
 *   - /login, /signup, /forgot-password (the unauthenticated screens)
 *   - /terms, /privacy (legal pages anyone may read)
 *   - Static assets and PWA manifest (handled by the matcher exclusion below)
 *
 * IMPORTANT: this runs in the edge runtime, so the only allowed imports
 * are edge-compatible. `jose` is. `@prisma/client` is NOT — that's why we
 * import from `@/lib/session-edge` (jose-only) rather than `@/lib/session`.
 */

// Paths that render their own unauthenticated UI. These must be reachable
// without a session so users can sign up / log in. Anything outside this
// list demands a valid session cookie.
const PUBLIC_PATHS = new Set([
  "/login",
  "/signup",
  // Web reset/verify/invite landing pages — reachable without a session.
  "/forgot-password",
  "/reset",
  "/verify-email",
  "/invite",
  // Legal pages — must be readable without an account (store listings and
  // the login footer link straight to them).
  "/terms",
  "/privacy",
  // Help page — the App Store listing's Support URL; must open without an account.
  "/support",
  // Unauthenticated auth API (mobile + web). Listed individually on purpose:
  // NOT a blanket /api/v1/auth/* allowlist, because verify-email/resend needs
  // a valid session and must stay gated so the proxy sets a trusted x-user-id.
  "/api/v1/auth/password-reset/request",
  "/api/v1/auth/password-reset/check",
  "/api/v1/auth/password-reset/confirm",
  "/api/v1/auth/verify-email/confirm",
  // Cron-triggered sweep — authenticated by a shared secret in the handler,
  // not a session, so it must bypass the session gate here.
  "/api/internal/notifications/sweep",
  // App Store Server Notifications: Apple's servers POST here when a purchase
  // renews, is refunded, expires… They have no session. The handler trusts
  // nothing in the request until the signature inside it verifies against
  // Apple's root certificate. Listed as one exact path, like the others.
  "/api/webhooks/app-store",
  // Render health check — public, no session, must never 307.
  "/api/health",
]);

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Strip any client-supplied `x-user-id` BEFORE doing anything else.
  //
  // This header is a trusted signal: `requireUserId()` in lib/session.ts
  // returns it verbatim without re-verifying the JWT. Only this proxy may
  // set it, and only after the session cookie checks out below.
  //
  // Why "before anything else" matters: the public-path branch used to
  // return `NextResponse.next()` with the original headers intact. Because
  // Next.js server actions dispatch by `Next-Action` id and can be POSTed to
  // ANY route, a request to /login carrying `x-user-id: <someone-else>`
  // reached the action layer with that header still attached — and ran as
  // that user with no session at all. Deleting it here, ahead of every
  // early return, closes that path.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.delete("x-user-id");

  if (PUBLIC_PATHS.has(pathname)) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // The mobile API (/api/v1/*) authenticates per-request via a Bearer access
  // token INSIDE each route (apiAuth), so it must not be forced through the
  // cookie gate — a native app has no cookie and would be 307'd to /login.
  // We still honor a web session cookie if one is present (set x-user-id so
  // web callers get the fast path), but we never REQUIRE it here.
  if (pathname.startsWith("/api/v1/")) {
    // A browser on another site (including another obedworks.com site) must
    // not be able to change anything here with the signed-in person's cookie.
    // Browsers label every request with where it came from; the app signs its
    // requests with a Bearer token and sends no such label. Reading is left
    // alone: another site can't see the answer.
    const changes = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    const site = req.headers.get("sec-fetch-site");
    const hasBearer = req.headers.get("authorization")?.toLowerCase().startsWith("bearer ") ?? false;
    if (changes && !hasBearer && site !== null && site !== "same-origin" && site !== "none") {
      return NextResponse.json({ ok: false, message: "This request came from another site." }, { status: 403 });
    }
    const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (token) {
      const verified = await verifySession(token);
      if (verified) requestHeaders.set("x-user-id", verified.userId);
    }
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return redirectToLogin(req);
  }

  const verified = await verifySession(token);
  if (!verified) {
    // Bad or expired cookie. Clear it so the browser stops sending it,
    // then redirect to /login.
    const response = redirectToLogin(req);
    response.cookies.delete(SESSION_COOKIE_NAME);
    return response;
  }

  // Forward the userId to downstream handlers via a request header so
  // server components don't have to re-verify the JWT. Safe to set now:
  // any inbound value was deleted above, and the cookie is verified.
  requestHeaders.set("x-user-id", verified.userId);
  return NextResponse.next({ request: { headers: requestHeaders } });
}

function redirectToLogin(req: NextRequest): NextResponse {
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

// Match everything except Next internals and static assets.
// The PWA manifest and icons are public (no auth) so users can install the app.
//
// `.well-known/` is also excluded so the proxy never runs on it. Without this,
// an unauthenticated request to `/.well-known/apple-app-site-association` (or
// `assetlinks.json` on Android) falls through to redirectToLogin() and returns
// a 307. Apple's and Google's crawlers do NOT follow that redirect, so mobile
// universal links / app links would silently never verify. Excluding the path
// lets Next serve the static association files directly.
//
// The list is deliberately SPECIFIC. It used to end with "any path that ends
// in .png/.jpg/.jpeg/.svg/.webp/.ico", which skipped the proxy for app routes
// too: /api/photos/<name>.jpg (a person's photo) and even /vehicles/x.png
// never met the session gate here and relied entirely on each route checking
// for itself. A file extension says nothing about whether a URL is public.
// The only real static files are the ones in public/, and everything there
// lives under /icons/ — so that folder is named instead. If a new folder is
// added to public/, add it here too (otherwise its files will redirect to
// /login for signed-out visitors).
//
// How to read the pattern: "match every path EXCEPT one that starts with any
// of these". `$` after favicon.ico and manifest.webmanifest means "exactly
// that path", not "anything beginning with it".
export const config = {
  matcher: [
    "/((?!_next/static/|_next/image|favicon\\.ico$|manifest\\.webmanifest$|icons/|\\.well-known/).*)",
  ],
};
