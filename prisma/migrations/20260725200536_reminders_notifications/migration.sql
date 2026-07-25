-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "expoPushToken" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "deviceName" TEXT,
    "appVersion" TEXT,
    "osVersion" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'America/New_York',
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NotificationPreference" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "pushEnabled" BOOLEAN NOT NULL DEFAULT true,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "remindersEnabled" BOOLEAN NOT NULL DEFAULT true,
    "odometerPromptsEnabled" BOOLEAN NOT NULL DEFAULT true,
    "digestMode" TEXT NOT NULL DEFAULT 'daily',
    "sendHourLocal" INTEGER NOT NULL DEFAULT 9,
    "quietHoursStart" INTEGER,
    "quietHoursEnd" INTEGER,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "NotificationPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NotificationLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "vehicleId" TEXT,
    "reminderId" TEXT,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "deepLink" TEXT,
    "sentAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expoTicketId" TEXT,
    "deliveredAt" DATETIME,
    "errorCode" TEXT,
    CONSTRAINT "NotificationLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Reminder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "vehicleId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "serviceType" TEXT,
    "intervalMiles" INTEGER,
    "intervalMonths" INTEGER,
    "lastDoneMiles" INTEGER,
    "lastDoneAt" DATETIME,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "notifyEnabled" BOOLEAN NOT NULL DEFAULT true,
    "leadMiles" INTEGER,
    "leadDays" INTEGER,
    "lastNotifiedStatus" TEXT,
    "lastNotifiedAt" DATETIME,
    "lastNotifiedDueKey" TEXT,
    "snoozedUntil" DATETIME,
    "snoozedAtMiles" INTEGER,
    CONSTRAINT "Reminder_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "Vehicle" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Reminder" ("id", "intervalMiles", "intervalMonths", "isActive", "label", "lastDoneAt", "lastDoneMiles", "notes", "serviceType", "vehicleId") SELECT "id", "intervalMiles", "intervalMonths", "isActive", "label", "lastDoneAt", "lastDoneMiles", "notes", "serviceType", "vehicleId" FROM "Reminder";
DROP TABLE "Reminder";
ALTER TABLE "new_Reminder" RENAME TO "Reminder";
CREATE INDEX "Reminder_vehicleId_isActive_idx" ON "Reminder"("vehicleId", "isActive");
CREATE INDEX "Reminder_isActive_notifyEnabled_idx" ON "Reminder"("isActive", "notifyEnabled");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "Device_expoPushToken_key" ON "Device"("expoPushToken");

-- CreateIndex
CREATE INDEX "Device_userId_disabledAt_idx" ON "Device"("userId", "disabledAt");

-- CreateIndex
CREATE INDEX "NotificationLog_userId_sentAt_idx" ON "NotificationLog"("userId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationLog_userId_dedupeKey_channel_key" ON "NotificationLog"("userId", "dedupeKey", "channel");
