# Continue Consolidation — Prompt (2026-12-03)

Repo: `djshellshoxxx/p2p-offramp`. Main head at writing: `6b4166d` (PR #245 merged 2026-12-02).
State at writing: 99 open PRs, ~177 remote branches with commits not on `main`.

---

## PROMPT

You continue branch/PR consolidation for `djshellshoxxx/p2p-offramp`. Goal: every unique, working line of code in open PRs and unmerged branches lands in one qualified integration branch on top of current `main`, with fixes applied and tests green. No unique work lost. No duplicates kept.

### 0. Read first (do not redo past work)
- `agents.md` (rules: never force-push, never push to main, never merge PRs without explicit OK, never overwrite other workers).
- `docs/consolidation/LEDGER.md`, `2026-11-18-branch-consolidation-gameplan.md`, `2026-11-18-phase3-quarry.md`, `CONSOLIDATION-PROMPT.md`, `LANE-A-HANDOFF.md`, `LANE-B-PROGRESS.md`.
- `docs/development/CURRENT-STATE.md`, `FEATURE_COMPLETION_MATRIX.md`, `COMPLETION_STATUS.md`.
- Merged PR #245 description: what got consolidated already.

### 1. Inventory (machine-generated, saved)
- `git fetch origin --prune`. For every remote branch: ahead/behind vs `origin/main`, last commit date, linked PR (number/state/title).
- For each branch compute **unique patch content**: `git cherry origin/main <branch>` (drop `-` lines = already upstream by patch-id), then for remaining commits check if diff already in main by content (`git diff origin/main...<branch> --stat`, and spot check hunks with `git log -S`).
- Cluster branches by family (e.g. `loving-einstein-xgzvdy-*`, `chatgpt/zero-codex/d9-*`, `parallel/*-20261113`, `codex/*`, `test/favorites-*`, `integration/*`). Inside each family find superset branch; mark others subsumed if their unique patches all appear in superset.
- Write `docs/consolidation/inventory-<date>.json` + summary table in LEDGER.md: branch, PR, status ∈ {merged-upstream, subsumed-by:X, unique, conflict, obsolete-superseded, archived-research}, notes.

### 2. Triage rules
- `merged-upstream` / `subsumed` → list for closure (do not delete; propose).
- `[Archived research]` PRs (e.g. #287) → keep as reference, no integration unless still-valid fix.
- Docs-only status PRs that contradict newer state → reconcile text against current code, do not blindly take.
- Where two branches change same behavior differently: choose version with stronger tests + newer spec; record decision and reason in LEDGER.
- Prioritize: (1) security/correctness fixes (`fix/*`, `codex/*-hardening`, EVM/EIP-1271 admission, privacy-policy, claims/evidence binding), (2) feature completion (Solana localnet funding/recovery, discovery withdrawals, Pages demo, settings), (3) test recovery PRs, (4) docs.

### 3. Integrate
- Branch: `integration/consolidation-<date>` from current `origin/main` (or the session-assigned dev branch).
- Apply unique work in small batches (one family or 3–6 PRs per batch): merge or cherry-pick; resolve conflicts preserving both intents; never drop a test.
- After each batch: `npm ci` if lockfile changed, `npm test`, `npm run check:specs`, `npm run test:specs`, plus targeted scripts from `package.json` the batch touches (`test:evm`, `test:recovery:*`, browser tests via preinstalled Playwright/Chromium). Forge tests if `contracts/evm` touched.
- Failing test → systematic debug, fix root cause, commit fix separately with message `fix(consolidation): ...` referencing source PR. Never skip/disable tests to go green.
- Commit + push after every green batch. Update LEDGER row per branch → `integrated@<sha>`.

### 4. Complete + fix
- After all unique work merged: run full suite; diff `FEATURE_COMPLETION_MATRIX.md` against code; finish small gaps that the consolidated branches left half-done (TODOs, unwired UI, missing tests) when spec is clear. Larger gaps → list in `docs/consolidation/remaining-gaps-<date>.md` with owner-needed questions.
- Reconcile docs (`CURRENT-STATE.md`, `DEVELOPMENT_STATUS.md`, roadmap) to actual state.

### 5. Output
- One draft PR from integration branch: body lists every source PR/branch with disposition, tests run + results (real output), known failures, gaps.
- Comment nothing on source PRs unless asked. Produce `closure-candidates-<date>.md` (PRs/branches safe to close, with proof: patch-id or content match sha). Owner closes.
- Final report: counts (integrated / subsumed / obsolete / blocked), test status, top risks.

### Constraints
- Parallel workers OK per family lane; each lane own branch, merged into integration branch by coordinator only. Coordinate via LEDGER.md; check before claiming lane.
- Push with retry; on reject `git fetch && git merge`, never force.
- Evidence before claims: no "done"/"green" without command output.
