import { NextResponse } from "next/server";

import { resolveVehicleAccess } from "@/lib/access";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { storage } from "@/lib/storage";

/**
 * GET /api/v1/photos/:id/file → the photo's bytes, for the mobile app (and any
 * Bearer client). Distinct from the legacy /api/photos/[file] route, which is
 * cookie-only and keyed on the old single-photo-per-vehicle field; this one is
 * keyed on the A.6 Photo model's storageKey and accepts a Bearer token.
 *
 * Access: any role (owner/member/viewer) on the owning vehicle may view. On R2
 * we redirect to a signed/public URL so bytes stream straight from object
 * storage (the signed URL is self-authenticating — the app follows the redirect
 * without its Bearer header). On the NAS driver we stream through the seam.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  const { id } = await params;

  const photo = await prisma.photo.findUnique({
    where: { id },
    select: { storageKey: true, mimeType: true, vehicleId: true },
  });
  if (!photo) return new NextResponse("Not found", { status: 404 });

  // Viewer+ on the owning vehicle. 404 (never 403) so we don't leak existence.
  const access = await resolveVehicleAccess(auth.userId, photo.vehicleId);
  if (!access) return new NextResponse("Not found", { status: 404 });

  const store = storage("photos");
  const url = await store.publicUrl(photo.storageKey);
  if (url) return NextResponse.redirect(url);

  try {
    const stream = await store.getStream(photo.storageKey);
    return new NextResponse(stream as unknown as ReadableStream, {
      headers: {
        "Content-Type": photo.mimeType || "application/octet-stream",
        // Content-addressed storageKey → the URL changes when the photo does,
        // so cache aggressively.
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
