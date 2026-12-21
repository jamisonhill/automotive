import { prisma } from "@/lib/db";

/*
 * Notification preferences — read and update, shared by the mobile API
 * (/api/v1/notifications/preferences) and the web /account page.
 *
 * A user has at most one NotificationPreference row, and most have none: the
 * row is only created the first time someone changes a setting. "No row"
 * means the defaults below (everything on), which is also how the reminder
 * sweep reads it — keep the two in step.
 */

/** The four on/off settings people can change. */
export interface NotificationSettings {
  /** Push notifications to the phone app. */
  pushEnabled: boolean;
  /** Reminder emails to the account's address. */
  emailEnabled: boolean;
  /** Service reminders at all (off = no reminder notifications on any channel). */
  remindersEnabled: boolean;
  /** "Please update your mileage" prompts. */
  odometerPromptsEnabled: boolean;
}

/** What applies when the user has no preference row yet. Matches the schema defaults. */
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  pushEnabled: true,
  emailEnabled: true,
  remindersEnabled: true,
  odometerPromptsEnabled: true,
};

/** Prisma `select` for exactly the four settings (and nothing else on the row). */
const SETTINGS_SELECT = {
  pushEnabled: true,
  emailEnabled: true,
  remindersEnabled: true,
  odometerPromptsEnabled: true,
} as const;

/** Current settings for a user — the defaults when they have never saved any. */
export async function getNotificationSettings(
  userId: string,
): Promise<NotificationSettings> {
  const row = await prisma.notificationPreference.findUnique({
    where: { userId },
    select: SETTINGS_SELECT,
  });
  return row ?? { ...DEFAULT_NOTIFICATION_SETTINGS };
}

/**
 * Change any subset of the settings and return the full resulting state.
 *
 * Upsert: creates the row on first use (the untouched settings take their
 * defaults), otherwise updates only the fields that were sent.
 *
 * What could go wrong: the user was deleted a moment ago — the insert then
 * fails its foreign-key check and Prisma throws.
 */
export async function updateNotificationSettings(
  userId: string,
  changes: Partial<NotificationSettings>,
): Promise<NotificationSettings> {
  return prisma.notificationPreference.upsert({
    where: { userId },
    create: { userId, ...changes },
    update: changes,
    select: SETTINGS_SELECT,
  });
}
