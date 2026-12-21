import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import {
  getNotificationSettings,
  updateNotificationSettings,
} from "@/lib/notifications/preferences";

/**
 * Notification preferences for the signed-in user. Gated (Bearer or cookie).
 *
 * GET /api/v1/notifications/preferences
 *   → { emailEnabled, pushEnabled, remindersEnabled, odometerPromptsEnabled }
 *   All booleans. A user who has never changed anything gets the defaults
 *   (all true).
 *
 * PATCH /api/v1/notifications/preferences
 *   Body: any subset of those four fields, each a real JSON boolean.
 *   → { ok: true, emailEnabled, pushEnabled, remindersEnabled, odometerPromptsEnabled }
 *   — the FULL state after the change, so the client can redraw its switches
 *   from the response.
 *
 * What could go wrong: a value that isn't true/false ("yes", 1, null) → 400
 * naming the field; a body that isn't JSON → 400 "Invalid request.".
 */

// Strict booleans — no coercion — so the string "false" can never be read as
// "on". Unknown extra fields are ignored rather than rejected, so an older
// server doesn't break a newer app that sends one more setting.
const patchSchema = z.object({
  emailEnabled: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  remindersEnabled: z.boolean().optional(),
  odometerPromptsEnabled: z.boolean().optional(),
});

export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  return Response.json(await getNotificationSettings(auth.userId));
}

export async function PATCH(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const body = await parseJsonBody(req, patchSchema);
  if (body instanceof Response) return body;

  const settings = await updateNotificationSettings(auth.userId, body);
  return Response.json({ ok: true, ...settings });
}
