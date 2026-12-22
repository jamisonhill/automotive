import {
  createPhoto,
  listPhotos,
  PhotoAccessError,
  PhotoValidationError,
  PHOTO_KINDS,
  type PhotoKind,
} from "@/lib/photo-service";
import { apiAuth } from "@/lib/api-auth";
import { readUploadForm, UploadError, uploadErrorResponse } from "@/lib/photos";

// GET  /api/v1/vehicles/:vehicleId/photos?serviceEntryId=&issueId=  → list
// POST /api/v1/vehicles/:vehicleId/photos  (multipart: file, kind, ...)        → upload
//
// Upload errors (all JSON, { ok: false, code, message }):
//   400 invalid_upload    not multipart/form-data, unreadable, or no file
//   400 unsupported_type  not JPEG / PNG / WebP / HEIC
//   413 file_too_large    over 10 MB
export async function GET(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  const { vehicleId } = await params;
  const url = new URL(req.url);
  try {
    const photos = await listPhotos(actorId, {
      vehicleId,
      serviceEntryId: url.searchParams.get("serviceEntryId") ?? undefined,
      issueId: url.searchParams.get("issueId") ?? undefined,
    });
    return Response.json({ photos });
  } catch (err) {
    if (err instanceof PhotoAccessError) return new Response("Not found", { status: 404 });
    throw err;
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ vehicleId: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  const { vehicleId } = await params;

  // Read the form with a size cap (see readUploadForm for why plain
  // req.formData() isn't safe for uploads).
  let form: FormData;
  try {
    form = await readUploadForm(req);
  } catch (err) {
    if (err instanceof UploadError) return uploadErrorResponse(err);
    throw err;
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return Response.json({ ok: false, code: "invalid_upload", message: "A file is required." }, { status: 400 });
  }
  const kindRaw = String(form.get("kind") ?? "other");
  const kind: PhotoKind = (PHOTO_KINDS as readonly string[]).includes(kindRaw)
    ? (kindRaw as PhotoKind)
    : "other";

  try {
    const result = await createPhoto({
      actorId,
      vehicleId,
      file,
      kind,
      serviceEntryId: (form.get("serviceEntryId") as string) || undefined,
      issueId: (form.get("issueId") as string) || undefined,
      caption: (form.get("caption") as string) || undefined,
      clientId: (form.get("clientId") as string) || undefined,
    });
    return Response.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof PhotoAccessError) return new Response("Not found", { status: 404 });
    // Wrong type or too large — caught before the file was read into memory.
    if (err instanceof UploadError) return uploadErrorResponse(err);
    // e.g. a serviceEntryId that belongs to a different vehicle.
    if (err instanceof PhotoValidationError) {
      return Response.json({ ok: false, message: err.message }, { status: 400 });
    }
    throw err;
  }
}
