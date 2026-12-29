import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { setVehicleHidden } from "@/lib/garage-view";
import { setHiddenSchema } from "@/lib/sharing-schemas";

// PUT /api/v1/vehicles/:vehicleId/hidden  { hidden }  → keep someone else's
// vehicle out of the caller's own garage, or show it again. Only affects the
// caller. 404 for a vehicle they can't see, and for their own.
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  const input = await parseJsonBody(req, setHiddenSchema);
  if (input instanceof Response) return input;
  const changed = await setVehicleHidden(auth.userId, vehicleId, input.hidden);
  return changed ? Response.json({ ok: true }) : new Response("Not found", { status: 404 });
}
