-- AlterTable: shared vehicles this person keeps out of their own garage, as a JSON list of ids (null = none)
ALTER TABLE "User" ADD COLUMN "hiddenVehicles" TEXT;
