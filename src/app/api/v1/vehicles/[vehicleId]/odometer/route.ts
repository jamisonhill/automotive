import { rateLimit } from "@/lib/rate-limit";
import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { odometerBodySchema, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";

/**
 * POST /api/v1/vehicles/:vehicleId/odometer → record a manual mileage reading
 * (between fill-ups and services). Member+. Mirrors the web logOdometer action
 * in src/app/actions/fuel.ts: one OdometerReading row with source "manual".
 *
 * "Current mileage" everywhere in the app is the reading with the LATEST
 * recordedAt, so a back-dated reading is stored but won't change the number
 * shown on the vehicle card.
 *
 * A reading that doesn't fit the readings around it by date (lower than the
 * one before, higher than the one after, or more than about 2,000 miles a day
 * above the one before) is refused with 400 `code: "odometer_suspect"`. Send
 * `"confirmOdometer": true` to save it anyway. See src/lib/odometer-check.ts.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  // Far more than anyone reads a dashboard; stops a script from piling up rows.
  const limit = rateLimit(`odometer:add:${auth.userId}`, 120, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many readings at once. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }

  const input = await parseJsonBody(req, odometerBodySchema);
  if (input instanceof Response) return input;

  const recordedAt = input.recordedAt ?? new Date();

  if (!input.confirmOdometer) {
    const suspect = await findOdometerSuspect({ vehicleId, miles: input.miles, recordedAt, source: "manual" });
    if (suspect) return odometerSuspectResponse(suspect, input.miles);
  }

  await prisma.odometerReading.create({
    data: { vehicleId, miles: input.miles, recordedAt, source: "manual" },
  });

  return Response.json({ ok: true }, { status: 201 });
}
