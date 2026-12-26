# Historical Documentation Archive Index

This directory preserves **141 superseded historical documents (3,021,867 bytes / ~755k tokens)** moved out of active engineering directories via `git mv` to preserve full Git rename history and provenance while reducing AI/developer context noise.

> **Do not treat files under `docs/archive/` as current specifications or active task queues.**

## Authoritative Active Entry Points

Use these concise, maintained entry points instead of historical logs:

1. [`agents.md`](../../agents.md) — Engineering quickstart, hard constraints (`ReleaseEnabled=0`, D8 tiers, `en.ts` binding), verification commands, and GitHub synchronization rules.
2. [`docs/ENGINEERING_MAP.md`](../ENGINEERING_MAP.md) — Authoritative package inventory, feature-to-file index, spec-to-code map, module-to-test matrix, and D1–D9 decision summary.
3. [`scripts/dev/repo-nav.mjs`](../../scripts/dev/repo-nav.mjs) — Fast (<150 ms) zero-dependency CLI (`summary`, `feature`, `tests`, `deps`, `changed`, `--json`) for targeted context lookup.
4. [`docs/adr/ACCEPTED-DECISIONS-2026-11-04.md`](../adr/ACCEPTED-DECISIONS-2026-11-04.md) and [`docs/adr/ADR-CLIENT-SIDE-2026-10-24.md`](../adr/ADR-CLIENT-SIDE-2026-10-24.md) — Normative owner decisions (D1–D9) and client-side boundary.
5. [`docs/engineering/CORE_INTEGRATION_20261220.md`](../engineering/CORE_INTEGRATION_20261220.md) — Pinned integration inventory and completion order.
6. [`docs/OPERATOR.md`](../OPERATOR.md) and [`docs/wiki-source/`](../wiki-source/) — Build modes, recovery procedures, and evidence-bound documentation.

## Archived Contents by Original Subdirectory

Every archived file passed a programmatic repository-wide reference check before relocation:
- Not listed in `docs/execution/assurance/evidence-manifest.json` or active integration PR scopes.
- Zero references from `docs/wiki-source/**`, `00_*..05_*`, `docs/adr/**`, `docs/governance/**`, `docs/execution/**`, `docs/evidence/**`, `README.md`, `docs/handoffs/RESTART.md`, `docs/engineering/CORE_INTEGRATION_20261220.md`, `docs/consolidation/LEDGER.md`, `docs/engineering/FEATURE_COMPLETION_TRACKER.md`, `scripts/**`, `packages/**`, `apps/**`, `contracts/**`, or `.github/**`.
- Zero broken inline or reference markdown `[...](...)` links and zero broken JSON manifest `"path"` fields across all tracked files outside `docs/archive/`.
- Plain-text and backtick filename mentions inside retained historical narratives (e.g., `docs/engineering/CONSOLIDATION_HANDOFF.md`) remain provenance. The initial archive move in [#337](https://github.com/djshellshoxxx/p2p-offramp/pull/337) preserved archived snapshots byte-for-byte (`R100` renames). The [subsequent review](https://github.com/djshellshoxxx/p2p-offramp/pull/337#discussion_r5057781440) reported 22 newly broken inline links. [The documentation-only follow-up](https://github.com/djshellshoxxx/p2p-offramp/pull/339) restores 21 relative link occurrences in nine archived Markdown documents to their original destinations; no evidence claims or runtime files are changed. That verified count is not a one-for-one reconciliation of the original 22 findings, and reference-style links and anchors are not claimed fully audited. The original migration statistics below describe the relocation, not the later link repairs.

| Archive path | Files | Bytes | Original span | Superseded contents |
| --- | ---: | ---: | --- | --- |
| [`docs/archive/engineering/`](engineering/) | 109 | 1,630,086 | 2026-11-19 to 2026-12-02 | Historical generation 2–30 composition, audit, rediscovery, optional-stack, and branch-inventory snapshots (`*.md`, `*.json`). All `docs/engineering/evidence/*` log directories remain in-place to preserve retained JSON manifest `"path"` bindings. |
| [`docs/archive/consolidation/`](consolidation/) | 15 | 1,268,348 | 2026-11-16 to 2026-12-06 | Historical November progress notes, superseded `CONTINUE-CONSOLIDATION-PROMPT-2026-12-03.md`, `LANE-B-PROMPT.md`, and December 6 branch inventory dumps (`inventory-2026-12-06*.json/.md/.py/.sh`). |
| [`docs/archive/handoffs/`](handoffs/) | 13 | 90,325 | 2026-10-26 to 2026-11-15 | Superseded ChatGPT continuation prompts (`CHATGPT_FREE_CONTINUATION.md`, `NEXT_CHATGPT_PROMPT.md`, `CHATGPT_RECOVERY_REFERENCE_LABEL_20261115.md`), `COORDINATOR_NOTES.md`, and unlinked October 2026 `P2P_*.md` milestone handoffs. |
| [`docs/archive/reviews/`](reviews/) | 4 | 33,108 | 2026-10-26 | Early October 2026 attribution, feature-gap, and G16 browser review snapshots (`ATTRIBUTION_*`, `FEATURE_GAPS_2026-10-26.md`, `G16_BROWSER_2026-10-26.md`). |
| **Total archived** | **141** | **3,021,867** | **2026-10-26 to 2026-12-06** | **100% preserved via `git mv`; 0 files deleted.** |

## Historical Files Retained In Place (Provenance & Link Integrity)

Some older files intentionally remain in their original subdirectories so that no active document, manifest, workflow, or package README breaks:
- **Protected active/PR-scoped ledgers:** `docs/consolidation/LEDGER.md`, `docs/consolidation/SOLANA_BROWSER_RECOVERY.md`, `docs/engineering/CORE_INTEGRATION_20261220.md`, `docs/engineering/FEATURE_COMPLETION_TRACKER.md`, `docs/handoffs/RESTART.md`.
- **Wiki, ADR, workflow, JSON manifest, and package-referenced records:** e.g. `docs/engineering/CONSOLIDATION_HANDOFF.md` (and its transitively linked November generation artifacts), `docs/engineering/evidence/*` (bound by retained generation 24–30 JSON manifests), `docs/engineering/CONTINUATION_GENERATION17_20261120.md`, `docs/engineering/SIGNED_UPDATE_UI_GENERATION13_20261120.md`, `docs/engineering/SOLANA_CANCELLATION_RETENTION_PROPOSAL_20261127.md`, `docs/reviews/G06_UPSTREAM_REVIEW_2026-10-26.md` (referenced by `.github/workflows/devcontainer.yml`), `docs/consolidation/2026-11-18-branch-consolidation-gameplan.md` (referenced by `docs/adr/ACCEPTED-DECISIONS-2026-11-04.md` and `scripts/consolidation/`), and October `P2P_*.md` handoffs linked directly by `docs/handoffs/RESTART.md`.
- **Audits and execution/evidence trees:** `docs/audits/CHATGPT_RANDOM_AUDIT_LEDGER.md` (referenced by `docs/consolidation/LEDGER.md`), `docs/execution/**`, and `docs/evidence/**` remain untouched as provenance records.
