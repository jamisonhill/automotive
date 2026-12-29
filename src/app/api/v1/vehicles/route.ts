import { z } from "zod";

import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { canAddVehicle } from "@/lib/entitlements";
import { parseStoredGroups, visibleGroups } from "@/lib/garage-groups";
import { householdIdForNewVehicle } from "@/lib/households";
import { odometerJson } from "@/lib/odometer";
import { loadReminderStatuses } from "@/lib/reminder-status";
import { pickNextDue, reminderJson } from "@/lib/reminders";

/**
 * GET /api/v1/vehicles → the caller's garage as VehicleSummary[] (owned +
 * household + shared). Each row is pre-computed for the Garage home card:
 * the odometer (last reading + today's estimate), last MPG, and the single
 * most-pressing reminder. `groups` is this person's own grouping of the list
 * (see lib/garage-groups.ts); older apps ignore it. Auth:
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
      // Newest fill-up that HAS an MPG. Partial fills (and the first fill
      // ever) store none, so taking simply the newest entry made the card's
      // MPG disappear after every partial fill.
      fuelEntries: { where: { tripMpg: { not: null } }, orderBy: { filledAt: "desc" }, take: 1 },
    },
  });

  // Reminder status + odometer estimate for every vehicle in one go, from the
  // same loader the vehicle screen, the web and the email sweep use.
  const statuses = await loadReminderStatuses(
    vehicles.map((v) => v.id),
    { activeOnly: true },
  );

  const summaries = vehicles.map((v) => {
    const status = statuses.get(v.id);
    const lastMpg = v.fuelEntries[0]?.tripMpg ?? null;

    // Most-pressing reminder: worst status, then least runway left.
    const next = status ? pickNextDue(status.reminders) : null;

    return {
      id: v.id,
      nickname: v.nickname,
      year: v.year,
      make: v.make,
      model: v.model,
      // currentMiles (last valid reading), odometerReadAt, estimatedMiles,
      // mileageIsEstimate, odometerConfidence — see odometerJson().
      ...(status ? odometerJson(status.odometer) : { currentMiles: null }),
      lastMpg,
      // label / status / detail as before, plus the numeric fields.
      nextDue: next ? reminderJson(next) : null,
    };
  });

  const user = await prisma.user.findUnique({ where: { id: auth.userId }, select: { garageGroups: true } });
  const groups = visibleGroups(parseStoredGroups(user?.garageGroups), summaries.map((v) => v.id));

  return Response.json({ vehicles: summaries, groups });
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
      // If the creator is in a household, the new vehicle is shared with it.
      householdId: await householdIdForNewVehicle(auth.userId),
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
