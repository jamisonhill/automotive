import { createHash, randomBytes } from "node:crypto";

import { storage } from "@/lib/storage";

/*
 * Photo upload handling.
 *
 * Strategy:
 *   - Validate MIME type and size before touching disk
 *   - Pick an extension from the MIME type (don't trust the original filename)
 *   - Filename is content-hash + a random suffix for uniqueness
 *     (hash alone could collide if someone uploaded the same image twice)
 *   - Store under DATA_DIR/photos
 *   - Return the bare filename (NOT the full path) — that's what we persist
 *     in the DB. The serving route prepends DATA_DIR at read time.
 *
 * Filename-only storage means the data is portable: backup the data dir,
 * restore anywhere, and the same DB rows still resolve.
 */

export const ALLOWED_PHOTO_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * How big a whole upload REQUEST may be. A multipart request is the file plus
 * a little wrapping (boundaries, field names, the caption…), so allow the
 * photo limit plus some room for that.
 */
export const MAX_UPLOAD_REQUEST_BYTES = MAX_PHOTO_BYTES + 1024 * 1024;

/**
 * Something is wrong with an upload, and it is the client's doing: too big,
 * wrong kind of file, not a form at all. Carries the HTTP status the API
 * should answer with (400 = bad request, 413 = too large) and a short code the
 * app can switch on. Without this, these cases surfaced as a generic 500
 * "server error", which told the app nothing and looked like our bug.
 */
export class UploadError extends Error {
  constructor(
    public status: 400 | 413,
    public code: "invalid_upload" | "unsupported_type" | "file_too_large",
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

/** The JSON error reply for an UploadError, in the API's usual { ok, message } shape. */
export function uploadErrorResponse(error: UploadError): Response {
  return Response.json(
    { ok: false, code: error.code, message: error.message },
    { status: error.status },
  );
}

/**
 * Read a multipart form from a request WITHOUT letting it use unlimited
 * memory.
 *
 * `req.formData()` on its own reads the entire body into memory before our
 * code sees a single byte, so a "size check" done afterwards is too late:
 * someone could send a gigabyte and the server would try to hold it. Here:
 *   1. If the client states the size up front (Content-Length) and it is over
 *      the limit, refuse immediately — nothing is read.
 *   2. Otherwise read the body piece by piece and stop the moment the running
 *      total passes the limit (a client can omit or understate the size).
 *   3. Only then parse what we hold as a form.
 *
 * @throws UploadError 413 when too large, 400 when it isn't a readable form.
 */
export async function readUploadForm(
  req: Request,
  maxBytes: number = MAX_UPLOAD_REQUEST_BYTES,
): Promise<FormData> {
  const tooLarge = () =>
    new UploadError(
      413,
      "file_too_large",
      // The request limit is the file limit plus 1 MB of room for the form itself.
      `That upload is too large. The limit is ${Math.round((maxBytes - 1024 * 1024) / 1024 / 1024)} MB.`,
    );

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new UploadError(400, "invalid_upload", "Send the file as multipart/form-data.");
  }

  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();

  if (!req.body) throw new UploadError(400, "invalid_upload", "A file is required.");

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Stop reading; tell the stream we don't want the rest.
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof UploadError) throw error;
    // Could go wrong: the connection dropped halfway through the upload.
    throw new UploadError(400, "invalid_upload", "The upload was interrupted. Try again.");
  }

  try {
    // Hand the bytes we collected to the standard form parser.
    return await new Response(Buffer.concat(chunks), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    // Could go wrong: the body isn't valid multipart (wrong boundary, cut off).
    throw new UploadError(400, "invalid_upload", "That upload couldn't be read.");
  }
}

/**
 * Check an uploaded image's declared type and size. Cheap — it looks only at
 * what the form parser already knows — so call it BEFORE `file.arrayBuffer()`
 * or anything else that copies the bytes.
 *
 * @param allowedTypes  Which image types this endpoint takes (default: every
 *                      photo type we store).
 * @throws UploadError 400 for an unsupported type, 413 when too large.
 */
export function checkImageUpload(
  file: File,
  allowedTypes: ReadonlySet<string> = ALLOWED_PHOTO_TYPES,
): void {
  if (!allowedTypes.has(file.type)) {
    const accepted = allowedTypes.has("image/heic") ? "JPEG, PNG, WebP, or HEIC" : "JPEG, PNG, or WebP";
    throw new UploadError(
      400,
      "unsupported_type",
      `Unsupported image type: ${file.type || "unknown"}. Use ${accepted}.`,
    );
  }
  if (file.size > MAX_PHOTO_BYTES) {
    throw new UploadError(
      413,
      "file_too_large",
      `Photo too large (${Math.round(file.size / 1024 / 1024)}MB). Max 10MB.`,
    );
  }
}

const TYPE_TO_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
};

export async function savePhotoUpload(file: File): Promise<string> {
  // Validate type and size before reading any bytes. Throws UploadError
  // (still an Error, with the same messages as before, for the web forms).
  checkImageUpload(file);

  // Read into memory. For 10MB max images on a personal app this is fine —
  // streaming would only matter if we were doing hundreds of concurrent uploads.
  const buffer = Buffer.from(await file.arrayBuffer());
  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  const suffix = randomBytes(4).toString("hex");
  const ext = TYPE_TO_EXT[file.type] ?? "bin";
  const filename = `${hash}-${suffix}.${ext}`;

  // Write through the storage seam — NAS files locally, Cloudflare R2 in the
  // cloud (STORAGE_DRIVER). The returned filename is what we persist in the DB;
  // the serving route resolves it through the same seam.
  await storage("photos").put(filename, buffer, file.type);

  return filename;
}

/**
 * Validate a filename pulled from user input or the DB before joining it
 * with the photo dir. Defends against path traversal (e.g. "../../etc/passwd").
 *
 * Even though the names we generate are safe, sanitizing on read means a
 * compromised DB row can't be turned into a file-disclosure vulnerability.
 */
export function isSafePhotoFilename(name: string): boolean {
  // No path separators, no parent-dir markers, must look like our format
  if (name.includes("/") || name.includes("\\") || name.includes("..")) {
    return false;
  }
  // Hex-hash + dash + hex-suffix + dot + ext
  return /^[a-f0-9]{16}-[a-f0-9]{8}\.(jpg|png|webp|heic|heif)$/i.test(name);
}
