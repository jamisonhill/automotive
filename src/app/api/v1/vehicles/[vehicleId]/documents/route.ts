import { apiAuth } from "@/lib/api-auth";
import { MAX_DOCUMENT_REQUEST_BYTES } from "@/lib/document-rules";
import {
  assertCanAddDocument,
  createDocument,
  DocumentError,
  documentErrorResponse,
  listDocuments,
} from "@/lib/documents";
import { readUploadForm, UploadError, uploadErrorResponse } from "@/lib/photos";
import { rateLimit } from "@/lib/rate-limit";
import { refuseCrossSite } from "@/lib/request-guards";

/**
 * GET  /api/v1/vehicles/:vehicleId/documents → the vehicle's documents
 * POST /api/v1/vehicles/:vehicleId/documents (multipart: file, title?, kind?) → add one
 *
 * Only the vehicle's owner. Anyone else gets 404, as for a vehicle that
 * doesn't exist. Auth: Bearer or cookie.
 *
 * GET → { documents: [{ id, vehicleId, title, kind, mimeType, bytes, createdAt }],
 *         canAdd, limit, maxBytes }
 * POST → { ok: true, document }
 *   400 invalid_upload | unsupported_type (PDF, JPEG, PNG, HEIC only)
 *   402 pro_required
 *   409 too_many (25 a vehicle) | storage_full (1 GB an account)
 *   413 file_too_large (20 MB)
 *   429 more than 30 uploads in an hour
 */
type Context = { params: Promise<{ vehicleId: string }> };

export async function GET(_req: Request, { params }: Context): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  try {
    return Response.json(await listDocuments(auth.userId, (await params).vehicleId));
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    throw error;
  }
}

export async function POST(req: Request, { params }: Context): Promise<Response> {
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Each upload can be 20 MB of disk: don't let a script fill it.
  const limit = rateLimit(`documents:upload:${auth.userId}`, 30, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many uploads. Try again later." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  const vehicleId = (await params).vehicleId;
  try {
    // Before a single byte of the file is read: is this theirs, do they have
    // Pro, is there room?
    await assertCanAddDocument(auth.userId, vehicleId);
    const form = await readUploadForm(req, MAX_DOCUMENT_REQUEST_BYTES);
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) {
      throw new UploadError(400, "invalid_upload", "A file is required.");
    }
    const text = (name: string) => {
      const value = form.get(name);
      return typeof value === "string" ? value : undefined;
    };
    const document = await createDocument({
      actorId: auth.userId,
      vehicleId,
      file,
      title: text("title"),
      kind: text("kind"),
    });
    return Response.json({ ok: true, document });
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    if (error instanceof UploadError) return uploadErrorResponse(error);
    throw error;
  }
}
