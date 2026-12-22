# Resume — Automotive (garage-app)

**Paused:** 2026-12-22 · **Reason:** service details and App Store notifications merged to `main`, not deployed
**Phase/Task:** Pre-launch review fixes
**Tree:** clean · **Branch:** `main`

## State
- Production (owl-host-1) runs image e8daf426 = `main` d79ee78 (2026-12-22). Live at domelight.obedworks.com and garage.obedworks.com.
- `main` adds the review fixes (garage-mobile `docs/reviews/2026-12-22-pre-launch-review.md`):
  security hardening, household vehicles shared, one fuel and reminder math, odometer
  checks, /support page. Deployed.
- `main` is ahead of production: service detail API (migration `20261222085309_service_detail`:
  `clientId` and `oilQuarts` on ServiceEntry) and `POST /api/webhooks/app-store`. NOT deployed.
- Checks on `main`: check-mobile-api 430, check-account 144, check-purchases 120,
  check-reminders 49, check-household 15, `npm test` 78, `npm run test:reminders` 49.

## Next action
1. Deploy `main` when Jamison says so (README Deploy; this one has a migration).
2. Not done from the review: quota on the web scan action; CI does not run the checks.
3. After the App Store Connect record exists: paste the notifications URL (README).

## Gotchas
- A push to `main` does not deploy. Follow the Deploy section of the README.
- Migrations run with the image's own `prisma` command (`docker compose run --rm --no-deps automotive prisma migrate deploy`).
- After switching branches run `npx prisma generate`, or typecheck fails on the stale client.
- Running `next dev` rewrites the tracked `next-env.d.ts`; don't commit that change.
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- Tests: `npm test`, `npm run test:reminders`, and the `scripts/check-*.mjs` scripts against
  a fresh dev server (signup is rate-limited: restart between scripts).
- check-account.mjs needs the server started with the fake email service (its header says how).
