import { deriveFuelAmounts } from "@/lib/fuel-math";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { pumpOcr } from "@/lib/ocr";
import { checkImageUpload, readUploadForm, UploadError, uploadErrorResponse } from "@/lib/photos";
import { isPlausibleFillup, ocrUsage, releaseOcrScan, reserveOcrScan } from "@/lib/ocr-quota";
import { rateLimit } from "@/lib/rate-limit";
import { getRequestContext } from "@/lib/request-context";

/**
 * POST /api/v1/ocr/fuel  (multipart: file)
 *
 * Scan a fuel-pump / receipt photo and return extracted fields for the Log
 * screen to prefill. This is the flagship Pro feature and the single most
 * expensive endpoint (each call hits the Anthropic API), so it's guarded three
 * ways: session auth, a monthly per-user quota (free 3 / Pro 200), and an IP
 * rate limit. The arithmetic plausibility check flags fields for the user to
 * confirm when total ≠ gallons × price.
 *
 * Upload errors (JSON, { ok: false, code, message }):
 *   400 invalid_upload    not multipart/form-data, unreadable, or no file
 *   400 unsupported_type  not JPEG / PNG / WebP (the types the model reads)
 *   413 file_too_large    over 10 MB
 */

// The image types the vision model accepts. (HEIC is fine for stored photos
// but the model can't read it; the iPhone app converts to JPEG before sending.)
const SCAN_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function POST(req: Request): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  // Apple 5.1.2(i): a photo cannot go to Anthropic without explicit consent.
  // Enforce it server-side, not just in the UI — a scan without consent is a
  // hard refusal the client turns into the consent screen.
  const consent = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { aiConsentAt: true },
  });
  if (!consent?.aiConsentAt) {
    return Response.json(
      { ok: false, code: "ai_consent_required",
        message: "Scanning sends your photo to Anthropic. Grant consent to use it." },
      { status: 403 },
    );
  }

  // IP burst limit on top of the per-user monthly quota.
  const ctx = getRequestContext(req);
  // Always applied: a request with no known address shares the "unknown"
  // bucket rather than skipping the limit (see ipRateLimitKey).
  const limit = rateLimit(`ocr:ip:${ctx.ipKey}`, 30, 60 * 60 * 1000);
  if (!limit.ok) {
    return Response.json(
      { ok: false, message: "Too many scans. Try again shortly." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  // Monthly quota — the paywall trigger. Return the numbers so the client can
  // show "3 of 3 free scans used — upgrade for more" precisely.
  const quota = await ocrUsage(auth.userId);
  if (!quota.allowed) {
    return Response.json(
      { ok: false, code: "quota_exceeded", used: quota.used, limit: quota.limit,
        message: "You've used all your scans for this month." },
      { status: 402 }, // Payment Required — the paywall
    );
  }

  // Read the form with a size cap, then check the file's type and size —
  // all BEFORE the photo is copied into memory as base64 below. A bad upload
  // is the client's mistake and gets a clear 400/413, not a 500.
  let file: File;
  try {
    const form = await readUploadForm(req);
    const entry = form.get("file");
    if (!(entry instanceof File) || entry.size === 0) {
      return Response.json({ ok: false, code: "invalid_upload", message: "A photo is required." }, { status: 400 });
    }
    checkImageUpload(entry, SCAN_TYPES);
    file = entry;
  } catch (err) {
    if (err instanceof UploadError) return uploadErrorResponse(err);
    throw err;
  }

  // checkImageUpload has already limited this to the three types below.
  const mediaType =
    file.type === "image/png" ? "image/png"
    : file.type === "image/webp" ? "image/webp"
    : "image/jpeg";

  // RESERVE one scan now, before the slow (and paid) model call. The check at
  // the top of this handler is only a cheap early exit; THIS is the one that
  // counts, because it counts and records in a single transaction. Without
  // it, several requests sent at the same moment all saw "quota not used up"
  // and were all scanned (see reserveOcrScan).
  const reservation = await reserveOcrScan(auth.userId);
  if (!reservation.ok) {
    return Response.json(
      { ok: false, code: "quota_exceeded", used: reservation.used, limit: reservation.limit,
        message: "You've used all your scans for this month." },
      { status: 402 },
    );
  }

  let ocr;
  try {
    const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    ocr = await pumpOcr(base64, mediaType);
  } catch (err) {
    console.error("[ocr/fuel] extraction failed:", err);
    // A model/API failure must NOT consume the user's quota: give the
    // reservation back.
    await releaseOcrScan(reservation.reservationId);
    return Response.json(
      { ok: false, message: "Couldn't read that photo. Enter the fill-up manually." },
      { status: 502 },
    );
  }

  // Derive the missing money field the same way the client and the fuel-create
  // endpoint do, then check internal consistency.
  const amounts = deriveFuelAmounts({
    gallons: ocr.gallons ?? undefined,
    pricePerGallon: ocr.pricePerGallon ?? undefined,
    totalCost: ocr.totalCost ?? undefined,
  });
  const plausible = isPlausibleFillup({
    gallons: amounts.gallons ?? null,
    pricePerGallon: amounts.pricePerGallon ?? null,
    totalCost: amounts.totalCost ?? null,
  });

  const after = await ocrUsage(auth.userId);
  return Response.json({
    ok: true,
    fields: {
      gallons: amounts.gallons ?? null,
      pricePerGallon: amounts.pricePerGallon ?? null,
      totalCost: amounts.totalCost ?? null,
      octane: ocr.octane,
      station: ocr.station,
    },
    // Client highlights these for confirmation when false, or when the model
    // itself flagged something ambiguous.
    confident: plausible && !ocr.uncertain,
    uncertain: ocr.uncertain,
    quota: { used: after.used, limit: after.limit },
  });
}
