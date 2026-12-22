import {
  createPhoto,
  listPhotos,
  PhotoAccessError,
  PhotoValidationError,
  PHOTO_KINDS,
  type PhotoKind,
} from "@/lib/photo-service";
import { apiAuth } from "@/lib/api-auth";

// GET  /api/v1/vehicles/:vehicleId/photos?serviceEntryId=&issueId=  → list
// POST /api/v1/vehicles/:vehicleId/photos  (multipart: file, kind, ...)        → upload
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

  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return Response.json({ ok: false, message: "A file is required." }, { status: 400 });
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
    // e.g. a serviceEntryId that belongs to a different vehicle.
    if (err instanceof PhotoValidationError) {
      return Response.json({ ok: false, message: err.message }, { status: 400 });
    }
    throw err;
  }
}
