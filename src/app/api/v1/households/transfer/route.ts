import { z } from "zod";

import { getMyHousehold, transferOwnership, HouseholdError } from "@/lib/households";
import { apiAuth } from "@/lib/api-auth";

// POST /api/v1/households/transfer  { newOwnerUserId }  → owner hands off.
const schema = z.object({ newOwnerUserId: z.string().min(1) });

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
    return Response.json({ ok: false, message: "Missing newOwnerUserId." }, { status: 400 });
  }

  const household = await getMyHousehold(actorId);
  if (!household) {
    return Response.json({ ok: false, message: "You're not in a household." }, { status: 409 });
  }

  try {
    await transferOwnership(household.id, actorId, parsed.data.newOwnerUserId);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof HouseholdError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
