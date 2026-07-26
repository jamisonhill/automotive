import { leaveHousehold, HouseholdError } from "@/lib/households";
import { requireUserId } from "@/lib/session";

// POST /api/v1/households/leave  → leave voluntarily (owner is blocked).
export async function POST(): Promise<Response> {
  const userId = await requireUserId();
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
