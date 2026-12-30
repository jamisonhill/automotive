import { loggableVehicleWhere } from "@/lib/access";
import { notFound } from "next/navigation";

import {
  deletePressureLog,
  updatePressureLog,
} from "@/app/actions/tire-pressures";
import { ConfirmDelete } from "@/components/confirm-delete";
import { PageHeader } from "@/components/page-header";
import {
  PressureLogForm,
  type TireSetOption,
} from "@/components/pressure-log-form";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";

/**
 * Edit (or delete) a single pressure log entry.
 *
 * The tire-set picker shows currently-active sets PLUS the set this log
 * was originally linked to (even if since removed) — so the user can see
 * the historical relationship without it silently disappearing.
 */
export default async function EditPressureLogPage({
  params,
}: {
  params: Promise<{ id: string; logId: string }>;
}) {
  const { id, logId } = await params;
  const userId = await requireUserId();

  const log = await prisma.tirePressureLog.findFirst({
    where: {
      id: logId,
      vehicleId: id,
      vehicle: loggableVehicleWhere(userId),
      // The owner, or the member who added it.
      OR: [{ vehicle: { userId } }, { createdByUserId: userId }],
    },
    // Only what the heading needs: a shared vehicle's VIN, plate and price stay with its owner.
    include: { vehicle: { select: { id: true, year: true, make: true, model: true, userId: true } } },
  });
  if (!log) notFound();

  // Active sets for the picker. Newest install first, mirroring /new.
  const activeSets = await prisma.tireSet.findMany({
    where: { vehicleId: id, removedAt: null },
    orderBy: { installedAt: "desc" },
    select: { id: true, brand: true, model: true, size: true },
  });
  const activeId = activeSets[0]?.id ?? null;

  // If the log links a set that's no longer active, append it so the user
  // sees what's persisted (and can choose to keep or change it).
  let allOptions = activeSets;
  if (log.tireSetId && !activeSets.some((s) => s.id === log.tireSetId)) {
    const linked = await prisma.tireSet.findUnique({
      where: { id: log.tireSetId },
      select: { id: true, brand: true, model: true, size: true },
    });
    if (linked) allOptions = [...activeSets, linked];
  }

  const tireSetOptions: TireSetOption[] = allOptions.map((s) => ({
    id: s.id,
    label: `${s.brand} ${s.model} · ${s.size}`,
    isActive: s.id === activeId,
  }));

  const updateAction = updatePressureLog.bind(null, id, logId);
  const deleteAction = deletePressureLog.bind(null, id, logId);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Edit pressures"
        subtitle={`${log.vehicle.year} ${log.vehicle.make} ${log.vehicle.model}`}
        backHref={`/vehicles/${id}/tires/pressures`}
      />

      <PressureLogForm
        action={updateAction}
        defaults={(({ vehicle: _vehicle, ...fields }) => fields)(log)}
        tireSetOptions={tireSetOptions}
        submitLabel="Save changes"
      />

      {/* Two-step delete: a quiet trigger, then an explicit confirmation. */}
      <ConfirmDelete action={deleteAction} itemName="pressure entry" />
    </main>
  );
}
