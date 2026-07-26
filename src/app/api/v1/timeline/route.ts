import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { buildTimeline } from "@/lib/timeline";

/**
 * GET /api/v1/timeline → the unified activity ledger across EVERY vehicle the
 * caller can see (owned + household + shared), newest first. Powers the Timeline
 * tab. Auth: Bearer or cookie.
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // The set of vehicle ids the actor may read — the same predicate the garage
  // list uses, so the timeline never surfaces a vehicle the card list hides.
  const vehicles = await prisma.vehicle.findMany({
    where: accessibleVehicleWhere(auth.userId),
    distinct: ["id"],
    select: { id: true, nickname: true, year: true, make: true, model: true },
  });
  const ids = vehicles.map((v) => v.id);
  const nameById = new Map(
    vehicles.map((v) => [v.id, v.nickname ?? `${v.year} ${v.make} ${v.model}`]),
  );

  const items = await buildTimeline(ids, 60);

  // Tag each item with which vehicle it belongs to, so a multi-vehicle timeline
  // can label rows. The item id is `${kind}_${rowId}`; we re-query cheaply only
  // if we need per-item vehicle — but buildTimeline doesn't return vehicleId, so
  // expose the vehicle list alongside for the client to group/filter if it wants.
  return Response.json({ items, vehicles: [...nameById.entries()].map(([id, name]) => ({ id, name })) });
}
