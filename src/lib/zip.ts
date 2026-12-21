import zlib from "node:zlib";

/*
 * A small ZIP writer — no dependency, "store" method only (no compression).
 *
 * Why store-only: the export is mostly JPEG photos and PDFs, which are
 * already compressed, so deflating them again would cost CPU for almost no
 * size win. Storing also keeps this file short enough to read in one sitting.
 *
 * A ZIP file is three things written one after another:
 *
 *   1. For each file: a "local file header" followed by the file's bytes.
 *   2. The "central directory": one record per file repeating its name, size
 *      and checksum, plus WHERE in the archive its local header starts. This
 *      is the table of contents that unzip tools actually read.
 *   3. The "end of central directory" record: how many files there are and
 *      where the central directory starts.
 *
 * All numbers are little-endian. The layout follows PKWARE's APPNOTE.TXT
 * (the ZIP specification), sections 4.3.7, 4.3.12 and 4.3.16.
 *
 * Memory: createZip() is an async generator. It asks for ONE entry at a time,
 * yields that entry's header and bytes, and lets go of them before asking for
 * the next. So the whole archive is never held in memory — only the entry
 * being written (uploads are capped at 10 MB each) plus about 100 bytes of
 * bookkeeping per file for the central directory at the end.
 *
 * Limits (this writer does NOT implement the ZIP64 extension):
 *   - each entry must be smaller than 4 GB,
 *   - the whole archive must be smaller than 4 GB,
 *   - at most 65,535 entries.
 * Going over any of them throws a ZipLimitError instead of writing a file
 * that looks fine but cannot be opened.
 */

export interface ZipEntry {
  /**
   * Path inside the archive, with forward slashes, e.g. "export/data.json".
   * Must be relative: no leading slash, no "..", no backslashes.
   */
  name: string;
  /** The file's bytes. */
  data: Uint8Array;
  /** "Last modified" time stored for the entry. Defaults to now. */
  modifiedAt?: Date;
}

export class ZipLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipLimitError";
  }
}

/** Largest value a 32-bit size / offset field can hold. */
const MAX_UINT32 = 0xffffffff;
/** Largest value the 16-bit "number of entries" field can hold. */
const MAX_ENTRIES = 0xffff;

// Fixed header values (APPNOTE 4.4).
const SIGNATURE_LOCAL_HEADER = 0x04034b50;
const SIGNATURE_CENTRAL_HEADER = 0x02014b50;
const SIGNATURE_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
/** "Version needed to extract": 2.0 — the baseline every unzip tool supports. */
const VERSION_NEEDED = 20;
/** "Version made by": upper byte 3 = Unix (so the permission bits below are honored), lower byte 30 = spec 3.0. */
const VERSION_MADE_BY = (3 << 8) | 30;
/** General-purpose flag bit 11: file names are UTF-8 (not the 1980s IBM code page). */
const FLAG_UTF8_NAMES = 0x0800;
/** Compression method 0 = stored (bytes copied as they are). */
const METHOD_STORE = 0;
/** Unix mode "regular file, rw-r--r--", stored in the high 16 bits of the external attributes. */
const EXTERNAL_ATTRIBUTES_REGULAR_FILE = ((0o100644 << 16) >>> 0);
/** Header id of the "extended timestamp" extra field (Info-ZIP). */
const EXTRA_ID_EXTENDED_TIMESTAMP = 0x5455;

// -----------------------------------------------------------------------------
// CRC-32 — the checksum ZIP stores for every file
// -----------------------------------------------------------------------------

/** Lookup table for the table-driven CRC-32 below; built on first use. */
let crcTable: Uint32Array | null = null;

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      // 0xEDB88320 is the standard (reflected) CRC-32 polynomial.
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

/** Plain-JavaScript CRC-32, used only when Node's built-in one is missing. */
export function crc32Fallback(data: Uint8Array): number {
  crcTable ??= buildCrcTable();
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc = crcTable[(crc ^ data[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * CRC-32 of a buffer as an unsigned 32-bit number.
 *
 * Node 22.2+ ships a native zlib.crc32; older Nodes don't have it, so we
 * check at call time and fall back to the table version.
 */
export function crc32(data: Uint8Array): number {
  const native = (zlib as { crc32?: (data: Uint8Array) => number }).crc32;
  return typeof native === "function" ? native(data) >>> 0 : crc32Fallback(data);
}

// -----------------------------------------------------------------------------
// Dates
// -----------------------------------------------------------------------------

/**
 * Pack a date into the two 16-bit MS-DOS fields ZIP uses.
 *
 *   time: bits 15-11 hour, 10-5 minute, 4-0 seconds divided by two
 *   date: bits 15-9 years since 1980, 8-5 month (1-12), 4-0 day (1-31)
 *
 * DOS timestamps carry no time zone. We write UTC so the same export always
 * produces the same bytes wherever the server runs; the exact instant is
 * stored unambiguously in the extended-timestamp field next to it.
 *
 * What could go wrong: DOS dates can't represent anything before 1980 or
 * after 2107, so out-of-range dates are clamped to those ends.
 */
export function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = date.getUTCFullYear();
  if (year < 1980) return { dosTime: 0, dosDate: (1 << 5) | 1 }; // 1980-01-01 00:00:00
  if (year > 2107) return { dosTime: (23 << 11) | (59 << 5) | 29, dosDate: (127 << 9) | (12 << 5) | 31 };
  return {
    dosTime: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
    dosDate: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

/**
 * The "extended timestamp" extra field: the modification time as Unix seconds
 * (UTC). Modern unzip tools prefer it over the zone-less DOS fields.
 */
function extendedTimestampField(date: Date): Buffer {
  const field = Buffer.alloc(9);
  field.writeUInt16LE(EXTRA_ID_EXTENDED_TIMESTAMP, 0);
  field.writeUInt16LE(5, 2); // size of what follows: 1 flag byte + 4 time bytes
  field.writeUInt8(1, 4); // flags: bit 0 = "modification time is present"
  // Clamp into the unsigned 32-bit range the field can hold (1970–2106).
  const seconds = Math.min(Math.max(Math.floor(date.getTime() / 1000), 0), MAX_UINT32);
  field.writeUInt32LE(seconds, 5);
  return field;
}

// -----------------------------------------------------------------------------
// Names
// -----------------------------------------------------------------------------

/**
 * Refuse entry names that could write outside the folder someone unzips into
 * ("zip slip"), or that some tools can't represent.
 */
function assertSafeEntryName(name: string): void {
  const segments = name.split("/");
  const isUnsafe =
    name.length === 0 ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..");
  if (isUnsafe) throw new Error(`Unsafe ZIP entry name: ${JSON.stringify(name)}`);
}

// -----------------------------------------------------------------------------
// The writer
// -----------------------------------------------------------------------------

/** What we must remember about each written entry for the central directory. */
interface CentralRecord {
  nameBytes: Buffer;
  extraField: Buffer;
  crc: number;
  size: number;
  dosTime: number;
  dosDate: number;
  /** Byte position of this entry's local header from the start of the archive. */
  localHeaderOffset: number;
}

/**
 * Write a ZIP archive piece by piece.
 *
 *   for await (const chunk of createZip(entries)) response.write(chunk);
 *
 * `entries` may be a plain array or — to keep memory flat — an async
 * generator that loads each file only when asked for it.
 *
 * What could go wrong:
 *   - an entry name is unsafe or used twice → throws Error;
 *   - a size limit above is exceeded → throws ZipLimitError;
 *   - the `entries` generator itself throws (a file can't be read) → that
 *     error passes straight through.
 * In every case the caller has an incomplete archive and must not present it
 * as a finished download.
 */
export async function* createZip(
  entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>,
): AsyncGenerator<Buffer, void, undefined> {
  const centralRecords: CentralRecord[] = [];
  const usedNames = new Set<string>();
  /** How many bytes we have yielded so far = where the next header starts. */
  let offset = 0;

  for await (const entry of entries) {
    assertSafeEntryName(entry.name);
    if (usedNames.has(entry.name)) throw new Error(`Duplicate ZIP entry name: ${entry.name}`);
    usedNames.add(entry.name);

    if (centralRecords.length >= MAX_ENTRIES) {
      throw new ZipLimitError("Too many files for a ZIP without ZIP64 (limit 65,535).");
    }
    const size = entry.data.length;
    if (size >= MAX_UINT32) {
      throw new ZipLimitError(`"${entry.name}" is 4 GB or larger, which needs ZIP64.`);
    }

    const nameBytes = Buffer.from(entry.name, "utf8");
    if (nameBytes.length > 0xffff) throw new Error(`ZIP entry name is too long: ${entry.name}`);
    const modifiedAt = entry.modifiedAt ?? new Date();
    const { dosTime, dosDate } = toDosDateTime(modifiedAt);
    const extraField = extendedTimestampField(modifiedAt);
    const crc = crc32(entry.data);

    // --- Local file header (30 fixed bytes + name + extra field) -----------
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIGNATURE_LOCAL_HEADER, 0);
    localHeader.writeUInt16LE(VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(FLAG_UTF8_NAMES, 6);
    localHeader.writeUInt16LE(METHOD_STORE, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18); // compressed size (same as real size when stored)
    localHeader.writeUInt32LE(size, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(extraField.length, 28);

    const entryLength = localHeader.length + nameBytes.length + extraField.length + size;
    if (offset + entryLength >= MAX_UINT32) {
      throw new ZipLimitError("The archive would be 4 GB or larger, which needs ZIP64.");
    }

    centralRecords.push({ nameBytes, extraField, crc, size, dosTime, dosDate, localHeaderOffset: offset });

    yield Buffer.concat([localHeader, nameBytes, extraField]);
    // The file's bytes go out as their own chunk so they are never copied
    // into a second, larger buffer.
    yield Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    offset += entryLength;
  }

  // --- Central directory: one 46-byte record (+ name + extra) per entry ----
  const centralDirectoryOffset = offset;
  let centralDirectorySize = 0;
  for (const record of centralRecords) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(SIGNATURE_CENTRAL_HEADER, 0);
    header.writeUInt16LE(VERSION_MADE_BY, 4);
    header.writeUInt16LE(VERSION_NEEDED, 6);
    header.writeUInt16LE(FLAG_UTF8_NAMES, 8);
    header.writeUInt16LE(METHOD_STORE, 10);
    header.writeUInt16LE(record.dosTime, 12);
    header.writeUInt16LE(record.dosDate, 14);
    header.writeUInt32LE(record.crc, 16);
    header.writeUInt32LE(record.size, 20); // compressed size
    header.writeUInt32LE(record.size, 24); // uncompressed size
    header.writeUInt16LE(record.nameBytes.length, 28);
    header.writeUInt16LE(record.extraField.length, 30);
    header.writeUInt16LE(0, 32); // file comment length
    header.writeUInt16LE(0, 34); // disk number where the file starts
    header.writeUInt16LE(0, 36); // internal attributes
    header.writeUInt32LE(EXTERNAL_ATTRIBUTES_REGULAR_FILE, 38);
    header.writeUInt32LE(record.localHeaderOffset, 42);

    const chunk = Buffer.concat([header, record.nameBytes, record.extraField]);
    centralDirectorySize += chunk.length;
    yield chunk;
  }

  if (centralDirectoryOffset + centralDirectorySize >= MAX_UINT32) {
    throw new ZipLimitError("The archive would be 4 GB or larger, which needs ZIP64.");
  }

  // --- End of central directory record (22 bytes) --------------------------
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIGNATURE_END_OF_CENTRAL_DIRECTORY, 0);
  end.writeUInt16LE(0, 4); // number of this disk
  end.writeUInt16LE(0, 6); // disk where the central directory starts
  end.writeUInt16LE(centralRecords.length, 8); // entries on this disk
  end.writeUInt16LE(centralRecords.length, 10); // entries in total
  end.writeUInt32LE(centralDirectorySize, 12);
  end.writeUInt32LE(centralDirectoryOffset, 16);
  end.writeUInt16LE(0, 20); // archive comment length
  yield end;
}

/**
 * Wrap createZip() as a web ReadableStream, which is what a route handler's
 * `new Response(stream)` wants. The stream pulls one chunk at a time, so a
 * slow download slows the reading of files instead of piling them up in memory.
 *
 * What could go wrong: if producing an entry throws, the stream errors and the
 * download is cut off. `onError` lets the caller log why (the HTTP status has
 * already been sent by then, so it can't be turned into an error response).
 */
export function zipToReadableStream(
  entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>,
  onError?: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const chunks = createZip(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        onError?.(error);
        controller.error(error);
      }
    },
    async cancel() {
      // The person cancelled the download — stop reading files.
      await chunks.return();
    },
  });
}
