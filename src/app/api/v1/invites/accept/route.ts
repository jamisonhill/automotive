import { z } from "zod";

import { acceptInvite, InviteError } from "@/lib/invites";
import { apiAuth } from "@/lib/api-auth";

// POST /api/v1/invites/accept  { token }  → accept an invite as the current user.
const schema = z.object({ token: z.string().min(1) });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Missing invite token." }, { status: 400 });
  }

  try {
    const result = await acceptInvite(userId, parsed.data.token);
    return Response.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof InviteError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 409 });
    }
    throw err;
  }
}
