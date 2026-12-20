# Postgres Migration Runbook (Phase 6)

> **PARKED 2026-12-20:** prod stays on owl-host-1 with SQLite. The live path is
> `docs/OWL-CUTOVER-RUNBOOK.md`. This is kept for a possible later move.

The highest-risk step in the whole project: moving the live garage.duski.org
database from SQLite-on-the-NAS to Postgres, carrying years of real vehicle
history for real people. **Read this whole file before touching anything.**

> This procedure is built and validated as far as an environment without
> Postgres allows (the schema compiles, the baseline SQL generates, the scripts
> typecheck, the concurrency fixes build). It has **not** been run against a
> real Postgres or against production — that is the maintenance-window work
> below, and it is Jamison's to execute. Rehearse the whole thing against a
> throwaway Postgres twice before doing it for real.

## The two facts that shape everything

1. **Prod has no migration history.** It was bootstrapped with `prisma db push`
   (`docs/nas-deploy.md:91`), which never writes `_prisma_migrations`. So there
   is no migration *state* to preserve — only a *schema* to reproduce.
2. **Prod predates Phases 2–5.** The live SQLite has only the original ~11
   tables. All the new tables (households, tokens, photos, entitlements, …) and
   the new `User` columns exist only in the feature branch. The migration must
   bring the snapshot up to the current schema *first*, then copy.

## Why not the obvious tools

- **pgloader** reads SQLite's declared `DATETIME` type, but Prisma stores
  `DateTime` as `NUMERIC` epoch-ms — pgloader corrupts every date. Every
  `filledAt` / `performedAt` / `recordedAt` feeds the reminder + warranty
  engine. Do not use it.
- **`sqlite3 .dump` + sed** hand-edits SQL carrying someone's maintenance
  history; booleans become 0/1, dates become integers. No.
- **The dual-Prisma-client script** (`scripts/migrate-sqlite-to-postgres.mjs`)
  is the safe path: the same library that wrote the data reads it, so every
  representation question disappears.

## Artifacts in this repo

| File | Purpose |
|------|---------|
| `prisma/schema.postgres.prisma` | The target schema (provider `postgresql` + the `Entitlement`/`SubscriptionEvent` billing tables that needed jsonb). |
| `prisma/schema.sqlite.prisma` | Same models, separate client output — generates the read-only source client. |
| `prisma/postgres-migration/0_init/migration.sql` | The Postgres baseline DDL (26 tables + the one-household-per-user partial index). |
| `scripts/migrate-sqlite-to-postgres.mjs` | Dual-client data copy. Resumable, idempotent, read-only source. |
| `scripts/verify-migration.mjs` | 4-level verification. Gates the cutover (exits non-zero on any mismatch). |
| `scripts/grandfather-existing-users.mjs` | One-time: existing accounts → founder Pro. |

---

## Preflight (do NOT skip)

```bash
# On the NAS: take a CONSISTENT online snapshot (not cp — cp can catch a torn WAL).
ssh nas-home
sudo /usr/local/bin/docker exec automotive sh -c \
  'sqlite3 /app/prisma/prod.db ".backup /app/prisma/snapshot.db"'
# Copy snapshot.db to the machine running the migration.
```

**A. Confirm no migration history (validates fact #1):**
```bash
sqlite3 ./snapshot.db "SELECT name FROM sqlite_master WHERE type='table' AND name='_prisma_migrations';"
# Expect: no output. If _prisma_migrations exists, revisit this plan.
```

**B. Bring the snapshot up to the current schema.** Prod predates Phases 2–5,
so `db push` the current SQLite schema onto the snapshot — this adds the new
empty tables and the new `User` columns (with their defaults: sessionEpoch 0,
plan 'free', …). After this the snapshot matches `schema.prisma`.
```bash
DATABASE_URL="file:./snapshot.db" npx prisma db push --schema prisma/schema.prisma
```

**C. Drift check — the single most important gate.** Confirm the (now
upgraded) snapshot has zero drift from the schema the code expects:
```bash
npx prisma migrate diff \
  --from-url "file:./snapshot.db" \
  --to-schema-datamodel prisma/schema.prisma --script
# EXPECTED: "-- This is an empty migration."
# ANYTHING ELSE = drift. STOP and reconcile before continuing.
```

---

## Stand up Postgres + apply the baseline

Provision the Postgres instance (Phase 7 picks Render; for the rehearsal any
Postgres works). Then:

```bash
# Server timezone must be UTC (Prisma writes UTC; matters the day someone runs
# now() in psql). Run once on the fresh DB:
psql "$DATABASE_URL" -c "ALTER DATABASE garage SET timezone TO 'UTC';"

# Apply the baseline DDL.
psql "$DATABASE_URL" -f prisma/postgres-migration/0_init/migration.sql

# Confirm zero drift between the fresh Postgres DB and the Postgres schema.
DATABASE_URL="$DATABASE_URL" npx prisma migrate diff \
  --from-url "$DATABASE_URL" \
  --to-schema-datamodel prisma/schema.postgres.prisma --script
# EXPECTED: "-- This is an empty migration."
```

Connection string must set the pool explicitly — **Render Postgres has no
PgBouncer at any tier**, so the app's pool is the only pool:
```
DATABASE_URL="postgresql://…?sslmode=require&connection_limit=10&pool_timeout=20&connect_timeout=10"
```

---

## Copy the data

```bash
# Generate BOTH clients (source SQLite → separate output; target Postgres → default).
npx prisma generate --schema prisma/schema.sqlite.prisma    # → .prisma/client-sqlite
npx prisma generate --schema prisma/schema.postgres.prisma  # → default client

# Copy. Read-only source, resumable (re-run after any interruption is a no-op).
SQLITE_URL="file:$(pwd)/snapshot.db?mode=ro" \
DATABASE_URL="postgresql://…/garage?sslmode=require&connection_limit=10" \
node scripts/migrate-sqlite-to-postgres.mjs

# Verify — this GATES the cutover. Do not proceed on any failure.
SQLITE_URL="file:$(pwd)/snapshot.db?mode=ro" \
DATABASE_URL="postgresql://…/garage" \
node scripts/verify-migration.mjs
# EXPECTED: "✅ ALL CHECKS PASSED"
```

The verify script checks: (1) row counts match every table, (2) timestamps
carried over verbatim (not regenerated as now()), (3) loose string links
(`odometerReading.sourceId` etc.) still resolve — proving ids were preserved,
(4) an ownership graph round-trips.

---

## Grandfather existing users

Before the paywall goes live, everyone who used the private app keeps Pro:
```bash
DATABASE_URL="postgresql://…/garage" node scripts/grandfather-existing-users.mjs
```

---

## Apply the Postgres-only concurrency fixes (code)

Two of the four read-modify-write races from research C.2 are Postgres-specific
and would break or no-op on SQLite, so they are **not** in the shipped code —
apply them as part of this cutover, on the branch, right before deploy:

- **(c) `recomputeFuelMpgFrom`** — a read-modify-write over a range; two
  concurrent fuel entries on one vehicle interleave and produce wrong MPG. This
  is the one that generates a bug report. Wrap in a per-vehicle advisory lock:
  ```ts
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'fuel:' + vehicleId}))`;
    // ...existing recompute...
  }); // lock auto-releases at commit
  ```
- **(d) count-before-insert** — the free-tier vehicle cap (`canAddVehicle`),
  household member cap, and invite `maxUses` check. Two simultaneous requests
  both read "1 of 2 used" and both insert. Wrap the count+insert in a
  `prisma.$transaction(fn, { isolationLevel: "Serializable" })` and retry once
  on `P2034`.

Already shipped and safe on both DBs: **(a)** `createServiceEntry` is now one
transaction, and **(b)** `advanceMatchingReminders` accepts that transaction
client.

---

## Upgrade the webhook to store raw payloads

Now that `SubscriptionEvent` (jsonb) exists, upgrade
`src/app/api/webhooks/revenuecat/route.ts` to insert the full event into
`SubscriptionEvent` (payload + providerEventId for idempotency) instead of the
SQLite-only `WebhookEvent` table, then backfill any `WebhookEvent` rows and drop
that table. The current webhook keeps working unchanged until you do this — it's
an enhancement, not a blocker.

---

## Automate migrations on deploy

Right now schema changes are applied by hand over SSH — fine for one person,
not for a product. Add `prisma migrate deploy` as a **release/pre-deploy**
command (Render's `preDeployCommand`), NOT baked into `CMD` — so a failed
migration blocks the deploy instead of crash-looping every replica.

---

## The cutover (maintenance window, ~30 min)

1. Post a maintenance notice; you and your friends are the only users.
2. Put the app in read-only or take it down briefly.
3. Take a FINAL snapshot (steps in Preflight) — the delta since the rehearsal
   snapshot is tiny, but capture it so nothing logged in between is lost.
4. Re-run: db push snapshot → drift check → copy → **verify (must pass)** →
   grandfather, against the final snapshot.
5. Point the app's `DATABASE_URL` at Postgres (Portainer stack env / Render).
6. Deploy the branch (which now carries the Postgres schema + concurrency fixes).
7. Smoke test: sign in, list vehicles, log a fill-up, confirm history is intact.
8. Lift maintenance.

Keep `prisma/migrations-sqlite-archive/` (the old SQLite migrations) in git
forever — the only record of how the SQLite DB was shaped, wanted if a rollback
drags on.

---

## Rollback

The migration only READS SQLite, so the SQLite database is never mutated — the
rollback is simply "keep using it."

- **Before the DATABASE_URL flip:** nothing to undo. The Postgres DB is a
  disposable copy; drop it and retry.
- **After the flip, if the smoke test fails:** point `DATABASE_URL` back at the
  SQLite file and redeploy the prior image. You lose only whatever was written
  to Postgres during the smoke test (a handful of test rows). Because the
  cutover window is short and single-user, that delta is trivial.
- **The irreversible line** is when real users write meaningful data to Postgres
  after the window closes. Before then, rollback is free. After then, rolling
  back means migrating Postgres→SQLite (the reverse script) — avoid needing it
  by verifying thoroughly during the window.

---

## What only Jamison can do

- Provision Postgres and approve its cost (Phase 7 / Render).
- Run this against production during a maintenance window.
- The DATABASE_URL flip and the final deploy.

Everything above is prepared; none of it has been run against prod.
