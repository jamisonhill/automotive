import { loggableVehicleWhere } from "@/lib/access";
import { notFound } from "next/navigation";

import { deleteFuelEntry, updateFuelEntry } from "@/app/actions/fuel";
import { FuelForm } from "@/components/fuel-form";
import { ConfirmDelete } from "@/components/confirm-delete";
import { PageHeader } from "@/components/page-header";
import { hasAiConsent } from "@/lib/account";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";

/**
 * Edit a fuel entry. Same form as new, prefilled. Includes a delete action
 * (behind a confirmation step — see ConfirmDelete — so it can't be hit by accident).
 */
export default async function EditFuelEntryPage({
  params,
}: {
  params: Promise<{ id: string; entryId: string }>;
}) {
  const { id, entryId } = await params;
  const userId = await requireUserId();

  const entry = await prisma.fuelEntry.findFirst({
    where: { id: entryId, vehicleId: id, vehicle: loggableVehicleWhere(userId) },
    include: { vehicle: true },
  });
  if (!entry) notFound();

  // Whether the pump-photo scan may send a photo to Anthropic yet (see FuelForm).
  const aiConsent = await hasAiConsent(userId);

  const updateAction = updateFuelEntry.bind(null, id, entryId);
  const deleteAction = deleteFuelEntry.bind(null, id, entryId);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Edit fill-up"
        subtitle={`${entry.vehicle.year} ${entry.vehicle.make} ${entry.vehicle.model}`}
        backHref={`/vehicles/${id}/fuel`}
      />
      <FuelForm
        action={updateAction}
        defaults={entry}
        aiConsent={aiConsent}
        submitLabel="Save changes"
      />

      {/* Two-step delete: a quiet trigger, then an explicit confirmation. */}
      <ConfirmDelete action={deleteAction} itemName="fill-up" />
    </main>
  );
}
