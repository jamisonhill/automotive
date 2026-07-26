import { NextResponse } from "next/server";

import { storage } from "@/lib/storage";
import { prisma } from "@/lib/db";
import { isSafeReceiptFilename } from "@/lib/receipts";
import { accessibleVehicleWhere } from "@/lib/access";
import { requireUserId } from "@/lib/session";

/*
 * Serve a service-entry receipt from the data volume.
 *
 * Mirrors src/app/api/photos/[file]/route.ts. Auth: session is enforced by
 * middleware, plus we verify the receipt's parent ServiceEntry hangs off a
 * Vehicle owned by the current user. 404 on miss avoids leaking existence.
 */

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  pdf: "application/pdf",
};

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ file: string }> }
) {
  const { file } = await params;

  if (!isSafeReceiptFilename(file)) {
    return new NextResponse("Bad request", { status: 400 });
  }

  // Ownership gate. Walk the relation: ServiceEntry → Vehicle → userId.
  const userId = await requireUserId();
  const owner = await prisma.serviceEntry.findFirst({
    where: { receiptPath: file, vehicle: accessibleVehicleWhere(userId) },
    select: { id: true },
  });
  if (!owner) {
    return new NextResponse("Not found", { status: 404 });
  }

  const ext = file.split(".").pop()?.toLowerCase() ?? "";
  const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const store = storage("receipts");

  // R2 → redirect to the object URL; NAS → stream through the seam.
  const url = await store.publicUrl(file);
  if (url) return NextResponse.redirect(url);

  try {
    const stream = await store.getStream(file);
    return new NextResponse(stream as unknown as ReadableStream, {
      headers: {
        "Content-Type": mime,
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
