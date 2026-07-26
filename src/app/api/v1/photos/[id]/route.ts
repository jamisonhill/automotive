import { z } from "zod";

import { deletePhoto, setPhotoCaption, PhotoAccessError } from "@/lib/photo-service";
import { apiAuth } from "@/lib/api-auth";

// PATCH  /api/v1/photos/:id  { caption }   → edit caption
// DELETE /api/v1/photos/:id                → delete
const patchSchema = z.object({ caption: z.string().max(200) });

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  const { id } = await params;
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ ok: false, message: "Invalid request." }, { status: 400 });
  }
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false, message: "Invalid caption." }, { status: 400 });

  try {
    await setPhotoCaption(actorId, id, parsed.data.caption);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof PhotoAccessError) return new Response("Not found", { status: 404 });
    throw err;
  }
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  const { id } = await params;
  try {
    await deletePhoto(actorId, id);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof PhotoAccessError) return new Response("Not found", { status: 404 });
    throw err;
  }
}
