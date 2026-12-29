-- AlterTable: one person's own grouping of the garage list, as JSON (null = no groups)
ALTER TABLE "User" ADD COLUMN "garageGroups" TEXT;
