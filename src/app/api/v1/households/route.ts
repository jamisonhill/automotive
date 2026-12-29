import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { createHousehold, getMyHousehold, getSharing } from "@/lib/households";
import { pendingInvites } from "@/lib/invites";
import { sharingErrorResponse } from "@/lib/sharing-errors";
import { createHouseholdSchema } from "@/lib/sharing-schemas";

/**
 * GET  /api/v1/households  → {
 *   household,       // the one the caller is in (+ members), or null
 *   myVehicles,      // [{ id, name, isShared }] — also without a household,
 *                    //   for choosing what to share when creating or joining
 *   sharedWithMe,    // [{ id, name, ownerName, isHidden }]
 *   invites          // [{ id, role, createdAt, expiresAt }] unused links;
 *                    //   always empty unless the caller owns the household
 * }
 * POST /api/v1/households   { name, shareVehicleIds? }  → create a household,
 *   caller becomes owner. Leaving shareVehicleIds out shares every vehicle
 *   (see lib/sharing-schemas.ts).
 * Both gated (session required).
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const [household, sharing] = await Promise.all([getMyHousehold(auth.userId), getSharing(auth.userId)]);
  const invites = household ? await pendingInvites(household.id, auth.userId) : [];
  return Response.json({ household, ...sharing, invites });
}

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const input = await parseJsonBody(req, createHouseholdSchema);
  if (input instanceof Response) return input;
  try {
    const household = await createHousehold(auth.userId, input.name, input.shareVehicleIds);
    return Response.json({ ok: true, household });
  } catch (error) {
    return sharingErrorResponse(error);
  }
}
