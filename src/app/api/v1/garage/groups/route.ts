import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { garageGroupsBodySchema, visibleGroups } from "@/lib/garage-groups";

/**
 * PUT /api/v1/garage/groups  { groups: [{ name, vehicleIds }] }
 *
 * Replace the caller's own grouping of the garage list. The whole list is sent
 * every time, so creating, renaming, reordering, moving a car and deleting a
 * group are all the same request. Nobody else in the household is affected.
 *
 * Vehicle ids the caller can't see are dropped, not refused: a car may have
 * been archived or unshared since the app last loaded, and that shouldn't stop
 * the rest from saving. Answers with the groups as saved.
 *
 * To read them, see `groups` in GET /api/v1/vehicles. Auth: Bearer or cookie.
 */
export async function PUT(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const input = await parseJsonBody(req, garageGroupsBodySchema);
  if (input instanceof Response) return input;

  const vehicles = await prisma.vehicle.findMany({
    where: accessibleVehicleWhere(auth.userId),
    select: { id: true },
  });
  const groups = visibleGroups(input.groups, vehicles.map((vehicle) => vehicle.id));

  await prisma.user.update({
    where: { id: auth.userId },
    data: { garageGroups: groups.length > 0 ? JSON.stringify(groups) : null },
  });
  return Response.json({ ok: true, groups });
}
