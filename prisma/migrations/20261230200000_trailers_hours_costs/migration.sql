-- AlterTable
ALTER TABLE "Vehicle" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'vehicle';
ALTER TABLE "Vehicle" ADD COLUMN "towedByVehicleId" TEXT;

-- AlterTable
ALTER TABLE "Reminder" ADD COLUMN "intervalHours" INTEGER;
ALTER TABLE "Reminder" ADD COLUMN "lastDoneHours" REAL;

-- AlterTable
ALTER TABLE "FuelEntry" ADD COLUMN "createdByUserId" TEXT;

-- AlterTable
ALTER TABLE "ServiceEntry" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "ServiceEntry" ADD COLUMN "engineHours" REAL;

-- CreateTable
CREATE TABLE "EngineHoursReading" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "hours" REAL NOT NULL,
    "recordedAt" DATETIME NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EngineHoursReading_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Expense" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "label" TEXT,
    "amount" REAL NOT NULL,
    "incurredAt" DATETIME NOT NULL,
    "repeatsMonthly" BOOLEAN NOT NULL DEFAULT false,
    "endedAt" DATETIME,
    "notes" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Expense_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "EngineHoursReading_vehicleId_recordedAt_idx" ON "EngineHoursReading"("vehicleId", "recordedAt");

-- CreateIndex
CREATE INDEX "Expense_vehicleId_incurredAt_idx" ON "Expense"("vehicleId", "incurredAt");
