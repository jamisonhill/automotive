import { apiAuth } from "@/lib/api-auth";
import { downloadName } from "@/lib/document-rules";
import { DocumentError, documentErrorResponse, findDocument } from "@/lib/documents";
import { storage } from "@/lib/storage";

/**
 * GET /api/v1/documents/:id/file → the file itself. Only the vehicle's owner;
 * 404 for anyone else. Never needs Pro.
 *
 * Always sent as a download with its type pinned, and never cached: these are
 * private papers, and a file opened "inline" from our own address could
 * otherwise be used to run script against the site.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;
  try {
    const document = await findDocument(auth.userId, (await params).id);
    const stream = await storage("documents").getStream(document.storageKey);
    return new Response(stream as unknown as ReadableStream, {
      headers: {
        "Content-Type": document.mimeType,
        "Content-Length": String(document.bytes),
        "Content-Disposition": `attachment; filename="${downloadName(document.title, document.storageKey)}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    // Could go wrong: the row exists but the file is gone from storage.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Response("Not found", { status: 404 });
    throw error;
  }
}
