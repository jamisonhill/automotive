import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";
import { reportYear, summarizeTrips, yearRange } from "@/lib/work-rules";

/**
 * GET /api/v1/vehicles/:vehicleId/trips/summary?year=2026 → the year in
 * figures: miles by purpose, the business share, and for trips that record a
 * load, loaded and empty miles and revenue per mile. See summarizeTrips().
 *
 * Also lists the years that have trips, for a year picker. Figures only: this
 * is a record of what was driven, not a deduction or tax amount.
 */
export async function GET(req: Request, { params }: { params: Promise<{ vehicleId: string }> }): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  try {
    await requireWorkVehicle(auth.userId, vehicleId, "viewer");
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }
  const year = reportYear(new URL(req.url));
  const [trips, all] = await Promise.all([
    prisma.trip.findMany({
      where: { vehicleId, startedAt: yearRange(year) },
      select: { startOdometer: true, endOdometer: true, purpose: true, isLoaded: true, revenue: true },
    }),
    prisma.trip.findMany({ where: { vehicleId }, select: { startedAt: true } }),
  ]);
  const years = [...new Set(all.map((trip) => trip.startedAt.getUTCFullYear()))].sort((a, b) => b - a);
  return Response.json({ year, years, ...summarizeTrips(trips) });
}
