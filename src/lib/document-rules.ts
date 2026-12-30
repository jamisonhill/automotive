import { z } from "zod";

/*
 * The rules for vehicle documents that need nothing but the bytes or the text
 * in front of them: limits, which files are accepted, tidy titles. Kept apart
 * from documents.ts (which talks to the database and storage) so they can be
 * unit-tested on their own.
 */

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MB a file
export const MAX_DOCUMENTS_PER_VEHICLE = 25;
/** Across all of one person's vehicles: 1 GB. Keeps one account from filling the disk. */
export const MAX_DOCUMENT_BYTES_PER_ACCOUNT = 1024 * 1024 * 1024;
export const MAX_DOCUMENT_TITLE = 80;
/** The whole request: the file plus 1 MB of room for the form's other fields. */
export const MAX_DOCUMENT_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 1024 * 1024;

export const DOCUMENT_KINDS = ["warranty", "receipt", "manual", "insurance", "registration", "inspection", "permit", "tax", "other"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/**
 * What kind of file is this, going only by its first bytes?
 * @returns the type and extension to store it under, or null if it isn't one
 *          of the four kinds we keep.
 */
export function sniffDocumentType(bytes: Uint8Array): { mimeType: string; extension: string } | null {
  const startsWith = (signature: number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));

  if (ascii(0, 5) === "%PDF-") return { mimeType: "application/pdf", extension: "pdf" };
  if (startsWith([0xff, 0xd8, 0xff])) return { mimeType: "image/jpeg", extension: "jpg" };
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mimeType: "image/png", extension: "png" };
  // HEIC: an ISO media file whose "brand" is one of the HEIF family.
  if (ascii(4, 8) === "ftyp" && ["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"].includes(ascii(8, 12))) {
    return { mimeType: "image/heic", extension: "heic" };
  }
  return null;
}

/** Tidy a title: one line, no control characters, at most 80 characters. */
export function cleanDocumentTitle(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DOCUMENT_TITLE);
}

export const documentUpdateSchema = z
  .object({
    title: z.string().transform(cleanDocumentTitle).pipe(z.string().min(1, "Give the document a name.")).optional(),
    kind: z.enum(DOCUMENT_KINDS).optional(),
  })
  .strict();

/** A file name for downloads: the title made safe, with the right extension. */
export function downloadName(title: string, storageKey: string): string {
  const extension = storageKey.split(".").pop() ?? "bin";
  const base = title.replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 60) || "document";
  return `${base}.${extension}`;
}
