# Branch/PR graph+patch inventory — revision 3 (2026-12-06T16:30:26Z)

**Supersedes revision 2 for graph facts. Revisions 1 and 2 are kept byte-identical as historical evidence; do not use their counts.**

Status: graph/patch evidence only, not a disposition or closure ledger. Canonical: [`docs/consolidation/LEDGER.md`](../../consolidation/LEDGER.md), `docs/engineering/CONSOLIDATION_HANDOFF.md`, and the newest #245 checkpoint ([continuation 135](https://github.com/djshellshoxxx/p2p-offramp/pull/245#issuecomment-7453729468) or newer). Existing historical dispositions (see #298 continuation 144 crosswalk) override these classes. ReleaseEnabled=0.

## Why R1/R2 were wrong (verified cause)
R1 and R2 were generated in a **shallow clone** (`git rev-parse --is-shallow-repository` = `true`, 13 shallow boundaries; `git rev-list --count origin/main` = 630 instead of 1,221). Shallow history hides ancestry, so `git rev-list --left-right --count` and `git cherry` gave wrong ahead/behind and false non-ancestor rows. Example: `g25-public-endpoint-regression` behind 462 (R2) vs 914 (full). After `git fetch --unshallow`, counts match the coordinator's REST full-graph cross-check (162 ancestors = R2's 132 + the 30 rows flagged in continuation 141).

## Snapshot binding
- Captured `2026-12-06T16:30:26Z`, git version 2.43.0
- Base `refs/remotes/origin/main` `6b4166dee6f4240f2116e6cd1c371a2ca6c677cc` (1221 reachable commits)
- Scope: all refs/remotes/origin/* except main and HEAD — 312 branches (313 incl. main).
- Preflight: not shallow; no replace refs; no grafts; refs identical at start and end; strict git exit codes.
- Invariants asserted per row: ancestor => ahead 0, merge_base==tip, no unmatched commits; ahead/behind == rev-list set differences. Run aborts on any violation.
- Per row in `inventory-2026-12-06-r3.json`: full ref, tip SHA, ancestry flag, merge base, counts, unmatched commits + stable patch-ids, PRs (head SHA, base ref).
- This PR's own row is the pre-publication head (the commit before this one), not the R3 publication head.

## Classes (candidates only)
- `ancestor-of-main`: `git merge-base --is-ancestor` true.
- `patch-equivalent-candidate`: not ancestor; `git cherry` reports no unmatched non-merge patches. Does not prove all commits, merge resolutions or final tree are equivalent.
- `patch-contained-candidate`: unmatched patch-ids all in another branch, which may be unmerged.
- `unmatched-patches`: no **single** other branch contains all its unmatched patch-ids (ties broken lexically). It does NOT mean the patch-ids are absent elsewhere: 20/48 rows share some ids with other branches, and 5 share every id across several branches (`archive/semaphore-v4-research-20261128`, `claude/compassionate-turing-efv38b`, `claude/loving-einstein-xgzvdy-m0-s12-evidence`, `claude/loving-einstein-xgzvdy-s12-evidence`, `codex/semaphore-archival-intake-20261128`). Many rows already have historical dispositions in LEDGER.md; not a count of new work.

No closure, replay or reimplementation from these classes alone. Stacks, ownership, D7/D8 gates, held/archived lanes (#155 #263 #281 #287 #290 #295) and #184–#186 untouched.

## Generator
`inventory-2026-12-06-r3.py` refuses with nonzero exit on any failed preflight or invariant via explicit checks (no `assert`), so `python -O` cannot skip them. Empty non-merge commits (tree equal to their single parent) go to `no_content_commits` and are excluded from patch arithmetic; any other commit without a patch-id is refused. R3 data predates this field: the original run would have raised on any such commit and completed, so the snapshot has none. Regression test: `inventory-2026-12-06-r3-test.sh`. The maintained `scripts/consolidation/branch-ledger.py` is unchanged and separate.

## Totals
- unmatched-patches: 48
- patch-contained-candidate: 98
- ancestor-of-main: 162
- patch-equivalent-candidate: 4
- Branches with an open PR: 100; distinct open PR numbers: 101

## unmatched-patches

| branch | tip | unmatched | behind | PRs |
|---|---|---|---|---|
| `claude/loving-einstein-xgzvdy-journey` | `4c5d01c639` | 100 | 927 | #35 open |
| `claude/loving-einstein-xgzvdy` | `b89a87a3f7` | 93 | 927 | #28 open |
| `claude/compassionate-turing-efv38b` | `f2157ba9f9` | 79 | 0 | - |
| `codex/pr242-payout-readiness-diagnostics-20261122` | `2acdaa3714` | 74 | 301 | #244 open |
| `chatgpt/zero-codex/audit-evm-schema-20261110` | `353b3d18ee` | 30 | 915 | #67 closed |
| `chatgpt/zero-codex/qualify-pr61-20261110` | `a1930a3596` | 30 | 915 | #66 closed |
| `claude/loving-einstein-xgzvdy-m0-s12-evidence` | `494703e837` | 28 | 926 | #48 open |
| `codex/browser-sharing-startup-acceptance-20261121` | `9a321395d8` | 27 | 301 | #243 open |
| `feat/custodial-ledger-foundation` | `52e6987e77` | 16 | 1218 | - |
| `chatgpt/zero-codex/d9-restored-race-20261111` | `e8afa6af3d` | 14 | 880 | #93 closed |
| `claude/loving-einstein-xgzvdy-s12-evidence` | `001c31cc86` | 12 | 926 | - |
| `claude/vibrant-cray-ny4gum` | `a45e932a37` | 11 | 880 | #81 open #56 open |
| `parallel/localization-blank-warning-20261113` | `718208880b` | 11 | 926 | #100 closed |
| `codex/optional-complete-evidence-g10-20261120` | `cf827ee5a8` | 10 | 393 | - |
| `codex/optional-corrected-evidence-g9-20261120` | `8af4dbc2b6` | 10 | 404 | - |
| `codex/optional-current-core-evidence-g11-20261120` | `db531cb03a` | 10 | 390 | - |
| `codex/consolidation-handoff-20261119` | `45420ed6dc` | 9 | 411 | #200 open |
| `integration/local-solana-seller-funding-20261128` | `6c03306454` | 7 | 266 | #290 open |
| `chatgpt/zero-codex/docs-wiki-status-20261119-108` | `4eead2af05` | 6 | 459 | #178 open |
| `claude/relaxed-allen-n4whaq` | `fd7c21a728` | 6 | 0 | #298 open |
| `docs/solana-cancellation-retention-proposal-20261127` | `209f8d18fc` | 6 | 266 | #281 open |
| `claude/friendly-dijkstra-nsi310` | `bd26833555` | 4 | 915 | #65 closed |
| `claude/p2p-offramp-evm-escrow-vc7stk` | `1d3f59a947` | 4 | 599 | #159 open #84 merged |
| `nodata/youthful-maxwell-uwy8hx-b4-governance` | `7a60893c4c` | 4 | 572 | #156 open |
| `claude/p2p-offramp-consolidation-k5h13u` | `d8c56d7ddc` | 3 | 599 | #142 open |
| `claude/p2p-offramp-prompt-lqcgno` | `25a0198738` | 3 | 915 | #64 closed |
| `nodata/youthful-maxwell-uwy8hx-b2-courier` | `636a3372cf` | 3 | 455 | #146 open |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-jobs` | `8decf7f95f` | 3 | 453 | #162 open |
| `archive/semaphore-v4-research-20261128` | `ba81f6b47d` | 2 | 572 | - |
| `codex/semaphore-archival-intake-20261128` | `01c8344775` | 2 | 272 | #288 merged |
| `codex/setup-autonomous-agent-20261104` | `54e632f8f4` | 2 | 923 | #51 merged |
| `docs/consolidation-20261119` | `25edde7b6f` | 2 | 459 | #176 open |
| `docs/offramp-research-tools-execution-plan-20261106` | `0f1792f589` | 2 | 915 | - |
| `review/codebase-security-20261104-94554ec` | `6e9c0c5ea8` | 2 | 927 | #31 closed |
| `chatgpt/zero-codex-continuation-spec-20261109` | `62c6c14539` | 1 | 915 | #63 closed |
| `chatgpt/zero-codex/docs-collaboration-20261117` | `e21a58e6a4` | 1 | 885 | #131 closed |
| `chatgpt/zero-codex/docs-python-baseline-20261116` | `75a5e35b56` | 1 | 885 | #129 closed |
| `claude/compassionate-gauss-uyhfih` | `970ac80f08` | 1 | 914 | #116 closed |
| `claude/quirky-knuth-3s6ysy` | `2f839b1276` | 1 | 927 | #27 closed |
| `fix/lab-dockerfile-frontend-20261204` | `a826940747` | 1 | 0 | #299 open |
| `integration/browser-mvp-20261118` | `823f5d3b8a` | 1 | 506 | #168 closed |
| `nodata/youthful-maxwell-uwy8hx-b2-arbitration` | `f4840d46c3` | 1 | 599 | #147 open |
| `nodata/youthful-maxwell-uwy8hx-b2-liquidity` | `f03ebbfb39` | 1 | 599 | #145 open |
| `nodata/youthful-maxwell-uwy8hx-b2-meetup` | `6a7e8d709f` | 1 | 455 | #163 open |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-controls` | `30a38a607a` | 1 | 455 | #160 open |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-policy` | `7c1f3441fc` | 1 | 599 | #148 open |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-inputs` | `0b681ed423` | 1 | 599 | #144 open |
| `nodata/youthful-maxwell-uwy8hx-b2-stealth` | `1d78c89bb6` | 1 | 577 | #161 open |

## patch-equivalent-candidate
- `chatgpt/zero-codex/g25-public-endpoint-regression-20261110` `e0a9033158` 1/914 #79 closed
- `chatgpt/zero-codex/http-buffer-lifecycle-20261110` `5f2381ab42` 1/914 #80 closed
- `chatgpt/zero-codex/registry-concurrency-20261110` `a213166ea8` 1/914 #78 closed
- `codex/solana-payout-docs-20261109` `7e8d571ae3` 1/921 #57 closed

## Open-PR branches: patch-contained-candidate

| PRs | branch | tip | contained in |
|---|---|---|---|
| #250 open | `audit/eip1271-execution-fault-negative-control-20261123` | `d75d2a00d4` | `claude/compassionate-turing-efv38b` |
| #249 open | `audit/eip1271-negative-oracle-20261123` | `bd860c66c3` | `audit/eip1271-execution-fault-negative-control-20261123`, `claude/compassionate-turing-efv38b` |
| #26 open | `autonomous/completion-20261102` | `94554ecf98` | `claude/loving-einstein-xgzvdy`, `claude/loving-einstein-xgzvdy-journey` |
| #37 open | `claude/loving-einstein-xgzvdy-m0-s01-tooling` | `81a295d5cd` | `claude/loving-einstein-xgzvdy-m0-s02-core-contracts-storage`, `claude/loving-einstein-xgzvdy-m0-s03-core-messaging`, `claude/loving-einstein-xgzvdy-m0-s04-wallet-release` |
| #40 open | `claude/loving-einstein-xgzvdy-m0-s04-wallet-release` | `7706859d23` | `claude/loving-einstein-xgzvdy-m0-s05-web-locale-leaf`, `parallel/localization-blank-warning-20261113`, `claude/loving-einstein-xgzvdy-m0-s06-web-runtime-ui` |
| #42 open | `claude/loving-einstein-xgzvdy-m0-s06-web-runtime-ui` | `58b3c876ae` | `claude/loving-einstein-xgzvdy-m0-s07-native-journey`, `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs`, `claude/loving-einstein-xgzvdy-m0-s09-intake` |
| #43 open | `claude/loving-einstein-xgzvdy-m0-s07-native-journey` | `bc549f477f` | `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs`, `claude/loving-einstein-xgzvdy-m0-s09-intake`, `claude/loving-einstein-xgzvdy-m0-s10-optional-packages` |
| #44 open | `claude/loving-einstein-xgzvdy-m0-s08-portal-lab-docs` | `f8a9aa1430` | `claude/loving-einstein-xgzvdy-m0-s09-intake`, `claude/loving-einstein-xgzvdy-m0-s10-optional-packages`, `claude/loving-einstein-xgzvdy-m0-s11-governance-ci` |
| #45 open | `claude/loving-einstein-xgzvdy-m0-s09-intake` | `5a9997485b` | `claude/loving-einstein-xgzvdy-m0-s10-optional-packages`, `claude/loving-einstein-xgzvdy-m0-s11-governance-ci`, `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #46 open | `claude/loving-einstein-xgzvdy-m0-s10-optional-packages` | `0baa3c1ae5` | `claude/loving-einstein-xgzvdy-m0-s11-governance-ci`, `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #47 open | `claude/loving-einstein-xgzvdy-m0-s11-governance-ci` | `14d7c5e267` | `claude/loving-einstein-xgzvdy-m0-s12-evidence` |
| #226 open | `codex/arbitration-main-g19-20261120` | `6937cb01c3` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #242 open | `codex/browser-funding-continuation-g37-20261120` | `00efff307b` | `codex/pr242-payout-readiness-diagnostics-20261122` |
| #282 open | `codex/claims-freshness-20261127` | `86268e6516` | `claude/compassionate-turing-efv38b` |
| #230 open | `codex/courier-main-g19-20261120` | `16a6253392` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #266 open | `codex/current-target-startup-recovery-20261124` | `9ec69f24c7` | `claude/compassionate-turing-efv38b` |
| #265 open | `codex/current-target-unsigned-staging-consolidation-20261124` | `236c38d674` | `claude/compassionate-turing-efv38b` |
| #255 open | `codex/docs-binding-preflight-20261123` | `b403d3bcb7` | `claude/compassionate-turing-efv38b` |
| #283 open | `codex/docs-main-binding-20261127` | `e368f6de79` | `claude/compassionate-turing-efv38b` |
| #246 open | `codex/eip1271-native-acceptance-recovery-20261123` | `233a66a7c2` | `audit/eip1271-negative-oracle-20261123`, `audit/eip1271-execution-fault-negative-control-20261123`, `claude/compassionate-turing-efv38b` |
| #238 open | `codex/generic-share-continuation-g30-20261120` | `1c658181fb` | `codex/startup-compatibility-continuation-g31-20261120`, `codex/browser-sharing-startup-acceptance-20261121`, `codex/solana-prepared-funding-continuation-g32-20261120` |
| #296 open | `codex/lifecycle-evidence-consistency-20261202` | `37f0eb2964` | `claude/compassionate-turing-efv38b` |
| #225 open | `codex/liquidity-main-g19-20261120` | `edcfe45009` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #231 open | `codex/meetup-main-g19-20261120` | `efc1e3f09e` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #241 open | `codex/native-funding-consolidation-g34-20261120` | `29491c2842` | `codex/browser-funding-continuation-g37-20261120`, `codex/pr242-payout-readiness-diagnostics-20261122` |
| #193 open | `codex/optional-arbitration-20261119` | `f7bd867bc1` | `codex/arbitration-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #195 open | `codex/optional-courier-20261119` | `8ff5f5c23d` | `codex/courier-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #192 open | `codex/optional-liquidity-20261119` | `0fb8452cb3` | `codex/liquidity-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #196 open | `codex/optional-meetup-20261119` | `4bc4c7e283` | `codex/meetup-main-g19-20261120`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #197 open | `codex/optional-privacy-controls-20261119` | `86952b1ccc` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #194 open | `codex/optional-privacy-policy-20261119` | `a419b420dc` | `fix/optional-privacy-policy-drain-20261125`, `codex/privacy-policy-isolation-20261127`, `codex/optional-composition-evidence-g8-20261120` |
| #191 open | `codex/optional-proof-inputs-20261119` | `61f0c6c05d` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #199 open | `codex/optional-proof-jobs-20261119` | `e7e1aa9007` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #198 open | `codex/optional-stealth-20261119` | `8e46f3ccf6` | `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120`, `codex/optional-corrected-evidence-g9-20261120` |
| #252 open | `codex/preserve-startup-recovery-guidance` | `5de3606ed0` | `codex/current-target-startup-recovery-20261124`, `claude/compassionate-turing-efv38b` |
| #229 open | `codex/privacy-controls-main-g19-20261120` | `4a8f7bb02d` | `codex/optional-privacy-controls-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #284 open | `codex/privacy-policy-isolation-20261127` | `8226312092` | `claude/compassionate-turing-efv38b` |
| #227 open | `codex/privacy-policy-main-g19-20261120` | `7740f4d67a` | `codex/optional-privacy-policy-20261119`, `fix/optional-privacy-policy-drain-20261125`, `codex/privacy-policy-isolation-20261127` |
| #224 open | `codex/proof-inputs-main-g19-20261120` | `e1bf579169` | `codex/optional-proof-inputs-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #228 open | `codex/proof-jobs-main-g19-20261120` | `ded1952e50` | `codex/optional-proof-jobs-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #256 open | `codex/qr-recovery-accessible-help-20261124` | `d9428598ef` | `claude/compassionate-turing-efv38b` |
| #297 open | `codex/relay-deletion-delivery-20261202` | `af6c78c260` | `claude/compassionate-turing-efv38b` |
| #253 open | `codex/restore-current-unsigned-staging` | `ae4d49bf03` | `codex/current-target-unsigned-staging-consolidation-20261124`, `claude/compassionate-turing-efv38b` |
| #237 open | `codex/retention-preview-continuation-g29-20261120` | `33232f62dc` | `codex/generic-share-continuation-g30-20261120`, `codex/startup-compatibility-continuation-g31-20261120`, `codex/browser-sharing-startup-acceptance-20261121` |
| #287 open | `codex/semaphore-lock-regression-20261127` | `ba81f6b47d` | `archive/semaphore-v4-research-20261128` |
| #240 open | `codex/solana-prepared-funding-continuation-g32-20261120` | `7bd5cf595b` | `codex/native-funding-consolidation-g34-20261120`, `codex/browser-funding-continuation-g37-20261120`, `codex/pr242-payout-readiness-diagnostics-20261122` |
| #239 open | `codex/startup-compatibility-continuation-g31-20261120` | `708a3a2bc1` | `codex/browser-sharing-startup-acceptance-20261121`, `codex/solana-prepared-funding-continuation-g32-20261120`, `codex/native-funding-consolidation-g34-20261120` |
| #232 open | `codex/stealth-main-g19-20261120` | `a99141d51a` | `codex/optional-stealth-20261119`, `codex/optional-composition-evidence-g8-20261120`, `codex/optional-complete-evidence-g10-20261120` |
| #292 open | `codex/trade-draft-presentation-recovery-20261128` | `1cb69e00c1` | `claude/compassionate-turing-efv38b` |
| #264 open | `docs/d3-owner-runbook-status-20261124` | `82b72b3635` | `claude/compassionate-turing-efv38b` |
| #263 open | `docs/s12-spec-oracle-reproduction-20261124` | `28a6bb0277` | `claude/compassionate-turing-efv38b` |
| #294 open | `docs/solana-localnet-lifecycle-status-20261130` | `593dfcff99` | `claude/compassionate-turing-efv38b` |
| #275 open | `docs/solana-terms-signing-comment-20261126` | `9dfef1b642` | `claude/compassionate-turing-efv38b` |
| #295 open | `feat/github-pages-functional-demo` | `32cb59d993` | `claude/compassionate-turing-efv38b` |
| #258 open | `feat/opt-in-session-screen-counts` | `26127d310e` | `claude/compassionate-turing-efv38b` |
| #248 open | `fix/evm-abort-signal-hook-hardening-20261123` | `4fc269e4fe` | `claude/compassionate-turing-efv38b` |
| #247 open | `fix/evm-execution-admission-hardening-20261123` | `3f23c774b2` | `fix/evm-abort-signal-hook-hardening-20261123`, `claude/compassionate-turing-efv38b` |
| #280 open | `fix/optional-module-admission-20261127` | `e605ae26cc` | `claude/compassionate-turing-efv38b` |
| #273 open | `fix/optional-privacy-policy-drain-20261125` | `5b07451370` | `codex/privacy-policy-isolation-20261127`, `claude/compassionate-turing-efv38b` |
| #291 open | `integration/settings-endpoint-details-nov28` | `14037f94f9` | `claude/compassionate-turing-efv38b` |
| #155 open | `nodata/youthful-maxwell-uwy8hx-b4-intake` | `ad4c7d9acb` | `codex/semaphore-archival-intake-20261128` |
| #270 open | `test/favorites-foreign-preference-restore-oracle-20261125` | `42def54e79` | `claude/compassionate-turing-efv38b` |
| #268 open | `test/favorites-fresh-key-restore-browser-20261125` | `05664b3d1e` | `test/favorites-native-two-document-conflict-20261125`, `claude/compassionate-turing-efv38b` |
| #269 open | `test/favorites-native-two-document-conflict-20261125` | `b93a431a49` | `claude/compassionate-turing-efv38b` |
| #272 open | `test/favorites-persistence-replacement-20261125` | `00838f9308` | `claude/compassionate-turing-efv38b` |
| #267 open | `test/favorites-readonly-browser-regression-20261125` | `8fbe66e965` | `test/favorites-fresh-key-restore-browser-20261125`, `test/favorites-native-two-document-conflict-20261125`, `claude/compassionate-turing-efv38b` |
| #271 open | `test/native-mixed-favorites-restore-20261125` | `7c70384031` | `claude/compassionate-turing-efv38b` |
| #261 open | `test/pr257-browser-persistence-20261124` | `5a13625db7` | `claude/compassionate-turing-efv38b` |
| #254 open | `test/s07-d9-identical-approval-restart-20261124` | `4f271a2692` | `claude/compassionate-turing-efv38b` |
| #262 open | `test/s07-pending-exit-review-restore-20261124` | `6640db4212` | `claude/compassionate-turing-efv38b` |
| #257 open | `test/s07-saved-review-backup-retention-20261124` | `75e0b0430f` | `test/pr257-browser-persistence-20261124`, `claude/compassionate-turing-efv38b` |
| #260 open | `test/s08-retained-backup-origin-outage-20261124` | `f3b0d907ed` | `test/native-mixed-favorites-restore-20261125`, `claude/compassionate-turing-efv38b` |
