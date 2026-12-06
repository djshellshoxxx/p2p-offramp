# Branch/PR patch inventory — revision 2 (2026-12-06T07:31:04Z)

**Status: source evidence, not a work or closure ledger.** The canonical ledger stays authoritative: `docs/engineering/CONSOLIDATION_HANDOFF.md` and `LEDGER.md`, plus the newest #245 checkpoint ([comment 7360886350](https://github.com/djshellshoxxx/p2p-offramp/pull/245#issuecomment-7360886350), 2026-12-02T22:34:54Z). Acceptance classes (accepted / superseded / held / archived) live there, not here. ReleaseEnabled=0.

## Snapshot binding
- Captured: `2026-12-06T07:31:04Z`
- Base: `origin/main` `6b4166dee6f4240f2116e6cd1c371a2ca6c677cc`
- Scope: 312 remote branches, **non-main** (313 refs incl. main).
- Per branch in `inventory-2026-12-06-r2.json`: exact `tip_sha`, `merge_base`, ahead/behind, every unmatched commit SHA with its stable patch-id, PRs with head SHAs.
- Reproduce: `git cherry <base> <tip>` then `git show <commits> | git patch-id --stable`.
- Revision 1 (`inventory-2026-12-06.md/.json`, published in `a1e42b0`) is kept unchanged as the pre-correction snapshot. It was computed while this PR's branch tip was `ec4f69d`; in revision 2 that branch's tip is the publication head, so its own row differs.

## Classes (candidates only)
- `ancestor-of-main`: ahead=0; tip is an ancestor of main (exact ancestry).
- `patch-equivalent-candidate`: ahead>0, but every commit has a patch-id-equal commit on main. **Not** proof of ancestry or of final-tree inclusion.
- `patch-contained-candidate`: unmatched patch-ids all appear in another branch (`contained_in`), which may itself be unmerged (e.g. `claude/compassionate-turing-efv38b`).
- `unmatched-patches`: patch-ids found on no other branch. **54 is not the count of remaining accepted features**: squash merges, rebases and old merge bases inflate it.

Never close a branch or PR from these counts alone. Ordered stacks, lane ownership, D7/D8 gates apply per item. Held/archived lanes (#155, #263, #281, #287, #290, #295) and separately owned audit PRs #184–#186 are excluded from action.

## Totals
- unmatched-patches: 54
- patch-contained-candidate: 123
- ancestor-of-main: 132
- patch-equivalent-candidate: 3
- Branches with an open PR: 100 (distinct open PR numbers: 101)

## unmatched-patches

| branch | tip | unmatched | PRs |
|---|---|---|---|
| `claude/loving-einstein-xgzvdy-journey` | `4c5d01c639` | 100 | #35 open |
| `integration/p2p-consolidated-20261109` | `fa28a37025` | 94 | #61 merged |
| `claude/loving-einstein-xgzvdy` | `b89a87a3f7` | 93 | #28 open |
| `claude/compassionate-turing-efv38b` | `f2157ba9f9` | 79 | - |
| `codex/pr242-payout-readiness-diagnostics-20261122` | `2acdaa3714` | 74 | #244 open |
| `docs/spec-readiness-and-foundations` | `6b6004bdf3` | 61 | #2 merged |
| `chatgpt/zero-codex/d9-restored-race-20261111` | `e8afa6af3d` | 47 | #93 closed |
| `claude/vibrant-cray-ny4gum` | `a45e932a37` | 46 | #81 open #56 open |
| `chatgpt/zero-codex/audit-evm-schema-20261110` | `353b3d18ee` | 30 | #67 closed |
| `chatgpt/zero-codex/qualify-pr61-20261110` | `a1930a3596` | 30 | #66 closed |
| `claude/loving-einstein-xgzvdy-m0-s12-evidence` | `494703e837` | 28 | #48 open |
| `codex/browser-sharing-startup-acceptance-20261121` | `9a321395d8` | 27 | #243 open |
| `feat/custodial-ledger-foundation` | `52e6987e77` | 16 | - |
| `claude/loving-einstein-xgzvdy-s12-evidence` | `001c31cc86` | 12 | - |
| `claude/recovery-consolidation` | `7586b5fd0a` | 11 | #11 merged |
| `parallel/localization-blank-warning-20261113` | `718208880b` | 11 | #100 closed |
| `codex/optional-complete-evidence-g10-20261120` | `cf827ee5a8` | 10 | - |
| `codex/optional-corrected-evidence-g9-20261120` | `8af4dbc2b6` | 10 | - |
| `codex/optional-current-core-evidence-g11-20261120` | `db531cb03a` | 10 | - |
| `codex/consolidation-handoff-20261119` | `45420ed6dc` | 9 | #200 open |
| `codex/solana-payout-docs-20261109` | `7e8d571ae3` | 7 | #57 closed |
| `docs/lean-release-handoff-2026-10-24` | `474f0505a4` | 7 | #6 merged |
| `integration/local-solana-seller-funding-20261128` | `6c03306454` | 7 | #290 open |
| `chatgpt/zero-codex/docs-wiki-status-20261119-108` | `4eead2af05` | 6 | #178 open |
| `claude/friendly-dijkstra-nsi310` | `bd26833555` | 6 | #65 closed |
| `docs/solana-cancellation-retention-proposal-20261127` | `209f8d18fc` | 6 | #281 open |
| `claude/relaxed-allen-n4whaq` | `a1e42b013e` | 5 | #298 open |
| `claude/p2p-offramp-evm-escrow-vc7stk` | `1d3f59a947` | 4 | #159 open #84 merged |
| `nodata/youthful-maxwell-uwy8hx-b4-governance` | `7a60893c4c` | 4 | #156 open |
| `claude/p2p-offramp-consolidation-k5h13u` | `d8c56d7ddc` | 3 | #142 open |
| `claude/p2p-offramp-prompt-lqcgno` | `25a0198738` | 3 | #64 closed |
| `codex/completion-20261116` | `88f9e40bbf` | 3 | #120 merged |
| `nodata/youthful-maxwell-uwy8hx-b2-courier` | `636a3372cf` | 3 | #146 open |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-jobs` | `8decf7f95f` | 3 | #162 open |
| `archive/semaphore-v4-research-20261128` | `ba81f6b47d` | 2 | - |
| `codex/semaphore-archival-intake-20261128` | `01c8344775` | 2 | #288 merged |
| `codex/setup-autonomous-agent-20261104` | `54e632f8f4` | 2 | #51 merged |
| `docs/consolidation-20261119` | `25edde7b6f` | 2 | #176 open |
| `docs/offramp-research-tools-execution-plan-20261106` | `0f1792f589` | 2 | - |
| `review/codebase-security-20261104-94554ec` | `6e9c0c5ea8` | 2 | #31 closed |
| `chatgpt/zero-codex-continuation-spec-20261109` | `62c6c14539` | 1 | #63 closed |
| `chatgpt/zero-codex/docs-collaboration-20261117` | `e21a58e6a4` | 1 | #131 closed |
| `chatgpt/zero-codex/docs-python-baseline-20261116` | `75a5e35b56` | 1 | #129 closed |
| `claude/compassionate-gauss-uyhfih` | `970ac80f08` | 1 | #116 closed |
| `claude/quirky-knuth-3s6ysy` | `2f839b1276` | 1 | #27 closed |
| `fix/lab-dockerfile-frontend-20261204` | `a826940747` | 1 | #299 open |
| `integration/browser-mvp-20261118` | `823f5d3b8a` | 1 | #168 closed |
| `nodata/youthful-maxwell-uwy8hx-b2-arbitration` | `f4840d46c3` | 1 | #147 open |
| `nodata/youthful-maxwell-uwy8hx-b2-liquidity` | `f03ebbfb39` | 1 | #145 open |
| `nodata/youthful-maxwell-uwy8hx-b2-meetup` | `6a7e8d709f` | 1 | #163 open |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-controls` | `30a38a607a` | 1 | #160 open |
| `nodata/youthful-maxwell-uwy8hx-b2-privacy-policy` | `7c1f3441fc` | 1 | #148 open |
| `nodata/youthful-maxwell-uwy8hx-b2-proof-inputs` | `0b681ed423` | 1 | #144 open |
| `nodata/youthful-maxwell-uwy8hx-b2-stealth` | `1d78c89bb6` | 1 | #161 open |

## patch-equivalent-candidate

- `chatgpt/zero-codex/g25-public-endpoint-regression-20261110` `e0a9033158` ahead=1 #79 closed
- `chatgpt/zero-codex/http-buffer-lifecycle-20261110` `5f2381ab42` ahead=1 #80 closed
- `chatgpt/zero-codex/registry-concurrency-20261110` `a213166ea8` ahead=1 #78 closed

## Open-PR branches that are patch-contained-candidates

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
