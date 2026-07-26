import { z } from "zod";

import { prisma } from "@/lib/db";
import { apiAuth } from "@/lib/api-auth";

/**
 * POST /api/v1/devices — register (or refresh) this install's Expo push token.
 * Gated: requires a session (the mobile app calls it after login). Expo tokens
 * rotate, so we upsert on the token value and always re-point it at the current
 * user and refresh lastSeenAt.
 */
const registerDeviceSchema = z.object({
  expoPushToken: z.string().min(1),
  platform: z.enum(["ios", "android"]),
  deviceName: z.string().max(120).optional(),
  appVersion: z.string().max(40).optional(),
  osVersion: z.string().max(40).optional(),
  timezone: z.string().max(64).optional(),
});

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const userId = auth.userId;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }

  const parsed = registerDeviceSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Invalid device payload." }, { status: 400 });
  }

  const d = parsed.data;
  await prisma.device.upsert({
    where: { expoPushToken: d.expoPushToken },
    create: {
      userId,
      expoPushToken: d.expoPushToken,
      platform: d.platform,
      deviceName: d.deviceName,
      appVersion: d.appVersion,
      osVersion: d.osVersion,
      timezone: d.timezone ?? "America/New_York",
    },
    update: {
      // A token can move to a different user (device handed over, re-login).
      userId,
      platform: d.platform,
      deviceName: d.deviceName,
      appVersion: d.appVersion,
      osVersion: d.osVersion,
      timezone: d.timezone ?? undefined,
      lastSeenAt: new Date(),
      disabledAt: null, // re-registering clears a prior disable
    },
  });

  return Response.json({ ok: true });
}
