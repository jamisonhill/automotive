/*
  Warnings:

  - You are about to drop the column `byteSize` on the `Photo` table. All the data in the column will be lost.
  - You are about to drop the column `contentType` on the `Photo` table. All the data in the column will be lost.
  - You are about to drop the column `entityId` on the `Photo` table. All the data in the column will be lost.
  - You are about to drop the column `entityType` on the `Photo` table. All the data in the column will be lost.
  - You are about to drop the column `slot` on the `Photo` table. All the data in the column will be lost.
  - Added the required column `bytes` to the `Photo` table without a default value. This is not possible if the table is not empty.
  - Added the required column `kind` to the `Photo` table without a default value. This is not possible if the table is not empty.
  - Added the required column `mimeType` to the `Photo` table without a default value. This is not possible if the table is not empty.
  - Added the required column `sha256` to the `Photo` table without a default value. This is not possible if the table is not empty.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Photo" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "serviceEntryId" TEXT,
    "issueId" TEXT,
    "kind" TEXT NOT NULL,
    "caption" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "storageKey" TEXT NOT NULL,
    "thumbKey" TEXT,
    "mimeType" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "sha256" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "capturedAt" DATETIME,
    "clientId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Photo_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Photo_serviceEntryId_fkey" FOREIGN KEY ("serviceEntryId") REFERENCES "ServiceEntry" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Photo_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Photo" ("caption", "createdAt", "createdByUserId", "height", "id", "sortOrder", "storageKey", "thumbKey", "vehicleId", "width") SELECT "caption", "createdAt", "createdByUserId", "height", "id", "sortOrder", "storageKey", "thumbKey", "vehicleId", "width" FROM "Photo";
DROP TABLE "Photo";
ALTER TABLE "new_Photo" RENAME TO "Photo";
CREATE UNIQUE INDEX "Photo_storageKey_key" ON "Photo"("storageKey");
CREATE INDEX "Photo_vehicleId_createdAt_idx" ON "Photo"("vehicleId", "createdAt");
CREATE INDEX "Photo_serviceEntryId_kind_sortOrder_idx" ON "Photo"("serviceEntryId", "kind", "sortOrder");
CREATE INDEX "Photo_issueId_sortOrder_idx" ON "Photo"("issueId", "sortOrder");
CREATE INDEX "Photo_status_createdAt_idx" ON "Photo"("status", "createdAt");
CREATE UNIQUE INDEX "Photo_vehicleId_clientId_key" ON "Photo"("vehicleId", "clientId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
