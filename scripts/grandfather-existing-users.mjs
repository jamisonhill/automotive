/**
 * Grandfather every existing user to permanent (founder) Pro.
 *
 * Run ONCE, at the launch cutover, before the paywall goes live. Everyone who
 * used Garage while it was the private self-hosted app keeps Pro forever — you
 * and your friends. New public signups after this runs start on free.
 *
 * Idempotent: re-running only (re-)stamps founders; it never downgrades anyone
 * and never touches data. Safe to run again if you're unsure whether it took.
 *
 * Usage:
 *   DATABASE_URL="file:/path/to/prod.db" node scripts/grandfather-existing-users.mjs
 *   # or against a cutoff date so only pre-launch accounts qualify:
 *   GRANDFATHER_BEFORE="2026-08-01" node scripts/grandfather-existing-users.mjs
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  // Optional cutoff: only accounts created before this date are grandfathered.
  // Defaults to "now", i.e. every account that exists at run time.
  const beforeRaw = process.env.GRANDFATHER_BEFORE;
  const before = beforeRaw ? new Date(beforeRaw) : new Date();
  if (Number.isNaN(before.getTime())) {
    throw new Error(`GRANDFATHER_BEFORE is not a valid date: ${beforeRaw}`);
  }

  const eligible = await prisma.user.findMany({
    where: { createdAt: { lt: before }, isFounder: false },
    select: { id: true, email: true },
  });

  console.log(
    `Found ${eligible.length} account(s) created before ${before.toISOString()} to grandfather.`,
  );

  for (const user of eligible) {
    await prisma.user.update({
      where: { id: user.id },
      data: {
        isFounder: true,
        plan: "pro",
        planSource: "grandfathered",
        planExpiresAt: null, // never expires
      },
    });
    console.log(`  ✓ ${user.email} → founder Pro`);
  }

  const founders = await prisma.user.count({ where: { isFounder: true } });
  console.log(`\nDone. ${founders} founder account(s) total.`);
}

main()
  .catch((e) => {
    console.error("Grandfather failed:", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
