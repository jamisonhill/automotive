# owl-host-1 Cutover Runbook (SQLite)

Ships `feat/auth-reset-verify` (password reset, households, entitlements, mobile API,
photos, reminder sweep) to production on `owl-host-1`. Production stays on SQLite.
The Render + Postgres path is parked (decided 2026-12-20). See
`CLOUD-MIGRATION-RUNBOOK.md` and `POSTGRES-MIGRATION-RUNBOOK.md` if that changes.

Takes about 10 minutes. The app is down only for the container restart in step 6.

## Why the baseline step exists

Prod's `prod.db` was created with `prisma db push`, so it has **no `_prisma_migrations`
table**. Its schema matches migrations 1–4 exactly (checked 2026-12-20 with
`prisma migrate diff` on a prod snapshot: empty diff). So we mark those 4 as already
applied, then let `migrate deploy` apply the 9 new ones.

This was rehearsed on a prod snapshot on 2026-12-20. All 9 migrations applied, row
counts for all 11 original tables were unchanged, integrity and foreign-key checks
passed, and 2 users were grandfathered.

## Before you start

- The branch is merged to `main`, and the GitHub Actions image build has finished (`gh run watch`).
- In the `serverMigration` repo, the updated `owl-host-1/apps/automotive/docker-compose.yml`
  (adds `CRON_SECRET`, `APP_PUBLIC_URL`) and the `owl-automotive-sweep.*` units are committed.
- Note the current digest for rollback:
  `sha256:22373a2b0824abf05ccfabfa9c5f7f7b2fa9fa12fee164cb86dcea084ab22a28`.

All commands run on the server: `ssh owl-host-1`, then `cd /srv/owl/apps/automotive`.

## 0. One-time setup for Domelight (before the first deploy of this branch)

The app is now called Domelight and expects to live at `domelight.obedworks.com`.

1. **Add the hostname.** In Cloudflare Zero Trust → Networks → Tunnels → the owl
   tunnel → Public Hostnames, add `domelight.obedworks.com` → `http://automotive:3000`
   (the same service `garage.obedworks.com` points at). Keep `garage.obedworks.com`
   too, so existing home-screen installs and bookmarks keep working. Check with
   `curl -s https://domelight.obedworks.com/api/health`.
2. **Email.** Create a Resend account, verify `obedworks.com` as a sending domain
   (Resend lists the DNS records to add), create an API key, then add to
   `/srv/owl/apps/automotive/.env`:
   ```
   EMAIL_PROVIDER=resend
   RESEND_API_KEY=re_…
   ```
   Without these the app only logs emails: nobody receives a password reset.
3. `APP_PUBLIC_URL` defaults to `https://domelight.obedworks.com` in the compose file;
   it's the address put in reset, verification and invite links, so do step 1 first.

After deploying, send yourself a password reset from `/forgot-password` and confirm the
email arrives and its link opens.

## 1. Pull the new image and get its digest

```bash
docker pull -q ghcr.io/jamisonhill/automotive:latest
docker image inspect ghcr.io/jamisonhill/automotive:latest --format "{{index .RepoDigests 0}}"
```

## 2. Update the compose file and secrets

```bash
cp docker-compose.yml docker-compose.yml.bak
# Copy in the serverMigration repo's version, then put the NEW digest on the image: line.
# Add the sweep secret to .env (it is mode 600 and holds the other secrets):
echo "CRON_SECRET=$(openssl rand -hex 32)" >> .env
# Install the sweep from the serverMigration repo's owl-host-1/backups/:
#   owl-automotive-sweep.sh               → /srv/owl/bin/ (chmod +x)
#   owl-automotive-sweep.service + .timer → /etc/systemd/system/
# Also copy the updated owl-backup.sh → /srv/owl/bin/ (it now backs up data/receipts).
systemctl daemon-reload
```

Don't start the container yet.

## 3. Back up the database

```bash
mkdir -p /root/predeploy
sqlite3 data/prod.db ".backup /root/predeploy/automotive-$(date +%F).sqlite"
sqlite3 /root/predeploy/automotive-$(date +%F).sqlite "PRAGMA integrity_check;"   # must print ok
```

## 4. Baseline and migrate

These run in one-off containers from the **new** image against the same `/data` volume.
The old container is still serving, but SQLite handles the short writes.

```bash
P="docker compose run --rm --no-deps automotive node node_modules/prisma/build/index.js"
for m in 20260503003632_init 20260512012220_add_user_model \
         20260512014138_add_vehicle_user_nullable 20260512023812_vehicle_user_required; do
  $P migrate resolve --applied "$m"
done
$P migrate deploy      # expect: 9 migrations applied
$P migrate status      # expect: Database schema is up to date!
```

If `migrate deploy` fails, stop here. Go to **Rollback**.

## 5. Grandfather existing users (one time only)

```bash
docker compose run --rm --no-deps automotive node scripts/grandfather-existing-users.mjs
```

Expect: `2 founder account(s) total`. It's safe to re-run.

## 6. Start the new version

```bash
docker compose up -d
docker compose logs --tail 30 automotive
```

## 7. Smoke test

- `https://domelight.obedworks.com/api/health` returns `{"status":"ok"}` (and the old `garage.obedworks.com` still does)
- `/terms` and `/privacy` load while signed out
- Sign in, open a vehicle, view fill-ups, and open a receipt photo.
- Run one manual sweep:
  ```bash
  systemctl start owl-automotive-sweep.service && journalctl -u owl-automotive-sweep -n 5
  ```

## 8. Turn on the sweep timer and record the deploy

```bash
systemctl enable --now owl-automotive-sweep.timer
systemctl list-timers owl-automotive-sweep.timer
```

In the `serverMigration` repo, put the new digest in the compose file and commit it.

## Rollback

```bash
docker compose down
cp /root/predeploy/automotive-<date>.sqlite data/prod.db
chown 1001:1001 data/prod.db && rm -f data/prod.db-wal data/prod.db-shm
cp docker-compose.yml.bak docker-compose.yml    # old digest
docker compose up -d
systemctl disable --now owl-automotive-sweep.timer
```
