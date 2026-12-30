import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody, serviceCreateBodySchema } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { isUniqueViolation, syncOdometerMirror, WRITE_TRANSACTION } from "@/lib/fuel";
import { findOdometerSuspect, odometerSuspectResponse } from "@/lib/odometer-check";
import { syncRemindersWithServiceHistory } from "@/lib/reminder-advance";
import { ENTRY_PHOTOS, serviceEntryJson } from "@/lib/service-entry-json";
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
 *   - The body carries the part and oil details (partBrand, partNumber,
 *     oilType, oilViscosity, oilFilterPart, oilQuarts) but not part
 *     condition, supplier, warranty or the repair narrative — those stay null
 *     and can be filled in on the web.
 *   - Receipts are not part of this request: the phone uploads them afterwards
 *     as photos (POST .../photos with kind=receipt and serviceEntryId).
 *
 * Answers:
 *   201 { ok: true, id }                 saved a new entry
 *   200 { ok: true, id, deduped: true }  we already had this entry (see below)
 *   400 { ok: false, message }           a field is invalid
 *   400 { ok: false, code: "odometer_suspect", ... }
 *                                        the odometer doesn't fit the readings
 *                                        around it; send the same body again
 *                                        with "confirmOdometer": true to save
 *                                        it anyway (src/lib/odometer-check.ts)
 *
 * Safe to retry when the body has a `clientId` (the phone's own id for the
 * entry). If the phone never saw our reply and sends the entry again, the
 * second request finds the first one's row by (vehicle, clientId) and answers
 * with its id instead of creating a twin. Nothing is written again — in
 * particular the reminders are not advanced a second time. The one thing we
 * do check is that the entry's odometer row exists, and create it if not, so
 * "already saved" is only said when all of it was saved (same as fill-ups).
 * The body of a retry is NOT compared with the stored entry: the first one
 * wins. Without a clientId a repeated POST creates a second entry.
 */
/**
 * GET /api/v1/vehicles/:vehicleId/service → { entries: [...] }
 *
 * The vehicle's whole service history, newest first, each entry in the same
 * shape as GET .../service/:id. For the phone's maintenance record. Anyone
 * who can see the vehicle. Capped at 2,000 entries (decades of upkeep).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  if (!(await resolveVehicleAccess(auth.userId, vehicleId))) return new Response("Not found", { status: 404 });
  const entries = await prisma.serviceEntry.findMany({
    where: { vehicleId },
    orderBy: [{ performedAt: "desc" }, { createdAt: "desc" }],
    include: { photos: ENTRY_PHOTOS },
    take: 2_000,
  });
  return Response.json({ entries: entries.map(serviceEntryJson) });
}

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

  const input = await parseJsonBody(req, serviceCreateBodySchema);
  if (input instanceof Response) return input;

  // A trailer may have no odometer. Its service is then logged at 0, which
  // means "no reading": nothing is added to the mileage history and there is
  // nothing to question.
  const isTrailer = access.vehicle.kind === "trailer";
  const noReading = isTrailer && input.odometer === 0;
  const clientId = input.clientId ?? null;

  // Idempotency: an earlier request with this clientId already created the
  // entry. Checked BEFORE the odometer check below — the reading of an entry
  // we already hold must not be questioned a second time.
  const alreadySaved = async (): Promise<Response | null> => {
    if (!clientId) return null;
    const existing = await prisma.serviceEntry.findUnique({
      where: { vehicleId_clientId: { vehicleId, clientId } },
      select: { id: true, odometer: true, performedAt: true },
    });
    if (!existing) return null;
    // Make sure the entry's odometer row is there (repairs a half-finished
    // save; does nothing when the row already matches).
    if (!(isTrailer && existing.odometer === 0)) {
      await prisma.$transaction(
        (tx) =>
          syncOdometerMirror(tx, {
            vehicleId,
            source: "service",
            sourceId: existing.id,
            miles: existing.odometer,
            recordedAt: existing.performedAt,
          }),
        WRITE_TRANSACTION,
      );
    }
    return Response.json({ ok: true, id: existing.id, deduped: true });
  };
  const earlier = await alreadySaved();
  if (earlier) return earlier;

  // The catalog decides the category. Unknown ids and "custom" fall back to
  // "routine" (the catalog itself files "custom" under routine).
  const category = getServiceTypeById(input.serviceType)?.category ?? "routine";

  if (!input.confirmOdometer && !noReading) {
    const suspect = await findOdometerSuspect({
      vehicleId,
      miles: input.odometer,
      recordedAt: input.performedAt,
      source: "service",
    });
    if (suspect) return odometerSuspectResponse(suspect, input.odometer);
  }

  let entryId: string;
  try {
    entryId = await prisma.$transaction(async (tx) => {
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
          // Detail fields: on a new entry "not sent" and "null" both mean empty.
          partBrand: input.partBrand ?? null,
          partNumber: input.partNumber ?? null,
          oilType: input.oilType ?? null,
          oilViscosity: input.oilViscosity ?? null,
          oilFilterPart: input.oilFilterPart ?? null,
          oilQuarts: input.oilQuarts ?? null,
          engineHours: input.engineHours ?? null,
          // Who logged it: decides who may change it later.
          createdByUserId: auth.userId,
          clientId,
        },
        select: { id: true },
      });

      // Engine hours noted with the work are a meter reading too.
      if (input.engineHours != null) {
        await tx.engineHoursReading.create({
          data: { vehicleId, hours: input.engineHours, recordedAt: input.performedAt, createdByUserId: auth.userId },
        });
      }

      // Mirror to the odometer timeline so current mileage stays up to date.
      if (!noReading) {
        await tx.odometerReading.create({
          data: {
            vehicleId,
            miles: input.odometer,
            recordedAt: input.performedAt,
            source: "service",
            sourceId: created.id,
          },
        });
      }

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
  } catch (error) {
    // Two requests with the same clientId arrived together and the other one
    // won: the database's unique rule on (vehicleId, clientId) refused ours,
    // and the transaction undid everything we had written. Return the winner.
    if (isUniqueViolation(error)) {
      const winner = await alreadySaved();
      if (winner) return winner;
    }
    throw error;
  }

  return Response.json({ ok: true, id: entryId }, { status: 201 });
}
