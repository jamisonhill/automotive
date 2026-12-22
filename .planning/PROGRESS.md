# Automotive — Progress

Car maintenance + metrics web app. Multi-tenant, iPhone-first PWA, live at
`https://garage.obedworks.com`. Push to `main` only builds the
GHCR image; deploying to `owl-host-1` is manual (see README, Deploy).
Full history of completed phases is in git (`git log -- .planning/PROGRESS.md`).

## Phase 1: Foundation [COMPLETE]
## Phase 2: Vehicles + Baseline [COMPLETE]
## Phase 3: Odometer + Fuel [COMPLETE]
## Phase 4: Maintenance + Repairs [COMPLETE]
## Phase 5: Tires [COMPLETE]
## Phase 6: Reminders [COMPLETE]
## Phase 7: Analytics [COMPLETE]
## Phase 8: Polish (PWA, CSV export, receipt gallery) [COMPLETE]
## Phase 9: Multi-tenant auth [COMPLETE]
## Deploy D1 + D2: NAS + public hostname + OCR [COMPLETE]

## Maintenance (on `main`)
- [x] Fix: MPG not computed after a "missed prior" fill (`983c666`, report fb-c673aaa6)
- [x] Re-saved the affected fill-up in prod; its MPG recomputed (Jamison, 2026-12-20)
- [x] In-app feedback form on /account (ObedFeedback widget, `458934f`), plus a floating button on every page
- [x] Docs: live URL moved from garage.duski.org → garage.obedworks.com (`9aeba34`)
- [x] Nightly backup of the DB and photos (`owl-backup.sh` on `owl-host-1`; replaces the NAS Hyper Backup task)
- [x] Deployed `22da472` to `owl-host-1` (2026-12-11); deploy docs corrected

## Mobile server work (branch `feat/auth-reset-verify`, on GitHub) ← PAUSED HERE
Server side for the garage-mobile app. Built, not yet merged to `main`:
- [x] Self-serve password reset + email verification; /reset, /verify-email, /invite pages
- [x] Households / sharing, entitlements + RevenueCat webhook
- [x] Mobile token auth (v1 API, Bearer), fuel + OCR endpoints, photos, timeline, insights
- [x] Expo push transport + reminder sweep fan-out
- [x] Postgres migration package + Render blueprint + R2 storage seam
- [x] Decided (2026-12-20): stay on owl-host-1 with SQLite; Render/Postgres parked
- [x] Branch pushed to GitHub with latest `main` merged in
- [x] Cutover runbook `docs/OWL-CUTOVER-RUNBOOK.md`, rehearsed on a prod snapshot
- [x] Sweep timer + receipts backup added in `serverMigration`
- [x] Web fixes (2026-12-20): password reset can be started, form errors show inline
      and keep what was typed, delete asks first, header clears the status bar
- [x] Mobile API for step 3 (2026-12-20): service, fuel edit/delete, reminders
      (incl. mark done), odometer, vehicle edit/archive, service-type catalog; timeline
      items carry vehicle and entry ids. `node scripts/check-mobile-api.mjs` (172 checks)
- [x] Legal text final (2026-12-20): Obed Works LLC, Domelight, real hosting and
      providers; /terms and /privacy publish on the next deploy
- [x] Account deletion on the web (removes stored files too), full data export
      (ZIP), scan consent on the web, notification settings, Resend transport,
      Domelight rename. `node scripts/check-account.mjs` (120 checks)
- [ ] Check on a real iPhone (installed to the Home Screen): header inset, the
      export download, the scan consent step
- [ ] Web pump scan has no monthly quota or rate limit (the mobile route has both)
- [ ] `deletePhoto` removes the row but leaves the file; `deleteReceiptFile` bypasses the storage layer
- [x] **Deployed 2026-12-20** to owl-host-1 (image `sha256:dfafe373…`): database
      baselined + 9 migrations, 2 founders, live at domelight.obedworks.com and
      garage.obedworks.com. Pre-cutover backup in /root/predeploy on the server
- [x] Resend configured on the server (2026-12-20): a password reset and a reminder
      email were delivered; `owl-automotive-sweep.timer` enabled
- [x] App Store purchases: receipt verification, StorePurchase table, `/api/v1/purchases/sync`
      (`scripts/check-purchases.mjs`, 41 checks). Merged 2026-12-21, deployed 2026-12-22 (image 7d9a3e8e)
- [ ] App Store Server Notifications webhook (renewals / refunds without the app open)
- [ ] Remove the unused RevenueCat webhook, `src/lib/revenuecat.ts` and `User.revenueCatId`

