import { HouseholdError } from "@/lib/households";
import { InviteError } from "@/lib/invites";

/**
 * Turn a sharing rule that was broken into the API's reply. Anything else is a
 * real fault and is thrown on, so it shows up as a 500 and in the log.
 */
export function sharingErrorResponse(error: unknown, status = 409): Response {
  if (error instanceof HouseholdError || error instanceof InviteError) {
    return Response.json({ ok: false, code: error.code, message: error.message }, { status });
  }
  throw error;
}
