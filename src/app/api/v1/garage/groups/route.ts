import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { garageGroupsBodySchema, keepHiddenMembers, parseStoredGroups, visibleGroups } from "@/lib/garage-groups";
import { parseHiddenVehicles } from "@/lib/hidden-vehicles";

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

  // The app doesn't know about hidden cars, so put them back where they were.
  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { garageGroups: true, hiddenVehicles: true },
  });
  const stored = keepHiddenMembers(
    groups,
    parseStoredGroups(user?.garageGroups),
    parseHiddenVehicles(user?.hiddenVehicles),
  );

  await prisma.user.update({
    where: { id: auth.userId },
    data: { garageGroups: stored.length > 0 ? JSON.stringify(stored) : null },
  });
  return Response.json({ ok: true, groups });
}
