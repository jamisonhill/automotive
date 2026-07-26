import { leaveHousehold, HouseholdError } from "@/lib/households";
import { apiAuth } from "@/lib/api-auth";

// POST /api/v1/households/leave  → leave voluntarily (owner is blocked).
export async function POST(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;
  try {
    await leaveHousehold(userId);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof HouseholdError) {
      return Response.json({ ok: false, code: err.code, message: err.message }, { status: 409 });
    }
    throw err;
  }
}
