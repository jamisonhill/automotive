import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { HouseholdError, setVehicleShared } from "@/lib/households";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { setSharedSchema } from "@/lib/sharing-schemas";

// PUT /api/v1/vehicles/:vehicleId/sharing  { shared }  → share this vehicle
// with the caller's household, or make it private. Only the person who added
// the vehicle; everyone else, the household owner included, gets a 404.
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  const input = await parseJsonBody(req, setSharedSchema);
  if (input instanceof Response) return input;
  try {
    await setVehicleShared(auth.userId, vehicleId, input.shared);
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof HouseholdError && error.code === "not_found") {
      return new Response("Not found", { status: 404 });
    }
    return sharingErrorResponse(error);
  }
}
