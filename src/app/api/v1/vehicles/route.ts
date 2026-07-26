import { z } from "zod";

import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { canAddVehicle } from "@/lib/entitlements";
import { computeReminderStatus } from "@/lib/reminders";

/**
 * GET /api/v1/vehicles → the caller's garage as VehicleSummary[] (owned +
 * household + shared). Each row is pre-computed for the Garage home card:
 * current mileage, last MPG, and the single most-pressing reminder. Auth:
 * Bearer (mobile) or cookie (web).
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const vehicles = await prisma.vehicle.findMany({
    where: accessibleVehicleWhere(auth.userId),
    distinct: ["id"],
    orderBy: { createdAt: "asc" },
    include: {
      odometerReadings: { orderBy: { recordedAt: "desc" }, take: 1 },
      fuelEntries: { orderBy: { filledAt: "desc" }, take: 1 },
      reminders: { where: { isActive: true } },
    },
  });

  const now = new Date();
  const summaries = vehicles.map((v) => {
    const currentMiles = v.odometerReadings[0]?.miles ?? null;
    const lastMpg = v.fuelEntries[0]?.tripMpg ?? null;

    // Most-pressing reminder: worst status, then soonest. Reuse the engine.
    let nextDue: { label: string; status: "ok" | "due_soon" | "overdue"; detail: string } | null = null;
    let worstRank = -1;
    const rank = { overdue: 3, due_soon: 2, ok: 1, no_data: 0 } as const;
    for (const r of v.reminders) {
      const computed = computeReminderStatus(r, [], currentMiles, now);
      if (computed.status === "no_data") continue;
      const thisRank = rank[computed.status];
      if (thisRank > worstRank) {
        worstRank = thisRank;
        nextDue = {
          label: r.label,
          status: computed.status,
          detail: detailFor(computed.milesRemaining, computed.daysRemaining),
        };
      }
    }

    return {
      id: v.id,
      nickname: v.nickname,
      year: v.year,
      make: v.make,
      model: v.model,
      currentMiles,
      lastMpg,
      nextDue,
    };
  });

  return Response.json({ vehicles: summaries });
}

/**
 * POST /api/v1/vehicles → create a vehicle for the caller. Enforces the
 * free-plan vehicle cap (402 with the precise count so the app can show
 * "2 of 2 — upgrade" rather than a generic block). Returns the new row as a
 * VehicleSummary so the client can append it without a re-fetch. Auth: Bearer
 * or cookie. Mirrors the web createVehicle action; garage-app is standalone, so
 * the schema is inline (like the fuel route).
 */
const createSchema = z.object({
  nickname: z.string().trim().max(60).optional(),
  year: z.number().int().min(1900).max(2100),
  make: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(60),
  trim: z.string().trim().max(60).optional(),
  currentMiles: z.number().int().min(0).max(5_000_000).optional(),
});

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid vehicle." },
      { status: 400 },
    );
  }

  // Free-plan cap check BEFORE writing. A 402 tells the app to route to the
  // paywall; the counts drive the "2 of 2 vehicles" copy.
  const cap = await canAddVehicle(auth.userId);
  if (!cap.allowed) {
    return Response.json(
      {
        ok: false,
        code: "vehicle_limit",
        message: `You've reached the ${cap.max}-vehicle limit on the free plan.`,
        current: cap.current,
        max: cap.max,
      },
      { status: 402 },
    );
  }

  const input = parsed.data;
  const vehicle = await prisma.vehicle.create({
    data: {
      userId: auth.userId,
      nickname: input.nickname?.trim() || null,
      year: input.year,
      make: input.make,
      model: input.model,
      trim: input.trim?.trim() || null,
    },
    select: { id: true, nickname: true, year: true, make: true, model: true },
  });

  // Seed the odometer so the new card shows mileage immediately, and so MPG has
  // a baseline once the first fill-up lands.
  if (input.currentMiles != null) {
    await prisma.odometerReading.create({
      data: {
        vehicleId: vehicle.id,
        miles: input.currentMiles,
        recordedAt: new Date(),
        source: "manual",
      },
    });
  }

  // Return the new row already shaped as a VehicleSummary (no reminders yet).
  return Response.json(
    {
      ok: true,
      vehicle: {
        id: vehicle.id,
        nickname: vehicle.nickname,
        year: vehicle.year,
        make: vehicle.make,
        model: vehicle.model,
        currentMiles: input.currentMiles ?? null,
        lastMpg: null,
        nextDue: null,
      },
    },
    { status: 201 },
  );
}

/** Human-friendly "in 320 mi" / "overdue by 2 wks" from the computed remainders. */
function detailFor(milesRemaining: number | null, daysRemaining: number | null): string {
  if (milesRemaining != null && milesRemaining < 0) return `overdue by ${Math.abs(milesRemaining)} mi`;
  if (daysRemaining != null && daysRemaining < 0) return `overdue by ${Math.abs(daysRemaining)} d`;
  if (milesRemaining != null && (daysRemaining == null || milesRemaining < daysRemaining * 30)) {
    return `in ${milesRemaining} mi`;
  }
  if (daysRemaining != null) return `in ${daysRemaining} d`;
  return "due";
}
