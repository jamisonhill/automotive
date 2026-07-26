/**
 * Migration verification (Phase 6). Nothing goes live until this passes. Run
 * after migrate-sqlite-to-postgres.mjs, against the same two databases.
 *
 *   SQLITE_URL="file:/abs/path/snapshot.db?mode=ro" \
 *   DATABASE_URL="postgresql://…/garage" \
 *   node scripts/verify-migration.mjs
 *
 * Exits non-zero if any check fails, so it gates the cutover rather than being
 * a checklist someone eyeballs at 1am.
 */
import { PrismaClient as Src } from "../node_modules/.prisma/client-sqlite/index.js";
import { PrismaClient as Dst } from "@prisma/client";

const src = new Src({ datasources: { db: { url: process.env.SQLITE_URL } } });
const dst = new Dst({ datasources: { db: { url: process.env.DATABASE_URL } } });

const MODELS = [
  "user", "household", "vehicle", "householdMembership", "vehicleShare", "invite",
  "baseline", "odometerReading", "fuelEntry", "serviceEntry", "tireSet",
  "tirePressureLog", "treadDepthLog", "reminder", "issue", "photo",
  "passwordResetToken", "emailVerificationToken", "refreshToken", "device",
  "notificationPreference", "notificationLog", "ocrUsage", "webhookEvent",
];

let failures = 0;
const fail = (msg) => { console.error(`  ✗ ${msg}`); failures++; };
const ok = (msg) => console.log(`  ✓ ${msg}`);

async function main() {
  // --- Level 1: row counts must match exactly, every table ---
  console.log("Level 1 — row counts");
  for (const model of MODELS) {
    const [a, b] = await Promise.all([src[model].count(), dst[model].count()]);
    if (a !== b) fail(`${model}: SQLite ${a} vs Postgres ${b}`);
    else ok(`${model}: ${a}`);
  }

  // --- Level 2: dates carried over verbatim (not regenerated as "now") ---
  // Sample the newest vehicle's createdAt on both sides; a createMany bug would
  // show as a Postgres createdAt near now() instead of the original.
  console.log("Level 2 — timestamp fidelity");
  const srcV = await src.vehicle.findFirst({ orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true } });
  if (srcV) {
    const dstV = await dst.vehicle.findUnique({ where: { id: srcV.id }, select: { createdAt: true } });
    if (!dstV) fail(`vehicle ${srcV.id} missing in Postgres`);
    else if (dstV.createdAt.getTime() !== srcV.createdAt.getTime())
      fail(`vehicle ${srcV.id} createdAt drifted: ${srcV.createdAt.toISOString()} → ${dstV.createdAt.toISOString()}`);
    else ok(`vehicle createdAt preserved (${srcV.createdAt.toISOString()})`);
  } else ok("no vehicles to check");

  // --- Level 3: loose string links intact (no FK, so ids MUST be preserved) ---
  // OdometerReading.sourceId points at fuel/service rows by plain string.
  console.log("Level 3 — loose reference integrity");
  const linked = await dst.odometerReading.findFirst({ where: { sourceId: { not: null } }, select: { sourceId: true } });
  if (linked?.sourceId) {
    const target = await dst.fuelEntry.findUnique({ where: { id: linked.sourceId }, select: { id: true } })
      ?? await dst.serviceEntry.findUnique({ where: { id: linked.sourceId }, select: { id: true } }).catch(() => null);
    if (!target) fail(`odometerReading.sourceId ${linked.sourceId} has no matching row — id regeneration would cause this`);
    else ok("odometerReading.sourceId resolves to a real row");
  } else ok("no sourceId links to check");

  // --- Level 4: spot-check a full owned graph round-trips ---
  console.log("Level 4 — ownership graph");
  const u = await dst.user.findFirst({ select: { id: true, email: true } });
  if (u) {
    const [srcCount, dstCount] = await Promise.all([
      src.vehicle.count({ where: { userId: u.id } }),
      dst.vehicle.count({ where: { userId: u.id } }),
    ]);
    if (srcCount !== dstCount) fail(`user ${u.email} vehicle count ${srcCount} vs ${dstCount}`);
    else ok(`user ${u.email}: ${dstCount} vehicles on both sides`);
  } else ok("no users to check");

  console.log(failures === 0 ? "\n✅ ALL CHECKS PASSED — safe to proceed." : `\n❌ ${failures} check(s) FAILED — DO NOT cut over.`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((e) => { console.error("VERIFY ERRORED:", e); process.exitCode = 1; })
  .finally(async () => { await src.$disconnect(); await dst.$disconnect(); });
