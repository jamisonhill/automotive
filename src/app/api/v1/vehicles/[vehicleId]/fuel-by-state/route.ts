import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";
import { fuelByState, reportYear, yearRange } from "@/lib/work-rules";

/**
 * GET /api/v1/vehicles/:vehicleId/fuel-by-state?year=2026 → fuel and DEF
 * bought, by calendar quarter and state or province:
 *   { year, rows: [{ quarter, state, gallons, cost, defGallons, defCost }] }
 *
 * Purchases with no state are under state "". Totals to help someone prepare
 * their own return; no tax is worked out here.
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
  const range = yearRange(year);
  const [fuel, def] = await Promise.all([
    prisma.fuelEntry.findMany({ where: { vehicleId, filledAt: range }, select: { filledAt: true, state: true, gallons: true, totalCost: true } }),
    prisma.defEntry.findMany({ where: { vehicleId, filledAt: range }, select: { filledAt: true, state: true, gallons: true, totalCost: true } }),
  ]);
  const shape = (entry: { filledAt: Date; state: string | null; gallons: number; totalCost: number | null }) => ({
    at: entry.filledAt, state: entry.state, gallons: entry.gallons, cost: entry.totalCost,
  });
  return Response.json({ year, rows: fuelByState(fuel.map(shape), def.map(shape)) });
}
