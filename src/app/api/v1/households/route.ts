import { z } from "zod";

import { createHousehold, getMyHousehold, HouseholdError } from "@/lib/households";
import { apiAuth } from "@/lib/api-auth";

/**
 * GET  /api/v1/households  → the household the caller is in (+ members), or null.
 * POST /api/v1/households   { name }  → create a household, caller becomes owner.
 * Both gated (session required).
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;
  const household = await getMyHousehold(userId);
  return Response.json({ household });
}

const createSchema = z.object({ name: z.string().trim().min(1).max(60) });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "A household name is required." }, { status: 400 });
  }

  try {
    const household = await createHousehold(userId, parsed.data.name);
    return Response.json({ ok: true, household });
  } catch (err) {
    if (err instanceof HouseholdError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 409 });
    }
    throw err;
  }
}
