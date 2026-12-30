import { loggableVehicleWhere } from "@/lib/access";
import { notFound } from "next/navigation";

import {
  deleteReminder,
  updateReminder,
} from "@/app/actions/reminders";
import { ConfirmDelete } from "@/components/confirm-delete";
import { PageHeader } from "@/components/page-header";
import { ReminderForm } from "@/components/reminder-form";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";

/**
 * Edit (or delete) a single reminder.
 */
export default async function EditReminderPage({
  params,
}: {
  params: Promise<{ id: string; reminderId: string }>;
}) {
  const { id, reminderId } = await params;
  const userId = await requireUserId();

  const reminder = await prisma.reminder.findFirst({
    where: {
      id: reminderId,
      vehicleId: id,
      vehicle: loggableVehicleWhere(userId),
      // The owner, or the member who added it.
      OR: [{ vehicle: { userId } }, { createdByUserId: userId }],
    },
    // Only what the heading needs: a shared vehicle's VIN, plate and price stay with its owner.
    include: { vehicle: { select: { id: true, year: true, make: true, model: true, userId: true } } },
  });
  if (!reminder) notFound();

  const updateAction = updateReminder.bind(null, id, reminderId);
  const deleteAction = deleteReminder.bind(null, id, reminderId);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Edit reminder"
        subtitle={`${reminder.vehicle.year} ${reminder.vehicle.make} ${reminder.vehicle.model}`}
        backHref={`/vehicles/${id}/reminders`}
      />

      <ReminderForm
        action={updateAction}
        defaults={(({ vehicle: _vehicle, ...fields }) => fields)(reminder)}
        submitLabel="Save changes"
      />

      {/* Two-step delete: a quiet trigger, then an explicit confirmation. */}
      <ConfirmDelete action={deleteAction} itemName="reminder" />
    </main>
  );
}
