/**
 * SQLite → Postgres data migration (Phase 6).
 *
 * Reads a SQLite SNAPSHOT read-only, writes Postgres. Resumable and idempotent
 * (skipDuplicates makes a re-run a no-op). This is the ONLY safe copy method:
 * pgloader inspects SQLite's declared DATETIME type but Prisma stores DateTime
 * as NUMERIC epoch-ms, so pgloader would corrupt every date (research/05 C.4).
 * Two Prisma clients means the same library that wrote the data reads it, so
 * every date/boolean/number representation question disappears.
 *
 * PREREQUISITE (see the runbook): the snapshot must already match the current
 * schema.prisma. Production predates the Phase 2–5 migrations, so the runbook
 * runs `prisma db push` against the snapshot FIRST — that adds the new empty
 * tables and the new User columns (with defaults) so this script reads cleanly.
 *
 * Generate the two clients before running:
 *   npx prisma generate --schema prisma/schema.sqlite.prisma   # → client-sqlite
 *   npx prisma generate --schema prisma/schema.postgres.prisma # → default (postgres)
 *
 * Run:
 *   SQLITE_URL="file:/abs/path/snapshot.db?mode=ro" \
 *   DATABASE_URL="postgresql://…/garage?sslmode=require" \
 *   node scripts/migrate-sqlite-to-postgres.mjs
 */
import { PrismaClient as Src } from "../node_modules/.prisma/client-sqlite/index.js";
import { PrismaClient as Dst } from "@prisma/client";

const src = new Src({ datasources: { db: { url: process.env.SQLITE_URL } } });
const dst = new Dst({ datasources: { db: { url: process.env.DATABASE_URL } } });

/**
 * FK-safe order: every parent strictly before its children. A row that
 * references another table must be inserted after that table's rows exist.
 * Tables absent or empty in the source (all the Phase 2–5 tables, for a
 * pre-migration prod snapshot) simply move 0 rows.
 *
 * IMPORTANT: original ids are preserved (see createMany below). Loose string
 * links — OdometerReading.sourceId, Issue.resolvedServiceEntryId, Photo's
 * entity refs — have no FK, so regenerating ids would silently sever them.
 */
const ORDER = [
  "user",
  "household",
  "vehicle",
  "householdMembership",
  "vehicleShare",
  "invite",
  "baseline",
  "odometerReading",
  "fuelEntry",
  "serviceEntry",
  "tireSet",
  "tirePressureLog",
  "treadDepthLog",
  "reminder",
  "issue",
  "photo",
  "passwordResetToken",
  "emailVerificationToken",
  "refreshToken",
  "device",
  "notificationPreference",
  "notificationLog",
  "ocrUsage",
  "webhookEvent",
];

const BATCH = 500;

async function main() {
  const summary = {};
  for (const model of ORDER) {
    let skip = 0;
    let moved = 0;
    for (;;) {
      // Stable pagination on the cuid TEXT PK — unique and totally ordered, so
      // no row is skipped or repeated across batches.
      const orderBy =
        model === "notificationPreference" ? { userId: "asc" } : { id: "asc" };
      const rows = await src[model].findMany({ take: BATCH, skip, orderBy });
      if (rows.length === 0) break;

      // createMany with ORIGINAL ids. skipDuplicates → re-run is a no-op, so the
      // script resumes cleanly after any interruption. createMany also carries
      // createdAt/updatedAt verbatim (no @default regeneration for supplied
      // fields) — the verify step re-checks this.
      const res = await dst[model].createMany({ data: rows, skipDuplicates: true });
      moved += res.count;
      skip += rows.length;
      process.stdout.write(`\r  ${model}: ${moved} inserted (${skip} read)   `);
    }
    summary[model] = moved;
    process.stdout.write(`\r  ${model}: ${moved} inserted\n`);
  }

  console.log("\nData copy complete:");
  for (const [m, n] of Object.entries(summary)) console.log(`  ${m}: ${n}`);
}

main()
  .catch((e) => {
    console.error("\nMIGRATION FAILED:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await src.$disconnect();
    await dst.$disconnect();
  });
