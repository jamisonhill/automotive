import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { acceptInvite } from "@/lib/invites";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { acceptInviteSchema } from "@/lib/sharing-schemas";

// POST /api/v1/invites/accept  { token, shareVehicleIds? }  → accept an invite
// as the current user, sharing the chosen vehicles. Leaving shareVehicleIds out
// shares every vehicle (see lib/sharing-schemas.ts).
export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const input = await parseJsonBody(req, acceptInviteSchema);
  if (input instanceof Response) return input;
  try {
    const result = await acceptInvite(auth.userId, input.token, input.shareVehicleIds);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return sharingErrorResponse(error);
  }
}
