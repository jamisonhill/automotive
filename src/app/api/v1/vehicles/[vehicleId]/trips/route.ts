import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { refuseCrossSite } from "@/lib/request-guards";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";
import { rateLimit } from "@/lib/rate-limit";
import { MAX_TRIPS_LISTED, MAX_TRIPS_PER_VEHICLE, reportYear, tripBodySchema, yearRange } from "@/lib/work-rules";

/**
 * GET  /api/v1/vehicles/:vehicleId/trips?year=2026 → that year's trips, newest first
 * POST /api/v1/vehicles/:vehicleId/trips            → log a trip
 *
 * Work vehicles only (409 `not_work_vehicle` otherwise). Anyone who can see
 * the vehicle can read; logging needs "can view and log". Auth: Bearer or cookie.
 *
 * POST body: startedAt, startOdometer, endOdometer, purpose (business |
 * personal | commute | other), and optionally origin, destination, reason,
 * notes, isLoaded, cargoWeightLbs, revenue, customer, clientId. A repeat of
 * the same clientId answers with the trip already saved.
 */
type Context = { params: Promise<{ vehicleId: string }> };

export async function GET(req: Request, { params }: Context): Promise<Response> {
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
  const trips = await prisma.trip.findMany({
    where: { vehicleId, startedAt: yearRange(year) },
    orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
    take: MAX_TRIPS_LISTED,
    omit: { clientId: true, createdByUserId: true },
  });
  return Response.json({ year, trips });
}

export async function POST(req: Request, { params }: Context): Promise<Response> {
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

  // Far more than anyone drives; stops a script filling the database.
  const limit = rateLimit(`trips:add:${auth.userId}`, 600, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many trips at once. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }

  const body = await parseJsonBody(req, tripBodySchema);
  if (body instanceof Response) return body;
  const { clientId, ...trip } = body;
  if ((await prisma.trip.count({ where: { vehicleId } })) >= MAX_TRIPS_PER_VEHICLE) {
    return Response.json({ ok: false, code: "too_many", message: "This vehicle has reached the limit for trips." }, { status: 409 });
  }

  // A retried save (the phone lost signal after sending) must not log it twice.
  const earlier = clientId
    ? await prisma.trip.findUnique({ where: { vehicleId_clientId: { vehicleId, clientId } }, select: { id: true } })
    : null;
  if (earlier) return Response.json({ ok: true, id: earlier.id, deduped: true });

  try {
    const created = await prisma.trip.create({
      data: { ...trip, vehicleId, clientId: clientId ?? null, createdByUserId: auth.userId },
      select: { id: true },
    });
    return Response.json({ ok: true, id: created.id, deduped: false }, { status: 201 });
  } catch (error) {
    // Could go wrong: the same clientId arrived twice at once. The other one won.
    const winner = clientId
      ? await prisma.trip.findUnique({ where: { vehicleId_clientId: { vehicleId, clientId } }, select: { id: true } })
      : null;
    if (winner) return Response.json({ ok: true, id: winner.id, deduped: true });
    throw error;
  }
}
