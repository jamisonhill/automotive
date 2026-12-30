import type { NextConfig } from "next";

/*
 * Security headers sent with EVERY response (pages, API replies, files).
 * Each one tells the browser to refuse a class of trick:
 *
 *  - X-Content-Type-Options: nosniff
 *      Believe the Content-Type we send. Stops a browser from "sniffing" an
 *      uploaded file and deciding to run it as a script.
 *  - X-Frame-Options: DENY  (and CSP frame-ancestors 'none', its modern twin)
 *      Never show this site inside a frame on another site. Blocks
 *      "clickjacking": an invisible copy of our Delete button under someone
 *      else's "Click to win".
 *  - Referrer-Policy: strict-origin-when-cross-origin
 *      When someone follows a link to another site, tell that site only our
 *      domain, never the full URL (which can contain ids or reset tokens).
 *  - Strict-Transport-Security
 *      "Only ever talk to this host over HTTPS", remembered for two years.
 *      Browsers ignore it on plain-http connections, so local development
 *      and LAN access by IP are unaffected. No `preload` (that is a
 *      near-permanent commitment for the whole domain; decide separately).
 *  - Permissions-Policy
 *      Switch off browser features the site doesn't use. The fuel, vehicle
 *      and service forms use <input type="file" capture="environment">, which
 *      opens the phone's own camera app and doesn't need a permission, but
 *      camera stays allowed for our own pages in case in-page capture is
 *      added. Microphone, location, payment and USB are off everywhere.
 *  - Content-Security-Policy (deliberately minimal)
 *      Only directives that can't break a page: no framing, no <base> tag
 *      pointing elsewhere, no plugins. A full policy (script-src and so on)
 *      would need per-request nonces for Next's inline scripts and a pass
 *      through every page in a browser, so it is NOT set here.
 */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
  },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  },
];

// Standalone output produces a minimal node_modules tree for the Docker runtime image.
// Keeps the container small and lets us avoid copying the whole repo into prod.
const nextConfig: NextConfig = {
  output: "standalone",
  // Allow the iPhone (and other LAN devices) to load Next.js dev resources
  // like the HMR client and client-component JS bundles. Without this,
  // Next 16 blocks the requests as cross-origin and the page renders
  // server HTML but never hydrates — meaning useEffect/onChange never run.
  // Dev-only setting; production is unaffected.
  allowedDevOrigins: ["192.168.0.16"],
  // Attach the security headers above to every path.
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // Allow the OCR endpoint to receive larger image payloads from iPhone camera shots.
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
    // Every request passes through src/proxy.ts, and Next keeps at most this
    // much of a request body for whatever runs after the proxy. Its default
    // is 10 MB, and anything longer is silently CUT OFF, not refused — so a
    // photo a hair over the limit reached the upload routes as a broken form
    // ("couldn't be read") instead of a clear "too large". The upload routes
    // enforce the real limits themselves (10 MB per photo, see lib/photos.ts;
    // 20 MB per document, 21 MB per request, see lib/documents.ts) and answer
    // 413; this just has to sit above them so they are the ones that decide.
    // It is still a hard ceiling on how much of any request body the server
    // will hold.
    proxyClientMaxBodySize: "24mb",
  },
};

export default nextConfig;
