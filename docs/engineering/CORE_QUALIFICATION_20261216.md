# Core qualification and owner decision packet — 2026-12-16

Scope: core protocol, financial integrity, EVM/Solana lifecycle, dependencies, CI. UX is out of scope.
`ReleaseEnabled=0` is unchanged. Only localnet and synthetic data were used. Nothing was deployed.
This is an AI-assisted review. It is not an independent professional audit.

## 1. Baseline

| Item | Value |
| --- | --- |
| main inspected | `c267e79c9e30e8ca78ca59614880da293e6b192f` |
| main after this pass | `cfc57e87eacb37c4a46ed3b1f6304ec90f490d88` (#319 merged) |
| Toolchain | Node 24.22.3 / npm 11.19.1 (`/opt/node24`), matching CI `node-version: '24'` |
| `npm test` on `c267e79` | 2,953 tests: 2,952 pass, 0 fail, 1 skip (existing Foundry-dependent skip) |
| `npm test` on `c267e79` + #319 | 2,970 tests: 2,969 pass, 0 fail, 1 skip. `npm run typecheck`: exit 0 |
| Not available locally | `anvil`/`forge`, `solana-test-validator`. No native chain test was run in this pass; native evidence below is hosted CI only |
| Branch protection | `main` unprotected, no rulesets (`gh api .../branches/main`). D8 Option 2 is accepted policy, but its settings are not applied |
| Context7 | Unavailable in this session (needs authorization). Library facts were taken from the lockfiles and `npm audit` instead |

## 2. Actions taken

| Action | Evidence |
| --- | --- |
| **Merged #319** (deterministic property/fuzz suites for financial invariants, schema parsers and escrow ABI) | Tier A: three added test files only. Base equalled main and 16/16 hosted checks were green (Mergify neutral). Each file passed 3/3 runs (seeded Mulberry32; no `Math.random`/`Date.now`). Four source mutations each made a test fail and were reverted: `trade-terms.ts:193` `>=`→`>`, the U128 bound, `PayoutDeferred` amount +1, and `Withdrawn` amount masked to 64 bits. An independent verifier re-ran the tests and reproduced mutation M1. |
| Re-ran #320 `local-trade` failed job | Run 49443101573, attempt 2: **passed** (§4). |
| Prepared F1 fix as a patch stacked on #296; owner chose option (a) | See §5. Full suite green with the patch. Not pushed to #296: Tier C, and that branch is outside this session's scope. |

## 3. PR qualification summary (current heads)

| PR | Head | Tier (D8 by path) | Hosted checks | Local / independent result | Recommendation |
| --- | --- | --- | --- | --- | --- |
| #319 | `923d2ee` | A | green | Qualified and independently confirmed | **Merged** |
| #317 CI hardening | `8ab12da` | **C** (`security/DEPENDENCY_EVIDENCE.md` is under `security/**`) | 17/17 green | Path filters cannot skip required jobs. `persist-credentials: false` on all 18 checkouts. `contents: read`. No `pull_request_target`; no unpinned actions; YAML parses | Owner approval. First resolve the unexplained `cryptography` 50.0.2→50.0.0 edit: `scripts/tests/requirements-crypto.txt` pins 50.0.0, while `packages/storage/test/fixtures/vault-python-v1.json` and `docs/handoffs/SESSION_STATUS.md:459` say 50.0.2 |
| #316 root `ws` override 8.23.2 + viem pin | `e953124` | B (root manifest/lock) | green | `ws` resolves to a single version; no other dependency changed in the lock; registry integrity matches lock SRI | Merge once the Tier B automated review pass is recorded |
| #315 escrow-evm `ws` override | `225fd3c` | C | green | Same checks as #316 pass | Owner approval, then merge |
| #318 dependabot `ws` 8.23.0 (relay-transport intake) | `57bcf9f` | C (`security/**`) | green | 8.23.0 breaks the immutable intake evaluation bindings (`pins.json`, `evaluation.test.mjs`). The owner's 2026-12-15 comments say 8.23.0 misses two newer advisories; that claim is unverified here, because `npm audit` shows none for 8.23.0 | **Close as insufficient / supersede** with an 8.23.2 intake re-evaluation |
| #296 EVM contradictory inclusion evidence | `d296b3a` | C | green | 46/46 focused tests pass. The fix is correct: body/receipt block, hash and index must agree; receipt from/to are checked; successor proofs are checked. One pre-existing defect remains (F1, §5) | Owner approval. Apply the F1 patch after #296 or within it |
| #320 EVM prompt binding + signing deadlines | `966615e` | C (draft) | green after rerun | 10/10 focused tests pass. A send is forwarded only when it JSON-matches the reviewed `walletRequests[next]`, one-shot, and is revoked on `accountsChanged`/`chainChanged`/`disconnect`. No path to an unintended transaction was found | See §4 |
| #305 Solana signed non-cancellation + send port | `423ced6` | C | green | The invariant holds and is stronger than stated: a signed intent can never become `cancelled`. Constructor change breaks the 4-argument callers in #300, #290 and #281 | Merge **after** #301 with the fixture fix (§6) |
| #301 Solana lossy-intent symmetry | `7c5731b` | C | green | Logic is correct. chain-solana tests on main+301: 328/328 | Merge **before** #305 |
| #300 Solana refund/payout race | `ceaa09a` | C | green | 35/35 tests on main+300. **Superseded by #290**: commit `8bfe3d6` carries the same reconcile-after-read fix and the same test file | Close in favour of #290, or merge only if #290 is dropped |
| #290 native SOL funding + finalized recovery | `dffa503` | C | green | Text conflicts with #305 (`controller.ts`, `compose.ts`) and #300. Its tests use the 4-argument constructor | Rebase onto #305 |
| #281 Solana journal migration + cancellation retention | `24e41b1` | C | green | Text conflicts with #305 and #290 (`client-run.mjs`, `compose.ts`, `submit.ts`, `localnet.ts`) | Rebase after #290 |
| #311 native retention / deferred payout / reorg scenarios | `66a5ab4` | A (test + spec) | green | Merges cleanly onto main and in the Solana chain | Tier A; mark ready, then merge |
| #294 Solana localnet docs | `593dfcf` | A (draft) | `program` red | The failure is a flaky Solana browser test (disabled "Review separate payout" button). The same signature appears on main push `1818b06` | Rerun the job; merge when green |
| #309 signed-update browser qualification | `d840e06` | C (draft) | foundation lab red | The failure was pre-existing on main (`05644f3`, 2026-12-09) and is fixed on main since. The PR is 120 commits behind | Rebase and rerun |
| #306 restart doc | `2055a69` | A (draft) | green | Not re-reviewed in this pass | Owner of the doc to mark ready |
| #302 forge SHA-256 pin | `bb964d8` | C (comments say held) | green | Not re-run in this pass | Owner approval |
| #239, #231, #229 | — | B (optional modules per D7) | green | Not reviewed. They are lower priority than core under D7 | Deferred |

All claimed hosted evidence on the Solana PRs is bound to their current heads but was computed against older main. None is qualified against current main, and none of these PRs has a GitHub review.

## 4. #320 `local-trade` failure

The failing step is `test:localnet:browser`: `Timed out: external wallet connection` at `scripts/test-localnet-browser.mjs:90`, via `:203`, which is `connect(restored)` after backup restore. Earlier steps pass. The PR changes only the bridge's `beginReview` action/method matrix, a post-sign expiry rejection, and a catch that clears the approval. The `eth_requestAccounts` path is textually unchanged. The root cause is **not established**; the triage worker could not reproduce it locally because `anvil` is not installed. If it fails again, bisect the three bridge hunks with wallet-account diagnostics added to `connect()`.

**Rerun result:** attempt 2 of `local-trade` (job 153202729606) at the same head `966615e` **passed**. The first failure was an intermittent timeout in the unchanged connect-after-restore path, not a demonstrated regression. It remains a flake risk in `scripts/test-localnet-browser.mjs` (wait for wallet idle before the Connect click). #320 is still a Tier C draft owned by its author and needs written owner approval.

## 5. Defect F1 — missing receipt resolved as terminal `replaced` (pre-existing; Tier C)

Location: `packages/domain/src/tx-lifecycle.ts`, `reconcile()`. Present on main (`:398`) and unchanged by #296.

The defect needs a recorded hash, a provider that returns `null` for the receipt, and a consumed nonce (`latestCount > nonce`). In that case the branch `if (hash !== null) outcome = 'replaced'` runs before any escrow-effect check, and `journal.authorizeTerminal` is called. If the escrow already shows **this** intent's effect, the evidence is contradictory, yet an omission by an untrusted provider resolves it optimistically into a terminal label.

Severity is low-medium. Two independent reviewers agree on this rating. It requires a lying or lagging provider, and `prepare`'s `expectedEscrowState` gate still blocks duplicate fund or release. However, it lets a successful fund or release be recorded as `replaced`, which corrupts the durable financial record and the receipts that recovery relies on.

**Proposed patch:** [patches/F1-tx-lifecycle-omitted-receipt-on-pr296.patch](patches/F1-tx-lifecycle-omitted-receipt-on-pr296.patch). It is made against #296 head `d296b3a`, applies cleanly there, and was not pushed.

- **Behavior.** On the hash-recorded, nonce-consumed branch, if the escrow shows this intent's effect and no journal successor has a canonical successful receipt at the same nonce, the outcome is `pending` instead of `replaced`. `authorizeTerminal` is not called. The next reconcile can still move the intent to `confirmed`, `finalized` or `reorged`. Approve (no escrow effect) is unchanged, and so are the hashless, receipt and latched branches.
- **Why `pending` and not `INTEGRITY_FAILURE`.** A missing receipt plus a visible escrow effect fits a lagging provider. It is not a provable internal contradiction, and this file keeps `INTEGRITY_FAILURE` for those. `pending → pending` is a legal transition.
- **Tests (TDD).** Two new tests: "F1: an omitted receipt for a recorded hash never retires a fund or release to replaced while the escrow shows its effect" (covers fund and release; it failed before the fix) and the control "an omitted receipt with a consumed nonce and no escrow effect still resolves to replaced".

  | Run | Focused (tx-lifecycle + evm-submit) | Full suite |
  | --- | --- | --- |
  | #296 as is | 46 pass / 0 fail | 2,530 pass / 0 fail / 1 skip |
  | New tests, no fix | 47 pass / 1 fail | 2,531 pass / 1 fail / 1 skip |
  | With fix | 47 pass / 1 fail | 2,531 pass / 1 fail / 1 skip |

  `npm run typecheck` exits 0.
- **Owner decision recorded (2026-12-16): option (a).** An out-of-journal wallet speed-up is indistinguishable on chain from a provider hiding our receipt. Such an intent now stays `pending`, holding its nonce, until a journal successor with a canonical receipt explains it. The patch updates the `speedUp=true` assertion of `tx-lifecycle.test.mjs:304`, "replaced: the recorded nonce was used by a different transaction; a successor must name it", to expect `pending`/`pending`, with a comment citing this decision. The `speedUp=false` iteration still expects `replaced`.
- **Final patch on #296 `d296b3a`:** focused tests 48/48 pass; full `npm test` 2,533 tests, 2,532 pass, 0 fail, 1 skip; `npm run typecheck` exit 0 (fresh `npm ci`, Node 24.22.3).

## 6. Owner decisions required (smallest set)

1. **Solana Tier C merge order.** No order merges all seven PRs cleanly. The largest clean set is `#301 → #294 → #311 → #300 → #305`. Recommended instead:
   1. Close #300 as superseded by #290.
   2. Approve and merge #301.
   3. Approve #305 together with a one-line fixture change in `packages/chain-solana/test/adapter.test.mjs:384-392`. The test currently builds `signed → cancelled`, which #305 forbids. The merge is textually clean, so whichever PR lands second goes red.
   4. Have #290 rebased onto #305 (4-argument → 5-argument `SolanaRecoveryController` constructor in its 6 test files), then approve it.
   5. Have #281 rebased after #290, then approve it.
2. **#296 + F1:** F1 behavior is decided (option a). What remains is written Tier C approval of #296, and a choice between folding the F1 patch into #296 or landing it as a follow-up after #296 merges.
3. **#317:** approve (Tier C because of `security/**`) once the `cryptography` version line is reconciled.
4. **#318:** close it, and authorize an 8.23.2 intake re-evaluation.
5. **#315 / #302:** written Tier C approvals. Both are qualified and green.
6. **Apply D8 Option 2 settings.** `main` currently accepts direct pushes. The seven required job names are verified to exist and to run on every PR.

## 7. Additional findings (not fixed; recorded for owners)

| Severity | Where | Finding |
| --- | --- | --- |
| low (latent) | `packages/chain-solana/src/adapter.ts` `toLaneAIntent` | A `signed` intent exports as V2 `prepared` with its signature nulled. A round trip re-imports it as own-unsigned `prepared`, and `recover()` would then cancel a possibly broadcast transaction, defeating the #305 invariant. The adapter is not wired into the runtime on main. Fix within #301's scope. |
| low | #305 `compose.ts` `createSolanaEscrowClient` | `sendRpc` is checked only to be an object other than `rpc`. Misordered arguments pass validation and fail only after the durable marker, leaving the state unknown. Also check that `sendTransaction` is a function. |
| low | `packages/chain-solana/src/intent.ts:129` | Legacy `cancelled` records that carry a signature stay terminal and are never re-observed. #305 adds no migration for them. |
| low (liveness) | `tx-lifecycle.ts` reconcile read order | The latest head is read before the receipt, and the escrow before both. A block mined between reads trips `INTEGRITY_FAILURE`. This fails closed. |
| low | `tx-lifecycle.ts:388-447` | Lifecycle `submit` has no review-freshness bound of its own. It relies on the controller's 30 s `REVIEW_MS`, the bridge deadline and the contract. |
| low (liveness) | `apps/web/src/localnet/wallet-bridge.ts:66-68` | The bridge discards an `eth_sendTransaction` hash on a generation change, contrary to its comment. The lifecycle maps this to `BROADCAST_UNKNOWN`, which is safe, but a hashless `approve` stays pending forever. |
| nit | `packages/wallet/test/escrow-abi-fuzz.test.mjs:443` (#319) | The "conservation" test checks decode fidelity against a ledger built in the test, not a production invariant. |
| docs | `docs/engineering/feature-matrix.json`, `FEATURE_MATRIX.md`, `FEATURE_COMPLETION_TRACKER.md` | 2.5–7 weeks stale. They cite merged PRs (#179, #183, #187, #155, #266, #292, …) as open or missing, and F07 "Implemented" conflicts with `tasks/todo.md:5-7`. See [CORE_COMPLETION_MATRIX_20261216.md](CORE_COMPLETION_MATRIX_20261216.md). |

## 8. Readiness

Release recommendation: **NO-GO**. `ReleaseEnabled=0` stays. The reasons:

- Owner trust roots (D2) are not set.
- No public-testnet qualification or physical-wallet matrix exists.
- Ten core Tier C PRs await written approval, and the Solana set needs reordering and rebasing.
- Branch protection is not applied.

Completion percentages are not given. The repository documents do not define measurable acceptance criteria for most areas, and the existing matrix is stale (see the matrix document).
