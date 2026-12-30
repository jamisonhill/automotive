import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { garageVehicleWhere } from "@/lib/garage-view";
import { buildTimelinePage } from "@/lib/timeline";
import { timelineQuery } from "@/lib/timeline-query";

/**
 * GET /api/v1/timeline → the unified activity ledger across EVERY vehicle the
 * caller can see (owned + household + shared), newest first. Powers the Timeline
 * tab. Auth: Bearer or cookie.
 */
export async function GET(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // The set of vehicle ids the actor may read — the same predicate the garage
  // list uses, so the timeline never surfaces a vehicle the card list hides.
  const vehicles = await prisma.vehicle.findMany({
    where: await garageVehicleWhere(auth.userId),
    distinct: ["id"],
    select: { id: true, nickname: true, year: true, make: true, model: true },
  });
  const ids = vehicles.map((v) => v.id);
  const nameById = new Map(
    vehicles.map((v) => [v.id, v.nickname ?? `${v.year} ${v.make} ${v.model}`]),
  );

  // Optional: ?before=<ISO date>&limit=<n>&kinds=fuel,service,issue&serviceType=<id>
  // &vehicleId=<id>. With none of them this answers as it always has.
  const url = new URL(req.url);
  const { limit, options } = timelineQuery(url, 60);
  const onlyVehicle = url.searchParams.get("vehicleId");
  const { items, hasMore } = await buildTimelinePage(
    // An id they can't see matches nothing, the same as one that doesn't exist.
    onlyVehicle ? ids.filter((id) => id === onlyVehicle) : ids,
    limit,
    options,
  );

  // Each item already carries vehicleId / vehicleName / entryId (see
  // buildTimeline). The top-level `vehicles` list is kept for clients that
  // want to build a filter menu without scanning the items.
  return Response.json({ items, hasMore, vehicles: [...nameById.entries()].map(([id, name]) => ({ id, name })) });
}
