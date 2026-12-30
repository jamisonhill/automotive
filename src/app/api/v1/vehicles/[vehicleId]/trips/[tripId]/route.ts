import { canMutateEntry } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { refuseCrossSite } from "@/lib/request-guards";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";
import { tripBodySchema } from "@/lib/work-rules";

/**
 * GET / PATCH / DELETE /api/v1/vehicles/:vehicleId/trips/:tripId
 *
 * Reading: anyone who can see the vehicle. Changing or deleting: the
 * vehicle's owner, or the person who logged the trip (someone with "can view
 * and log" can't rewrite another person's mileage record).
 */
type Context = { params: Promise<{ vehicleId: string; tripId: string }> };
const NOT_FOUND = "That trip doesn't exist.";

/** Find the trip and check the caller may do this. Returns a Response to send back when not. */
async function open(req: Request, context: Context, change: boolean) {
  if (change) {
    const crossSite = refuseCrossSite(req);
    if (crossSite) return crossSite;
  }
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, tripId } = await context.params;
  try {
    const { role } = await requireWorkVehicle(auth.userId, vehicleId, change ? "member" : "viewer");
    const trip = await prisma.trip.findFirst({ where: { id: tripId, vehicleId } });
    if (!trip) return apiError(NOT_FOUND, 404);
    if (change && !canMutateEntry(role, trip.createdByUserId, auth.userId)) return apiError(NOT_FOUND, 404);
    return { trip };
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }
}

export async function GET(req: Request, context: Context): Promise<Response> {
  const found = await open(req, context, false);
  if (found instanceof Response) return found;
  const { clientId: _clientId, createdByUserId: _createdBy, ...trip } = found.trip;
  return Response.json({ trip });
}

export async function PATCH(req: Request, context: Context): Promise<Response> {
  const found = await open(req, context, true);
  if (found instanceof Response) return found;
  const body = await parseJsonBody(req, tripBodySchema);
  if (body instanceof Response) return body;
  const { clientId: _clientId, ...trip } = body;
  // The body is the whole trip: a field left out is cleared, as on the form.
  await prisma.trip.update({
    where: { id: found.trip.id },
    data: {
      origin: null, destination: null, reason: null, notes: null, isLoaded: null, cargoWeightLbs: null, revenue: null, customer: null,
      ...trip,
    },
  });
  return Response.json({ ok: true });
}

export async function DELETE(req: Request, context: Context): Promise<Response> {
  const found = await open(req, context, true);
  if (found instanceof Response) return found;
  await prisma.trip.delete({ where: { id: found.trip.id } });
  return Response.json({ ok: true });
}
