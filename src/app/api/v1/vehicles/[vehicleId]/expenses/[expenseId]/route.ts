import { canMutateEntry, resolveVehicleAccess, roleAtLeast } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { apiError, parseJsonBody } from "@/lib/api-validators";
import { prisma } from "@/lib/db";
import { expenseBodySchema } from "@/lib/expense-rules";
import { refuseCrossSite } from "@/lib/request-guards";

/**
 * PATCH / DELETE /api/v1/vehicles/:vehicleId/expenses/:expenseId
 *
 * The vehicle's owner, or the person who added the cost. The PATCH body is
 * the whole cost, as for a new one.
 */
type Context = { params: Promise<{ vehicleId: string; expenseId: string }> };

async function open(req: Request, context: Context) {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { vehicleId, expenseId } = await context.params;
  const access = await resolveVehicleAccess(auth.userId, vehicleId);
  if (!access || !roleAtLeast(access.role, "member")) return new Response("Not found", { status: 404 });
  const expense = await prisma.expense.findFirst({ where: { id: expenseId, vehicleId } });
  if (!expense || !canMutateEntry(access.role, expense.createdByUserId, auth.userId)) return apiError("That cost doesn't exist.", 404);
  return { expense };
}

export async function PATCH(req: Request, context: Context): Promise<Response> {
  const found = await open(req, context);
  if (found instanceof Response) return found;
  const body = await parseJsonBody(req, expenseBodySchema);
  if (body instanceof Response) return body;
  await prisma.expense.update({
    where: { id: found.expense.id },
    data: { label: null, notes: null, ...body, endedAt: body.endedAt ?? null },
  });
  return Response.json({ ok: true });
}

export async function DELETE(req: Request, context: Context): Promise<Response> {
  const found = await open(req, context);
  if (found instanceof Response) return found;
  await prisma.expense.delete({ where: { id: found.expense.id } });
  return Response.json({ ok: true });
}
