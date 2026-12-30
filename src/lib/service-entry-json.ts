// Type-only import: it is erased when the file is compiled, so this module
// still loads without a database (see "Pure" below).
import type { Prisma } from "@prisma/client";

import { serviceLabel } from "./service-types";

/*
 * The JSON shape of one service entry in the phone API.
 *
 * Two endpoints return it and must agree field for field:
 *   GET /api/v1/vehicles/:vehicleId/service/:entryId   (the edit screen)
 *   GET /api/v1/vehicles/:vehicleId/service/last       ("same as last time")
 * Building it in one place is what keeps them from drifting apart.
 *
 * Pure: no database or Next.js imports, so the unit tests can load it.
 */

/** The database columns this shape is built from. */
export interface ServiceEntryRow {
  id: string;
  serviceType: string;
  category: string;
  customLabel: string | null;
  performedAt: Date;
  odometer: number;
  totalCost: number | null;
  partsCost: number | null;
  laborCost: number | null;
  diy: boolean;
  shopName: string | null;
  notes: string | null;
  partBrand: string | null;
  partNumber: string | null;
  oilViscosity: string | null;
  oilType: string | null;
  oilFilterPart: string | null;
  oilQuarts: number | null;
  engineHours?: number | null;
  photos: { id: string; kind: string }[];
}

/**
 * How to load an entry's photos for this shape: only the id and the kind
 * ("receipt", "before", ...), oldest first. `id` breaks a tie between two
 * photos saved in the same millisecond so the order never flips between calls.
 * The image itself is fetched separately from /api/v1/photos/:id/file.
 */
export const ENTRY_PHOTOS = {
  select: { id: true, kind: true },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
} satisfies Prisma.ServiceEntry$photosArgs;

/**
 * Turn a database row (loaded with `include: { photos: ENTRY_PHOTOS }`) into
 * the API's `entry` object. Unset optional values are sent as null, never
 * left out, so the phone can rely on every key being there.
 *
 * Deliberately NOT included: clientId (the phone's retry token) and
 * receiptPath (a server file name).
 */
export function serviceEntryJson(entry: ServiceEntryRow) {
  return {
    id: entry.id,
    serviceType: entry.serviceType,
    // Human label: the catalog label, or what the user typed for "custom".
    label: serviceLabel(entry.serviceType, entry.customLabel),
    category: entry.category,
    customLabel: entry.customLabel,
    performedAt: entry.performedAt.toISOString(),
    odometer: entry.odometer,
    totalCost: entry.totalCost,
    partsCost: entry.partsCost,
    laborCost: entry.laborCost,
    diy: entry.diy,
    shopName: entry.shopName,
    notes: entry.notes,
    partBrand: entry.partBrand,
    partNumber: entry.partNumber,
    oilViscosity: entry.oilViscosity,
    oilType: entry.oilType,
    oilFilterPart: entry.oilFilterPart,
    oilQuarts: entry.oilQuarts,
    // The engine-hours meter when the work was done, or null.
    engineHours: entry.engineHours ?? null,
    photos: entry.photos.map((photo) => ({ id: photo.id, kind: photo.kind })),
  };
}
