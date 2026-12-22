import { resolveVehicleAccess } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { ENTRY_PHOTOS, serviceEntryJson } from "@/lib/service-entry-json";

/**
 * GET /api/v1/vehicles/:vehicleId/service/last?serviceType=<id>
 *   → `{ entry }`  the most recent entry of that service type on this vehicle
 *   → `{ entry: null }` when that type has never been logged here
 *
 * The phone uses it to prefill "same as last time" (same oil, same filter…).
 * `entry` has exactly the shape GET .../service/:entryId returns — both are
 * built by serviceEntryJson. Any role can read, viewers included.
 *
 * "Most recent" = latest performedAt (when the work was done, not when it was
 * typed in); two entries on the same instant fall back to the one saved last.
 *
 * serviceType=custom is allowed and returns the latest custom entry, whatever
 * its label — every custom entry is a different job, so the phone should
 * treat that prefill as a loose hint.
 *
 * Routing note: this folder ("last") sits next to "[entryId]". Next.js always
 * prefers a literal folder name over a [placeholder], so /service/last lands
 * here and never reaches the entry route as an entry called "last". (Entry
 * ids are random cuid strings, so no real entry can be named "last".)
 *
 * What could go wrong:
 *   400 { ok: false, message }  no serviceType in the query string
 *   404 "Not found"             no access to the vehicle (or no such vehicle)
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Access first, so a stranger gets the same 404 whatever the query says.
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access) return new Response("Not found", { status: 404 });

  const serviceType = new URL(req.url).searchParams.get("serviceType")?.trim() ?? "";
  if (!serviceType) return apiError("serviceType is required.", 400);

  const entry = await prisma.serviceEntry.findFirst({
    where: { vehicleId, serviceType },
    orderBy: [{ performedAt: "desc" }, { createdAt: "desc" }],
    include: { photos: ENTRY_PHOTOS },
  });

  return Response.json({ entry: entry ? serviceEntryJson(entry) : null });
}
