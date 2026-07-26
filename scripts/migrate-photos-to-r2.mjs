/**
 * Copy existing NAS photos + receipts into Cloudflare R2 (Phase 7).
 *
 * Reads the local /data tree and PUTs every file to R2 under photos/ and
 * receipts/ prefixes, preserving the filename (which is what the DB stores).
 * Idempotent-ish: R2 PUT overwrites, so a re-run is safe. Run this while the
 * app is still on the NAS driver, BEFORE flipping STORAGE_DRIVER=r2 — so no
 * request 404s on a photo that hasn't been copied yet.
 *
 *   DATA_DIR=/path/to/data \
 *   R2_ACCOUNT_ID=… R2_BUCKET=garage R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… \
 *   node scripts/migrate-photos-to-r2.mjs
 *
 * Verify counts after: `aws s3 ls s3://garage/photos/ --endpoint-url …` vs a
 * `find $DATA_DIR/photos -type f | wc -l`.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const DATA_DIR = process.env.DATA_DIR ?? "/data";
const BUCKET = required("R2_BUCKET");
const ACCOUNT = required("R2_ACCOUNT_ID");

const client = new S3Client({
  region: "auto",
  endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: required("R2_ACCESS_KEY_ID"),
    secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
  },
});

const CONTENT_TYPE = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", heic: "image/heic", heif: "image/heif",
};

async function copyDir(subdir) {
  const dir = path.join(DATA_DIR, subdir);
  let files;
  try {
    files = await readdir(dir);
  } catch (err) {
    if (err.code === "ENOENT") {
      console.log(`  ${subdir}/: directory not present, skipping`);
      return 0;
    }
    throw err;
  }

  let n = 0;
  for (const name of files) {
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    const body = await readFile(path.join(dir, name));
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `${subdir}/${name}`,
        Body: body,
        ContentType: CONTENT_TYPE[ext] ?? "application/octet-stream",
      }),
    );
    n++;
    process.stdout.write(`\r  ${subdir}/: ${n}/${files.length}   `);
  }
  process.stdout.write(`\r  ${subdir}/: ${n} copied\n`);
  return n;
}

async function main() {
  console.log(`Copying ${DATA_DIR} → r2://${BUCKET}`);
  const photos = await copyDir("photos");
  const receipts = await copyDir("receipts");
  console.log(`\nDone: ${photos} photos, ${receipts} receipts copied to R2.`);
  console.log("Now flip STORAGE_DRIVER=r2 and redeploy (see the cloud runbook).");
}

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

main().catch((e) => {
  console.error("\nPHOTO MIGRATION FAILED:", e);
  process.exitCode = 1;
});
