import { rateLimit } from "@/lib/rate-limit";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { costSummary, expenseTotal, milesDriven, serviceCostOf } from "@/lib/cost-core";
import { garageVehicleWhere } from "@/lib/garage-view";
import { type FuelRow, type FuelSummary, fuelSummary, mpgSeries, round1, round2, round3 } from "@/lib/fuel-core";

/**
 * GET /api/v1/insights → fuel economy and fuel cost for the phone's Insights
 * tab, one object per accessible vehicle. Auth: Bearer or cookie.
 *
 * Every figure comes from fuelSummary() in src/lib/fuel-core.ts — the same
 * function the web fuel and analytics pages use — over ALL of the vehicle's
 * fill-ups. (It used to look at only the newest 40 while the phone labeled
 * the results as totals.)
 *
 * Response:
 *   {
 *     "insights": [{
 *       "id": "…", "name": "2019 Honda CR-V",
 *
 *       // Existing fields the app already decodes. They now hold ALL-TIME
 *       // values, identical to allTime below.
 *       "avgMpg": 26.7,        // measured miles / measured gallons; null until one measured trip
 *       "totalSpent": 1234.56, // dollars, every fill-up
 *       "costPerMile": 0.167,  // fuel dollars per mile over measured trips; null until one has a cost
 *       "fillupCount": 57,     // every fill-up
 *
 *       "allTime":      { …period },
 *       "last12Months": { …period, "since": "2025-12-22T15:00:00.000Z" },
 *
 *       // MPG chart: one point per measured trip, oldest first, newest 40.
 *       "series": [{ "at": "2026-11-02T14:10:00.000Z", "mpg": 27.3 }]
 *     }]
 *   }
 *
 *   period = {
 *     "avgMpg": number | null,       // 1 decimal
 *     "costPerMile": number | null,  // 3 decimals
 *     "totalSpent": number,          // all fill-ups in the period
 *     "fillupCount": number,         // all fill-ups in the period
 *     "measuredMiles": number,       // miles of full-to-full trips closing in the period
 *     "measuredGallons": number,     // fuel burned over those trips
 *     "measuredCost": number         // its cost (trips with every price recorded)
 *   }
 *
 * "last12Months" counts fill-ups dated within the 12 months before now, and
 * trips whose closing fill-up is. A trip may start before the window.
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  // Insights reads a lot of rows. Far more than the app ever asks for; stops a loop.
  const limit = rateLimit(`insights:${auth.userId}`, 240, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many requests. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }

  const vehicles = await prisma.vehicle.findMany({
    where: await garageVehicleWhere(auth.userId),
    distinct: ["id"],
    orderBy: { createdAt: "asc" },
    select: { id: true, nickname: true, year: true, make: true, model: true },
  });

  // Every fill-up of every listed vehicle in ONE query (not one per vehicle),
  // selecting only the six fields the math needs. Measured trips can't be
  // added up in SQL — each depends on the fill-ups before it — so the rows
  // are read and summed here. A decade of weekly fill-ups is ~500 small rows.
  const rows = await prisma.fuelEntry.findMany({
    where: { vehicleId: { in: vehicles.map((v) => v.id) } },
    orderBy: [{ filledAt: "asc" }, { createdAt: "asc" }],
    select: {
      vehicleId: true,
      filledAt: true,
      odometer: true,
      gallons: true,
      totalCost: true,
      partialFill: true,
      missedFill: true,
    },
  });
  // What each vehicle cost beyond fuel, and the odometer readings that say how
  // far it went: four more queries for the whole garage, not four per vehicle.
  const ids = vehicles.map((v) => v.id);
  const [services, defEntries, expenses, readings] = await Promise.all([
    prisma.serviceEntry.findMany({ where: { vehicleId: { in: ids } }, select: { vehicleId: true, performedAt: true, totalCost: true, partsCost: true, laborCost: true } }),
    prisma.defEntry.findMany({ where: { vehicleId: { in: ids } }, select: { vehicleId: true, filledAt: true, totalCost: true } }),
    prisma.expense.findMany({ where: { vehicleId: { in: ids } }, select: { vehicleId: true, amount: true, incurredAt: true, repeatsMonthly: true, endedAt: true } }),
    prisma.odometerReading.findMany({ where: { vehicleId: { in: ids } }, select: { vehicleId: true, miles: true, recordedAt: true } }),
  ]);
  // Sorted into one pile per vehicle once, so nothing is searched again below.
  const pile = <Row extends { vehicleId: string }>(rows: Row[]) => {
    const byVehicle = new Map<string, Row[]>();
    for (const row of rows) {
      const list = byVehicle.get(row.vehicleId);
      if (list) list.push(row);
      else byVehicle.set(row.vehicleId, [row]);
    }
    return byVehicle;
  };
  const piles = { services: pile(services), def: pile(defEntries), expenses: pile(expenses), readings: pile(readings) };

  const rowsByVehicle = new Map<string, FuelRow[]>();
  for (const row of rows) {
    const list = rowsByVehicle.get(row.vehicleId) ?? [];
    list.push(row);
    rowsByVehicle.set(row.vehicleId, list);
  }

  // Trailing 12 months, measured from this moment.
  const now = new Date();
  const since = new Date(now);
  since.setFullYear(since.getFullYear() - 1);

  const insights = vehicles.map((v) => {
    const fuel = rowsByVehicle.get(v.id) ?? [];
    const allTime = period(fuelSummary(fuel));
    const last12Months = { ...period(fuelSummary(fuel, { from: since })), since: since.toISOString() };

    // Everything the vehicle cost in a period, and per mile driven in it.
    const cost = (fuelPerMile: number | null, from?: Date) => {
      const inside = (date: Date) => !from || date.getTime() >= from.getTime();
      return costSummary({
        fuel: fuel.filter((row) => inside(row.filledAt)).reduce((sum, row) => sum + (row.totalCost ?? 0), 0),
        service: (piles.services.get(v.id) ?? []).filter((row) => inside(row.performedAt)).reduce((sum, row) => sum + serviceCostOf(row), 0),
        def: (piles.def.get(v.id) ?? []).filter((row) => inside(row.filledAt)).reduce((sum, row) => sum + (row.totalCost ?? 0), 0),
        other: expenseTotal((piles.expenses.get(v.id) ?? []), { from, to: now }, now),
        miles: milesDriven((piles.readings.get(v.id) ?? []), { from, to: now }),
        fuelPerMile,
      });
    };

    return {
      id: v.id,
      name: v.nickname ?? `${v.year} ${v.make} ${v.model}`,
      // Total cost of running it (fuel, service, DEF and other costs) and the
      // cost of each mile driven. `perMile` is null until the odometer shows
      // miles in the period. Added 2026-12-30.
      cost: { allTime: cost(allTime.costPerMile), last12Months: cost(last12Months.costPerMile, since) },
      // Legacy flat fields = all-time.
      avgMpg: allTime.avgMpg,
      totalSpent: allTime.totalSpent,
      costPerMile: allTime.costPerMile,
      fillupCount: allTime.fillupCount,
      allTime,
      last12Months,
      series: mpgSeries(fuel, 40).map((point) => ({ at: point.at.toISOString(), mpg: round1(point.mpg) })),
    };
  });

  return Response.json({ insights });
}

/** Round a summary for the wire. Rounding happens here, once, at the edge. */
function period(summary: FuelSummary) {
  return {
    avgMpg: summary.avgMpg != null ? round1(summary.avgMpg) : null,
    costPerMile: summary.costPerMile != null ? round3(summary.costPerMile) : null,
    totalSpent: round2(summary.totalSpent),
    fillupCount: summary.fillupCount,
    measuredMiles: summary.measuredMiles,
    measuredGallons: round3(summary.measuredGallons),
    measuredCost: round2(summary.measuredCost),
  };
}
