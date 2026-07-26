import { prisma } from "@/lib/db";
import { sendEmail } from "@/lib/email";

/**
 * Notification transport seam. Two channels: push (Expo) and email.
 *
 * Push delivery uses Expo's push service. The real transport posts to
 * https://exp.host/--/api/v2/push/send; a stub (logging only) is selected when
 * PUSH_TRANSPORT=stub, so local/dev sweeps don't hit Expo. Devices register
 * their Expo push token via POST /api/v1/devices; the sweep fans a notification
 * out to every active device a user has (see sendPushToUserDevices).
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
 * Stub push transport — logs and reports success without contacting Expo. Used
 * when PUSH_TRANSPORT=stub (dev / tests) so a sweep never calls out.
 */
class StubPushTransport implements PushTransport {
  async send(message: PushMessage): Promise<PushResult> {
    // eslint-disable-next-line no-console -- deliberate: this IS the dev transport
    console.log(
      `[push:stub] → ${message.expoPushToken.slice(0, 12)}…  ${message.title} — ${message.body}`,
    );
    return { ok: true, ticketId: `stub-${Date.now()}` };
  }
}

/**
 * Real Expo push transport. One POST per message to the Expo push API. Expo
 * accepts an array; we send one at a time to keep the seam's single-message
 * contract (the sweep's per-user volume is tiny). A non-ok ticket carries an
 * error code — most importantly "DeviceNotRegistered", which the caller uses to
 * disable the dead token.
 */
class ExpoPushTransport implements PushTransport {
  async send(message: PushMessage): Promise<PushResult> {
    let res: Response;
    try {
      res = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          // Optional Expo access token for accounts with enhanced push security.
          ...(process.env.EXPO_ACCESS_TOKEN
            ? { authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` }
            : {}),
        },
        body: JSON.stringify({
          to: message.expoPushToken,
          title: message.title,
          body: message.body,
          sound: "default",
          priority: "high",
          // Deep link + payload ride in data so the app can route on tap.
          data: { ...(message.data ?? {}), deepLink: message.deepLink },
        }),
      });
    } catch (err) {
      // Network failure reaching Expo — report so the caller can log it.
      return { ok: false, errorCode: err instanceof Error ? err.message : "network_error" };
    }

    if (!res.ok) return { ok: false, errorCode: `http_${res.status}` };

    const json = (await res.json().catch(() => null)) as
      | { data?: { status?: string; id?: string; message?: string; details?: { error?: string } } | Array<{ status?: string; id?: string; message?: string; details?: { error?: string } }> }
      | null;
    // A single-message send returns one ticket, sometimes wrapped in an array.
    const ticket = Array.isArray(json?.data) ? json?.data[0] : json?.data;
    if (ticket?.status === "ok") return { ok: true, ticketId: ticket.id };
    return { ok: false, errorCode: ticket?.details?.error ?? ticket?.message ?? "unknown" };
  }
}

export function getPushTransport(): PushTransport {
  return process.env.PUSH_TRANSPORT === "stub"
    ? new StubPushTransport()
    : new ExpoPushTransport();
}

/**
 * Fan a notification out to every ACTIVE device a user has registered. A dead
 * token (Expo "DeviceNotRegistered") is disabled so we stop trying it — the app
 * re-registers and clears disabledAt on next launch. Returns how many devices
 * accepted the push.
 */
export async function sendPushToUserDevices(params: {
  userId: string;
  title: string;
  body: string;
  deepLink?: string;
  data?: Record<string, unknown>;
}): Promise<number> {
  const devices = await prisma.device.findMany({
    where: { userId: params.userId, disabledAt: null },
    select: { id: true, expoPushToken: true },
  });
  if (devices.length === 0) return 0;

  const transport = getPushTransport();
  let delivered = 0;

  for (const device of devices) {
    const result = await transport.send({
      expoPushToken: device.expoPushToken,
      title: params.title,
      body: params.body,
      deepLink: params.deepLink,
      data: params.data,
    });
    if (result.ok) {
      delivered += 1;
    } else if (result.errorCode === "DeviceNotRegistered") {
      // The user uninstalled or the token rotated — stop pushing to it.
      await prisma.device.update({
        where: { id: device.id },
        data: { disabledAt: new Date() },
      });
    }
    // Other errors (transient network, rate limit) are left for the next sweep.
  }

  return delivered;
}

/** Send an email notification via the shared email seam. */
export async function sendEmailNotification(params: {
  to: string;
  title: string;
  body: string;
}): Promise<void> {
  await sendEmail({ to: params.to, subject: params.title, text: params.body });
}
