import type { Readable } from "node:stream";

import { prisma } from "@/lib/db";
import { parseStoredGroups } from "@/lib/garage-groups";
import { parseHiddenVehicles } from "@/lib/hidden-vehicles";
import {
  buildDatasetCsv,
  EXPORT_DATASETS,
  vehicleSlug,
} from "@/lib/export-datasets";
import { storage, type StoreName } from "@/lib/storage";
import type { ZipEntry } from "@/lib/zip";

/*
 * Full account export — "keep it all".
 *
 * Produces the entries of one ZIP holding everything a person owns, in open
 * formats they can read without this app:
 *
 *   domelight-export/
 *     README.txt                      what each file is
 *     data.json                       every record, with ids to cross-reference
 *     csv/<vehicle>/<dataset>.csv     the same CSVs the per-vehicle export gives
 *     photos/<file>                   every stored photo
 *     receipts/<file>                 every stored receipt
 *     documents/<file>                every document kept with a vehicle
 *
 * Only vehicles the person OWNS are included (Vehicle.userId). Vehicles that
 * are merely shared with them belong to someone else and are left out.
 *
 * Deliberately left out of data.json: the password hash, sign-in and reset
 * tokens, push-device tokens, billing/plan fields, and the internal
 * bookkeeping columns listed next to each `omit…` helper below.
 *
 * Memory: this is an async generator. Files are read from storage one at a
 * time, only when the ZIP writer asks for the next entry, so a garage with
 * hundreds of photos never has more than one of them in memory.
 *
 * What could go wrong:
 *   - A photo row points at a file that is no longer in storage (deleted by
 *     hand, lost in a restore). We skip that file, keep going, and list it
 *     under "missingFiles" in data.json — one bad file must not cost someone
 *     their whole export.
 *   - The database fails part-way: the generator throws, the download is cut
 *     short, and the person can simply try again.
 */

/** Top-level folder inside the ZIP, so unzipping never sprays files around. */
export const EXPORT_ROOT = "domelight-export";

/** Version of the data.json layout. Bump when a field is renamed or removed. */
const EXPORT_FORMAT_VERSION = 1;

/** "2026-03-01" in UTC — used in the download filename. */
export function exportDateStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The filename the browser should save the export as. */
export function exportFilename(date: Date): string {
  return `domelight-export-${exportDateStamp(date)}.zip`;
}

/**
 * Storage keys are plain filenames today ("<hash>-<random>.jpg"), and may
 * become nested paths on R2 later. Either is fine inside a ZIP as long as it
 * cannot climb out of its folder — so anything with "..", a leading slash or
 * a backslash is refused (see `missingFiles`).
 */
function isSafeArchivePath(key: string): boolean {
  return (
    key.length > 0 &&
    !key.startsWith("/") &&
    !key.includes("\\") &&
    !key.includes("\0") &&
    key.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/** Read one stored file fully into memory (uploads are capped at 10 MB). */
async function readStoredFile(
  kind: StoreName,
  key: string,
): Promise<Buffer> {
  const stream: Readable = await storage(kind).getStream(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

/** Load everything the user owns, with every related record. */
async function loadOwnedVehicles(userId: string) {
  return prisma.vehicle.findMany({
    // Ownership only — NOT accessibleVehicleWhere(), which would also return
    // vehicles other people have shared with this user. Archived vehicles
    // (isActive = false) ARE included: they are still this person's history.
    where: { userId },
    orderBy: { createdAt: "asc" },
    include: {
      baseline: true,
      odometerReadings: { orderBy: { recordedAt: "asc" } },
      fuelEntries: { orderBy: { filledAt: "asc" } },
      serviceEntries: { orderBy: { performedAt: "asc" } },
      reminders: { orderBy: { label: "asc" } },
      issues: { orderBy: { reportedAt: "asc" } },
      tireSets: {
        orderBy: { installedAt: "asc" },
        include: { treadDepthLogs: { orderBy: { recordedAt: "asc" } } },
      },
      tirePressureLogs: { orderBy: { recordedAt: "asc" } },
      photos: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
      documents: { orderBy: { createdAt: "asc" } },
      trips: { orderBy: { startedAt: "asc" } },
      defEntries: { orderBy: { filledAt: "asc" } },
      expenses: { orderBy: { incurredAt: "asc" } },
      engineHoursReadings: { orderBy: { recordedAt: "asc" } },
    },
  });
}

type OwnedVehicle = Awaited<ReturnType<typeof loadOwnedVehicles>>[number];

/** One stored file to copy into the ZIP. */
interface FileToExport {
  kind: StoreName;
  /** The key the storage layer knows the file by. */
  storageKey: string;
  /** Where it goes in the ZIP, relative to EXPORT_ROOT — also what data.json references. */
  archivePath: string;
}

/**
 * Turn one vehicle (with its relations) into the plain object written to
 * data.json, and note which stored files it references.
 *
 * Each `const { a, b, ...rest } = row` below drops columns that are internal
 * bookkeeping rather than something the person entered. Everything else is
 * passed through, so a column added to the schema later is exported without
 * anyone having to remember this file.
 */
function describeVehicle(vehicle: OwnedVehicle, files: FileToExport[]) {
  /** Register a stored file and return its path inside the export (or null). */
  const fileReference = (kind: StoreName, key: string | null): string | null => {
    if (!key) return null;
    const archivePath = `${kind}/${key}`;
    // The same file can only be written to the ZIP once.
    if (!files.some((file) => file.archivePath === archivePath)) {
      files.push({ kind, storageKey: key, archivePath });
    }
    return archivePath;
  };

  const {
    // Dropped: the owner's user id and household link (account plumbing), and
    // the raw storage filename (replaced by `photoFile` below).
    userId: _userId,
    householdId: _householdId,
    photoPath,
    baseline,
    odometerReadings,
    fuelEntries,
    serviceEntries,
    reminders,
    issues,
    tireSets,
    tirePressureLogs,
    photos,
    documents,
    trips,
    defEntries,
    expenses,
    engineHoursReadings,
    ...vehicleFields
  } = vehicle;

  return {
    ...vehicleFields,
    /** Path of the vehicle's cover photo inside this export, if it has one. */
    photoFile: fileReference("photos", photoPath),
    /** Folder holding this vehicle's CSV files. */
    csvFolder: csvFolderFor(vehicle),
    baseline,
    odometerReadings,
    // Dropped: clientId — a retry token from the phone's offline queue.
    // Also dropped: who logged it (an internal user id).
    fuelEntries: fuelEntries.map(({ clientId: _clientId, createdByUserId: _createdByUserId, ...entry }) => entry),
    // Every other column is exported, including the part and oil details
    // (partBrand, partNumber, oilType, oilViscosity, oilFilterPart, oilQuarts).
    // Dropped: clientId — the phone's retry token, same as for fill-ups.
    serviceEntries: serviceEntries.map(({ receiptPath, clientId: _clientId, createdByUserId: _createdByUserId, ...entry }) => ({
      ...entry,
      /** Path of the receipt inside this export, if one was uploaded. */
      receiptFile: fileReference("receipts", receiptPath),
    })),
    // Dropped: lastNotified* — the reminder job's own "already told them"
    // markers. The person's settings (notifyEnabled, lead times, snooze) stay.
    reminders: reminders.map(
      ({
        lastNotifiedStatus: _lastNotifiedStatus,
        lastNotifiedAt: _lastNotifiedAt,
        lastNotifiedDueKey: _lastNotifiedDueKey,
        ...reminder
      }) => reminder,
    ),
    issues,
    tireSets,
    /** Pressure checks. `tireSetId` says which set was on the car (may be null). */
    tirePressureLogs,
    photos: photos.map(
      ({
        // Dropped: storage keys (replaced by `file`), the upload-queue retry
        // token, the processing status, and which user id uploaded it.
        storageKey,
        thumbKey: _thumbKey,
        clientId: _clientId,
        status: _status,
        createdByUserId: _createdByUserId,
        ...photo
      }) => ({
        ...photo,
        /** Path of the image inside this export. */
        file: fileReference("photos", storageKey),
      }),
    ),
    /** Trips logged for a work vehicle. Dropped: the phone's retry token and who logged it. */
    trips: trips.map(({ clientId: _clientId, createdByUserId: _createdByUserId, ...trip }) => trip),
    /** Diesel exhaust fluid bought for a work vehicle. */
    defEntries: defEntries.map(({ createdByUserId: _createdByUserId, ...entry }) => entry),
    /** Costs other than fuel and service: insurance, payments, tolls. */
    expenses: expenses.map(({ createdByUserId: _createdByUserId, ...expense }) => expense),
    /** Readings of the engine-hours meter. */
    engineHoursReadings: engineHoursReadings.map(({ createdByUserId: _createdByUserId, ...reading }) => reading),
    /** Warranty papers, receipts, manuals and the like. */
    documents: documents.map(({ storageKey, createdByUserId: _createdByUserId, ...document }) => ({
      ...document,
      /** Path of the file inside this export. */
      file: fileReference("documents", storageKey),
    })),
  };
}

/** "csv/<slug>-<id>" — the id keeps two cars with the same nickname apart. */
function csvFolderFor(vehicle: {
  id: string;
  nickname: string | null;
  year: number;
  make: string;
  model: string;
}): string {
  return `csv/${vehicleSlug(vehicle) || "vehicle"}-${vehicle.id}`;
}

function buildReadme(params: {
  email: string;
  exportedAt: Date;
  vehicleCount: number;
}): string {
  return [
    "Domelight data export",
    "=====================",
    "",
    `Account:     ${params.email}`,
    `Exported at: ${params.exportedAt.toISOString()}`,
    `Vehicles:    ${params.vehicleCount}`,
    "",
    "This archive holds everything in your Domelight account, in open formats",
    "you can read without the app. It covers the vehicles you own; vehicles",
    "that someone else shared with you belong to their account and are not",
    "included.",
    "",
    "What each file is",
    "-----------------",
    "",
    "README.txt",
    "    This file.",
    "",
    "data.json",
    "    Every record in one JSON file: your account (email, created date,",
    "    garage groups) and each vehicle with its baseline, odometer readings,",
    "    fuel entries, service entries, reminders, issues, tire sets (with tread-depth logs),",
    "    tire-pressure logs, photo details and documents. Every record keeps its id, so",
    "    links between records still work — for example an issue's",
    "    resolvedServiceEntryId is the id of a service entry, and a pressure",
    "    log's tireSetId is the id of a tire set. Fields ending in \"File\" (and",
    "    a photo's \"file\") are paths to files inside this archive.",
    "",
    "csv/<vehicle>/fuel.csv, service.csv, tires.csv, reminders.csv, issues.csv, odometer.csv, trips.csv, def.csv, costs.csv",
    "    The same records as spreadsheets, one folder per vehicle. The folder",
    "    name is the vehicle's name followed by its id; data.json lists it as",
    "    each vehicle's \"csvFolder\". These open in Excel, Numbers or Google",
    "    Sheets.",
    "",
    "photos/",
    "    Every photo you uploaded, at its original quality.",
    "",
    "receipts/",
    "    Every receipt (image or PDF) attached to a service entry.",
    "",
    "documents/",
    "    Every document you keep with a vehicle (warranty, manual, and so on).",
    "    data.json lists each one's title under its vehicle's \"documents\".",
    "",
    "Formats",
    "-------",
    "",
    "- Dates and times are ISO 8601 in UTC, for example 2026-03-01T15:04:05.000Z.",
    "- Distances are whole miles. Fuel is in US gallons. Money has no currency",
    "  symbol. Tire pressure is PSI. Tread depth is in 32nds of an inch.",
    "- CSV files use commas, with text quoted where needed (RFC 4180).",
    "- If a file listed in data.json could not be found when this export was",
    "  made, its path appears under \"missingFiles\" in data.json.",
    "",
    "Domelight is published by Obed Works LLC.",
    "",
  ].join("\r\n"); // CRLF so the file also reads properly in Windows Notepad.
}

/**
 * Everything needed to answer an export request: the suggested filename and
 * the ZIP entries (produced lazily — see the note on memory at the top).
 *
 * Returns null when the user no longer exists (deleted in another session).
 */
export async function buildAccountExport(
  userId: string,
  exportedAt: Date = new Date(),
): Promise<{ filename: string; entries: AsyncGenerator<ZipEntry> } | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    // An explicit list: never the password hash, tokens or billing fields.
    select: { email: true, displayName: true, createdAt: true, garageGroups: true, hiddenVehicles: true },
  });
  if (!user) return null;

  async function* entries(): AsyncGenerator<ZipEntry> {
    const entry = (relativePath: string, data: string | Buffer): ZipEntry => ({
      name: `${EXPORT_ROOT}/${relativePath}`,
      data: typeof data === "string" ? Buffer.from(data, "utf8") : data,
      modifiedAt: exportedAt,
    });

    const vehicles = await loadOwnedVehicles(userId);
    const filesToExport: FileToExport[] = [];
    const describedVehicles = vehicles.map((vehicle) =>
      describeVehicle(vehicle, filesToExport),
    );

    yield entry(
      "README.txt",
      buildReadme({ email: user!.email, exportedAt, vehicleCount: vehicles.length }),
    );

    // --- CSVs: one set per vehicle, same columns as the per-vehicle export ------
    for (const vehicle of vehicles) {
      for (const dataset of EXPORT_DATASETS) {
        yield entry(
          `${csvFolderFor(vehicle)}/${dataset}.csv`,
          await buildDatasetCsv(vehicle.id, dataset),
        );
      }
    }

    // --- Stored files, one at a time ----------------------------------------
    const missingFiles: string[] = [];
    for (const file of filesToExport) {
      if (!isSafeArchivePath(file.storageKey)) {
        missingFiles.push(file.archivePath);
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await readStoredFile(file.kind, file.storageKey);
      } catch (error) {
        // Row exists but the file doesn't (or storage is unreachable for it).
        console.error(`[account-export] could not read ${file.archivePath}:`, error);
        missingFiles.push(file.archivePath);
        continue;
      }
      yield entry(file.archivePath, bytes);
    }

    // --- data.json last, so it can report which files were missing ----------
    const document = {
      format: "domelight-export",
      formatVersion: EXPORT_FORMAT_VERSION,
      exportedAt,
      account: {
        email: user!.email,
        displayName: user!.displayName,
        createdAt: user!.createdAt,
        // How this person groups their garage list; empty when they don't.
        garageGroups: parseStoredGroups(user!.garageGroups),
        // Shared vehicles they keep out of their own garage.
        hiddenVehicles: parseHiddenVehicles(user!.hiddenVehicles),
      },
      vehicles: describedVehicles,
      missingFiles,
    };
    // JSON.stringify writes Date values as ISO 8601 UTC strings.
    yield entry("data.json", `${JSON.stringify(document, null, 2)}\n`);
  }

  return { filename: exportFilename(exportedAt), entries: entries() };
}
