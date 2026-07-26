import { accessibleVehicleWhere } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";

/**
 * GET /api/v1/insights → per-vehicle fuel-economy trend + cost rollups for the
 * Insights tab. For each accessible vehicle: an MPG series (oldest→newest, for
 * a left-to-right chart), average MPG, total fuel spend, and cost-per-mile over
 * the window. Everything is derived from stored fuel entries — no new columns.
 * Auth: Bearer or cookie.
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const vehicles = await prisma.vehicle.findMany({
    where: accessibleVehicleWhere(auth.userId),
    distinct: ["id"],
    orderBy: { createdAt: "asc" },
    select: { id: true, nickname: true, year: true, make: true, model: true },
  });

  const insights = await Promise.all(
    vehicles.map(async (v) => {
      // Newest 40 fill-ups; reverse to oldest-first for a chronological chart.
      const fuel = await prisma.fuelEntry.findMany({
        where: { vehicleId: v.id },
        orderBy: { filledAt: "desc" },
        take: 40,
        select: { filledAt: true, tripMpg: true, tripMiles: true, totalCost: true, gallons: true },
      });
      const chrono = [...fuel].reverse();

      // MPG series — only full fills with a valid computed tripMpg carry a point.
      const series = chrono
        .filter((f) => f.tripMpg != null)
        .map((f) => ({ at: f.filledAt.toISOString(), mpg: round1(f.tripMpg as number) }));

      const mpgValues = series.map((p) => p.mpg);
      const avgMpg = mpgValues.length ? round1(mean(mpgValues)) : null;

      // Cost-per-mile over the window: total spend / total miles driven. Miles
      // come from tripMiles (miles since the last full fill) so partial/missed
      // fills don't distort the denominator.
      const totalSpent = sum(chrono.map((f) => f.totalCost ?? 0));
      const totalMiles = sum(chrono.map((f) => f.tripMiles ?? 0));
      const costPerMile = totalMiles > 0 ? totalSpent / totalMiles : null;

      return {
        id: v.id,
        name: v.nickname ?? `${v.year} ${v.make} ${v.model}`,
        avgMpg,
        totalSpent: round2(totalSpent),
        costPerMile: costPerMile != null ? round2(costPerMile) : null,
        fillupCount: chrono.length,
        series,
      };
    }),
  );

  return Response.json({ insights });
}

function sum(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0);
}
function mean(xs: number[]): number {
  return sum(xs) / xs.length;
}
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
