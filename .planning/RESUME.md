# Resume — Automotive (garage-app)

**Paused:** 2026-12-20 · **Reason:** Domelight release deployed; email needs a Resend key
**Phase/Task:** Post-deploy follow-ups
**Tree:** clean · **Branch:** `main`

## State
- Production (owl-host-1) runs the Domelight release from `main`, deployed 2026-12-20:
  mobile API, accounts, legal pages, export, deletion, notification settings.
  Live at domelight.obedworks.com (and still garage.obedworks.com).
- Email is log-only until Resend is configured; the reminder sweep timer is installed
  but not enabled for the same reason.
- `feat/auth-reset-verify` is merged; work continues on `main` (branch per change).

## Next action
1. Jamison: create the Resend account, verify obedworks.com, add the key to the
   server's `.env` (`docs/OWL-CUTOVER-RUNBOOK.md` §0), then enable the sweep timer.
2. Re-save the fill-up after the "missed prior" one so its MPG recomputes.
3. Open items in `.planning/PROGRESS.md`.

## Gotchas
- A push to `main` does not deploy. Follow the Deploy section of the README.
- Migrations run with the image's own `prisma` command (`docker compose run --rm --no-deps automotive prisma migrate deploy`).
- After switching branches run `npx prisma generate`, or typecheck fails on the stale client.
- Running `next dev` rewrites the tracked `next-env.d.ts`; don't commit that change.
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- No test runner in the repo; verification is a scratch script + local dev server.
