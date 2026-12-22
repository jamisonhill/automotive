# Resume — Automotive (garage-app)

**Paused:** 2026-12-21 · **Reason:** purchases endpoint deployed 2026-12-22; nothing pending on the server
**Phase/Task:** Post-deploy follow-ups
**Tree:** clean · **Branch:** `main`

## State
- Production (owl-host-1) runs the Domelight release from `main`, deployed 2026-12-20:
  mobile API, accounts, legal pages, export, deletion, notification settings.
  Live at domelight.obedworks.com (and still garage.obedworks.com).
- Email goes out through Resend; the reminder sweep runs every 15 minutes.
- `feat/auth-reset-verify` is merged; work continues on `main` (branch per change).

## Next action
1. Deploy `main` to owl-host-1 when Jamison says so: it adds the StorePurchase table
   (one migration) and `/api/v1/purchases/sync`. Steps as in `docs/OWL-CUTOVER-RUNBOOK.md`.
2. Open items in `.planning/PROGRESS.md` (check the web on a real iPhone first).

## Gotchas
- A push to `main` does not deploy. Follow the Deploy section of the README.
- Migrations run with the image's own `prisma` command (`docker compose run --rm --no-deps automotive prisma migrate deploy`).
- After switching branches run `npx prisma generate`, or typecheck fails on the stale client.
- Running `next dev` rewrites the tracked `next-env.d.ts`; don't commit that change.
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- No test runner in the repo; verification is a scratch script + local dev server.
