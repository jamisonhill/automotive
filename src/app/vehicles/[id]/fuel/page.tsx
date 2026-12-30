import { RowLink } from "@/components/row-link";
import { accessibleVehicleWhere, loggableVehicleWhere } from "@/lib/access";
import { ChevronRight, Fuel, Plus } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/page-header";
import { Sparkline } from "@/components/sparkline";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";
import { LocalDateText } from "@/components/local-date-field";
import { computeTrips, fuelSummary, sortFuelRows } from "@/lib/fuel-core";

/*
 * Fuel page — entry point for everything fuel-related on a single vehicle.
 *
 * Layout:
 *   - Stats grid: lifetime MPG, last MPG, $/mile, total spent
 *   - Sparkline: MPG over time
 *
 * Every number comes from the shared math in src/lib/fuel-core.ts — the same
 * functions behind the phone's Insights tab and the web analytics page — and
 * is computed from the raw fill-ups on each load, so the header, the list and
 * the chart always agree (and rows saved under older MPG rules show the
 * corrected value without waiting to be re-saved).
 *   - Lifetime MPG = measured miles / measured gallons (not an average of
 *     per-fill MPGs).
 *   - $ / mile     = cost of the fuel burned over measured full-to-full trips
 *                    / those trips' miles. The first fill-up's cost is not
 *                    counted: that fuel was burned before tracking started.
 *   - Total spent  = every fill-up, measured or not.
 *
 *   - List of recent fills, tap to edit
 *   - "+" CTA to add a new fill-up
 */
export default async function FuelPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const userId = await requireUserId();

  const vehicle = await prisma.vehicle.findFirst({
    where: { id, ...accessibleVehicleWhere(userId) },
    select: { id: true, year: true, make: true, model: true, nickname: true },
  });
  if (!vehicle) notFound();
  const canLog = (await prisma.vehicle.count({ where: { id, ...loggableVehicleWhere(userId) } })) > 0;

  const entries = await prisma.fuelEntry.findMany({
    where: { vehicleId: id },
    orderBy: { filledAt: "desc" },
  });

  const stats = fuelSummary(entries);

  // Each fill-up's MPG, worked out from the raw entries (oldest first).
  const oldestFirst = sortFuelRows(entries);
  const trips = computeTrips(oldestFirst);
  const mpgById = new Map<string, number | null>(
    oldestFirst.map((entry, index) => [entry.id, trips[index].tripMpg])
  );

  // Sparkline data: only entries with a measured MPG, plotted by date.
  const sparklineData = oldestFirst.flatMap((entry) => {
    const mpg = mpgById.get(entry.id);
    return mpg != null ? [{ x: entry.filledAt.getTime(), y: mpg }] : [];
  });

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Fuel & MPG"
        subtitle={
          vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`
        }
        backHref={`/vehicles/${vehicle.id}`}
        actions={
          // Someone who can only view the vehicle gets no "add" button.
          canLog ? (
            <Link href={`/vehicles/${vehicle.id}/fuel/new`}>
              <Button variant="primary" size="sm" aria-label="Add fill-up">
                <Plus className="h-4 w-4" />
              </Button>
            </Link>
          ) : undefined
        }
      />

      {/* Stats grid */}
      <div className="mb-4 grid grid-cols-2 gap-2">
        <StatCard
          label="Lifetime MPG"
          value={fmtMpg(stats.avgMpg)}
          subtitle={`${stats.fillupCount} fill${stats.fillupCount === 1 ? "" : "s"}`}
        />
        <StatCard
          label="Last MPG"
          value={fmtMpg(stats.lastMpg)}
          subtitle={
            stats.lastFilledAt ? (
              <LocalDateText date={stats.lastFilledAt} />
            ) : (
              "—"
            )
          }
        />
        <StatCard
          label="$ / mile"
          value={
            stats.costPerMile != null
              ? `$${stats.costPerMile.toFixed(3)}`
              : "—"
          }
          subtitle={
            stats.pricedMiles > 0
              ? `over ${fmtNum(stats.pricedMiles)} measured mi`
              : "needs two full fills"
          }
        />
        <StatCard
          label="Total spent"
          value={`$${fmtNum(stats.totalSpent, 2)}`}
          subtitle={`${stats.totalGallons.toFixed(1)} gal`}
        />
      </div>

      {/* MPG trend */}
      {sparklineData.length >= 2 && (
        <Card className="mb-4 p-3">
          <div className="mb-1 flex items-baseline justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-secondary">
              MPG trend
            </h2>
            <p className="text-xs text-fg-muted">
              {sparklineData.length} fills
            </p>
          </div>
          <Sparkline data={sparklineData} height={70} />
        </Card>
      )}

      {/* Entry list */}
      {entries.length === 0 ? (
        <Card className="py-10 text-center">
          <Fuel className="mx-auto mb-3 h-8 w-8 text-fg-muted" />
          <p className="mb-4 text-fg-secondary">No fill-ups yet.</p>
          {canLog && (
            <Link href={`/vehicles/${vehicle.id}/fuel/new`}>
              <Button>
                <Plus className="h-4 w-4" />
                Add fill-up
              </Button>
            </Link>
          )}
        </Card>
      ) : (
        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-fg-secondary">
            Recent
          </h2>
          {entries.map((e) => (
            <RowLink
              key={e.id}
              enabled={canLog}
              href={`/vehicles/${vehicle.id}/fuel/${e.id}/edit`}
              className="block"
            >
              <Card className="flex items-center gap-3 p-3 active:bg-bg-overlay">
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="font-semibold text-fg-primary">
                      {mpgById.get(e.id) != null
                        ? `${(mpgById.get(e.id) as number).toFixed(1)} mpg`
                        : e.partialFill
                          ? "Partial"
                          : e.missedFill
                            ? "Missed prior"
                            : "—"}
                    </p>
                    <p className="text-xs text-fg-muted">
                      <LocalDateText date={e.filledAt} />
                    </p>
                  </div>
                  <p className="text-xs text-fg-secondary">
                    {e.gallons.toFixed(2)} gal ·{" "}
                    {e.totalCost != null
                      ? `$${e.totalCost.toFixed(2)}`
                      : "—"}{" "}
                    · {e.odometer.toLocaleString()} mi
                  </p>
                  {e.station && (
                    <p className="text-xs text-fg-muted truncate">
                      {e.station}
                    </p>
                  )}
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" />
              </Card>
            </RowLink>
          ))}
        </div>
      )}
    </main>
  );
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------

function StatCard({
  label,
  value,
  subtitle,
}: {
  label: string;
  value: string;
  subtitle?: React.ReactNode;
}) {
  return (
    <Card className="p-3">
      <p className="text-[10px] uppercase tracking-wider text-fg-muted">
        {label}
      </p>
      <p className="text-xl font-bold text-fg-primary">{value}</p>
      {subtitle && (
        <p className="text-[11px] text-fg-secondary truncate">{subtitle}</p>
      )}
    </Card>
  );
}

function fmtMpg(n: number | null): string {
  if (n == null) return "—";
  return `${n.toFixed(1)}`;
}

function fmtNum(n: number, digits = 0): string {
  return n.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}
