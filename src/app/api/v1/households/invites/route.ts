import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { createHouseholdInvite } from "@/lib/invites";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { createInviteSchema } from "@/lib/sharing-schemas";

// POST /api/v1/households/invites  { role }  → owner mints a household invite link.
// The role must be sent and spelled right: guessing "member" for a mistyped
// "viewer" would hand out more access than was asked for.
export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const input = await parseJsonBody(req, createInviteSchema);
  if (input instanceof Response) return input;
  try {
    const invite = await createHouseholdInvite(auth.userId, input.role);
    return Response.json({ ok: true, ...invite });
  } catch (error) {
    return sharingErrorResponse(error, 403);
  }
}
