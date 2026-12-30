# Resume — Automotive (garage-app)

**Paused:** 2026-12-22 · **Reason:** service details and App Store notifications deployed 2026-12-22
**Phase/Task:** Pre-launch review fixes
**Tree:** clean · **Branch:** `main`

## State
- Live at domelight.obedworks.com and garage.obedworks.com (owl-host-1).
- `main` adds the review fixes (garage-mobile `docs/reviews/2026-12-22-pre-launch-review.md`):
  security hardening, household vehicles shared, one fuel and reminder math, odometer
  checks, /support page. Deployed 2026-12-22.
- Live since 2026-12-30 (f6d1cdf, image 8cad27cc): work vehicles (trips, DEF, fuel by state, the
  cap by plan, Fleet product IDs). No app build uses it yet.
- Live since 2026-12-30 (f08cd37, image c740c6d9): vehicle documents, email and password change
  from the app, timeline paging, cars in several groups.
- Household sharing you control is live (c770c6a, image 0860065f, 2026-12-29). Known gap: a shared
  car's fuel, service, tires and issues web pages look up the owner only, so others get a 404.
- Earlier, image 4fb769bf = `main` c2c59c4 (2026-12-28): web scan limits, service detail API,
  `POST /api/webhooks/app-store`, quieter sweep log, 1.0 legal wording.
- Checks on `main`: check-mobile-api 439, check-account 151, check-purchases 120,
  check-reminders 49, check-household 63, check-additions 77, check-work 66, `npm test` 103, `npm run test:reminders` 49.

## Next action
1. Not done from the review: CI does not run the checks.
2. After the App Store Connect record exists: paste the notifications URL (README).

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
