import { prisma } from "@/lib/db";

/**
 * GET /api/health — Render's health check target (render.yaml healthCheckPath).
 * A trivial DB round-trip proves the app can reach Postgres, not just that the
 * process is up. Public (on the /api/v1 prefix bypass? no — /api/health is not
 * under /api/v1, so it's added to the proxy allowlist).
 */
export async function GET(): Promise<Response> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return Response.json({ status: "ok" });
  } catch {
    return Response.json({ status: "degraded", db: "unreachable" }, { status: 503 });
  }
}
