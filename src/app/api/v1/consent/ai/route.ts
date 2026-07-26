import { z } from "zod";

import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";

/**
 * POST /api/v1/consent/ai  { granted }
 *
 * Records or withdraws consent for sending photos to Anthropic for OCR
 * (Apple 5.1.2(i)). The mobile consent screen posts { granted: true } before
 * the first scan; the Settings toggle posts { granted: false } to withdraw.
 * Authoritative on the server so it holds across devices and gates the OCR
 * endpoint. Gated (Bearer or cookie).
 */
const schema = z.object({ granted: z.boolean() });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, message: "Missing 'granted'." }, { status: 400 });
  }

  await prisma.user.update({
    where: { id: auth.userId },
    data: { aiConsentAt: parsed.data.granted ? new Date() : null },
  });
  return Response.json({ ok: true, aiConsent: parsed.data.granted });
}
