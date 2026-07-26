import { NextResponse } from "next/server";

import { prisma } from "@/lib/db";
import { isSafePhotoFilename } from "@/lib/photos";
import { accessibleVehicleWhere } from "@/lib/access";
import { requireUserId } from "@/lib/session";
import { storage } from "@/lib/storage";

/*
 * Serve a vehicle photo from the data volume.
 *
 * Auth: the proxy middleware has already required a valid session. We also
 * verify that the requested photo is referenced by a Vehicle row owned by
 * the current user — so logged-in user A can't fetch logged-in user B's
 * photos even if they somehow learn B's hash. 404 on miss to avoid leaking
 * existence across the tenant boundary.
 */

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
};

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ file: string }> }
) {
  const { file } = await params;

  // Defense in depth — only allow filenames that match the format we generate.
  if (!isSafePhotoFilename(file)) {
    return new NextResponse("Bad request", { status: 400 });
  }

  // Ownership gate. The current user must own a Vehicle that references
  // this file. Otherwise return 404 so we never leak that the file exists.
  const userId = await requireUserId();
  const owner = await prisma.vehicle.findFirst({
    // Any access path (owner / household / share) can view the photo.
    where: { photoPath: file, ...accessibleVehicleWhere(userId) },
    select: { id: true },
  });
  if (!owner) {
    return new NextResponse("Not found", { status: 404 });
  }

  const ext = file.split(".").pop()?.toLowerCase() ?? "";
  const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const store = storage("photos");

  // On R2, redirect to a (signed or public) URL so the bytes stream straight
  // from object storage — the app never proxies them. On the NAS driver
  // publicUrl is null, so we stream through the seam ourselves.
  const url = await store.publicUrl(file);
  if (url) return NextResponse.redirect(url);

  try {
    const stream = await store.getStream(file);
    return new NextResponse(stream as unknown as ReadableStream, {
      headers: {
        "Content-Type": mime,
        // Hash-based filename means the URL changes when the photo changes,
        // so we can cache aggressively.
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return new NextResponse("Not found", { status: 404 });
    }
    throw err;
  }
}
