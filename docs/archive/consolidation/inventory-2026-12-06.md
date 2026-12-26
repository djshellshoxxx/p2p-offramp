# Branch/PR inventory — 2026-12-06

Phase 1 of `CONTINUE-CONSOLIDATION-PROMPT-2026-12-03.md`. Read-only inventory: nothing integrated, merged, closed or deleted. Supplements the canonical ledger (`docs/engineering/CONSOLIDATION_HANDOFF.md`, `LEDGER.md`); it does not replace it. ReleaseEnabled=0.

Base: `origin/main` `6b4166d` (2026-12-02). Data: `inventory-2026-12-06.json`.

## Method
- `git cherry origin/main <branch>` → commits whose patch is not on main (`unique_commits`).
- `merged-upstream`: 0 such commits.
- `subsumed`: every remaining patch-id also appears in another branch (`subsumed_by`). That superset may itself be unmerged.
- `unique`: has patches found nowhere else.
- `diffstat` = `git diff origin/main...<branch>` (content vs merge base).

## Limits (verify before acting)
- Patch-id match is exact-diff only. Squash merges, rebases and conflict edits look unique although content may be on main (see rows with a merged PR).
- Very large diffstats (600+ files) mean an old merge base, not necessarily new work.
- Held/owned/archived lanes from the Governance section (#155, #263, #281, #287, #290, #295) are listed but not classified for action.

## Totals
- Branches: 312 — unique 54, subsumed 123, merged-upstream 135
- Branches with an open PR: 100 — subsumed 72, merged-upstream 3, unique 25

## Unique branches

| branch | unique commits | last | PRs | diffstat |
|---|---|---|---|---|
| `claude/loving-einstein-xgzvdy-journey` | 100 | 2026-11-04 | #35 open | 632 files changed, 166084 insertions(+), 454 deletions(-) |
| `integration/p2p-consolidated-20261109` | 94 | 2026-11-16 | #61 merged | none (content on main) |
| `claude/loving-einstein-xgzvdy` | 93 | 2026-11-18 | #28 open | 632 files changed, 164893 insertions(+), 454 deletions(-) |
| `claude/compassionate-turing-efv38b` | 79 | 2026-12-03 | - | 314 files changed, 44594 insertions(+), 356 deletions(-) |
| `codex/pr242-payout-readiness-diagnostics-20261122` | 74 | 2026-11-22 | #244 open | 1252 files changed, 73932 insertions(+), 105 deletions(-) |
| `docs/spec-readiness-and-foundations` | 61 | 2026-10-22 | #2 merged | 203 files changed, 10525 insertions(+), 3107 deletions(-) |
| `chatgpt/zero-codex/d9-restored-race-20261111` | 47 | 2026-11-11 | #93 closed | 163 files changed, 13510 insertions(+), 216 deletions(-) |
| `claude/vibrant-cray-ny4gum` | 46 | 2026-11-11 | #81 open #56 open | 302 files changed, 26401 insertions(+), 484 deletions(-) |
| `chatgpt/zero-codex/audit-evm-schema-20261110` | 30 | 2026-11-11 | #67 closed | 1 file changed, 312 insertions(+) |
| `chatgpt/zero-codex/qualify-pr61-20261110` | 30 | 2026-11-11 | #66 closed | 1 file changed, 872 insertions(+) |
| `claude/loving-einstein-xgzvdy-m0-s12-evidence` | 28 | 2026-11-04 | #48 open | 630 files changed, 164642 insertions(+), 454 deletions(-) |
| `codex/browser-sharing-startup-acceptance-20261121` | 27 | 2026-11-23 | #243 open | 281 files changed, 20019 insertions(+), 35 deletions(-) |
| `feat/custodial-ledger-foundation` | 16 | 2026-10-21 | - | 12 files changed, 603 insertions(+) |
| `claude/loving-einstein-xgzvdy-s12-evidence` | 12 | 2026-11-04 | - | 619 files changed, 163897 insertions(+), 446 deletions(-) |
| `claude/recovery-consolidation` | 11 | 2026-10-28 | #11 merged | 996 files changed, 64632 insertions(+), 145 deletions(-) |
| `parallel/localization-blank-warning-20261113` | 11 | 2026-11-12 | #100 closed | 132 files changed, 7800 insertions(+), 256 deletions(-) |
| `codex/optional-complete-evidence-g10-20261120` | 10 | 2026-11-19 | - | 177 files changed, 38819 insertions(+), 1 deletion(-) |
| `codex/optional-corrected-evidence-g9-20261120` | 10 | 2026-11-19 | - | 178 files changed, 38662 insertions(+), 1 deletion(-) |
| `codex/optional-current-core-evidence-g11-20261120` | 10 | 2026-11-19 | - | 177 files changed, 39817 insertions(+), 1 deletion(-) |
| `codex/consolidation-handoff-20261119` | 9 | 2026-11-19 | #200 open | 106 files changed, 55352 insertions(+), 223 deletions(-) |
| `codex/solana-payout-docs-20261109` | 7 | 2026-11-09 | #57 closed | 37 files changed, 10186 insertions(+) |
| `docs/lean-release-handoff-2026-10-24` | 7 | 2026-10-24 | #6 merged | 29 files changed, 1183 insertions(+), 69 deletions(-) |
| `integration/local-solana-seller-funding-20261128` | 7 | 2026-12-03 | #290 open | 41 files changed, 4579 insertions(+), 124 deletions(-) |
| `chatgpt/zero-codex/docs-wiki-status-20261119-108` | 6 | 2026-11-18 | #178 open | 5 files changed, 65 insertions(+), 9 deletions(-) |
| `claude/friendly-dijkstra-nsi310` | 6 | 2026-11-10 | #65 closed | 10 files changed, 309 insertions(+), 4 deletions(-) |
| `docs/solana-cancellation-retention-proposal-20261127` | 6 | 2026-11-28 | #281 open | 19 files changed, 2495 insertions(+), 115 deletions(-) |
| `claude/p2p-offramp-evm-escrow-vc7stk` | 4 | 2026-11-18 | #159 open #84 merged | 31 files changed, 2869 insertions(+), 65 deletions(-) |
| `claude/relaxed-allen-n4whaq` | 4 | 2026-12-03 | #298 open | 1 file changed, 65 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b4-governance` | 4 | 2026-11-18 | #156 open | 64 files changed, 12991 insertions(+), 1 deletion(-) |
| `claude/p2p-offramp-consolidation-k5h13u` | 3 | 2026-11-18 | #142 open | 8 files changed, 320 insertions(+), 17 deletions(-) |
| `claude/p2p-offramp-prompt-lqcgno` | 3 | 2026-11-10 | #64 closed | 11 files changed, 231 insertions(+), 8 deletions(-) |
| `codex/completion-20261116` | 3 | 2026-11-16 | #120 merged | 19 files changed, 765 insertions(+), 31 deletions(-) |
| `nodata/youthful-maxwell-uwy8hx-b2-courier` | 3 | 2026-11-19 | #146 open | 22 files changed, 5030 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-jobs` | 3 | 2026-11-19 | #162 open | 20 files changed, 1255 insertions(+), 1 deletion(-) |
| `archive/semaphore-v4-research-20261128` | 2 | 2026-11-27 | - | 29 files changed, 10049 insertions(+) |
| `codex/semaphore-archival-intake-20261128` | 2 | 2026-11-28 | #288 merged | 20 files changed, 7076 insertions(+) |
| `codex/setup-autonomous-agent-20261104` | 2 | 2026-11-04 | #51 merged | 2 files changed, 53 insertions(+), 11 deletions(-) |
| `docs/consolidation-20261119` | 2 | 2026-11-18 | #176 open | 78 files changed, 60594 insertions(+), 33 deletions(-) |
| `docs/offramp-research-tools-execution-plan-20261106` | 2 | 2026-11-06 | - | 1 file changed, 139 insertions(+) |
| `review/codebase-security-20261104-94554ec` | 2 | 2026-11-03 | #31 closed | 5 files changed, 2779 insertions(+) |
| `chatgpt/zero-codex-continuation-spec-20261109` | 1 | 2026-11-09 | #63 closed | 1 file changed, 28 insertions(+) |
| `chatgpt/zero-codex/docs-collaboration-20261117` | 1 | 2026-11-17 | #131 closed | 1 file changed, 34 insertions(+) |
| `chatgpt/zero-codex/docs-python-baseline-20261116` | 1 | 2026-11-16 | #129 closed | 1 file changed, 1 insertion(+), 1 deletion(-) |
| `claude/compassionate-gauss-uyhfih` | 1 | 2026-11-11 | #116 closed | 2 files changed, 34 insertions(+) |
| `claude/quirky-knuth-3s6ysy` | 1 | 2026-11-04 | #27 closed | 1 file changed, 547 insertions(+) |
| `fix/lab-dockerfile-frontend-20261204` | 1 | 2026-12-04 | #299 open | 2 files changed, 10 insertions(+) |
| `integration/browser-mvp-20261118` | 1 | 2026-11-18 | #168 closed | 3 files changed, 8 insertions(+), 3 deletions(-) |
| `nodata/youthful-maxwell-uwy8hx-b2-arbitration` | 1 | 2026-11-18 | #147 open | 18 files changed, 1184 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b2-liquidity` | 1 | 2026-11-18 | #145 open | 12 files changed, 4698 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b2-meetup` | 1 | 2026-11-19 | #163 open | 36 files changed, 18114 insertions(+), 1 deletion(-) |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-controls` | 1 | 2026-11-19 | #160 open | 14 files changed, 1198 insertions(+), 1 deletion(-) |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-policy` | 1 | 2026-11-18 | #148 open | 8 files changed, 646 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-inputs` | 1 | 2026-11-18 | #144 open | 10 files changed, 621 insertions(+) |
| `nodata/youthful-maxwell-uwy8hx-b2-stealth` | 1 | 2026-11-18 | #161 open | 19 files changed, 1200 insertions(+) |

## Open PRs whose branch is subsumed (closure *candidates*, owner decides)

| PR | branch | contained in |
|---|---|---|
| #250 | `audit/eip1271-execution-fault-negative-control-20261123` | `claude/compassionate-turing-efv38b` |
| #249 | `audit/eip1271-negative-oracle-20261123` | `audit/eip1271-execution-fault-negative-control-20261123`, `claude/compassionate-turing-efv38b` |
| #26 | `autonomous/completion-20261102` | `claude/loving-einstein-xgzvdy`, `claude/loving-einstein-xgzvdy-journey` |
| #37 | `claude/loving-einstein-xgzvdy-m0-s01-tooling` | `claude/loving-einstein-xgzvdy-m0-s02-core-contracts-storage`, `claude/loving-einstein-xgzvdy-m0-s03-core-messaging`, `claude/loving-einstein-xgzvdy-m0-s04-wallet-release` |
| #40 | `claude/loving-einstein-xgzvdy-m0-s04-wallet-release` | `claude/loving-einstein-xgzvdy-m0-s05-web-locale-leaf`, `parallel/localization-blank-warning-20261113`, `claude/loving-einstein-xgzvdy-m0-s06-web-runtime-ui` |
| #42 | `claude/loving-einstein-xgzvdy-m0-s06-web-runtime-ui` | `claude/loving-einstein-xgzvdy-m0-s07-native-journey`, `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs`, `claude/loving-einstein-xgzvdy-m0-s09-intake` |
| #43 | `claude/loving-einstein-xgzvdy-m0-s07-native-journey` | `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs`, `claude/loving-einstein-xgzvdy-m0-s09-intake`, `claude/loving-einstein-xgzvdy-m0-s10-optional-packages` |
| #44 | `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs` | `claude/loving-einstein-xgzvdy-m0-s09-intake`, `claude/loving-einstein-xgzvdy-m0-s10-optional-packages`, `claude/loving-einstein-xgzvdy-m0-s11-governance-ci` |
| #45 | `claude/loving-einstein-xgzvdy-m0-s09-intake` | `claude/loving-einstein-xgzvdy-m0-s10-optional-packages`, `claude/loving-einstein-xgzvdy-m0-s11-governance-ci`, `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #46 | `claude/loving-einstein-xgzvdy-m0-s10-optional-packages` | `claude/loving-einstein-xgzvdy-m0-s11-governance-ci`, `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #47 | `claude/loving-einstein-xgzvdy-m0-s11-governance-ci` | `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #226 | `codex/arbitration-main-g19-20261120` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #242 | `codex/browser-funding-continuation-g37-20261120` | `codex/pr242-payout-readiness-diagnostics-20261122` |
| #282 | `codex/claims-freshness-20261127` | `claude/compassionate-turing-efv38b` |
| #230 | `codex/courier-main-g19-20261120` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #266 | `codex/current-target-startup-recovery-20261124` | `claude/compassionate-turing-efv38b` |
| #265 | `codex/current-target-unsigned-staging-consolidation-20261124` | `claude/compassionate-turing-efv38b` |
| #255 | `codex/docs-binding-preflight-20261123` | `claude/compassionate-turing-efv38b` |
| #283 | `codex/docs-main-binding-20261127` | `claude/compassionate-turing-efv38b` |
| #246 | `codex/eip1271-native-acceptance-recovery-20261123` | `audit/eip1271-negative-oracle-20261123`, `audit/eip1271-execution-fault-negative-control-20261123`, `claude/compassionate-turing-efv38b` |
| #238 | `codex/generic-share-continuation-g30-20261120` | `codex/startup-compatibility-continuation-g31-20261120`, `codex/browser-sharing-startup-acceptance-20261121`, `codex/solana-prepared-funding-continuation-g32-20261120` |
| #296 | `codex/lifecycle-evidence-consistency-20261202` | `claude/compassionate-turing-efv38b` |
| #225 | `codex/liquidity-main-g19-20261120` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #231 | `codex/meetup-main-g19-20261120` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #241 | `codex/native-funding-consolidation-g34-20261120` | `codex/browser-funding-continuation-g37-20261120`, `codex/pr242-payout-readiness-diagnostics-20261122` |
| #193 | `codex/optional-arbitration-20261119` | `codex/arbitration-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #195 | `codex/optional-courier-20261119` | `codex/courier-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #192 | `codex/optional-liquidity-20261119` | `codex/liquidity-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #196 | `codex/optional-meetup-20261119` | `codex/meetup-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #197 | `codex/optional-privacy-controls-20261119` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #194 | `codex/optional-privacy-policy-20261119` | `fix/optional-privacy-policy-drain-20261125`, `codex/privacy-policy-isolation-20261127`, `codex/optional-composition-evidence-g8-20261120` |
| #191 | `codex/optional-proof-inputs-20261119` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #199 | `codex/optional-proof-jobs-20261119` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #198 | `codex/optional-stealth-20261119` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #252 | `codex/preserve-startup-recovery-guidance` | `codex/current-target-startup-recovery-20261124`, `claude/compassionate-turing-efv38b` |
| #229 | `codex/privacy-controls-main-g19-20261120` | `codex/optional-privacy-controls-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #284 | `codex/privacy-policy-isolation-20261127` | `claude/compassionate-turing-efv38b` |
| #227 | `codex/privacy-policy-main-g19-20261120` | `codex/optional-privacy-policy-20261119`, `fix/optional-privacy-policy-drain-20261125`, `codex/privacy-policy-isolation-20261127` |
| #224 | `codex/proof-inputs-main-g19-20261120` | `codex/optional-proof-inputs-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #228 | `codex/proof-jobs-main-g19-20261120` | `codex/optional-proof-jobs-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #256 | `codex/qr-recovery-accessible-help-20261124` | `claude/compassionate-turing-efv38b` |
| #297 | `codex/relay-deletion-delivery-20261202` | `claude/compassionate-turing-efv38b` |
| #253 | `codex/restore-current-unsigned-staging` | `codex/current-target-unsigned-staging-consolidation-20261124`, `claude/compassionate-turing-efv38b` |
| #237 | `codex/retention-preview-continuation-g29-20261120` | `codex/generic-share-continuation-g30-20261120`, `codex/startup-compatibility-continuation-g31-20261120`, `codex/browser-sharing-startup-acceptance-20261121` |
| #287 | `codex/semaphore-lock-regression-20261127` | `archive/semaphore-v4-research-20261128` |
| #240 | `codex/solana-prepared-funding-continuation-g32-20261120` | `codex/native-funding-consolidation-g34-20261120`, `codex/browser-funding-continuation-g37-20261120`, `codex/pr242-payout-readiness-diagnostics-20261122` |
| #239 | `codex/startup-compatibility-continuation-g31-20261120` | `codex/browser-sharing-startup-acceptance-20261121`, `codex/solana-prepared-funding-continuation-g32-20261120`, `codex/native-funding-consolidation-g34-20261120` |
| #232 | `codex/stealth-main-g19-20261120` | `codex/optional-stealth-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #292 | `codex/trade-draft-presentation-recovery-20261128` | `claude/compassionate-turing-efv38b` |
| #264 | `docs/d3-owner-runbook-status-20261124` | `claude/compassionate-turing-efv38b` |
| #263 | `docs/s12-spec-oracle-reproduction-20261124` | `claude/compassionate-turing-efv38b` |
| #294 | `docs/solana-localnet-lifecycle-status-20261130` | `claude/compassionate-turing-efv38b` |
| #275 | `docs/solana-terms-signing-comment-20261126` | `claude/compassionate-turing-efv38b` |
| #295 | `feat/github-pages-functional-demo` | `claude/compassionate-turing-efv38b` |
| #258 | `feat/opt-in-session-screen-counts` | `claude/compassionate-turing-efv38b` |
| #248 | `fix/evm-abort-signal-hook-hardening-20261123` | `claude/compassionate-turing-efv38b` |
| #247 | `fix/evm-execution-admission-hardening-20261123` | `fix/evm-abort-signal-hook-hardening-20261123`, `claude/compassionate-turing-efv38b` |
| #280 | `fix/optional-module-admission-20261127` | `claude/compassionate-turing-efv38b` |
| #273 | `fix/optional-privacy-policy-drain-20261125` | `codex/privacy-policy-isolation-20261127`, `claude/compassionate-turing-efv38b` |
| #291 | `integration/settings-endpoint-details-nov28` | `claude/compassionate-turing-efv38b` |
| #155 | `nodata/youthful-maxwell-uwy8hx-b4-intake` | `codex/semaphore-archival-intake-20261128` |
| #270 | `test/favorites-foreign-preference-restore-oracle-20261125` | `claude/compassionate-turing-efv38b` |
| #268 | `test/favorites-fresh-key-restore-browser-20261125` | `test/favorites-native-two-document-conflict-20261125`, `claude/compassionate-turing-efv38b` |
| #269 | `test/favorites-native-two-document-conflict-20261125` | `claude/compassionate-turing-efv38b` |
| #272 | `test/favorites-persistence-replacement-20261125` | `claude/compassionate-turing-efv38b` |
| #267 | `test/favorites-readonly-browser-regression-20261125` | `test/favorites-fresh-key-restore-browser-20261125`, `test/favorites-native-two-document-conflict-20261125`, `claude/compassionate-turing-efv38b` |
| #271 | `test/native-mixed-favorites-restore-20261125` | `claude/compassionate-turing-efv38b` |
| #261 | `test/pr257-browser-persistence-20261124` | `claude/compassionate-turing-efv38b` |
| #254 | `test/s07-d9-identical-approval-restart-20261124` | `claude/compassionate-turing-efv38b` |
| #262 | `test/s07-pending-exit-review-restore-20261124` | `claude/compassionate-turing-efv38b` |
| #257 | `test/s07-saved-review-backup-retention-20261124` | `test/pr257-browser-persistence-20261124`, `claude/compassionate-turing-efv38b` |
| #260 | `test/s08-retained-backup-origin-outage-20261124` | `test/native-mixed-favorites-restore-20261125`, `claude/compassionate-turing-efv38b` |

## Open PRs whose branch is already on main

- #185 `chatgpt/zero-codex/audit-compat-startup-20261119-112`
- #184 `chatgpt/zero-codex/audit-local-policy-20261119-110`
- #186 `chatgpt/zero-codex/audit-privacy-endpoint-20261119-114`
