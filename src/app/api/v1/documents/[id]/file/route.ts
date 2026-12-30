import { apiAuth } from "@/lib/api-auth";
import { downloadName } from "@/lib/document-rules";
import { DocumentError, documentErrorResponse, findDocument, readDocumentFile } from "@/lib/documents";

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
    const bytes = await readDocumentFile(document.storageKey);
    // Could go wrong: the row exists but the file is gone from storage.
    if (!bytes) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": document.mimeType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": `attachment; filename="${downloadName(document.title, document.storageKey)}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (error instanceof DocumentError) return documentErrorResponse(error);
    throw error;
  }
}
