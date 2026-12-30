import { prisma } from "@/lib/db";
import { getServiceTypeById } from "@/lib/service-types";
import { TIMELINE_KINDS, type TimelineOptions } from "@/lib/timeline-query";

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
  /** `${kind}_${entryId}` — unique across kinds, handy as a list key. */
  id: string;
  /** The raw database row id (the `id` above without its kind prefix). */
  entryId: string;
  /** Which vehicle the row belongs to, so a client can open/edit the entry. */
  vehicleId: string;
  /** Display name for that vehicle: its nickname, else "year make model". */
  vehicleName: string;
  kind: "fuel" | "service" | "issue" | "reminder" | "trip" | "def" | "expense";
  title: string;
  subtitle: string;
  at: string; // ISO date
  miles: number | null;
  /** Attribution in a shared household. Null until A.4 createdBy lands. */
  byName: string | null;
  /** For a service: its catalog id ("oil_change", "custom"), so the app can
   *  pick an icon and filter by type. Null for everything else. */
  serviceTypeId: string | null;
  /** For a service: "routine", "repair", "inspection", "modification" or
   *  "diagnostic". Null for everything else. */
  category: string | null;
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
  options: TimelineOptions = {},
): Promise<TimelineItem[]> {
  return (await buildTimelinePage(vehicleIds, limit, options)).items;
}

/**
 * The same, and also whether anything older was left out, so the app knows
 * whether to offer "Show Earlier".
 */
export async function buildTimelinePage(
  vehicleIds: string[],
  limit = 50,
  options: TimelineOptions = {},
): Promise<{ items: TimelineItem[]; hasMore: boolean }> {
  if (vehicleIds.length === 0) return { items: [], hasMore: false };

  const wanted = options.serviceType ? ["service"] : (options.kinds ?? TIMELINE_KINDS);
  // "At or before", not "before": several entries can share one instant (two
  // services logged for the same day), and a strict cut would lose the ones
  // that didn't fit on the previous page. The app drops the repeats by id.
  const older = options.before ? { lte: options.before } : undefined;
  // One more than asked for from each source: if the merged list is longer
  // than `limit`, something older exists.
  const take = limit + 1;

  // Pull each source independently, newest-first, capped. One round-trip each,
  // in parallel — cheaper than a UNION view and keeps the per-kind formatting
  // here rather than in SQL.
  const [vehicles, fuel, service, issues, trips, def, expenses] = await Promise.all([
    // Names for the vehicleName field on every item. A vehicle that somehow
    // isn't found (it shouldn't happen — callers pass ids they just loaded)
    // falls back to an empty name rather than throwing.
    prisma.vehicle.findMany({
      where: { id: { in: vehicleIds } },
      select: { id: true, nickname: true, year: true, make: true, model: true },
    }),
    wanted.includes("fuel")
      ? prisma.fuelEntry.findMany({
          where: { vehicleId: { in: vehicleIds }, filledAt: older },
          orderBy: { filledAt: "desc" },
          take,
        })
      : [],
    wanted.includes("service")
      ? prisma.serviceEntry.findMany({
          where: { vehicleId: { in: vehicleIds }, performedAt: older, serviceType: options.serviceType },
          orderBy: { performedAt: "desc" },
          take,
        })
      : [],
    wanted.includes("issue")
      ? prisma.issue.findMany({
          where: { vehicleId: { in: vehicleIds }, reportedAt: older },
          orderBy: { reportedAt: "desc" },
          take,
        })
      : [],
    wanted.includes("trip")
      ? prisma.trip.findMany({ where: { vehicleId: { in: vehicleIds }, startedAt: older }, orderBy: { startedAt: "desc" }, take })
      : [],
    // DEF is bought at the pump, so it comes with the fill-ups.
    wanted.includes("fuel")
      ? prisma.defEntry.findMany({ where: { vehicleId: { in: vehicleIds }, filledAt: older }, orderBy: { filledAt: "desc" }, take })
      : [],
    // Other costs, listed on the day they were paid (a monthly one, on the day
    // it started). Only when nothing narrower was asked for.
    wanted.includes("expense")
      ? prisma.expense.findMany({ where: { vehicleId: { in: vehicleIds }, incurredAt: older }, orderBy: { incurredAt: "desc" }, take })
      : [],
  ]);

  const vehicleNameById = new Map(
    vehicles.map((v) => [v.id, v.nickname ?? `${v.year} ${v.make} ${v.model}`]),
  );
  const nameFor = (vehicleId: string) => vehicleNameById.get(vehicleId) ?? "";

  const items: TimelineItem[] = [];

  for (const f of fuel) {
    const parts = [`${f.gallons.toFixed(1)} gal`];
    if (f.totalCost != null) parts.push(`$${f.totalCost.toFixed(2)}`);
    if (f.tripMpg != null) parts.push(`${f.tripMpg.toFixed(1)} mpg`);
    items.push({
      id: `fuel_${f.id}`,
      entryId: f.id,
      vehicleId: f.vehicleId,
      vehicleName: nameFor(f.vehicleId),
      kind: "fuel",
      title: f.station?.trim() ? `Fill-up · ${f.station.trim()}` : "Fill-up",
      subtitle: parts.join(" · "),
      at: f.filledAt.toISOString(),
      miles: f.odometer,
      byName: null,
      serviceTypeId: null,
      category: null,
    });
  }

  for (const s of service) {
    const cost = s.totalCost ?? sumOrNull(s.partsCost, s.laborCost);
    const parts: string[] = [s.diy ? "DIY" : (s.shopName?.trim() || "Service")];
    if (cost != null) parts.push(`$${cost.toFixed(2)}`);
    items.push({
      id: `service_${s.id}`,
      entryId: s.id,
      vehicleId: s.vehicleId,
      vehicleName: nameFor(s.vehicleId),
      kind: "service",
      title: labelForService(s.serviceType, s.customLabel),
      subtitle: parts.join(" · "),
      at: s.performedAt.toISOString(),
      miles: s.odometer,
      byName: null,
      serviceTypeId: s.serviceType,
      category: getServiceTypeById(s.serviceType)?.category ?? null,
    });
  }

  for (const i of issues) {
    items.push({
      id: `issue_${i.id}`,
      entryId: i.id,
      vehicleId: i.vehicleId,
      vehicleName: nameFor(i.vehicleId),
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
      serviceTypeId: null,
      category: null,
    });
  }

  for (const t of trips) {
    const miles = t.endOdometer - t.startOdometer;
    const purpose = t.purpose.charAt(0).toUpperCase() + t.purpose.slice(1);
    const parts = [`${miles.toLocaleString("en-US")} mi`, purpose];
    if (t.isLoaded !== null) parts.push(t.isLoaded ? "Loaded" : "Empty");
    items.push({
      id: `trip_${t.id}`,
      entryId: t.id,
      vehicleId: t.vehicleId,
      vehicleName: nameFor(t.vehicleId),
      kind: "trip",
      title: t.destination?.trim() ? `Trip · ${t.destination.trim()}` : "Trip",
      subtitle: parts.join(" · "),
      at: t.startedAt.toISOString(),
      miles: t.endOdometer,
      byName: null,
      serviceTypeId: null,
      category: null,
    });
  }

  for (const d of def) {
    const parts = [`${d.gallons.toFixed(1)} gal`];
    if (d.totalCost != null) parts.push(`$${d.totalCost.toFixed(2)}`);
    if (d.state) parts.push(d.state);
    items.push({
      id: `def_${d.id}`,
      entryId: d.id,
      vehicleId: d.vehicleId,
      vehicleName: nameFor(d.vehicleId),
      kind: "def",
      title: "DEF",
      subtitle: parts.join(" · "),
      at: d.filledAt.toISOString(),
      miles: null,
      byName: null,
      serviceTypeId: null,
      category: null,
    });
  }

  for (const e of expenses) {
    const category = e.category.charAt(0).toUpperCase() + e.category.slice(1);
    items.push({
      id: `expense_${e.id}`,
      entryId: e.id,
      vehicleId: e.vehicleId,
      vehicleName: nameFor(e.vehicleId),
      kind: "expense",
      title: e.label?.trim() || category,
      subtitle: `$${e.amount.toFixed(2)}${e.repeatsMonthly ? " a month" : ""}`,
      at: e.incurredAt.toISOString(),
      miles: null,
      byName: null,
      serviceTypeId: null,
      category: null,
    });
  }

  // Merge: newest first. String ISO compares chronologically, but parse to be
  // safe across timezone-offset formats.
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { items: items.slice(0, limit), hasMore: items.length > limit };
}

function sumOrNull(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * The name to show for a service entry: the custom label for "custom", else the
 * catalog's label ("Engine air filter") — the same wording the entry's own
 * screen uses, so a row and the screen it opens can't disagree. A type that
 * isn't in the catalog (an old or hand-entered one) falls back to its id with
 * the underscores turned into spaces.
 */
function labelForService(serviceType: string, customLabel: string | null): string {
  if (serviceType === "custom" && customLabel?.trim()) return customLabel.trim();
  const fromCatalog = getServiceTypeById(serviceType)?.label;
  if (fromCatalog) return fromCatalog;
  return serviceType
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}
