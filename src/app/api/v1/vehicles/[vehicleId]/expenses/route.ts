import { resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { expenseBodySchema, MAX_EXPENSES_PER_VEHICLE } from "@/lib/expense-rules";
import { rateLimit } from "@/lib/rate-limit";
import { refuseCrossSite } from "@/lib/request-guards";

/**
 * GET  /api/v1/vehicles/:vehicleId/expenses → the vehicle's other costs, newest first
 * POST /api/v1/vehicles/:vehicleId/expenses → add one
 *
 * "Other costs" are what fuel and service don't cover: insurance, a loan
 * payment, registration, permits, tolls, parking, washes. Any vehicle, any
 * plan. Reading: anyone who can see the vehicle. Adding: "can view and log".
 *
 * POST body: category, amount, incurredAt, and optionally label,
 * repeatsMonthly (counted every month from incurredAt), endedAt, notes.
 */
type Context = { params: Promise<{ vehicleId: string }> };

export async function GET(_req: Request, { params }: Context): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  if (!(await resolveVehicleAccess(auth.userId, vehicleId))) return new Response("Not found", { status: 404 });
  const expenses = await prisma.expense.findMany({
    where: { vehicleId },
    orderBy: [{ incurredAt: "desc" }, { createdAt: "desc" }],
    take: 1_000,
    omit: { createdByUserId: true },
  });
  return Response.json({ expenses });
}

export async function POST(req: Request, { params }: Context): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId } = await params;
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) return new Response("Not found", { status: 404 });

  const limit = rateLimit(`expenses:add:${auth.userId}`, 300, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json({ ok: false, message: "Too many entries at once. Try again later." }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } });
  }
  const body = await parseJsonBody(req, expenseBodySchema);
  if (body instanceof Response) return body;
  if ((await prisma.expense.count({ where: { vehicleId } })) >= MAX_EXPENSES_PER_VEHICLE) {
    return Response.json({ ok: false, code: "too_many", message: "This vehicle has reached the limit for costs." }, { status: 409 });
  }
  const created = await prisma.expense.create({
    data: { ...body, endedAt: body.endedAt ?? null, vehicleId, createdByUserId: auth.userId },
    select: { id: true },
  });
  return Response.json({ ok: true, id: created.id }, { status: 201 });
}
