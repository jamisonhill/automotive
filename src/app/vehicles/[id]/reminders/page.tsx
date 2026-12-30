import { RowLink } from "@/components/row-link";
import { accessibleVehicleWhere, loggableVehicleWhere } from "@/lib/access";
import { Bell, ChevronRight, Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { seedCommonReminders } from "@/app/actions/reminders";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/page-header";
import { prisma } from "@/lib/db";
import { loadVehicleReminderStatus } from "@/lib/reminder-status";
import { requireUserId } from "@/lib/session";
import {
  urgencySortKey,
  type ReminderComputed,
  type ReminderStatus,
} from "@/lib/reminders";

/*
 * Reminders list. Active reminders rendered first, sorted by urgency
 * (overdue at the top); paused reminders below in a quieter section.
 *
 * Status comes from loadVehicleReminderStatus (src/lib/reminder-status.ts),
 * which combines:
 *   - Reminder row (intervals + saved last-done)
 *   - The latest matching ServiceEntry (last-done follows service history)
 *   - The vehicle's odometer estimate (drives miles-remaining)
 */
export default async function RemindersPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const userId = await requireUserId();

  const vehicle = await prisma.vehicle.findFirst({
    where: { id, ...accessibleVehicleWhere(userId) },
    select: {
      id: true,
      year: true,
      make: true,
      model: true,
      nickname: true,
    },
  });
  if (!vehicle) notFound();
  const canLog = (await prisma.vehicle.count({ where: { id, ...loggableVehicleWhere(userId) } })) > 0;

  // Status for every reminder (paused ones included) from the shared loader —
  // the same one the phone API and the email sweep use, so this page can
  // never show a different status than they do. It reads the reminders, the
  // matching service entries and the odometer estimate for us.
  const { reminders: computed } = await loadVehicleReminderStatus(id);

  const active = computed
    .filter((c) => c.reminder.isActive)
    .sort((a, b) => urgencySortKey(a) - urgencySortKey(b));
  const paused = computed.filter((c) => !c.reminder.isActive);

  const overdueCount = active.filter((c) => c.status === "overdue").length;
  const dueSoonCount = active.filter((c) => c.status === "due_soon").length;

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Reminders"
        subtitle={
          vehicle.nickname ?? `${vehicle.year} ${vehicle.make} ${vehicle.model}`
        }
        backHref={`/vehicles/${vehicle.id}`}
        actions={
          // Someone who can only view the vehicle gets no "add" button.
          canLog ? (
            <Link href={`/vehicles/${vehicle.id}/reminders/new`}>
              <Button variant="primary" size="sm" aria-label="Add reminder">
                <Plus className="h-4 w-4" />
              </Button>
            </Link>
          ) : undefined
        }
      />

      {/* Headline counts so the user knows at a glance. Only renders
          when there's at least one alert state to show. */}
      {(overdueCount > 0 || dueSoonCount > 0) && (
        <div className="mb-4 flex gap-2 text-xs">
          {overdueCount > 0 && (
            <span className="rounded-full bg-danger/15 px-2.5 py-1 font-semibold text-danger">
              {overdueCount} overdue
            </span>
          )}
          {dueSoonCount > 0 && (
            <span className="rounded-full bg-warning/15 px-2.5 py-1 font-semibold text-warning">
              {dueSoonCount} due soon
            </span>
          )}
        </div>
      )}

      {active.length === 0 && paused.length === 0 ? (
        <Card className="py-10 text-center">
          <Bell className="mx-auto mb-3 h-8 w-8 text-fg-muted" />
          <p className="mb-4 text-fg-secondary">No reminders set.</p>
          <div className="flex flex-col items-center gap-2">
            {canLog && (
              <Link href={`/vehicles/${vehicle.id}/reminders/new`}>
                <Button>
                  <Plus className="h-4 w-4" />
                  Add reminder
                </Button>
              </Link>
            )}
            {/* Seed action — bound to vehicleId so the button just submits.
                Idempotent: the action skips serviceTypes already present,
                so re-clicking will never duplicate rows. */}
            {canLog && (
              <form action={seedCommonReminders.bind(null, vehicle.id)}>
                <Button type="submit" variant="ghost" size="sm">
                  <Sparkles className="h-4 w-4" />
                  Add common reminders
                </Button>
              </form>
            )}
          </div>
        </Card>
      ) : (
        <>
          {active.length > 0 && (
            <div className="space-y-2">
              {active.map((c) => (
                <ReminderRow
                  key={c.reminder.id}
                  vehicleId={vehicle.id} canLog={canLog}
                  computed={c}
                />
              ))}
            </div>
          )}

          {paused.length > 0 && (
            <>
              <h2 className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-fg-secondary">
                Paused
              </h2>
              <div className="space-y-2">
                {paused.map((c) => (
                  <ReminderRow
                    key={c.reminder.id}
                    vehicleId={vehicle.id} canLog={canLog}
                    computed={c}
                    paused
                  />
                ))}
              </div>
            </>
          )}
        </>
      )}
    </main>
  );
}

// -----------------------------------------------------------------------------
// Row
// -----------------------------------------------------------------------------

function ReminderRow({
  vehicleId,
  canLog,
  computed,
  paused = false,
}: {
  vehicleId: string;
  /** False for someone who can only view: rows aren't links then. */
  canLog: boolean;
  computed: ReminderComputed;
  paused?: boolean;
}) {
  const { reminder, milesRemaining, daysRemaining, status, mileageBlocked } =
    computed;

  return (
    <RowLink
      enabled={canLog}
      href={`/vehicles/${vehicleId}/reminders/${reminder.id}/edit`}
      className="block"
    >
      <Card
        className={`flex items-center gap-3 p-3 active:bg-bg-overlay ${
          paused ? "opacity-60" : ""
        }`}
      >
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <p className="font-semibold text-fg-primary truncate">
              {reminder.label}
            </p>
            {!paused && <StatusPill status={status} />}
          </div>
          <p className="mt-1 text-xs text-fg-secondary">
            {describeRemaining(milesRemaining, daysRemaining, mileageBlocked)}
            {describeInterval(
              reminder.intervalMiles,
              reminder.intervalMonths
            ) && (
              <span className="text-fg-muted">
                {" · "}
                {describeInterval(
                  reminder.intervalMiles,
                  reminder.intervalMonths
                )}
              </span>
            )}
          </p>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" />
      </Card>
    </RowLink>
  );
}

function StatusPill({ status }: { status: ReminderStatus }) {
  if (status === "overdue") {
    return (
      <span className="rounded-full bg-danger/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-danger">
        Overdue
      </span>
    );
  }
  if (status === "due_soon") {
    return (
      <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-warning">
        Due soon
      </span>
    );
  }
  if (status === "no_data") {
    return (
      <span className="rounded-full bg-bg-overlay px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
        No data
      </span>
    );
  }
  return null;
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------

/**
 * Render the "X mi · Y days" line on a row. Emit whichever dimensions
 * we have data for; pluralize naturally; fall back to a friendly
 * placeholder when neither dimension is computable.
 */
function describeRemaining(
  miles: number | null,
  days: number | null,
  // Set when the mileage side was left out because the odometer reading is
  // missing ("unknown") or too old to trust ("stale").
  mileageBlocked: "stale" | "unknown" | null = null
): string {
  const parts: string[] = [];
  if (miles != null) {
    if (miles < 0) {
      parts.push(`${Math.abs(miles).toLocaleString()} mi over`);
    } else {
      parts.push(`${miles.toLocaleString()} mi`);
    }
  }
  if (days != null) {
    if (days < 0) {
      parts.push(`${Math.abs(days)} days over`);
    } else if (days === 1) {
      parts.push("1 day");
    } else {
      parts.push(`${days} days`);
    }
  }
  // Say so rather than quietly showing only the date side (or nothing).
  if (mileageBlocked != null) parts.push("update odometer for mileage");
  if (parts.length === 0) return "No last-done data yet";
  return parts.join(" · ");
}

/**
 * Compact "every 5,000 mi / 6 mo" sub-line. Only the dimensions actually
 * set on the reminder appear.
 */
function describeInterval(
  miles: number | null,
  months: number | null
): string | null {
  const parts: string[] = [];
  if (miles != null) parts.push(`${miles.toLocaleString()} mi`);
  if (months != null) parts.push(`${months} mo`);
  if (parts.length === 0) return null;
  return `every ${parts.join(" / ")}`;
}
