-- DropIndex
DROP INDEX "HouseholdMembership_one_per_user";

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "sessionEpoch" INTEGER NOT NULL DEFAULT 0,
    "lastPasswordChangeAt" DATETIME,
    "emailVerifiedAt" DATETIME,
    "pendingEmail" TEXT,
    "isReviewAccount" BOOLEAN NOT NULL DEFAULT false,
    "plan" TEXT NOT NULL DEFAULT 'free',
    "planSource" TEXT NOT NULL DEFAULT 'none',
    "planExpiresAt" DATETIME,
    "isFounder" BOOLEAN NOT NULL DEFAULT false,
    "revenueCatId" TEXT,
    "displayName" TEXT
);
INSERT INTO "new_User" ("createdAt", "displayName", "email", "emailVerifiedAt", "id", "isReviewAccount", "lastPasswordChangeAt", "passwordHash", "pendingEmail", "sessionEpoch", "updatedAt") SELECT "createdAt", "displayName", "email", "emailVerifiedAt", "id", "isReviewAccount", "lastPasswordChangeAt", "passwordHash", "pendingEmail", "sessionEpoch", "updatedAt" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE UNIQUE INDEX "User_revenueCatId_key" ON "User"("revenueCatId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
