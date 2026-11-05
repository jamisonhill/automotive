# Resume — Automotive (garage-app)

**Paused:** 2026-11-04 · **Reason:** MPG bug fixed, feedback form added, docs moved to obedworks.com
**Phase/Task:** Mobile server work on `feat/auth-reset-verify` (unmerged)
**Tree:** clean · **Last commit:** see `git log -1` on `main` (pause commit)

## State
- Live at `https://garage.obedworks.com`; garage.duski.org no longer resolves.
- `main` has the missed-fill MPG fix (`983c666`) and the feedback form (`458934f`), both pushed.
- `feat/auth-reset-verify` has ~21 commits of mobile/cloud server work and is
  local only (no GitHub remote branch). `main` was merged into it after the MPG fix,
  but not after the feedback form or the docs change.
- REPORTS.md: no open reports.

## Next action
1. In prod, open the fill-up after the "missed prior" one and save it unchanged,
   so its stored MPG recomputes.
2. `git checkout feat/auth-reset-verify && git merge origin/main`, then push the branch.
3. Decide the cutover (NAS/SQLite vs Render/Postgres) before merging to `main`.

## Gotchas
- `npm run typecheck` fails on stale `.next/types` after switching branches; `rm -rf .next` first.
- `npx eslint` crashes on an existing config issue (circular JSON in eslintrc compat).
- No test runner in the repo; verification is a scratch script + local dev server.
