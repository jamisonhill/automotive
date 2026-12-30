import { randomBytes } from "node:crypto";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

import type { z } from "zod";

import {
  cleanDocumentTitle,
  DOCUMENT_KINDS,
  type DocumentKind,
  type documentUpdateSchema,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_BYTES_PER_ACCOUNT,
  MAX_DOCUMENTS_PER_VEHICLE,
  sniffDocumentType,
} from "@/lib/document-rules";
import { dataDir } from "@/lib/config";
import { prisma } from "@/lib/db";
import { getEffectivePlan } from "@/lib/entitlements";
import { UploadError } from "@/lib/photos";
import { storage } from "@/lib/storage";

/*
 * Documents kept with a vehicle: warranty papers, a purchase receipt, the
 * owner's manual.
 *
 * The rules, in one place:
 *   - Only the vehicle's OWNER can see, add, rename or delete them. Sharing a
 *     car with the household never shares its papers.
 *   - Adding needs Pro. Looking, downloading and deleting never do, so someone
 *     whose subscription ended keeps every file they stored.
 *   - PDF, JPEG, PNG or HEIC, decided from the file's own first bytes (a name
 *     or a declared type can say anything).
 */

/** Thrown for anything the person can fix; `status` is the HTTP answer. */
export class DocumentError extends Error {
  constructor(
    public status: 400 | 402 | 404 | 409,
    public code: "not_found" | "pro_required" | "too_many" | "storage_full" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

export function documentErrorResponse(error: DocumentError): Response {
  // 404s are bare, like every other "not yours or not there" in the API.
  if (error.status === 404) return new Response("Not found", { status: 404 });
  return Response.json({ ok: false, code: error.code, message: error.message }, { status: error.status });
}

const listed = { id: true, vehicleId: true, title: true, kind: true, mimeType: true, bytes: true, createdAt: true } as const;

/**
 * Only the vehicle's owner gets past this. Anyone else: "not found".
 *
 * Asked of the vehicle row itself, not the sharing rules: a household owner or
 * anyone the car is shared with is NOT its owner here. An archived (removed)
 * vehicle still counts, so its papers can still be read and deleted.
 */
async function requireOwner(actorId: string, vehicleId: string): Promise<{ isActive: boolean; isWorkVehicle: boolean; kind: string }> {
  const vehicle = await prisma.vehicle.findFirst({ where: { id: vehicleId, userId: actorId }, select: { isActive: true, isWorkVehicle: true, kind: true } });
  if (!vehicle) throw new DocumentError(404, "not_found", "Not found.");
  return vehicle;
}

const tooMany = () =>
  new DocumentError(409, "too_many", `A vehicle can hold ${MAX_DOCUMENTS_PER_VEHICLE} documents. Delete one to add another.`);
const storageFull = () =>
  new DocumentError(409, "storage_full", "Your documents have reached the 1 GB limit. Delete some to add more.");

/** How many bytes of documents this person keeps, over all their vehicles. */
async function bytesStored(db: Pick<typeof prisma, "vehicleDocument">, ownerId: string): Promise<number> {
  const total = await db.vehicleDocument.aggregate({ where: { vehicle: { userId: ownerId } }, _sum: { bytes: true } });
  return total._sum.bytes ?? 0;
}

/**
 * May this person add a document to this vehicle right now? Throws if not.
 *
 * The upload route calls this BEFORE reading the request's body, so someone
 * with no right to upload can't make the server hold 20 MB for them first.
 */
export async function assertCanAddDocument(actorId: string, vehicleId: string): Promise<void> {
  const vehicle = await requireOwner(actorId, vehicleId);
  // A removed vehicle keeps its papers but takes no new ones.
  if (!vehicle.isActive) throw new DocumentError(404, "not_found", "Not found.");
  // A work vehicle keeps its papers on any plan (every work feature comes
  // with it); otherwise storing documents is part of Pro.
  if (!vehicle.isWorkVehicle && vehicle.kind !== "trailer" && (await getEffectivePlan(actorId)) !== "pro") {
    throw new DocumentError(402, "pro_required", "Storing documents is part of Domelight Pro.");
  }
  if ((await prisma.vehicleDocument.count({ where: { vehicleId } })) >= MAX_DOCUMENTS_PER_VEHICLE) throw tooMany();
  if ((await bytesStored(prisma, actorId)) >= MAX_DOCUMENT_BYTES_PER_ACCOUNT) throw storageFull();
}

export async function listDocuments(actorId: string, vehicleId: string) {
  const vehicle = await requireOwner(actorId, vehicleId);
  const documents = await prisma.vehicleDocument.findMany({
    where: { vehicleId },
    orderBy: { createdAt: "desc" },
    select: listed,
  });
  return {
    documents,
    // So the app can explain itself before the person picks a file.
    canAdd: vehicle.isActive && (vehicle.isWorkVehicle || vehicle.kind === "trailer" || (await getEffectivePlan(actorId)) === "pro"),
    limit: MAX_DOCUMENTS_PER_VEHICLE,
    maxBytes: MAX_DOCUMENT_BYTES,
  };
}

export async function createDocument(params: {
  actorId: string;
  vehicleId: string;
  file: File;
  title?: string;
  kind?: string;
}) {
  const { actorId, vehicleId, file } = params;
  await assertCanAddDocument(actorId, vehicleId);

  // Checked before reading the bytes into memory a second time.
  if (file.size > MAX_DOCUMENT_BYTES) {
    throw new UploadError(413, "file_too_large", "That file is too large. The limit is 20 MB.");
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const type = sniffDocumentType(buffer);
  if (!type) {
    throw new UploadError(400, "unsupported_type", "That file type isn't supported. Use a PDF, JPEG, PNG or HEIC.");
  }

  const kind: DocumentKind = (DOCUMENT_KINDS as readonly string[]).includes(params.kind ?? "")
    ? (params.kind as DocumentKind)
    : "other";
  // The file's own name, without its extension, when no title was given.
  const title = cleanDocumentTitle(params.title ?? "") || cleanDocumentTitle(file.name.replace(/\.[^.]+$/, "")) || "Document";

  // A random name: nothing about the person or the original file name ends up
  // on disk, and it can't collide or be guessed.
  const storageKey = `${randomBytes(16).toString("hex")}.${type.extension}`;
  const store = storage("documents");
  await store.put(storageKey, buffer, type.mimeType);

  try {
    return await prisma.$transaction(async (tx) => {
      // Counted again with the insert, so two uploads at once can't both
      // squeeze past the limit.
      if ((await tx.vehicleDocument.count({ where: { vehicleId } })) >= MAX_DOCUMENTS_PER_VEHICLE) throw tooMany();
      if ((await bytesStored(tx, actorId)) + buffer.length > MAX_DOCUMENT_BYTES_PER_ACCOUNT) throw storageFull();
      return tx.vehicleDocument.create({
        data: { vehicleId, title, kind, storageKey, mimeType: type.mimeType, bytes: buffer.length, createdByUserId: actorId },
        select: listed,
      });
    });
  } catch (error) {
    // Could go wrong: the limit was hit, or the vehicle was removed mid-upload.
    // Don't leave a file with no row pointing at it.
    await store.delete(storageKey);
    throw error;
  }
}

/** Look a document up for its owner. Throws 404 for anyone else. */
export async function findDocument(actorId: string, documentId: string) {
  const document = await prisma.vehicleDocument.findUnique({ where: { id: documentId } });
  if (!document) throw new DocumentError(404, "not_found", "Not found.");
  await requireOwner(actorId, document.vehicleId);
  return document;
}

export async function updateDocument(actorId: string, documentId: string, changes: z.infer<typeof documentUpdateSchema>) {
  await findDocument(actorId, documentId);
  return prisma.vehicleDocument.update({ where: { id: documentId }, data: changes, select: listed });
}

export async function deleteDocument(actorId: string, documentId: string): Promise<void> {
  const document = await findDocument(actorId, documentId);
  // The row first: a file with no row is tidier than a row with no file.
  await prisma.vehicleDocument.delete({ where: { id: documentId } });
  await storage("documents").delete(document.storageKey);
}

/**
 * Read a stored document whole (at most 20 MB). Read up front, not streamed
 * to the client, so a file that has gone missing is a clean "not found" and
 * never a reply that promises bytes and then breaks off.
 * @returns null when the file isn't in storage.
 */
export async function readDocumentFile(storageKey: string): Promise<Buffer | null> {
  try {
    const stream = await storage("documents").getStream(storageKey);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    return Buffer.concat(chunks);
  } catch (error) {
    console.error("[documents] a stored file could not be read:", error);
    return null;
  }
}

/**
 * Remove document files that no record points at.
 *
 * A file can be left behind only if the server stops between writing a file
 * and saving its record (or between deleting the record and the file). They
 * are private papers, so they shouldn't linger. Run from the periodic sweep.
 *
 * Only for files kept on this server's own disk; with cloud storage there is
 * no cheap way to list, and this returns 0. Files newer than a day are left
 * alone: an upload may be in the middle of that gap right now.
 */
export async function sweepOrphanedDocuments(now: Date = new Date()): Promise<number> {
  if ((process.env.STORAGE_DRIVER ?? "local") !== "local") return 0;
  const folder = path.join(dataDir(), "documents");
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    // Could go wrong: nobody has uploaded a document yet, so there's no folder.
    return 0;
  }
  // Only names this code could have written: 32 hex characters and an extension.
  const ours = names.filter((name) => /^[0-9a-f]{32}\.[a-z]+$/.test(name));
  if (ours.length === 0) return 0;
  // Could go wrong: this server was started with someone else's files (a
  // restored backup, a test database beside real data). If not one file here
  // is on record, the database and the folder don't belong together: stop.
  if ((await prisma.vehicleDocument.count({ where: { storageKey: { in: ours } } })) === 0 && (await prisma.vehicleDocument.count()) === 0) {
    return 0;
  }
  const known = new Set(
    (await prisma.vehicleDocument.findMany({ where: { storageKey: { in: ours } }, select: { storageKey: true } })).map((row) => row.storageKey),
  );
  let removed = 0;
  for (const name of ours) {
    if (known.has(name)) continue;
    const file = path.join(folder, name);
    try {
      if (now.getTime() - (await stat(file)).mtimeMs < 24 * 60 * 60 * 1000) continue;
      await unlink(file);
      removed += 1;
    } catch (error) {
      console.error("[documents] could not remove an orphaned file:", error);
    }
  }
  return removed;
}
