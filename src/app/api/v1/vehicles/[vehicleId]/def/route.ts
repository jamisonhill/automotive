import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { refuseCrossSite } from "@/lib/request-guards";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";
import { defBodySchema } from "@/lib/work-rules";

/**
 * POST /api/v1/vehicles/:vehicleId/def { filledAt, gallons, totalCost?, state?, notes? }
 *
 * Log diesel exhaust fluid for a work vehicle. It counts toward spending and
 * the fuel-by-state report, and never toward MPG (it is not in FuelEntry).
 * Needs "can view and log". 409 `not_work_vehicle` on any other vehicle.
 */
export async function POST(req: Request, { params }: { params: Promise<{ vehicleId: string }> }): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  try {
    await requireWorkVehicle(auth.userId, vehicleId, "member");
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }
  const body = await parseJsonBody(req, defBodySchema);
  if (body instanceof Response) return body;
  const created = await prisma.defEntry.create({
    data: { ...body, vehicleId, createdByUserId: auth.userId },
    select: { id: true },
  });
  return Response.json({ ok: true, id: created.id }, { status: 201 });
}
