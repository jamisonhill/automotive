import bcrypt from "bcryptjs";

import { prisma } from "@/lib/db";
import { storage, type StoreName } from "@/lib/storage";

/*
 * Account-level operations shared by the web (/account server actions) and
 * the mobile API (/api/v1/account, /api/v1/consent/ai).
 *
 * Keeping them here means the two front ends cannot drift: deleting an
 * account from the website and from the iPhone app runs the very same code.
 */

// -----------------------------------------------------------------------------
// Password check
// -----------------------------------------------------------------------------

/**
 * Is `password` the current password of this user? Same bcrypt comparison the
 * login action uses. Used to re-confirm identity before destructive actions.
 *
 * Returns false (never throws) for a wrong password or a user that no longer
 * exists.
 */
export async function verifyUserPassword(
  userId: string,
  password: string,
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true },
  });
  if (!user) return false;
  return bcrypt.compare(password, user.passwordHash);
}

/**
 * A real bcrypt hash (cost 12, the same cost signup uses) of a random string
 * nobody knows. It is NOT anyone's password and matches nothing.
 *
 * What it is for: when someone tries to sign in with an email that has no
 * account, we still run one full bcrypt comparison against this hash so the
 * request takes as long as it would for a real account. Otherwise the reply
 * for "no such email" comes back in a few milliseconds and the reply for
 * "wrong password" in a few hundred, and an attacker can read off which
 * emails are registered just by timing the login form.
 *
 * The old placeholder ("$2a$12$invalidinvalid…") was not a valid hash, so
 * bcrypt refused it instantly and the timing difference was still there.
 *
 * If the signup cost (BCRYPT_COST) is ever raised, regenerate this with the
 * new cost — `node -e "console.log(require('bcryptjs').hashSync(require('crypto').randomBytes(32).toString('hex'), 12))"` —
 * or the two paths will take different times again.
 */
export const DUMMY_PASSWORD_HASH =
  "$2b$12$p6TdBMLCr0L4gAOWZJzzd.ElKy/P.Qfb4r7dCi3QMubUWKVrlzfLG";

/**
 * Check a sign-in password in the same amount of time whether or not the
 * account exists. Pass the account's hash, or null/undefined when no account
 * was found; the result is then always false, after a full-cost comparison.
 */
export async function checkPasswordInConstantTime(
  password: string,
  passwordHash: string | null | undefined,
): Promise<boolean> {
  const matches = await bcrypt.compare(password, passwordHash ?? DUMMY_PASSWORD_HASH);
  // `matches` can only be true for a real hash, but be explicit: with no
  // account there is nothing to sign in to.
  return passwordHash ? matches : false;
}

// -----------------------------------------------------------------------------
// AI-scan consent
// -----------------------------------------------------------------------------

/**
 * Has this user agreed to photos being sent to Anthropic (the third-party AI
 * provider) for pump-photo scanning? The scan endpoints refuse without it.
 */
export async function hasAiConsent(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { aiConsentAt: true },
  });
  return user?.aiConsentAt != null;
}

/**
 * Record (granted = true) or withdraw (granted = false) AI-scan consent.
 * Stored on the server so it holds across devices and so the scan endpoints
 * can enforce it. Throws if the user row no longer exists.
 */
export async function setAiConsent(userId: string, granted: boolean): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { aiConsentAt: granted ? new Date() : null },
  });
}

// -----------------------------------------------------------------------------
// Account deletion
// -----------------------------------------------------------------------------

export type DeleteAccountResult =
  | { ok: true }
  | {
      ok: false;
      /** The person owns a household other people still belong to. */
      code: "owns_shared_household";
      /** A sentence that can be shown to the person as-is. */
      message: string;
    };

/** The stored files that belong to one user's own vehicles. */
export interface UserFileKeys {
  photos: string[];
  receipts: string[];
  documents: string[];
}

/**
 * Find every stored file that belongs to the vehicles this user OWNS.
 *
 * There are five columns in the schema that hold a storage key:
 *   - Vehicle.photoPath          → "photos"   (the vehicle's cover photo)
 *   - Photo.storageKey           → "photos"   (attach-anywhere photos)
 *   - Photo.thumbKey             → "photos"   (their thumbnails, when present)
 *   - ServiceEntry.receiptPath   → "receipts" (receipt image or PDF)
 *   - VehicleDocument.storageKey → "documents" (warranty papers, manuals)
 *
 * Photos are collected by VEHICLE, not by who uploaded them: a photo a
 * household member added to this user's car is deleted with the car (its
 * database row cascades away), so its file must go too. Conversely, a photo
 * this user added to someone ELSE's car stays — it belongs to that car.
 */
export async function collectUserFileKeys(userId: string): Promise<UserFileKeys> {
  const ownedVehicles = { vehicle: { userId } };
  const [documents, vehicles, photos, serviceEntries] = await Promise.all([
    prisma.vehicleDocument.findMany({ where: ownedVehicles, select: { storageKey: true } }),
    prisma.vehicle.findMany({
      where: { userId, photoPath: { not: null } },
      select: { photoPath: true },
    }),
    prisma.photo.findMany({
      where: ownedVehicles,
      select: { storageKey: true, thumbKey: true },
    }),
    prisma.serviceEntry.findMany({
      where: { ...ownedVehicles, receiptPath: { not: null } },
      select: { receiptPath: true },
    }),
  ]);

  // Sets drop duplicates, and the filter drops the nulls TypeScript can't
  // see the `not: null` query has already excluded.
  const isKey = (value: string | null): value is string => Boolean(value);
  return {
    photos: [
      ...new Set(
        [
          ...vehicles.map((vehicle) => vehicle.photoPath),
          ...photos.flatMap((photo) => [photo.storageKey, photo.thumbKey]),
        ].filter(isKey),
      ),
    ],
    receipts: [
      ...new Set(serviceEntries.map((entry) => entry.receiptPath).filter(isKey)),
    ],
    documents: documents.map((document) => document.storageKey),
  };
}

/**
 * Delete stored files, a few at a time. Best effort: a file that is already
 * gone, or a storage hiccup, is logged and skipped — by the time this runs the
 * account's database rows are already deleted, and failing the request now
 * would only tell the person "it didn't work" when it did.
 */
async function deleteStoredFiles(
  kind: StoreName,
  keys: string[],
): Promise<void> {
  const store = storage(kind);
  const BATCH_SIZE = 8; // enough to be quick on R2 without opening hundreds of connections
  for (let start = 0; start < keys.length; start += BATCH_SIZE) {
    await Promise.all(
      keys.slice(start, start + BATCH_SIZE).map(async (key) => {
        // Defense in depth: never let a tampered database value walk out of
        // the storage folder ("../../something").
        if (key.includes("..") || key.startsWith("/") || key.includes("\\")) {
          console.error(`[account] refusing to delete suspicious ${kind} key`);
          return;
        }
        try {
          await store.delete(key);
        } catch (error) {
          console.error(`[account] could not delete a ${kind} file:`, error);
        }
      }),
    );
  }
}

/**
 * Permanently delete a user and everything they own.
 *
 * Order matters:
 *   1. Refuse if they own a household other people still share — deleting it
 *      would silently cut those people off. They must transfer or delete the
 *      household first.
 *   2. Write down which stored files are theirs (while the rows that point at
 *      them still exist).
 *   3. Delete the user row. Every relation is `onDelete: Cascade`, so this one
 *      delete removes vehicles and all their history, tokens, devices,
 *      preferences and owned households.
 *   4. Delete the files. Done AFTER the rows so that if step 3 fails nothing
 *      has been lost; the worst case of a crash between 3 and 4 is orphaned
 *      files, never a vehicle whose photos vanished.
 *
 * What could go wrong: the user row is already gone (two delete requests at
 * once) — Prisma throws and the caller sees a 500/error page for the second
 * request; the first one succeeded.
 */
export async function deleteAccount(userId: string): Promise<DeleteAccountResult> {
  const ownedWithMembers = await prisma.household.findFirst({
    where: {
      ownerUserId: userId,
      memberships: { some: { userId: { not: userId } } },
    },
    select: { id: true, name: true },
  });
  if (ownedWithMembers) {
    return {
      ok: false,
      code: "owns_shared_household",
      // Worded around what both the website and the iPhone app can do: the
      // owner removes the other people (Household screen), then deletes.
      message: `Other people share "${ownedWithMembers.name}". Remove them from the household before deleting your account.`,
    };
  }

  const fileKeys = await collectUserFileKeys(userId);

  // Scan-usage rows (who scanned, and when) aren't linked to the user in the
  // database, so deleting the user doesn't remove them by itself. Remove them
  // here, in the same transaction, so "delete my account" leaves nothing
  // behind that carries the account's ID.
  await prisma.$transaction([
    prisma.ocrUsage.deleteMany({ where: { userId } }),
    prisma.user.delete({ where: { id: userId } }),
  ]);

  await deleteStoredFiles("photos", fileKeys.photos);
  await deleteStoredFiles("receipts", fileKeys.receipts);
  await deleteStoredFiles("documents", fileKeys.documents);

  return { ok: true };
}
