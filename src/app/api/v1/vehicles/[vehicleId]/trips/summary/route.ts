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
    // Only the first and last dates, not every trip ever logged.
    prisma.trip.aggregate({ where: { vehicleId }, _min: { startedAt: true }, _max: { startedAt: true } }),
  ]);
  // Every year from the first trip to the last, newest first. (A year with no
  // trips in between is offered too; it simply shows zeros.)
  const [first, last] = [all._min.startedAt?.getUTCFullYear(), all._max.startedAt?.getUTCFullYear()];
  const years = first != null && last != null ? Array.from({ length: last - first + 1 }, (_, index) => last - index) : [];
  return Response.json({ year, years, ...summarizeTrips(trips) });
}
