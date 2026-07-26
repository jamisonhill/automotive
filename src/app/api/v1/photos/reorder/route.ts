import { z } from "zod";

import { reorderPhotos, PhotoAccessError } from "@/lib/photo-service";
import { apiAuth } from "@/lib/api-auth";

// POST /api/v1/photos/reorder  { orderedIds: string[] }
const schema = z.object({ orderedIds: z.array(z.string().min(1)).min(1) });

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false, message: "orderedIds required." }, { status: 400 });

  try {
    await reorderPhotos(actorId, parsed.data.orderedIds);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof PhotoAccessError) return new Response("Not found", { status: 404 });
    throw err;
  }
}
