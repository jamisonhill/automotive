import { z } from "zod";

import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { computeTripStats, recomputeFuelMpgFrom } from "@/lib/fuel";
import { deriveFuelAmounts } from "@/lib/fuel-math";

/**
 * POST /api/v1/vehicles/:vehicleId/fuel  — create a fill-up (mobile outbox
 * target + web). Member+ access. Idempotent on clientId so a retried offline
 * push can't duplicate. Uses the SAME deriveFuelAmounts as the client, then
 * advances matching reminders. Auth: Bearer or cookie.
 *
 * Local fuel schema mirrors @garage/shared's createFuelEntrySchema — garage-app
 * is standalone until the Phase 7 monorepo move.
 */
const bodySchema = z.object({
  filledAt: z.coerce.date(),
  odometer: z.number().int().min(0).max(5_000_000),
  gallons: z.number().positive().max(500),
  pricePerGallon: z.number().positive().max(100).optional(),
  totalCost: z.number().positive().max(10_000).optional(),
  octane: z.number().int().min(70).max(120).optional(),
  station: z.string().trim().max(120).optional(),
  partialFill: z.boolean().default(false),
  missedFill: z.boolean().default(false),
  notes: z.string().trim().max(1000).optional(),
  clientId: z.string().min(1).optional(),
});

export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;

  // Member+ on the target vehicle (viewers can't write).
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) {
    return new Response("Not found", { status: 404 });
  }

  let raw: unknown;
  try { raw = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ ok: false, message: parsed.error.issues[0]?.message ?? "Invalid fill-up." }, { status: 400 });
  }
  const { clientId, ...input } = parsed.data;

  // Idempotency: a prior push with this clientId already created the row.
  if (clientId) {
    const existing = await prisma.fuelEntry.findUnique({
      where: { vehicleId_clientId: { vehicleId, clientId } },
      select: { id: true },
    });
    if (existing) return Response.json({ ok: true, id: existing.id, deduped: true });
  }

  // Fill in the third money field from the other two, identically to the client.
  const amounts = deriveFuelAmounts({
    gallons: input.gallons,
    pricePerGallon: input.pricePerGallon ?? undefined,
    totalCost: input.totalCost ?? undefined,
  });

  // Fuel economy for this fill, from the prior anchor. Same model the web uses.
  const stats = await computeTripStats({
    vehicleId,
    newOdometer: input.odometer,
    newGallons: input.gallons,
    newFilledAt: input.filledAt,
    partialFill: input.partialFill,
    missedFill: input.missedFill,
  });

  try {
    const entry = await prisma.fuelEntry.create({
      data: {
        vehicleId,
        filledAt: input.filledAt,
        odometer: input.odometer,
        gallons: input.gallons,
        pricePerGallon: amounts.pricePerGallon ?? null,
        totalCost: amounts.totalCost ?? null,
        octane: input.octane ?? null,
        station: input.station ?? null,
        partialFill: input.partialFill,
        missedFill: input.missedFill,
        notes: input.notes ?? null,
        tripMiles: stats.tripMiles,
        tripMpg: stats.tripMpg,
        clientId: clientId ?? null,
      },
      select: { id: true },
    });

    // Keep the odometer timeline and reminders current.
    await prisma.odometerReading.create({
      data: { vehicleId, miles: input.odometer, recordedAt: input.filledAt, source: "fuel", sourceId: entry.id },
    });

    // Offline entries can arrive out of order — an entry inserted BEFORE others
    // changes their "last anchor," so recompute everything from this point
    // forward to keep MPG correct (no-op when this is the newest entry).
    await recomputeFuelMpgFrom(vehicleId, input.filledAt);

    return Response.json({ ok: true, id: entry.id, deduped: false });
  } catch (err) {
    // Concurrent retry with the same clientId → return the winner.
    if (isUnique(err) && clientId) {
      const existing = await prisma.fuelEntry.findUnique({
        where: { vehicleId_clientId: { vehicleId, clientId } },
        select: { id: true },
      });
      if (existing) return Response.json({ ok: true, id: existing.id, deduped: true });
    }
    throw err;
  }
}

function isUnique(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "P2002";
}
