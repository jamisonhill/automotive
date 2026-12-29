import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { previewInvite } from "@/lib/invites";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { previewInviteSchema } from "@/lib/sharing-schemas";

// POST /api/v1/invites/preview  { token }  → { householdName, invitedBy, role,
// expiresAt }, so a person can see what they're joining first. Changes nothing.
// A POST so the token stays out of URLs and logs.
export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const input = await parseJsonBody(req, previewInviteSchema);
  if (input instanceof Response) return input;
  try {
    return Response.json({ ok: true, ...(await previewInvite(input.token)) });
  } catch (error) {
    return sharingErrorResponse(error);
  }
}
