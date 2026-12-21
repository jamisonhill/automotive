import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { odometerBodySchema, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";

/**
 * POST /api/v1/vehicles/:vehicleId/odometer → record a manual mileage reading
 * (between fill-ups and services). Member+. Mirrors the web logOdometer action
 * in src/app/actions/fuel.ts: one OdometerReading row with source "manual".
 *
 * "Current mileage" everywhere in the app is the reading with the LATEST
 * recordedAt, so a back-dated reading is stored but won't change the number
 * shown on the vehicle card.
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

  const input = await parseJsonBody(req, odometerBodySchema);
  if (input instanceof Response) return input;

  await prisma.odometerReading.create({
    data: {
      vehicleId,
      miles: input.miles,
      recordedAt: input.recordedAt ?? new Date(),
      source: "manual",
    },
  });

  return Response.json({ ok: true }, { status: 201 });
}
