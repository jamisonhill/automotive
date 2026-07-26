import { prisma } from "@/lib/db";

/**
 * The unified activity ledger. Fuel-ups, service, and issues from one or many
 * vehicles, merged and sorted newest-first into a single stream — the shape the
 * mobile Timeline tab and the vehicle-detail screen both render.
 *
 * This is deliberately ONE list, not per-category lists: the research (01)
 * flagged the fuel/service/expense split as the shared weakness of the
 * competitors, so the server hands the client a pre-merged stream.
 */
export interface TimelineItem {
  id: string;
  kind: "fuel" | "service" | "issue" | "reminder";
  title: string;
  subtitle: string;
  at: string; // ISO date
  miles: number | null;
  /** Attribution in a shared household. Null until A.4 createdBy lands. */
  byName: string | null;
}

/**
 * Build the merged timeline for the given vehicles. `limit` bounds each source
 * BEFORE the merge, then the merged list is trimmed to `limit` — so a vehicle
 * with 200 fill-ups and no service still yields a full page. Access is the
 * caller's responsibility: pass only vehicleIds the actor can see.
 */
export async function buildTimeline(
  vehicleIds: string[],
  limit = 50,
): Promise<TimelineItem[]> {
  if (vehicleIds.length === 0) return [];

  // Pull each source independently, newest-first, capped. One round-trip each,
  // in parallel — cheaper than a UNION view and keeps the per-kind formatting
  // here rather than in SQL.
  const [fuel, service, issues] = await Promise.all([
    prisma.fuelEntry.findMany({
      where: { vehicleId: { in: vehicleIds } },
      orderBy: { filledAt: "desc" },
      take: limit,
    }),
    prisma.serviceEntry.findMany({
      where: { vehicleId: { in: vehicleIds } },
      orderBy: { performedAt: "desc" },
      take: limit,
    }),
    prisma.issue.findMany({
      where: { vehicleId: { in: vehicleIds } },
      orderBy: { reportedAt: "desc" },
      take: limit,
    }),
  ]);

  const items: TimelineItem[] = [];

  for (const f of fuel) {
    const parts = [`${f.gallons.toFixed(1)} gal`];
    if (f.totalCost != null) parts.push(`$${f.totalCost.toFixed(2)}`);
    if (f.tripMpg != null) parts.push(`${f.tripMpg.toFixed(1)} mpg`);
    items.push({
      id: `fuel_${f.id}`,
      kind: "fuel",
      title: f.station?.trim() ? `Fill-up · ${f.station.trim()}` : "Fill-up",
      subtitle: parts.join(" · "),
      at: f.filledAt.toISOString(),
      miles: f.odometer,
      byName: null,
    });
  }

  for (const s of service) {
    const cost = s.totalCost ?? sumOrNull(s.partsCost, s.laborCost);
    const parts: string[] = [s.diy ? "DIY" : (s.shopName?.trim() || "Service")];
    if (cost != null) parts.push(`$${cost.toFixed(2)}`);
    items.push({
      id: `service_${s.id}`,
      kind: "service",
      title: labelForService(s.serviceType, s.customLabel),
      subtitle: parts.join(" · "),
      at: s.performedAt.toISOString(),
      miles: s.odometer,
      byName: null,
    });
  }

  for (const i of issues) {
    items.push({
      id: `issue_${i.id}`,
      kind: "issue",
      title: i.symptom,
      subtitle:
        i.status === "resolved"
          ? "Resolved"
          : i.status === "monitoring"
            ? "Monitoring"
            : "Open issue",
      at: i.reportedAt.toISOString(),
      miles: i.reportedMileage,
      byName: null,
    });
  }

  // Merge: newest first. String ISO compares chronologically, but parse to be
  // safe across timezone-offset formats.
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return items.slice(0, limit);
}

function sumOrNull(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/** Turn a snake_case serviceType into a readable label; honor a custom label. */
function labelForService(serviceType: string, customLabel: string | null): string {
  if (serviceType === "custom" && customLabel?.trim()) return customLabel.trim();
  return serviceType
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
