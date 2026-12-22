/*
  Warnings:

  - A unique constraint covering the columns `[vehicleId,clientId]` on the table `ServiceEntry` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "ServiceEntry" ADD COLUMN "clientId" TEXT;
ALTER TABLE "ServiceEntry" ADD COLUMN "oilQuarts" REAL;

-- CreateIndex
CREATE UNIQUE INDEX "ServiceEntry_vehicleId_clientId_key" ON "ServiceEntry"("vehicleId", "clientId");
