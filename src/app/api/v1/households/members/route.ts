import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { getMyHousehold, HouseholdError, removeMember, setMemberRole } from "@/lib/households";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { changeRoleSchema } from "@/lib/sharing-schemas";

// POST /api/v1/households/members  { userId }  → owner removes a member.
const schema = z.object({ userId: z.string().min(1) });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Missing userId." }, { status: 400 });
  }

  const household = await getMyHousehold(actorId);
  if (!household) {
    return Response.json({ ok: false, message: "You're not in a household." }, { status: 409 });
  }

  try {
    await removeMember(household.id, actorId, parsed.data.userId);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof HouseholdError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 403 });
    }
    throw err;
  }
}

// PATCH /api/v1/households/members  { userId, role }  → owner changes what a
// member may do: "member" (view and log) or "viewer" (view only).
export async function PATCH(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const input = await parseJsonBody(req, changeRoleSchema);
  if (input instanceof Response) return input;

  const household = await getMyHousehold(auth.userId);
  if (!household) {
    return Response.json({ ok: false, message: "You're not in a household." }, { status: 409 });
  }
  try {
    await setMemberRole(household.id, auth.userId, input.userId, input.role);
    return Response.json({ ok: true });
  } catch (error) {
    return sharingErrorResponse(error, 403);
  }
}
