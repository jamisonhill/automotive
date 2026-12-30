import { resolveVehicleAccess } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { buildTimelinePage } from "@/lib/timeline";
import { timelineQuery } from "@/lib/timeline-query";

/**
 * GET /api/v1/vehicles/:vehicleId/timeline → one vehicle's history, a page at
 * a time. Auth: Bearer or cookie; any access level can read.
 *
 * Query (all optional):
 *   before       ISO date: only entries at or before this (the next page;
 *                entries already shown at that instant repeat, so skip by id)
 *   limit        1–200, default 100
 *   kinds        comma list of fuel, service, issue
 *   serviceType  a service catalog id, e.g. oil_change
 *
 * Response: { items: TimelineItem[], hasMore: boolean }
 * A vehicle they can't see is a 404, the same as one that doesn't exist.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const { limit, options } = timelineQuery(new URL(req.url), 100);
  return Response.json(await buildTimelinePage([vehicleId], limit, options));
}
