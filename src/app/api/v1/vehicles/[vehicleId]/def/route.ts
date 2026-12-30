import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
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
    await requireWorkVehicle(auth.userId, vehicleId, "member", { adding: true });
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }
  const limit = rateLimit(`def:add:${auth.userId}`, 120, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many entries at once. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }
  const body = await parseJsonBody(req, defBodySchema);
  if (body instanceof Response) return body;
  const created = await prisma.defEntry.create({
    data: { ...body, vehicleId, createdByUserId: auth.userId },
    select: { id: true },
  });
  return Response.json({ ok: true, id: created.id }, { status: 201 });
}
