import { apiAuth } from "@/lib/api-auth";
import { refuseCrossSite } from "@/lib/request-guards";
import { documentUpdateSchema } from "@/lib/document-rules";
import {
  deleteDocument,
  DocumentError,
  documentErrorResponse,
  updateDocument,
} from "@/lib/documents";

/**
 * PATCH  /api/v1/documents/:id  { title?, kind? } → rename or re-file
 * DELETE /api/v1/documents/:id                    → remove it and its file
 *
 * Only the vehicle's owner; 404 for anyone else. Neither needs Pro.
 */
type Context = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, { params }: Context): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const parsed = documentUpdateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { ok: false, code: "invalid", message: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 },
    );
  }
  try {
    return Response.json({ ok: true, document: await updateDocument(auth.userId, (await params).id, parsed.data) });
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    throw error;
  }
}

export async function DELETE(req: Request, { params }: Context): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  try {
    await deleteDocument(auth.userId, (await params).id);
    return Response.json({ ok: true });
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    throw error;
  }
}
