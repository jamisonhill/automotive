import { sendEmail } from "@/lib/email";

/**
 * Notification transport seam. Two channels: push (Expo) and email.
 *
 * Push delivery needs Expo push tokens, which only exist once the mobile app
 * registers a device (Phase 4). Until then the push transport is a logging
 * stub — the sweep still runs, still dedupes, still records intent, and email
 * (which works today) carries the notification. Swapping in the real Expo push
 * client later changes only this file.
 */

export interface PushMessage {
  expoPushToken: string;
  title: string;
  body: string;
  deepLink?: string;
  data?: Record<string, unknown>;
}

export interface PushResult {
  ok: boolean;
  ticketId?: string;
  errorCode?: string;
}

export interface PushTransport {
  send(message: PushMessage): Promise<PushResult>;
}

/**
 * Stub push transport — logs and reports success without contacting Expo.
 * Replace with a real client posting to https://exp.host/--/api/v2/push/send
 * once devices are registering tokens.
 */
class StubPushTransport implements PushTransport {
  async send(message: PushMessage): Promise<PushResult> {
    // eslint-disable-next-line no-console -- this IS the transport until Phase 4
    console.log(
      `[push:stub] → ${message.expoPushToken.slice(0, 12)}…  ${message.title} — ${message.body}`,
    );
    return { ok: true, ticketId: `stub-${Date.now()}` };
  }
}

export function getPushTransport(): PushTransport {
  // TODO(Phase 4): return new ExpoPushTransport() once tokens exist.
  return new StubPushTransport();
}

/** Send an email notification via the shared email seam. */
export async function sendEmailNotification(params: {
  to: string;
  title: string;
  body: string;
}): Promise<void> {
  await sendEmail({ to: params.to, subject: params.title, text: params.body });
}
