# Continue Consolidation — Prompt (2026-12-03)

Repo: `djshellshoxxx/p2p-offramp`. Main head at writing: `6b4166d` (PR #245 merged 2026-12-02).
State at writing: 99 open PRs, ~177 remote branches with commits not on `main`.

---

## PROMPT

> **Revision 4 (2026-12-03):** third coordinator review on PR #298 applied. Snapshots: Rev 1 blob `9669608c51b352326665945cff0e35cdfb4f3022` (`cf4e46e`), Rev 2 blob `cd9db44f9dde99ae4d3adcdcacde23f9ec47da16` (`a9de230`), Rev 3 blob `0412ed3a887b25323849e9f6e00faaf103dda7fc` (`9569603`). Governance below overrides any conflicting step in §§1–5.

### Governance (binding; overrides §§1–5)
- **ReleaseEnabled=0.** No deployment, release or publication of artifacts (Pages, packages, binaries), no real funds, credential/trust changes, optional-default activation, branch deletion, force push, or gate weakening.
- **Source publication allowed:** ordinary commits/pushes to your own dev branch and draft PRs are permitted, with ownership checks and expected-head protection (verify remote head before push; never push to branches you do not own).
- **D7 admission:** one-package-per-PR applies to *optional package admission*. Ordinary docs/test/product PRs follow normal scope; preserve existing ordered stacks.
- **Workspace vs main:** any combined branch is a *qualification workspace only*, never a substitute for per-PR qualification into `main`. Reuse an existing candidate/integration branch when it suffices; create a new one only when none does.
- **Lanes/stacks:** respect separately owned or frozen lanes and ordered stacks. Do not take over #155 (draft), #281 (runtime ownership), #263 (hold), #290/#295 (ownership).
- **Qualification loop** per [ACCEPTED-DECISIONS-2026-11-04](../../adr/ACCEPTED-DECISIONS-2026-11-04.md) and [D8](../../adr/proposed/D8-merge-policy-and-branch-protection.md): exact source/target ref checks, independent review, Tier B named CodeRabbit/Qodo review where applicable, explicit PR-recorded Tier C owner approval. Green batch tests alone never qualify a change.
- **Archived research** (#287, Semaphore v4): per [archival decision](../../reputation/SEMAPHORE-V4-ARCHIVAL-DECISION-20261128.md), needs new explicit owner reactivation + fresh qualification. Do not integrate otherwise.
- **Pages demo (#295):** ordinary source work only, in separate owner scope; never publish.
- **Reuse** the canonical coordinator and the existing canonical engineering ledger/inventory (`docs/engineering/CONSOLIDATION_HANDOFF.md`, `LEDGER.md`); do not create a parallel ledger or coordinator. A dated inventory may only supplement it.
- **Dispositions** are distinct and never collapsed: `deferred`, `held`, `archived`, `workspace-qualified@<sha>`, `submitted:#<pr>`, `merged-to-main@<sha>`. Keep deferred/held classifications as recorded.
- Local browser execution may be unavailable: record as not run. Do not rerun unchanged native refund suites just to stamp CI.

You continue branch/PR consolidation for `djshellshoxxx/p2p-offramp`. Goal: all *accepted, intended* unique work in open PRs and unmerged branches is qualified against current `main` (via a qualification workspace) and proposed through the approval loop, with fixes applied and tests green. Exclude deferred, unapproved, held or archived changes (record them, do not integrate). No accepted work lost. No duplicates kept.

### 0. Read first (do not redo past work)
- `agents.md` (rules: never force-push, never push to main, never merge PRs without explicit OK, never overwrite other workers).
- **Canonical:** `docs/engineering/CONSOLIDATION_HANDOFF.md` and the newest checkpoints in PR #245 discussion (take precedence over historical files).
- Historical, under `docs/consolidation/`: `LEDGER.md`, `2026-11-18-branch-consolidation-gameplan.md`, `2026-11-18-phase3-quarry.md`, `CONSOLIDATION-PROMPT.md`, `LANE-A-HANDOFF.md`, `LANE-B-PROGRESS.md`.
- `docs/development/CURRENT-STATE.md`, `docs/development/FEATURE_COMPLETION_MATRIX.md`, `docs/development/COMPLETION_STATUS.md`, `docs/DEVELOPMENT_STATUS.md`.

### 1. Inventory (machine-generated, saved)
- `git fetch origin --prune`. For every remote branch: ahead/behind vs `origin/main`, last commit date, linked PR (number/state/title).
- For each branch compute **unique patch content**: `git cherry origin/main <branch>` (drop `-` lines = already upstream by patch-id), then for remaining commits check if diff already in main by content (`git diff origin/main...<branch> --stat`, and spot check hunks with `git log -S`).
- Cluster branches by family (e.g. `loving-einstein-xgzvdy-*`, `chatgpt/zero-codex/d9-*`, `parallel/*-20261113`, `codex/*`, `test/favorites-*`, `integration/*`). Inside each family find superset branch; mark others subsumed if their unique patches all appear in superset.
- Update the canonical ledger/inventory (optionally supplemented by `docs/consolidation/inventory-<date>.json`): branch, PR, status ∈ {merged-upstream, subsumed-by:X, unique, conflict, obsolete-superseded, archived, deferred, held}, notes.

### 2. Triage rules
- `merged-upstream` / `subsumed` → list for closure (do not delete; propose).
- `[Archived research]` PRs (e.g. #287) → reference only; see Governance (owner reactivation required).
- Docs-only status PRs that contradict newer state → reconcile text against current code, do not blindly take.
- Where two branches change same behavior differently: choose version with stronger tests + newer spec; record decision and reason in LEDGER.
- Prioritize: (1) security/correctness fixes (`fix/*`, `codex/*-hardening`, EVM/EIP-1271 admission, privacy-policy, claims/evidence binding), (2) feature completion (Solana localnet funding/recovery, discovery withdrawals, Pages demo, settings), (3) test recovery PRs, (4) docs.

### 3. Integrate
- Workspace: reuse existing candidate branch if adequate; else session-assigned dev branch from current `origin/main`.
- Apply unique work in small batches (one family or 3–6 PRs per batch): merge or cherry-pick; resolve conflicts preserving both intents; never drop a test.
- After each batch: `npm ci` if lockfile changed, `npm test`, `npm run check:specs`, `npm run test:specs`, plus targeted scripts from `package.json` the batch touches (`test:evm`, `test:recovery:*`, browser tests via preinstalled Playwright/Chromium). Forge tests if `contracts/evm` touched.
- Failing test → systematic debug, fix root cause, commit fix separately with message `fix(consolidation): ...` referencing source PR. Never skip/disable tests to go green.
- Commit + push (source only, own branch, expected-head checked) after every green batch. Update ledger row per branch → `workspace-qualified@<sha>` (not merged; becomes `submitted:#<pr>` then `merged-to-main@<sha>` only when that actually happens).

### 4. Complete + fix
- After all accepted work is workspace-qualified (deferred/held items stay excluded): run full suite; diff `FEATURE_COMPLETION_MATRIX.md` against code; finish small gaps that the consolidated branches left half-done (TODOs, unwired UI, missing tests) when spec is clear. Larger gaps → list in `docs/consolidation/remaining-gaps-<date>.md` with owner-needed questions.
- Reconcile docs (`CURRENT-STATE.md`, `DEVELOPMENT_STATUS.md`, roadmap) to actual state.

### 5. Output
- Proposals for `main` follow normal PR scope; one-package-per-PR applies only to optional package admission (D7, Governance). Integration-branch draft PR only as qualification record: body lists every source PR/branch with disposition, tests run + results (real output), known failures, gaps.
- On source PRs, post only concise, source-bound coordination needed for ownership, gates or defects; never approve, modify or take over others' work. After each substantive round, write a successor checkpoint (canonical handoff). Produce `closure-candidates-<date>.md` (PRs/branches safe to close, with proof: patch-id or content match sha). Owner closes.
- Final report: counts (integrated / subsumed / obsolete / blocked), test status, top risks.

### Constraints
- Parallel workers OK per family lane; each lane own branch, merged into integration branch by coordinator only. Coordinate via LEDGER.md; check before claiming lane.
- Push with retry; on reject `git fetch && git merge`, never force.
- Evidence before claims: no "done"/"green" without command output.
