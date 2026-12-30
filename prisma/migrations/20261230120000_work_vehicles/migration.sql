-- AlterTable
ALTER TABLE "Vehicle" ADD COLUMN "isWorkVehicle" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Vehicle" ADD COLUMN "workEndedAt" DATETIME;
ALTER TABLE "Vehicle" ADD COLUMN "unitNumber" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN "gvwrLbs" INTEGER;
ALTER TABLE "Vehicle" ADD COLUMN "payloadLbs" INTEGER;
ALTER TABLE "Vehicle" ADD COLUMN "axleCount" INTEGER;
ALTER TABLE "Vehicle" ADD COLUMN "fuelType" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN "tireSize" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN "dotNumber" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN "plateState" TEXT;

-- AlterTable
ALTER TABLE "FuelEntry" ADD COLUMN "state" TEXT;

-- CreateTable
CREATE TABLE "Trip" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "startOdometer" INTEGER NOT NULL,
    "endOdometer" INTEGER NOT NULL,
    "origin" TEXT,
    "destination" TEXT,
    "purpose" TEXT NOT NULL,
    "reason" TEXT,
    "notes" TEXT,
    "isLoaded" BOOLEAN,
    "cargoWeightLbs" INTEGER,
    "revenue" REAL,
    "customer" TEXT,
    "clientId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Trip_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DefEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "filledAt" DATETIME NOT NULL,
    "gallons" REAL NOT NULL,
    "totalCost" REAL,
    "state" TEXT,
    "notes" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DefEntry_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "Trip_vehicleId_clientId_key" ON "Trip"("vehicleId", "clientId");

-- CreateIndex
CREATE INDEX "Trip_vehicleId_startedAt_idx" ON "Trip"("vehicleId", "startedAt");

-- CreateIndex
CREATE INDEX "DefEntry_vehicleId_filledAt_idx" ON "DefEntry"("vehicleId", "filledAt");

-- CreateIndex
CREATE INDEX "Vehicle_userId_isWorkVehicle_isActive_idx" ON "Vehicle"("userId", "isWorkVehicle", "isActive");
