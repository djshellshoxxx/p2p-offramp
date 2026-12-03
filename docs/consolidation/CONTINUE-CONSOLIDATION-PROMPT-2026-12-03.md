# Continue Consolidation — Prompt (2026-12-03)

Repo: `djshellshoxxx/p2p-offramp`. Main head at writing: `6b4166d` (PR #245 merged 2026-12-02).
State at writing: 99 open PRs, ~177 remote branches with commits not on `main`.

---

## PROMPT

> **Revision 2 (2026-12-03):** governance section added after coordinator review on PR #298. Revision 1 snapshot = blob `9669608c51b352326665945cff0e35cdfb4f3022` (commit `cf4e46e`). Governance below overrides any conflicting step in §§1–5.

### Governance (binding; overrides §§1–5)
- **ReleaseEnabled=0.** No publication, deployment, release, real funds, credential/trust changes, optional-default activation, branch deletion, force push, or gate weakening.
- **D7 admission:** one package per PR. The integration branch is a *qualification workspace only*; anything proposed for `main` goes as separate one-package PRs, not one batch PR.
- **Lanes/stacks:** respect separately owned or frozen lanes and ordered stacks. Do not take over #155 (draft), #281 (runtime ownership), #263 (hold), #290/#295 (ownership).
- **Qualification loop** per [ACCEPTED-DECISIONS-2026-11-04](../adr/ACCEPTED-DECISIONS-2026-11-04.md) and [D8](../adr/proposed/D8-merge-policy-and-branch-protection.md): exact source/target ref checks, independent review, Tier B named CodeRabbit/Qodo review where applicable, explicit PR-recorded Tier C owner approval. Green batch tests alone never qualify a change.
- **Archived research** (#287, Semaphore v4): per [archival decision](../reputation/SEMAPHORE-V4-ARCHIVAL-DECISION-20261128.md), needs new explicit owner reactivation + fresh qualification. Do not integrate otherwise.
- **Pages demo (#295):** ordinary source work only, in separate owner scope; never publish.
- **Reuse** the canonical coordinator and `LEDGER.md`; do not create a parallel ledger or coordinator.
- Local browser execution may be unavailable: record as not run. Do not rerun unchanged native refund suites just to stamp CI.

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
- Write `docs/consolidation/inventory-<date>.json` + summary rows in existing LEDGER.md: branch, PR, status ∈ {merged-upstream, subsumed-by:X, unique, conflict, obsolete-superseded, archived-research}, notes.

### 2. Triage rules
- `merged-upstream` / `subsumed` → list for closure (do not delete; propose).
- `[Archived research]` PRs (e.g. #287) → reference only; see Governance (owner reactivation required).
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
- Proposals for `main` as one-package PRs per D7 (Governance). Integration-branch draft PR only as qualification record: body lists every source PR/branch with disposition, tests run + results (real output), known failures, gaps.
- Comment nothing on source PRs unless asked. Produce `closure-candidates-<date>.md` (PRs/branches safe to close, with proof: patch-id or content match sha). Owner closes.
- Final report: counts (integrated / subsumed / obsolete / blocked), test status, top risks.

### Constraints
- Parallel workers OK per family lane; each lane own branch, merged into integration branch by coordinator only. Coordinate via LEDGER.md; check before claiming lane.
- Push with retry; on reject `git fetch && git merge`, never force.
- Evidence before claims: no "done"/"green" without command output.
