import { z } from "zod";

import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { refuseCrossSite } from "@/lib/request-guards";

/**
 * POST /api/v1/vehicles/:vehicleId/hours { hours, recordedAt? }
 *
 * Record the engine-hours meter. Reminders that count hours are judged
 * against the newest reading. Needs "can view and log".
 *
 * A reading lower than the last one is refused with 400
 * `code: "hours_lower"` unless `"confirmLower": true` is sent: almost always
 * a slipped digit, occasionally a replaced meter.
 */
const schema = z
  .object({
    hours: z.number().min(0).max(1_000_000),
    recordedAt: z.string().trim().min(1).pipe(z.coerce.date()).nullable().optional(),
    confirmLower: z.boolean().optional(),
  })
  .strict();

export async function POST(req: Request, { params }: { params: Promise<{ vehicleId: string }> }): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) return new Response("Not found", { status: 404 });

  const limit = rateLimit(`hours:add:${auth.userId}`, 120, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many readings at once. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }
  const body = await parseJsonBody(req, schema);
  if (body instanceof Response) return body;

  // Far beyond real use (a reading a day for 13 years); stops a script.
  if ((await prisma.engineHoursReading.count({ where: { vehicleId } })) >= 5_000) {
    return Response.json({ ok: false, code: "too_many", message: "This vehicle has reached the limit for hours readings." }, { status: 409 });
  }
  const recordedAt = body.recordedAt ?? new Date();
  // Could go wrong: a date typed a year ahead. A day of slack for time zones.
  if (recordedAt.getTime() > Date.now() + 86_400_000) {
    return Response.json({ ok: false, message: "recordedAt: That date is in the future." }, { status: 400 });
  }
  const latest = await prisma.engineHoursReading.findFirst({ where: { vehicleId }, orderBy: { recordedAt: "desc" }, select: { hours: true } });
  if (latest && body.hours < latest.hours && !body.confirmLower) {
    return Response.json(
      { ok: false, code: "hours_lower", message: `That's lower than the last reading (${latest.hours.toLocaleString("en-US")} hours).`, previous: latest.hours },
      { status: 400 },
    );
  }
  await prisma.engineHoursReading.create({ data: { vehicleId, hours: body.hours, recordedAt, createdByUserId: auth.userId } });
  return Response.json({ ok: true, engineHours: body.hours }, { status: 201 });
}
