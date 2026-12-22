import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody, serviceBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { WRITE_TRANSACTION } from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";
import { syncRemindersWithServiceHistory } from "@/lib/reminder-advance";
import { getServiceTypeById } from "@/lib/service-types";

/**
 * POST /api/v1/vehicles/:vehicleId/service → log a service entry. Member+.
 *
 * Mirrors the web createServiceEntry action (src/app/actions/service.ts): the
 * entry, its odometer reading, and the reminder advance are written in ONE
 * transaction so a crash between them can't leave a service entry with no
 * mileage row or an un-advanced reminder.
 *
 * Differences from the web form, by design of the mobile contract:
 *   - `category` is not sent; it is looked up from the catalog.
 *   - No receipt upload and none of the parts/warranty/oil detail fields —
 *     those stay null and can be filled in on the web.
 *
 * An odometer that doesn't fit the readings around it is refused with 400
 * `code: "odometer_suspect"` unless the body carries `"confirmOdometer": true`
 * (src/lib/odometer-check.ts).
 *
 * NOT idempotent: unlike fill-ups, ServiceEntry has no clientId column, so a
 * retried POST creates a second entry. Fixing that needs a schema change.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Member+ on the target vehicle (viewers can't write). 404, never 403, so a
  // stranger can't tell this vehicle exists.
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  const input = await parseJsonBody(req, serviceBodySchema);
  if (input instanceof Response) return input;

  // The catalog decides the category. Unknown ids and "custom" fall back to
  // "routine" (the catalog itself files "custom" under routine).
  const category = getServiceTypeById(input.serviceType)?.category ?? "routine";

  if (!input.confirmOdometer) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: input.odometer,
      recordedAt: input.performedAt,
      source: "service",
    });
    if (suspect) return odometerSuspectResponse(suspect, input.odometer);
  }

  const entryId = await prisma.$transaction(async (tx) => {
    const created = await tx.serviceEntry.create({
      data: {
        vehicleId,
        category,
        serviceType: input.serviceType,
        // Only "custom" entries keep a label; for catalog types whatever the
        // client typed is ignored (same as the web).
        customLabel: input.serviceType === "custom" ? input.customLabel ?? null : null,
        performedAt: input.performedAt,
        odometer: input.odometer,
        partsCost: input.partsCost ?? null,
        laborCost: input.laborCost ?? null,
        totalCost: input.totalCost ?? null,
        diy: input.diy,
        shopName: input.shopName ?? null,
        notes: input.notes ?? null,
      },
      select: { id: true },
    });

    // Mirror to the odometer timeline so current mileage stays up to date.
    await tx.odometerReading.create({
      data: {
        vehicleId,
        miles: input.odometer,
        recordedAt: input.performedAt,
        source: "service",
        sourceId: created.id,
      },
    });

    // Bring every reminder that tracks this service type in step with the
    // service history, now that it has one more entry ("custom" is skipped
    // inside the helper). Inside the transaction so both land or neither.
    await syncRemindersWithServiceHistory(
      vehicleId,
      {
        before: null,
        after: { serviceType: input.serviceType, odometer: input.odometer, performedAt: input.performedAt },
      },
      tx,
    );

    return created.id;
  }, WRITE_TRANSACTION);

  return Response.json({ ok: true, id: entryId }, { status: 201 });
}
