import { z } from "zod";

import { createHouseholdInvite, InviteError } from "@/lib/invites";
import { apiAuth } from "@/lib/api-auth";

// POST /api/v1/households/invites  { role }  → owner mints a household invite link.
const schema = z.object({ role: z.enum(["member", "viewer"]).default("member") });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;
  let body: unknown;
  try { body = await req.json(); } catch { body = {}; }
  const parsed = schema.safeParse(body ?? {});
  const role = parsed.success ? parsed.data.role : "member";

  try {
    const invite = await createHouseholdInvite(userId, role);
    return Response.json({ ok: true, ...invite });
  } catch (err) {
    if (err instanceof InviteError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
