import type {
  DefEntry,
  Expense,
  FuelEntry,
  Issue,
  OdometerReading,
  Reminder,
  ServiceEntry,
  TireSet,
  Trip,
} from "@prisma/client";

import { toCsv, type CsvColumn } from "@/lib/csv";
import { prisma } from "@/lib/db";

/*
 * CSV export datasets — the ONE place that says which columns each CSV has
 * and in what order.
 *
 * Two callers share it:
 *   - GET /api/export/{vehicleId}/{dataset}  (one CSV for one vehicle)
 *   - the full account export (src/lib/account-export.ts), which puts the
 *     same CSVs for every vehicle into a ZIP.
 *
 * Keeping the definitions here means the two can never drift apart: a column
 * added below shows up in both.
 *
 * What could go wrong: changing a header or the column order changes the
 * files people have already imported into spreadsheets. scripts/check-account.mjs
 * compares the output against a saved capture and fails if a byte differs.
 */

export const EXPORT_DATASETS = [
  "fuel",
  "service",
  "tires",
  "reminders",
  "issues",
  "odometer",
  "trips",
  "def",
  "costs",
] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

export function isExportDataset(value: string): value is ExportDataset {
  return (EXPORT_DATASETS as readonly string[]).includes(value);
}

/**
 * Slug-ify a vehicle for a suggested filename or folder name. We don't depend
 * on any one field — pick the most identifying available so the user sees
 * something useful in their downloads folder.
 */
export function vehicleSlug(v: {
  nickname: string | null;
  year: number;
  make: string;
  model: string;
}): string {
  const raw = v.nickname?.trim() || `${v.year}-${v.make}-${v.model}`;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// -----------------------------------------------------------------------------
// Column definitions, one list per dataset
// -----------------------------------------------------------------------------

const FUEL_COLUMNS: CsvColumn<FuelEntry>[] = [
  { header: "filled_at", value: (r) => r.filledAt },
  { header: "odometer", value: (r) => r.odometer },
  { header: "gallons", value: (r) => r.gallons },
  { header: "price_per_gallon", value: (r) => r.pricePerGallon },
  { header: "total_cost", value: (r) => r.totalCost },
  { header: "octane", value: (r) => r.octane },
  { header: "station", value: (r) => r.station },
  { header: "partial_fill", value: (r) => r.partialFill },
  { header: "missed_fill", value: (r) => r.missedFill },
  { header: "trip_miles", value: (r) => r.tripMiles },
  { header: "trip_mpg", value: (r) => r.tripMpg },
  { header: "notes", value: (r) => r.notes },
  // Added 2026-12-30, at the end so spreadsheets built on the older columns
  // still line up.
  { header: "state", value: (r) => r.state },
];

const SERVICE_COLUMNS: CsvColumn<ServiceEntry>[] = [
  { header: "performed_at", value: (r) => r.performedAt },
  { header: "odometer", value: (r) => r.odometer },
  { header: "category", value: (r) => r.category },
  { header: "service_type", value: (r) => r.serviceType },
  { header: "custom_label", value: (r) => r.customLabel },
  { header: "diy", value: (r) => r.diy },
  { header: "shop_name", value: (r) => r.shopName },
  { header: "parts_cost", value: (r) => r.partsCost },
  { header: "labor_cost", value: (r) => r.laborCost },
  { header: "total_cost", value: (r) => r.totalCost },
  { header: "part_brand", value: (r) => r.partBrand },
  { header: "part_number", value: (r) => r.partNumber },
  { header: "part_condition", value: (r) => r.partCondition },
  { header: "supplier", value: (r) => r.supplier },
  { header: "warranty_months", value: (r) => r.warrantyMonths },
  { header: "warranty_miles", value: (r) => r.warrantyMiles },
  { header: "oil_type", value: (r) => r.oilType },
  { header: "oil_viscosity", value: (r) => r.oilViscosity },
  { header: "oil_filter_part", value: (r) => r.oilFilterPart },
  { header: "oil_quarts", value: (r) => r.oilQuarts },
  { header: "symptoms", value: (r) => r.symptoms },
  { header: "diagnosis", value: (r) => r.diagnosis },
  { header: "resolved_issue_id", value: (r) => r.resolvedIssueId },
  { header: "notes", value: (r) => r.notes },
];

const TIRE_COLUMNS: CsvColumn<TireSet>[] = [
  { header: "brand", value: (r) => r.brand },
  { header: "model", value: (r) => r.model },
  { header: "size", value: (r) => r.size },
  { header: "load_index", value: (r) => r.loadIndex },
  { header: "speed_rating", value: (r) => r.speedRating },
  { header: "treadwear", value: (r) => r.treadwear },
  { header: "installed_at", value: (r) => r.installedAt },
  { header: "install_mileage", value: (r) => r.installMileage },
  { header: "removed_at", value: (r) => r.removedAt },
  { header: "remove_mileage", value: (r) => r.removeMileage },
  { header: "remove_reason", value: (r) => r.removeReason },
  { header: "cost", value: (r) => r.cost },
  { header: "notes", value: (r) => r.notes },
];

const REMINDER_COLUMNS: CsvColumn<Reminder>[] = [
  { header: "label", value: (r) => r.label },
  { header: "service_type", value: (r) => r.serviceType },
  { header: "interval_miles", value: (r) => r.intervalMiles },
  { header: "interval_months", value: (r) => r.intervalMonths },
  { header: "last_done_miles", value: (r) => r.lastDoneMiles },
  { header: "last_done_at", value: (r) => r.lastDoneAt },
  { header: "is_active", value: (r) => r.isActive },
  { header: "notes", value: (r) => r.notes },
];

const ISSUE_COLUMNS: CsvColumn<Issue>[] = [
  { header: "reported_at", value: (r) => r.reportedAt },
  { header: "reported_mileage", value: (r) => r.reportedMileage },
  { header: "status", value: (r) => r.status },
  { header: "symptom", value: (r) => r.symptom },
  { header: "diagnosis", value: (r) => r.diagnosis },
  { header: "dtc_codes", value: (r) => r.dtcCodes },
  { header: "resolved_at", value: (r) => r.resolvedAt },
  {
    header: "resolved_service_entry_id",
    value: (r) => r.resolvedServiceEntryId,
  },
  { header: "notes", value: (r) => r.notes },
];

const ODOMETER_COLUMNS: CsvColumn<OdometerReading>[] = [
  { header: "recorded_at", value: (r) => r.recordedAt },
  { header: "miles", value: (r) => r.miles },
  { header: "source", value: (r) => r.source },
  { header: "source_id", value: (r) => r.sourceId },
];

/**
 * Query one dataset for one vehicle and render it as CSV text.
 *
 * The caller is responsible for checking that the signed-in person may see
 * this vehicle — this function trusts the id it is given.
 */
const TRIP_COLUMNS: CsvColumn<Trip>[] = [
  { header: "date", value: (r) => r.startedAt },
  { header: "start_odometer", value: (r) => r.startOdometer },
  { header: "end_odometer", value: (r) => r.endOdometer },
  { header: "miles", value: (r) => r.endOdometer - r.startOdometer },
  { header: "from", value: (r) => r.origin },
  { header: "to", value: (r) => r.destination },
  { header: "purpose", value: (r) => r.purpose },
  { header: "reason", value: (r) => r.reason },
  { header: "loaded", value: (r) => r.isLoaded },
  { header: "cargo_weight_lbs", value: (r) => r.cargoWeightLbs },
  { header: "revenue", value: (r) => r.revenue },
  { header: "customer", value: (r) => r.customer },
  { header: "notes", value: (r) => r.notes },
];

const EXPENSE_COLUMNS: CsvColumn<Expense>[] = [
  { header: "date", value: (r) => r.incurredAt },
  { header: "category", value: (r) => r.category },
  { header: "label", value: (r) => r.label },
  { header: "amount", value: (r) => r.amount },
  { header: "repeats_monthly", value: (r) => r.repeatsMonthly },
  { header: "ended", value: (r) => r.endedAt },
  { header: "notes", value: (r) => r.notes },
];

const DEF_COLUMNS: CsvColumn<DefEntry>[] = [
  { header: "filled_at", value: (r) => r.filledAt },
  { header: "gallons", value: (r) => r.gallons },
  { header: "total_cost", value: (r) => r.totalCost },
  { header: "state", value: (r) => r.state },
  { header: "notes", value: (r) => r.notes },
];

export async function buildDatasetCsv(
  vehicleId: string,
  dataset: ExportDataset
): Promise<string> {
  switch (dataset) {
    case "costs":
      return toCsv(await prisma.expense.findMany({ where: { vehicleId }, orderBy: { incurredAt: "asc" } }), EXPENSE_COLUMNS);
    case "trips":
      return toCsv(await prisma.trip.findMany({ where: { vehicleId }, orderBy: { startedAt: "asc" } }), TRIP_COLUMNS);
    case "def":
      return toCsv(await prisma.defEntry.findMany({ where: { vehicleId }, orderBy: { filledAt: "asc" } }), DEF_COLUMNS);
    case "fuel":
      return toCsv(
        await prisma.fuelEntry.findMany({
          where: { vehicleId },
          orderBy: { filledAt: "asc" },
        }),
        FUEL_COLUMNS
      );
    case "service":
      return toCsv(
        await prisma.serviceEntry.findMany({
          where: { vehicleId },
          orderBy: { performedAt: "asc" },
        }),
        SERVICE_COLUMNS
      );
    case "tires":
      return toCsv(
        await prisma.tireSet.findMany({
          where: { vehicleId },
          orderBy: { installedAt: "asc" },
        }),
        TIRE_COLUMNS
      );
    case "reminders":
      return toCsv(
        await prisma.reminder.findMany({
          where: { vehicleId },
          orderBy: { label: "asc" },
        }),
        REMINDER_COLUMNS
      );
    case "issues":
      return toCsv(
        await prisma.issue.findMany({
          where: { vehicleId },
          orderBy: { reportedAt: "asc" },
        }),
        ISSUE_COLUMNS
      );
    case "odometer":
      return toCsv(
        await prisma.odometerReading.findMany({
          where: { vehicleId },
          orderBy: { recordedAt: "asc" },
        }),
        ODOMETER_COLUMNS
      );
  }
}
