import { createReadStream } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { dataDir } from "@/lib/config";

/**
 * Object-storage seam (Phase 7). Photos move from files on the NAS to
 * Cloudflare R2 (S3-compatible; free egress makes it the right pick for a
 * photo-heavy app — research/05 D.3). One interface, two drivers, selected by
 * STORAGE_DRIVER: "local" (NAS files, the default) or "r2".
 *
 * Callers use put/getStream/delete/publicUrl and never touch a path or an S3
 * client. That's what makes the NAS→R2 cutover a config change, not a code
 * change — and the migration script can copy every file through this same seam.
 */

/** The separate folders (or key prefixes) files are kept under. */
export type StoreName = "photos" | "receipts" | "documents";

export interface StorageAdapter {
  /** Store bytes under a key. Returns the key (unchanged) for chaining. */
  put(key: string, body: Buffer, contentType: string): Promise<string>;
  /** Read bytes back as a stream (photo/receipt serving). */
  getStream(key: string): Promise<Readable>;
  /** Delete an object. Best-effort; a missing object is not an error. */
  delete(key: string): Promise<void>;
  /**
   * A URL the client can load the object from. For R2 this is a signed URL
   * (short-lived) or a public-bucket URL; for local it's the app's own serving
   * route. Returns null if the driver serves through the app instead.
   */
  publicUrl(key: string): Promise<string | null>;
}

// --- Local (NAS) driver — the current behavior -------------------------------
class LocalStorage implements StorageAdapter {
  constructor(private subdir: StoreName) {}

  private dir(): string {
    return path.join(dataDir(), this.subdir);
  }

  async put(key: string, body: Buffer): Promise<string> {
    await mkdir(this.dir(), { recursive: true });
    await writeFile(path.join(this.dir(), key), body);
    return key;
  }

  async getStream(key: string): Promise<Readable> {
    return createReadStream(path.join(this.dir(), key));
  }

  async delete(key: string): Promise<void> {
    await unlink(path.join(this.dir(), key)).catch(() => {});
  }

  async publicUrl(): Promise<string | null> {
    // Local files are served through the app's own /api/photos route.
    return null;
  }
}

// --- R2 driver (S3 API) ------------------------------------------------------
class R2Storage implements StorageAdapter {
  private client: S3Client;
  private bucket: string;
  private publicBase: string | null;

  constructor(private prefix: StoreName) {
    const accountId = requireEnv("R2_ACCOUNT_ID");
    this.bucket = requireEnv("R2_BUCKET");
    this.publicBase = process.env.R2_PUBLIC_BASE ?? null;
    this.client = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: requireEnv("R2_ACCESS_KEY_ID"),
        secretAccessKey: requireEnv("R2_SECRET_ACCESS_KEY"),
      },
    });
  }

  private objectKey(key: string): string {
    return `${this.prefix}/${key}`;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
        Body: body,
        ContentType: contentType,
      }),
    );
    return key;
  }

  async getStream(key: string): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
    );
    // R2 returns a web/Node stream depending on runtime; normalize to Readable.
    return res.Body as Readable;
  }

  async delete(key: string): Promise<void> {
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }))
      .catch(() => {});
  }

  async publicUrl(key: string): Promise<string | null> {
    // Public bucket → a stable URL; otherwise a short-lived signed URL so the
    // client fetches directly from R2 (no bytes proxied through the app).
    if (this.publicBase) return `${this.publicBase}/${this.objectKey(key)}`;
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }),
      { expiresIn: 3600 },
    );
  }
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required when STORAGE_DRIVER=r2`);
  return v;
}

// --- Selection ---------------------------------------------------------------
// Cached per subdir so we don't rebuild the S3 client on every call.
const cache = new Map<string, StorageAdapter>();

export function storage(subdir: StoreName): StorageAdapter {
  const key = `${process.env.STORAGE_DRIVER ?? "local"}:${subdir}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const adapter: StorageAdapter =
    process.env.STORAGE_DRIVER === "r2" ? new R2Storage(subdir) : new LocalStorage(subdir);
  cache.set(key, adapter);
  return adapter;
}
