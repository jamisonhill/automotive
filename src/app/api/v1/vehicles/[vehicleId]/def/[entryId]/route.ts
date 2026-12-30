import { canMutateEntry } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { refuseCrossSite } from "@/lib/request-guards";
import { requireWorkVehicle, WorkError, workErrorResponse } from "@/lib/work";

/**
 * DELETE /api/v1/vehicles/:vehicleId/def/:entryId → remove a DEF entry. The
 * vehicle's owner, or the person who logged it.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ vehicleId: string; entryId: string }> }): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, entryId } = await params;
  try {
    const { role } = await requireWorkVehicle(auth.userId, vehicleId, "member");
    const entry = await prisma.defEntry.findFirst({ where: { id: entryId, vehicleId } });
    if (!entry || !canMutateEntry(role, entry.createdByUserId, auth.userId)) return apiError("That entry doesn't exist.", 404);
    await prisma.defEntry.delete({ where: { id: entry.id } });
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof WorkError) return workErrorResponse(error);
    throw error;
  }
}
