import { accessibleVehicleWhere } from "@/lib/access";
import { prisma } from "@/lib/db";
import { parseHiddenVehicles, withHidden } from "@/lib/hidden-vehicles";

/**
 * What a person SEES in their garage: everything they have access to, minus
 * the shared vehicles they've hidden. Use it for lists, the timeline, insights
 * and reminder messages. To decide whether someone MAY open or change a
 * vehicle, use lib/access.ts, which knows nothing about hiding.
 */
export async function garageVehicleWhere(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { hiddenVehicles: true } });
  const hidden = parseHiddenVehicles(user?.hiddenVehicles);
  return {
    ...accessibleVehicleWhere(userId),
    // Only other people's cars can be hidden; your own always show.
    NOT: { id: { in: hidden }, userId: { not: userId } },
  };
}

/**
 * Hide someone else's vehicle from this person's garage, or show it again.
 * False when they can't see that vehicle, or when it is their own.
 */
export async function setVehicleHidden(userId: string, vehicleId: string, hidden: boolean): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const vehicle = await tx.vehicle.findFirst({
      where: { id: vehicleId, userId: { not: userId }, AND: accessibleVehicleWhere(userId) },
      select: { id: true },
    });
    if (!vehicle) return false;
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { hiddenVehicles: true } });
    await tx.user.update({
      where: { id: userId },
      data: { hiddenVehicles: withHidden(user.hiddenVehicles, vehicleId, hidden) },
    });
    return true;
  });
}
