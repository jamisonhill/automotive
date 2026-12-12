# Resume — Automotive (garage-app)

**Paused:** 2026-12-11 · **Reason:** feedback button live, production brought up to date
**Phase/Task:** Mobile server work on `feat/auth-reset-verify` (unmerged)
**Tree:** clean · **Last commit:** see `git log -1` on `main` (pause commit)

## State
- Production runs on `owl-host-1` at `22da472`: MPG fix, floating Feedback button,
  and the Send Feedback link on /account.
- Feedback form opens, but no real report has been sent through it yet.
- `feat/auth-reset-verify` holds the mobile/cloud server work and is local only (no
  GitHub branch). It does not have the latest `main`.
- REPORTS.md: no open reports.

## Next action
1. In prod, open the fill-up after the "missed prior" one and save it unchanged,
   so its stored MPG recomputes.
2. `git checkout feat/auth-reset-verify && git merge origin/main`, then push the branch.
3. Decide the cutover (owl-host-1/SQLite vs Render/Postgres) before merging to `main`.

## Gotchas
- A push to `main` does not deploy. Follow the Deploy section of the README.
- Running `next dev` rewrites the tracked `next-env.d.ts`; don't commit that change.
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- No test runner in the repo; verification is a scratch script + local dev server.
