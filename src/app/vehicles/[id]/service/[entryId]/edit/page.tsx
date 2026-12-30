import { loggableVehicleWhere } from "@/lib/access";
import { notFound } from "next/navigation";

import {
  deleteServiceEntry,
  updateServiceEntry,
} from "@/app/actions/service";
import { ConfirmDelete } from "@/components/confirm-delete";
import { PageHeader } from "@/components/page-header";
import { ServiceForm } from "@/components/service-form";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";
import type { ServiceCategory } from "@/lib/service-types";

/**
 * Edit a service entry. Same form as new, prefilled. Includes a delete
 * action behind a confirmation step (ConfirmDelete).
 */
export default async function EditServiceEntryPage({
  params,
}: {
  params: Promise<{ id: string; entryId: string }>;
}) {
  const { id, entryId } = await params;
  const userId = await requireUserId();

  const entry = await prisma.serviceEntry.findFirst({
    where: { id: entryId, vehicleId: id, vehicle: loggableVehicleWhere(userId) },
    // Only what the heading needs: a shared vehicle's VIN, plate and price stay with its owner.
    include: { vehicle: { select: { id: true, year: true, make: true, model: true, userId: true } } },
  });
  if (!entry) notFound();
  // A member may change only what they logged; the owner, anything.
  if (entry.vehicle.userId !== userId && entry.createdByUserId !== userId) notFound();
  // The form gets the entry's own fields and nothing else.
  const { vehicle: _vehicle, createdByUserId: _createdBy, clientId: _clientId, ...fields } = entry;

  const updateAction = updateServiceEntry.bind(null, id, entryId);
  const deleteAction = deleteServiceEntry.bind(null, id, entryId);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Edit service"
        subtitle={`${entry.vehicle.year} ${entry.vehicle.make} ${entry.vehicle.model}`}
        backHref={`/vehicles/${id}/service`}
      />
      <ServiceForm
        action={updateAction}
        defaults={{
          ...fields,
          // Narrow the schema-side strings into the form's discriminated unions
          // so TypeScript stays happy without losing the original DB values.
          category: entry.category as ServiceCategory,
          partCondition: entry.partCondition as
            | "new"
            | "reman"
            | "used"
            | null,
          oilType: entry.oilType as
            | "conventional"
            | "synthetic"
            | "high-mileage"
            | "blend"
            | null,
        }}
        submitLabel="Save changes"
      />

      {/* Two-step delete: a quiet trigger, then an explicit confirmation. */}
      <ConfirmDelete action={deleteAction} itemName="service entry" />
    </main>
  );
}
