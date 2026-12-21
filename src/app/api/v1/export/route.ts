import { buildAccountExport } from "@/lib/account-export";
import { apiAuth } from "@/lib/api-auth";
import { zipToReadableStream } from "@/lib/zip";

/**
 * GET /api/v1/export — download everything the signed-in person owns as one
 * ZIP ("domelight-export-YYYY-MM-DD.zip"). See src/lib/account-export.ts for
 * what is inside.
 *
 * One handler serves both clients: the iPhone app sends a Bearer token, and
 * the "Export my data" link on the web /account page sends the session cookie
 * (apiAuth accepts either). 401 without one.
 *
 * The body is streamed: files are read from storage one at a time as the
 * download progresses, so a large garage doesn't have to fit in memory.
 *
 * What could go wrong: once the first byte is sent the status is already 200,
 * so a failure half-way (storage outage, archive over the 4 GB ZIP limit)
 * can only cut the download short. The browser reports a failed download and
 * the reason is logged here.
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const accountExport = await buildAccountExport(auth.userId);
  if (!accountExport) {
    // The token is valid but the account is gone (deleted from another device).
    return Response.json({ ok: false, message: "Not found." }, { status: 404 });
  }

  const body = zipToReadableStream(accountExport.entries, (error) => {
    console.error("[export] archive failed part-way:", error);
  });

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      // "attachment" makes the browser save the file instead of trying to
      // display it — which is also what makes a plain link work as a download.
      "Content-Disposition": `attachment; filename="${accountExport.filename}"`,
      // Personal data, freshly read each time: never cache it anywhere.
      "Cache-Control": "no-store",
    },
  });
}
