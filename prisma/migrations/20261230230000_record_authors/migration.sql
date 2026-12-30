-- Who added each reminder, issue and tire record, so a household member can
-- change only what they added. Existing rows stay null: owner-only.
ALTER TABLE "Reminder" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "Issue" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "TireSet" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "TirePressureLog" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "TreadDepthLog" ADD COLUMN "createdByUserId" TEXT;
