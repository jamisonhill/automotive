import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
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

    return {
      id: v.id,
      name: v.nickname ?? `${v.year} ${v.make} ${v.model}`,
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
