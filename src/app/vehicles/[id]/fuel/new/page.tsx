import { loggableVehicleWhere } from "@/lib/access";
import { notFound } from "next/navigation";

import { createFuelEntry } from "@/app/actions/fuel";
import { FuelForm } from "@/components/fuel-form";
import { PageHeader } from "@/components/page-header";
import { hasAiConsent } from "@/lib/account";
import { prisma } from "@/lib/db";
import { requireUserId } from "@/lib/session";

/**
 * Add a new fill-up. Pre-fills odometer with the vehicle's last known
 * reading as a hint (user usually only adds 5–500 miles since then).
 */
export default async function NewFuelEntryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const userId = await requireUserId();

  const vehicle = await prisma.vehicle.findFirst({
    where: { id, ...loggableVehicleWhere(userId) },
    include: {
      odometerReadings: { orderBy: { recordedAt: "desc" }, take: 1 },
    },
  });
  if (!vehicle) notFound();

  const lastMiles = vehicle.odometerReadings[0]?.miles ?? null;
  // Whether "Snap pump screen" may send a photo to Anthropic yet. When false
  // the form asks first (and the server refuses the scan regardless).
  const aiConsent = await hasAiConsent(userId);
  const boundAction = createFuelEntry.bind(null, vehicle.id);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader
        title="Add fill-up"
        subtitle={`Last odometer: ${
          lastMiles != null ? `${lastMiles.toLocaleString()} mi` : "—"
        }`}
        backHref={`/vehicles/${vehicle.id}/fuel`}
      />
      <FuelForm
        action={boundAction}
        defaults={{ odometer: lastMiles }}
        aiConsent={aiConsent}
        submitLabel="Save fill-up"
      />
    </main>
  );
}
