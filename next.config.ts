import type { NextConfig } from "next";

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
    // enforce the real limits themselves (10 MB per photo, 11 MB per request,
    // see lib/photos.ts) and answer 413; this just has to sit above them so
    // they are the ones that decide. It is still a hard ceiling on how much
    // of any request body the server will hold.
    proxyClientMaxBodySize: "12mb",
  },
};

export default nextConfig;
