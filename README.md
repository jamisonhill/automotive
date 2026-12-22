# Automotive

Personal car maintenance and metrics tracker. Built for iPhone Safari, dark mode only, multi-vehicle. Runs on `owl-host-1` behind a Cloudflare Tunnel, with in-app email and password sign-in.

## What it tracks

- **Vehicles** — year/make/model/trim, VIN, engine, drivetrain, purchase info, photos
- **Used-car baseline** — tread depth per corner, brake pad thickness, battery age/CCA, fluid conditions, belts/hoses, known issues at time of acquisition
- **Fuel** — fill-ups with running MPG, cost-per-mile, OCR from pump-screen photos via Claude vision
- **Maintenance** — oil, fluids, filters, brakes, plugs, battery, etc., with reminder intervals
- **Major repairs** — alternators, starters, water pumps, etc., with part numbers, brands, warranty tracking, and per-component history
- **Tires** — tire sets, rotations, pressure logs (per corner), tread-depth tracking with replacement projection
- **Issues / DTCs** — symptoms and diagnostic codes, optionally linked to the repair that resolved them
- **Analytics** — MPG trends, cost-per-mile, total cost of ownership, upcoming services

## Stack

- **Next.js 16** (App Router, TypeScript, server actions)
- **Prisma** + **SQLite** (DB lives in the container's `/data` volume)
- **Tailwind v4** with a hand-tuned dark-only theme + iOS-feeling component primitives
- **Session-cookie auth** with in-app signup and login
- **Claude Haiku** vision for pump-screen OCR
- **Docker** image published to **ghcr.io** by GitHub Actions
- **Manual deploys** to `owl-host-1` — a push to `main` only builds the image (see [Deploy](#deploy))

## Local dev

```bash
# 1. Install deps and generate Prisma client
npm install

# 2. Copy env file and edit
cp .env.example .env.local
# At minimum, set:
#   DISABLE_AUTH=true    (so you can hit the app without Cloudflare in front)
#   DATABASE_URL="file:./dev.db"

# 3. Push schema to a fresh SQLite DB
npx prisma db push

# 4. Run dev server
npm run dev
```

Open <http://localhost:3000>.

### Useful scripts

| Command | What it does |
|---|---|
| `npm run dev` | Dev server with HMR |
| `npm run build` | Production build (also generates Prisma client) |
| `npm run start` | Run the production build locally |
| `npm run typecheck` | Strict TypeScript check, no emit |
| `npm run db:push` | Push schema changes to DB without a migration |
| `npm run db:migrate` | Create a named migration |
| `npm run db:studio` | Browse the DB in Prisma Studio |
| `node scripts/check-mobile-api.mjs` | End-to-end check of the mobile API against a running dev server |
| `node scripts/check-purchases.mjs` | Checks for App Store purchases and server notifications. Alone it tests the signature verifier; with `BASE_URL=` set to a dev server started with `APP_STORE_ALLOW_XCODE=1` it also exercises `/api/v1/purchases/sync` and `/api/webhooks/app-store` |
| `node scripts/check-account.mjs` | End-to-end check of export, account deletion, notification preferences, consent and email — see the top of the file for the env vars it needs |

## Deploy

Production runs on **`owl-host-1`**, not the NAS (moved 2026-09-24). Pushing to `main`
does **not** deploy. It only builds the image; the server stays on a pinned digest until
you change it.

1. `git push origin main`, then wait for the GitHub Actions build: `gh run watch`
2. Pull the new image and print its digest:
   ```bash
   ssh owl-host-1 'docker pull -q ghcr.io/jamisonhill/automotive:latest && docker image inspect ghcr.io/jamisonhill/automotive:latest --format "{{index .RepoDigests 0}}"'
   ```
3. Back up the database:
   ```bash
   ssh owl-host-1 'mkdir -p /root/predeploy && sqlite3 /srv/owl/apps/automotive/data/prod.db ".backup /root/predeploy/automotive-$(date +%F).sqlite"'
   ```
   If the release adds Prisma migrations, apply them now from the new image (before
   step 4's `up -d`). The first time, follow `docs/OWL-CUTOVER-RUNBOOK.md`, which
   baselines the migration history. After that:
   ```bash
   ssh owl-host-1 'cd /srv/owl/apps/automotive && docker compose run --rm --no-deps automotive prisma migrate deploy'
   ```
   (`run` uses the `image:` in the compose file, so set the new digest first.)
4. Put the digest on the `image:` line of `/srv/owl/apps/automotive/docker-compose.yml`
   on the server (keep a `.bak` copy to roll back), then start it:
   ```bash
   ssh owl-host-1 'cd /srv/owl/apps/automotive && docker compose up -d'
   ```
5. Make the same `image:` change in the `serverMigration` repo's copy,
   `owl-host-1/apps/automotive/docker-compose.yml`, and commit it.

### Email (Resend)

The app sends password-reset, email-verification and service-reminder emails. Until the
variables below are set it only **prints** each message to the server log (so local dev
and an unconfigured server still work, and reset links can be copied from the log).

To send real email through [Resend](https://resend.com), set these in the server's
`.env` (`/srv/owl/apps/automotive/.env`) **and** make sure the `environment:` block of
the production compose file (in the `serverMigration` repo) passes each one into the
container — a variable that is only in `.env` never reaches the app:

| Variable | Required | What it does |
|---|---|---|
| `EMAIL_PROVIDER` | yes | Set to `resend` to turn real delivery on. Anything else (or unset) keeps the log-only transport. |
| `RESEND_API_KEY` | yes | The Resend API key (`re_…`). Real delivery needs **both** this and `EMAIL_PROVIDER=resend`. Never commit it. |
| `EMAIL_FROM` | no | Sender, as `Name <address>`. Default `Domelight <servant@obedworks.com>`. Replies go to the same address. Its domain must be verified in Resend. |

Also set `APP_PUBLIC_URL` (for example `https://domelight.obedworks.com`): it is the
base of every link in those emails.

In the Resend dashboard, verify the sending domain (SPF + DKIM) and turn **click
tracking off** for it — tracked links are rewritten to Resend's domain, which breaks
"open in the app" links and exposes reset tokens.

If Resend rejects a message, the server log shows `Resend rejected the email: HTTP <status>`.
The API key, recipients and message bodies are never logged.

`RESEND_API_BASE` also exists, but only for tests: it points the app at a fake Resend
API (see `scripts/check-account.mjs`). Leave it unset in production.

### App Store Server Notifications

`POST /api/webhooks/app-store` is where Apple tells the server that something happened
to a purchase: a subscription renewed or expired, a purchase was refunded, a refund was
reversed. Without it the server only finds out when the person next opens the iPhone
app (which sends its receipts to `/api/v1/purchases/sync`), so a web-only subscriber
would drop to Free at each renewal and a refund would keep Pro until the next launch.

**What to paste into App Store Connect** (once the app record exists; on the app's
*App Information* page, section *App Store Server Notifications*). Use the same URL for
both, and choose **Version 2** for both:

| Field | Value |
|---|---|
| Production Server URL | `https://domelight.obedworks.com/api/webhooks/app-store` |
| Sandbox Server URL | `https://domelight.obedworks.com/api/webhooks/app-store` |

**No secret to configure.** The URL is public and has no password or token. Every
notification is a signed message, and the server acts on it only after checking that the
signature chains to Apple's root certificate (Apple Root CA G3, built into the server:
`src/lib/app-store/apple-root.ts`) and that it is for the bundle ID
`com.obedworks.domelight`. The transaction inside each notification is signed separately
and checked again. Anything else gets a bare `400` and changes nothing. There are no
environment variables for this endpoint.

Good to know:

- A notification only does something if the purchase is already attached to an account
  (the app synced it at least once). Otherwise it is answered `200` and ignored, because
  Apple's message doesn't say which Domelight account bought it.
- Sandbox notifications (TestFlight, App Review) reach the production server too. As
  with the app's sync, they only count for accounts flagged `isReviewAccount`.
- Processed notifications are remembered in the `WebhookEvent` table (`provider =
  'app_store'`), so Apple's retries are harmless. No migration was needed.
- Each notification writes one line to the server log, starting `[webhooks/app-store]`.
- What each notification type does is tabled in `src/lib/app-store/notification-types.ts`.
- Requests are limited to 60 per ten minutes per address. Apple calls from `17.0.0.0/8`;
  if notifications never arrive, check that nothing in front of the server (Cloudflare
  rules) is blocking POSTs from that range.

**Sending a test notification.** App Store Connect has no "send test" button; Apple
provides an API call for it. After the URLs above are saved:

1. In App Store Connect, under *Users and Access → Integrations → In-App Purchase*,
   create a key. Note the **Key ID** and **Issuer ID** and download the `.p8` file
   (keep it out of the repo).
2. Use them to make a signed token (a JWT) as Apple describes in
   [Generating JSON Web Tokens for API requests](https://developer.apple.com/documentation/appstoreserverapi/generating-json-web-tokens-for-api-requests).
3. Ask Apple to send the test. The sandbox host sends to the Sandbox URL, the
   production host to the Production URL:
   ```bash
   curl -X POST -H "Authorization: Bearer $TOKEN" https://api.storekit-sandbox.apple.com/inApps/v1/notifications/test
   curl -X POST -H "Authorization: Bearer $TOKEN" https://api.storekit.apple.com/inApps/v1/notifications/test
   ```
   The answer contains a `testNotificationToken`. A `404` means Apple has no URL saved
   for that environment.
4. Within a few seconds the server log should show
   `[webhooks/app-store] TEST <id>: nothing to do for this type`. To see what Apple
   recorded from its side (the HTTP status our server answered), call
   `GET …/inApps/v1/notifications/test/<testNotificationToken>` with the same token.

A `TEST` notification changes nothing; it only proves that Apple can reach the URL and
that the server accepts Apple's signature. A sandbox purchase from a TestFlight build
(signed in as a review account) exercises the rest.

Server details, backups and rollback are in `RUNBOOK.md` in the `serverMigration` repo.
The setup guides in `docs/` describe the retired NAS deployment and the parked Render
plan, and are kept for history. `docs/OWL-CUTOVER-RUNBOOK.md` is current.

## Project layout

```
.
├── prisma/schema.prisma         # Full data model (Vehicle, ServiceEntry, etc.)
├── src/
│   ├── app/                     # Next.js App Router pages
│   │   ├── layout.tsx           # Root layout (dark theme, PWA bits)
│   │   ├── page.tsx             # Garage / vehicle picker
│   │   └── globals.css          # Tailwind + dark-only theme tokens
│   ├── components/ui/           # Button, Card, Input, Label primitives
│   ├── lib/
│   │   ├── db.ts                # Prisma client singleton
│   │   ├── cf-access.ts         # Cloudflare Access JWT verification
│   │   └── utils.ts             # cn() class-merge helper
│   └── proxy.ts                 # Edge proxy — gates all requests on CF Access JWT
├── docker-compose.yml           # Retired NAS stack (production compose is in serverMigration)
├── Dockerfile                   # Multi-stage build → Next standalone runtime
├── docs/
│   ├── cloudflare-setup.md
│   └── nas-deploy.md
└── .github/workflows/deploy.yml # Build & push image to ghcr.io
```

## Build phases

- [x] **Phase 1 — Foundation**: scaffold, schema, dark theme, CF Access, Docker pipeline, deploy guides
- [ ] **Phase 2 — Vehicles + Baseline**: 4-car picker, used-car baseline intake form
- [ ] **Phase 3 — Odometer + Fuel**: fill-up entry, pump-photo OCR, MPG charts
- [ ] **Phase 4 — Maintenance + Repairs**: unified service log, component history, warranty tracking
- [ ] **Phase 5 — Tires**: sets, rotations, pressure log, tread depth
- [ ] **Phase 6 — Reminders**: interval engine, "due soon" dashboard
- [ ] **Phase 7 — Analytics**: cost-per-mile, MPG trends, year-over-year
- [ ] **Phase 8 — Polish**: PWA install, CSV export, photo gallery
