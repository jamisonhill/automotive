# Resume — Automotive (garage-app)

**Paused:** 2026-12-20 · **Reason:** owl-host-1/SQLite chosen; cutover prepared and rehearsed
**Phase/Task:** Ship `feat/auth-reset-verify` to production on owl-host-1
**Tree:** clean · **Branch:** `feat/auth-reset-verify` (pushed)

## State
- Decided: prod stays on owl-host-1 with SQLite. Render/Postgres docs are marked PARKED.
- `docs/OWL-CUTOVER-RUNBOOK.md` baselines migrations 1–4 (prod was built with
  `db push`), applies the 9 new ones, then grandfathers users. Rehearsed on a prod
  snapshot: empty schema diff, row counts unchanged, API + sweep working.
- Web fixes merged 2026-12-20 (reset flow, inline form errors, delete confirmation,
  header inset, draft /terms and /privacy hidden in production).
- `serverMigration` has the sweep timer, `CRON_SECRET`/`APP_PUBLIC_URL` in compose, and
  receipts added to the nightly backup. Not installed on the host yet.

## Next action
1. In prod, re-save the fill-up after the "missed prior" one (MPG recompute).
2. Pick an email provider; password reset/verify emails are console-only (`src/lib/email.ts`).
3. Merge to `main`, then run `docs/OWL-CUTOVER-RUNBOOK.md`.

## Gotchas
- A push to `main` does not deploy. Follow the Deploy section of the README.
- After switching branches run `npx prisma generate`, or typecheck fails on the stale client.
- Running `next dev` rewrites the tracked `next-env.d.ts`; don't commit that change.
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- No test runner in the repo; verification is a scratch script + local dev server.
