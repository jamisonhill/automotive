import { createHash } from "node:crypto";

import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { prisma } from "@/lib/db";
import { checkImageUpload, savePhotoUpload } from "@/lib/photos";
import { storage } from "@/lib/storage";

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

/** The request itself is wrong (not a permissions problem). Routes answer 400. */
export class PhotoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhotoValidationError";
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

  // The photo may be attached to a service entry OR an issue (or neither),
  // and that entry must belong to THIS vehicle. Without the check, anyone
  // with a vehicle of their own could pass somebody else's service-entry id
  // and plant a photo in that person's service history (the access check
  // above only looked at the vehicle in the URL).
  if (params.serviceEntryId && params.issueId) {
    throw new PhotoValidationError("Attach a photo to a service entry or an issue, not both.");
  }
  if (params.serviceEntryId) {
    const entry = await prisma.serviceEntry.findFirst({
      where: { id: params.serviceEntryId, vehicleId: params.vehicleId },
      select: { id: true },
    });
    if (!entry) throw new PhotoValidationError("That service entry doesn't belong to this vehicle.");
  }
  if (params.issueId) {
    const issue = await prisma.issue.findFirst({
      where: { id: params.issueId, vehicleId: params.vehicleId },
      select: { id: true },
    });
    if (!issue) throw new PhotoValidationError("That issue doesn't belong to this vehicle.");
  }

  // Idempotency: if this clientId already produced a photo for this vehicle,
  // return it. Cheap guard before we write the file at all.
  if (params.clientId) {
    const existing = await prisma.photo.findUnique({
      where: { vehicleId_clientId: { vehicleId: params.vehicleId, clientId: params.clientId } },
      select: { id: true },
    });
    if (existing) return { id: existing.id, deduped: true };
  }

  // Type and size are checked BEFORE the file is copied into memory below.
  // Throws UploadError (400 / 413), which the route turns into a JSON reply;
  // it used to surface as a 500 after the whole file had been read.
  checkImageUpload(params.file);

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

/**
 * Reorder photos. Applies the given id order as sortOrder 0..n. Member+.
 *
 * EVERY id must be a photo of ONE vehicle, and the caller must have member
 * access to that vehicle. The old code checked only the first id and then
 * updated all of them, so putting one of your own photo ids first let you
 * rewrite the order of anybody's photos.
 *
 * Throws PhotoAccessError (the route answers 404) if any id is unknown,
 * belongs to a different vehicle, or the caller lacks access — the same
 * answer in each case, so the reply doesn't reveal which ids exist.
 */
export async function reorderPhotos(actorId: string, orderedIds: string[]) {
  // The same id listed twice is harmless; keep its first position.
  const ids = [...new Set(orderedIds)];
  if (ids.length === 0) return;

  const photos = await prisma.photo.findMany({
    where: { id: { in: ids } },
    select: { id: true, vehicleId: true },
  });
  // Fewer rows than ids means at least one id doesn't exist.
  if (photos.length !== ids.length) throw new PhotoAccessError();
  const vehicleId = photos[0]!.vehicleId;
  if (photos.some((photo) => photo.vehicleId !== vehicleId)) throw new PhotoAccessError();

  const access = await resolveVehicleAccess(actorId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) throw new PhotoAccessError();

  // `vehicleId` is repeated in each update's WHERE as a last line of defense:
  // even if the checks above were wrong, a row of another vehicle can't match.
  await prisma.$transaction(
    ids.map((id, position) =>
      prisma.photo.updateMany({ where: { id, vehicleId }, data: { sortOrder: position } }),
    ),
  );
}

/**
 * Delete a photo: the database row AND the stored file. Member+.
 *
 * The file used to be left behind "for a reaper to sweep" — but no reaper
 * exists, so a photo someone deleted (maybe because it showed something
 * private) stayed on the server forever.
 *
 * Order: row first, then the file. If the row delete fails nothing is lost;
 * if the file delete fails we are left with an orphaned file (logged), never
 * a row pointing at a missing photo.
 */
export async function deletePhoto(actorId: string, photoId: string) {
  await requirePhotoAccess(actorId, photoId, "member");
  const photo = await prisma.photo.delete({
    where: { id: photoId },
    select: { storageKey: true, thumbKey: true },
  });
  await deletePhotoFiles([photo]);
}

/**
 * Delete the stored files (full image and thumbnail) of photos whose database
 * rows are ALREADY gone. Never throws: a file that can't be removed is logged
 * and skipped, because the person's delete has already succeeded.
 *
 * Also used when a whole service entry is deleted: its photo rows go with it,
 * and without this their files would stay on the server forever (see
 * serviceEntryPhotoFiles below).
 */
export async function deletePhotoFiles(
  photos: { storageKey: string; thumbKey: string | null }[],
): Promise<void> {
  const store = storage("photos");
  for (const key of photos.flatMap((photo) => [photo.storageKey, photo.thumbKey])) {
    if (!key) continue;
    // Defense in depth: never let a tampered database value walk out of the
    // storage folder ("../../something"). Same guard as account deletion.
    if (key.includes("..") || key.startsWith("/") || key.includes("\\")) {
      console.error("[photos] refusing to delete a suspicious storage key");
      continue;
    }
    try {
      // Could go wrong: another row still uses this exact file. Photo keys
      // are unique among photos, but a vehicle's cover photo (photoPath)
      // lives in the same folder — leave the file alone if one points at it.
      const stillUsed = await prisma.vehicle.count({ where: { photoPath: key } });
      if (stillUsed > 0) continue;
      await store.delete(key);
    } catch (error) {
      // Best effort: the row is gone and the person's request succeeded.
      console.error("[photos] could not delete a photo file:", error);
    }
  }
}

/**
 * The stored files of every photo attached to a service entry. Read this
 * BEFORE deleting the entry (afterwards the rows, and with them the file
 * names, are gone), delete the entry and its photo rows, then hand the result
 * to deletePhotoFiles().
 *
 * No access check here: the caller has already checked the person may delete
 * the entry.
 *
 * What could go wrong: a photo uploaded to the entry in the instant between
 * this read and the delete loses its row but keeps its file. That needs an
 * upload and a delete of the same entry in the same few milliseconds.
 */
export async function serviceEntryPhotoFiles(
  serviceEntryId: string,
): Promise<{ storageKey: string; thumbKey: string | null }[]> {
  return prisma.photo.findMany({
    where: { serviceEntryId },
    select: { storageKey: true, thumbKey: true },
  });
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
