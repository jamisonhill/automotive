import { NextResponse } from "next/server";

import { accessibleVehicleWhere } from "@/lib/access";
import { prisma } from "@/lib/db";
import {
  buildDatasetCsv,
  isExportDataset,
  vehicleSlug,
} from "@/lib/export-datasets";
import { requireUserId } from "@/lib/session";

/*
 * CSV export — one route handler that dispatches by dataset.
 *
 *   GET /api/export/{vehicleId}/{dataset}
 *
 * Datasets:
 *   fuel | service | tires | reminders | issues | odometer
 *
 * The Cloudflare Access proxy gates the request, so we trust the
 * caller is the owner. Dataset is validated against the allowlist
 * before any DB call so a typo can't land us with an invalid query.
 *
 * The queries and column lists live in src/lib/export-datasets.ts, shared
 * with the full account export so both produce identical CSVs.
 */

function todayStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ vehicleId: string; dataset: string }> }
) {
  const { vehicleId, dataset } = await params;
  const userId = await requireUserId();

  if (!isExportDataset(dataset)) {
    return new NextResponse("Unknown dataset", { status: 400 });
  }

  // Confirm the vehicle exists and is active. We need the identifying
  // fields anyway for the filename slug.
  const vehicle = await prisma.vehicle.findFirst({
    // Export is allowed for any access path — never hold data hostage.
    where: { id: vehicleId, ...accessibleVehicleWhere(userId) },
    select: { id: true, year: true, make: true, model: true, nickname: true },
  });
  if (!vehicle) {
    return new NextResponse("Vehicle not found", { status: 404 });
  }

  const csv = await buildDatasetCsv(vehicleId, dataset);
  const filename = `automotive-${vehicleSlug(vehicle)}-${dataset}-${todayStamp()}.csv`;

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      // Each export is a fresh read; no caching.
      "Cache-Control": "no-store",
    },
  });
}
