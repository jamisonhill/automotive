import { randomBytes } from "node:crypto";

import type { z } from "zod";

import { resolveVehicleAccess } from "@/lib/access";
import {
  cleanDocumentTitle,
  DOCUMENT_KINDS,
  type DocumentKind,
  type documentUpdateSchema,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS_PER_VEHICLE,
  sniffDocumentType,
} from "@/lib/document-rules";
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
    public code: "not_found" | "pro_required" | "too_many" | "invalid",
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

/** Only the vehicle's owner gets past this. Anyone else: "not found". */
async function requireOwner(actorId: string, vehicleId: string): Promise<void> {
  const access = await resolveVehicleAccess(actorId, vehicleId);
  if (access?.role !== "owner") throw new DocumentError(404, "not_found", "Not found.");
}

export async function listDocuments(actorId: string, vehicleId: string) {
  await requireOwner(actorId, vehicleId);
  const documents = await prisma.vehicleDocument.findMany({
    where: { vehicleId },
    orderBy: { createdAt: "desc" },
    select: listed,
  });
  return {
    documents,
    // So the app can explain itself before the person picks a file.
    canAdd: (await getEffectivePlan(actorId)) === "pro",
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
  await requireOwner(actorId, vehicleId);

  if ((await getEffectivePlan(actorId)) !== "pro") {
    throw new DocumentError(402, "pro_required", "Storing documents is part of Domelight Pro.");
  }
  const tooMany = new DocumentError(
    409,
    "too_many",
    `A vehicle can hold ${MAX_DOCUMENTS_PER_VEHICLE} documents. Delete one to add another.`,
  );
  if ((await prisma.vehicleDocument.count({ where: { vehicleId } })) >= MAX_DOCUMENTS_PER_VEHICLE) throw tooMany;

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
      if ((await tx.vehicleDocument.count({ where: { vehicleId } })) >= MAX_DOCUMENTS_PER_VEHICLE) throw tooMany;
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
