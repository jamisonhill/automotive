-- AlterTable
ALTER TABLE "FuelEntry" ADD COLUMN "clientId" TEXT;

-- CreateTable
CREATE TABLE "OcrUsage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "OcrUsage_userId_createdAt_idx" ON "OcrUsage"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "FuelEntry_vehicleId_clientId_key" ON "FuelEntry"("vehicleId", "clientId");

