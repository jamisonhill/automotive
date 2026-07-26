import { createHash } from "node:crypto";

import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { prisma } from "@/lib/db";
import { savePhotoUpload } from "@/lib/photos";

/**
 * Photo service (A.6). Generalizes the old single Vehicle.photoPath /
 * ServiceEntry.receiptPath into attach-anywhere photos with before/after,
 * captions, ordering, and — importantly — offline-queue idempotency.
 *
 * Storage today: files on the NAS via savePhotoUpload (returns a filename we
 * use as storageKey). Phase 7 swaps this for R2 + a thumbnail pipeline behind
 * the same service, so callers don't change.
 *
 * Every mutation checks the actor has at least MEMBER access to the photo's
 * vehicle (viewers can see, not upload/delete). vehicleId on Photo is the
 * access anchor, so the check is one lookup.
 */

export class PhotoAccessError extends Error {
  constructor() {
    super("You don't have access to that vehicle.");
    this.name = "PhotoAccessError";
  }
}

export const PHOTO_KINDS = [
  "before",
  "after",
  "receipt",
  "part",
  "damage",
  "vehicle",
  "other",
] as const;
export type PhotoKind = (typeof PHOTO_KINDS)[number];

/**
 * Create a photo from an uploaded file. Idempotent on (vehicleId, clientId):
 * an offline client that retries the same queued upload gets the existing row
 * back instead of a duplicate.
 */
export async function createPhoto(params: {
  actorId: string;
  vehicleId: string;
  file: File;
  kind: PhotoKind;
  serviceEntryId?: string;
  issueId?: string;
  caption?: string;
  clientId?: string;
}): Promise<{ id: string; deduped: boolean }> {
  // Access: member+ on the target vehicle.
  const access = await resolveVehicleAccess(params.actorId, params.vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) throw new PhotoAccessError();

  // Idempotency: if this clientId already produced a photo for this vehicle,
  // return it. Cheap guard before we write the file at all.
  if (params.clientId) {
    const existing = await prisma.photo.findUnique({
      where: { vehicleId_clientId: { vehicleId: params.vehicleId, clientId: params.clientId } },
      select: { id: true },
    });
    if (existing) return { id: existing.id, deduped: true };
  }

  const bytes = Buffer.from(await params.file.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // savePhotoUpload validates type/size and writes to the NAS, returning the
  // stored filename (our storageKey until R2).
  const storageKey = await savePhotoUpload(params.file);

  // Next sort position within this attachment group.
  const last = await prisma.photo.findFirst({
    where: attachmentWhere(params),
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  const sortOrder = (last?.sortOrder ?? -1) + 1;

  try {
    const photo = await prisma.photo.create({
      data: {
        vehicleId: params.vehicleId,
        serviceEntryId: params.serviceEntryId ?? null,
        issueId: params.issueId ?? null,
        kind: params.kind,
        caption: params.caption?.slice(0, 200),
        sortOrder,
        storageKey,
        mimeType: params.file.type || "application/octet-stream",
        bytes: bytes.length,
        sha256,
        status: "ready", // NAS write is synchronous; R2 flow will start 'pending'
        clientId: params.clientId ?? null,
        createdByUserId: params.actorId,
      },
      select: { id: true },
    });
    return { id: photo.id, deduped: false };
  } catch (err) {
    // Concurrent retry with the same clientId raced us → return the winner.
    if (isUnique(err) && params.clientId) {
      const existing = await prisma.photo.findUnique({
        where: { vehicleId_clientId: { vehicleId: params.vehicleId, clientId: params.clientId } },
        select: { id: true },
      });
      if (existing) return { id: existing.id, deduped: true };
    }
    throw err;
  }
}

function attachmentWhere(p: { vehicleId: string; serviceEntryId?: string; issueId?: string }) {
  if (p.serviceEntryId) return { serviceEntryId: p.serviceEntryId };
  if (p.issueId) return { issueId: p.issueId };
  return { vehicleId: p.vehicleId, serviceEntryId: null, issueId: null };
}

/** List photos for a vehicle (optionally scoped to one attachment). Viewer+ */
export async function listPhotos(
  actorId: string,
  params: { vehicleId: string; serviceEntryId?: string; issueId?: string },
) {
  const access = await resolveVehicleAccess(actorId, params.vehicleId);
  if (!access) throw new PhotoAccessError(); // viewer is enough to list

  const where: Record<string, unknown> = { vehicleId: params.vehicleId };
  if (params.serviceEntryId) where.serviceEntryId = params.serviceEntryId;
  if (params.issueId) where.issueId = params.issueId;

  return prisma.photo.findMany({
    where,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
}

/** Update a caption. Member+ on the owning vehicle. */
export async function setPhotoCaption(actorId: string, photoId: string, caption: string) {
  await requirePhotoAccess(actorId, photoId, "member");
  await prisma.photo.update({
    where: { id: photoId },
    data: { caption: caption.slice(0, 200) },
  });
}

/** Reorder photos. Applies the given id order as sortOrder 0..n. Member+. */
export async function reorderPhotos(actorId: string, orderedIds: string[]) {
  if (orderedIds.length === 0) return;
  // All must belong to the same vehicle the actor can write.
  const first = orderedIds[0]!;
  await requirePhotoAccess(actorId, first, "member");

  await prisma.$transaction(
    orderedIds.map((id, i) =>
      prisma.photo.update({ where: { id }, data: { sortOrder: i } }),
    ),
  );
}

/** Delete a photo. Member+ (and the DB row); the file cleanup is best-effort. */
export async function deletePhoto(actorId: string, photoId: string) {
  await requirePhotoAccess(actorId, photoId, "member");
  await prisma.photo.delete({ where: { id: photoId } });
  // NOTE: NAS file is left in place for now (cheap, and a reaper can sweep
  // orphans). R2 migration adds delete-object here.
}

async function requirePhotoAccess(
  actorId: string,
  photoId: string,
  min: "viewer" | "member",
) {
  const photo = await prisma.photo.findUnique({
    where: { id: photoId },
    select: { vehicleId: true },
  });
  if (!photo) throw new PhotoAccessError();
  const access = await resolveVehicleAccess(actorId, photo.vehicleId);
  if (!access || !roleAtLeast(access.role, min)) throw new PhotoAccessError();
  return access;
}

function isUnique(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}
