# Parallel engineering on 24 December 2026

The base is [main at `f860818bb8f9`](https://github.com/djshellshoxxx/p2p-offramp/commit/f860818bb8f914f3c894ef84f737cf16c6dd5dc5). The integration trunk is the branch `nodata/friendly-dirac-00uns2`: main, then [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) at `7f89d227e` merged unchanged (`31e7ceb00`), then [#334](https://github.com/djshellshoxxx/p2p-offramp/pull/334) at `85f89bee1` merged unchanged (`0fa4c2be5`), then one `--no-ff` merge per lane branch in dependency order. This is a development candidate. `ReleaseEnabled=0` remains in force. Nothing here is authorized to merge to main: D8 Tier C lanes need written owner approval and an independent review, and a green check does not replace an owner hold.

This ledger is the shared record for the 24 engineering lanes and four consolidation teams. The machine-readable copy is [`PARALLEL_ENGINEERING_20261224.json`](PARALLEL_ENGINEERING_20261224.json). Both are regenerated at every milestone.

## Truth at intake and what changed since

- [#325](https://github.com/djshellshoxxx/p2p-offramp/pull/325) merged on 22 December 2026 as `84323b56`. Its head `codex/core-completion-20261220` at `eb1258724` is frozen and was not modified. Main then advanced through [#329](https://github.com/djshellshoxxx/p2p-offramp/pull/329), [#330](https://github.com/djshellshoxxx/p2p-offramp/pull/330), [#331](https://github.com/djshellshoxxx/p2p-offramp/pull/331) and [#332](https://github.com/djshellshoxxx/p2p-offramp/pull/332).
- Open at intake: [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) (draft, merges cleanly to main), [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) (conflicting, superseded), [#295](https://github.com/djshellshoxxx/p2p-offramp/pull/295), [#328](https://github.com/djshellshoxxx/p2p-offramp/pull/328) (draft, based on the branch of closed #327), [#176](https://github.com/djshellshoxxx/p2p-offramp/pull/176), [#142](https://github.com/djshellshoxxx/p2p-offramp/pull/142), and the historical journeys [#48](https://github.com/djshellshoxxx/p2p-offramp/pull/48), [#46](https://github.com/djshellshoxxx/p2p-offramp/pull/46), [#45](https://github.com/djshellshoxxx/p2p-offramp/pull/45), [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43), [#42](https://github.com/djshellshoxxx/p2p-offramp/pull/42), [#40](https://github.com/djshellshoxxx/p2p-offramp/pull/40), [#35](https://github.com/djshellshoxxx/p2p-offramp/pull/35), [#28](https://github.com/djshellshoxxx/p2p-offramp/pull/28), [#26](https://github.com/djshellshoxxx/p2p-offramp/pull/26).
- The donor pull requests #296, #322, #320, #311, #246, #249, #250, #301, #305, #281, #290, #300, #244, #240, #241, #242, #294, #275, #239, #243, #309, #302, #317, #315, #316, #312 and #255 were closed unmerged on 22 December as superseded by #325. Each was still compared with main; see the consolidation ledger.
- The one red check on [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) (job `program`, step for the Worker encrypted Solana recovery and real-time refund) was the runner running out of disk during the real-time refund wait, after which the validator stopped. It was not a code defect. Lane 23 addresses the disk use.
- Main has no branch protection.
- The remote had 321 branches. Against main: 179 are ancestors, 8 have their content in main, 2 are patch-equivalent, 27 were merged and then diverged, and 105 are residual. The 132 non-trivial branches were triaged into 19 families.
- No Docker daemon is available in the engineering environment. The devcontainer image was not built and no container check is claimed.
- The engineering checkout was shallow at intake. Full history was fetched before the documentation and governance gates were run.
- Hosted GitHub Actions started running again on 24 December 2026 (between 15:06Z and 15:41Z). Before that no job had started since 2026-12-22T00:58Z, so main at the base commit never had a real hosted run.
- A concurrent engineering session opened [#334](https://github.com/djshellshoxxx/p2p-offramp/pull/334) (`nodata/stoic-dijkstra-onzcpk`, 100 commits, 119 files) on 24 December. It ports [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326)'s content (43 of its 45 files; it leaves out `.github/workflows/pages-demo.yml` and the README section) and adds a completion round, recorded in [`COMPLETION_ROUND_20261224.md`](COMPLETION_ROUND_20261224.md). Its files overlap lanes 01, 03, 05, 06, 08, 09, 11, 13, 22 and 23. To avoid two competing lines the trunk now includes #334's head `85f89bee` merged unchanged as `0fa4c2be5`. This effort therefore depends on #334: if #334 changes, the trunk must merge the new head.
- The merge of #334 conflicted in 14 files (35 hunks), all because both branches carry #326's content. Every conflict was resolved to #334's version. The trunk tree at `0fa4c2be5` equals #334's tree plus #326's Pages workflow and README section plus this ledger.
- The first real hosted run of the trunk (`36d08468`) had one red check, `Build and qualify foundation lab`. Cause: the devcontainer pins Node 24.19.0, and six wallet tests depend on `AbortSignal.any()` behaviour that differs before Node 24.22. `packages/wallet/src/evm-execution.ts` is identical on main, so main fails the same way inside the container. Reproduced locally under Node 24.19.0 (3917 pass, 6 fail). #334's commit `343cabd0` fixes it; with it the trunk passes 4201 of 4201 under Node 24.19.0 and 24.24.0, and the hosted check is green on `0fa4c2be5`.
- Wave 1 was stopped by an account usage limit on 24 December at about 15:10Z, with 17 sub-agent sessions cut off. Six stages had an independent approval by then. Work that was implemented but not reviewed, or interrupted, was not counted as verified: wave 1R ports each lane onto the new trunk and reviews it again.
- The owner's hold of 20 December on #326 (no integration that introduces automatic Pages publication until an approved non-deploying configuration or explicit deployment authority) still stands. #326's workflow uploads and deploys only on a manual dispatch on main. The trunk replaces it with lane 23's checks-only variant, which has no upload or deploy step and requests no Pages permission; the choice of configuration is still the owner's.
- Issue [#130](https://github.com/djshellshoxxx/p2p-offramp/issues/130) (workflow runs queued indefinitely with zero jobs) was reviewed at intake on 24 December 2026 (lane 23 scout): all 15 orphaned runs report completed with conclusion cancelled. A cancelled run is not counted as verification anywhere in this ledger. The issue is still open; closing it is the owner's step.
- Hosted CI on the trunk at `0fa4c2be5` finished on 25 December 2026 at 00:51Z: 17 checks succeeded, including `Build and qualify foundation lab` and the Solana `program` job (70 minutes); `deploy` was skipped (it could only run on a manual dispatch on main) and the merge-queue check was neutral.
- Lanes 13, 04 and 09 were integrated on 25 December 2026 after independent approval, which makes fourteen lane branches in the trunk (01, 04, 06, 09, 10, 11, 11b, 13, 15, 16, 19, 22, 23, 24). Lane 05 (stage 05-R1 approved, 05-R2 and 05-R3 in work) and lane 14 are not in the trunk.
- Chat can still block an exit on the trunk. Stage 14-R1 reproduced it, and its reviewer confirmed it: release and refund are refused with `BUSY` behind a queued or stuck chat proof check, `wallet.connect` waits on a stuck chat history, and a chat history over the limit fails the connect. This breaks the rule that a failed chat session must never prevent a valid release, refund or recovery action. The package part of the fix is under a second review. The controller part exists only as a patch proposal for the EVM hub: it changes behaviour (a chat error no longer fails refresh or connect) and no reviewer has approved it. It is the first stage planned on the EVM hub after lane 05.
- An independent reviewer examined the nine commits the coordinator made during integration and asked for changes: one major and six minor findings. Commit `5c3efbfd` closes four of them. The container guard pinned only part of `devcontainer.yml`, and twelve ways to switch the qualification off stayed green; the whole workflow is now pinned by a SHA-256 over its parsed form, and all twenty of the reviewer's mutations fail the policy test. `docs/PUBLIC_DEMO.md` now quotes the owner's hold word for word and names exactly what the Pages policy test refuses. The cast between the runtime and diagnostics error lists is replaced by a typed list. Two findings on the standalone EVM recovery tool are queued as FU-06-1. The last finding cannot be closed without rewriting history, so it is recorded here: the message of `d1c015ac` says that 33 of 33 tests in three governance suites passed, but on that commit alone one governance test fails (28 of 29; it passes from `fbfff88b` on); and the message of `79e08fa4` cites `c19ff449` where the commit is `c19ff444`.
- The first local gate run on `f6d732eb` reported four failures (`test:escrow`, `test:local-evm`, `test:sepolia:kit`, `test:sepolia:trade`). The cause was the integration worktree, not the source: the escrow sub-package was not installed, and forge had cloned the uninitialised Solidity submodules itself and written an untracked `contracts/evm/foundry.lock`, which the Sepolia kit correctly refused as a dirty source. With the worktree set up like the hosted jobs, all four pass on the same commit. The gate script now refuses to run on a worktree that is dirty or not set up.
- Lane 23 pins every job to the runner label `ubuntu-26.04`. The hosted job logs of `0fa4c2be5` show that `ubuntu-latest` already resolved to the image `ubuntu-26.04` (version 20261214.36.1), so the pin changes no image today. The published software list of that image names Google Chrome 159 but gives no install path, so the step that uses the preinstalled Chrome at `/opt/google/chrome/chrome` is proven only by the first hosted run of the new files. The step fails closed if the file is missing.

### Local verification of the starting points

| Check | Source | Result |
| --- | --- | --- |
| `npm run typecheck` | main `f860818b` | clean |
| `npm test` (Node 24.24.0) | main `f860818b` | 3906 tests: 3905 pass, 0 fail, 1 skipped |
| `forge test` in `contracts/evm` (forge 1.5.1, solc 0.8.30) | main `f860818b` | 92 of 92 pass in 7 suites |
| `npm run test:evm:local` (anvil) | main `f860818b` | 9 of 9 checks pass |
| `node scripts/test-vault-browser.mjs` (Chromium) | main `f860818b` | pass |
| `cargo build-sbf` of the Solana program (Agave 4.1.2, Anchor 1.2.2, `localnet` feature) | main `f860818b` | builds |
| Real-validator Solana client acceptance | main `f860818b` | not run at intake |
| `npm run typecheck` | main + #326 `31e7ceb0` | clean |
| `npm test` | main + #326 `31e7ceb0` | 3924 tests: 3923 pass. The one failure came from a symlinked dependency directory in the engineering worktree, which the build admission check refuses by design; that file passes 6 of 6 with a real dependency directory. A clean full run is repeated at integration. |
| Hosted CI | main, trunk | not run: account billing |
| Devcontainer image build | - | not run: no Docker daemon |
| `npm test`, Node 24.24.0 | first trunk `36d08468` | 3924 tests, 3924 pass |
| `npm test`, Node 24.19.0 (devcontainer pin) | first trunk `36d08468` | 3917 pass, **6 fail** (wallet AbortSignal tests), 1 skipped |
| Hosted CI | first trunk `36d08468` | 16 success, 1 failure (`Build and qualify foundation lab`) |
| `npm test`, Node 24.19.0 | trunk with #334 `0fa4c2be5` | 4201 tests, 4201 pass |
| `npm test`, Node 24.24.0 | trunk with #334 `0fa4c2be5` | 4201 tests, 4201 pass |
| `typecheck`, `check:boundaries`, `check:docs`, `check:docs:bindings`, `check:governance`, `check:specs`, `test:build-policy` (88) | trunk with #334 `0fa4c2be5` | pass |
| Hosted `Build and qualify foundation lab` | trunk with #334 `0fa4c2be5` | success |
| `typecheck`, `typecheck-proof-inputs`, `check-boundaries`, `check-docs`, `check-governance`, `check-specs`, `docs-bindings-pr-mode`, `build` | integrated trunk `f6d732ebd` | pass |
| `npm test`, Node 24.19.0 | integrated trunk `f6d732ebd` | 4368 pass, 0 fail, 0 skipped |
| `npm test`, Node 24.24.0 | integrated trunk `f6d732ebd` | 4368 pass, 0 fail, 0 skipped |
| Named test scripts: `test-specs`, `test-workflow-policy`, `test-tooling`, `test-build-policy`, `test-formal-unit`, `test-acceptance-cli`, `test-diagnostics`, `test-fuzz`, `test-evm-local`, `test-exchange-evm`, `test-eip1271-local`, `test-evm-viem`, `test-payment-preflight`, `test-evm-reconcile`, `test-recovery-evm`, `test-localnet-controller`, `test-localnet-erc20` | integrated trunk `f6d732ebd` | pass (exit 0 each) |
| `test-escrow-forge`, `test-local-evm`, `test-sepolia-kit`, `test-sepolia-trade` | integrated trunk `f6d732ebd` | pass on a second run on the same commit; the first run failed because the integration worktree was not set up like the hosted jobs (see the first section) |
| `typecheck`, `typecheck-proof-inputs`, `check-boundaries`, `check-docs`, `check-governance`, `check-specs`, `docs-bindings-pr-mode` | integrated trunk `2467c041a` | pass |
| `npm test`, Node 24.19.0 | integrated trunk `2467c041a` | 4483 pass, 0 fail, 0 skipped |
| Named test scripts: `test-specs`, `test-workflow-policy`, `test-tooling`, `test-build-policy` | integrated trunk `2467c041a` | pass (exit 0 each) |
| Every other gate of this local run (all gates not named above for this commit) | integrated trunk `2467c041a` | still running when this revision was written; the result goes into the pull request description and the next revision |

## Ownership rules

- One owner per file per wave. A lane may create or modify only the files in its stage manifest; everything else needs an interface request recorded in its handoff.
- Hub files are owned by the integration lane (lane 20): `apps/web/src/localnet/{controller.ts,LocalnetRoot.tsx,protocol.ts,validation.ts}` and `apps/web/src/solana-localnet/{controller.ts,SolanaLocalnetRoot.tsx,protocol.ts,validation.ts}`. A lane that needs them receives named regions and submits a patch proposal: minimal, additive edits in its own worktree. Only the integration lane lands proposals on the trunk, in a fixed order, resolving overlaps and re-running the tests.
- Registry files (`package.json` scripts, `apps/web/src/ui/locale/en.ts`, barrel `index.ts` files) are append-only for lanes and are merged by the integration lane.
- Lane branches are local (`lane/NN-slug`), each starting from a pinned commit. Only the trunk branch is pushed. No force-push, no history rewrite, no branch deletion.
- Lanes that touch only packages start from main so they stay separable from #326. Lanes that touch files #326 changes start from main plus #326.
- `contracts/**` is read-only for every lane. No lane signs, broadcasts, deploys, publishes or enables trading.
- Lanes run focused tests. The integration lane runs the full gates on the exact integrated source and reports only what it ran.
- Every stage is reviewed by an independent reviewer that did not write it. Blocker and major findings are fixed and reviewed again before integration. A stage that stays unresolved is not integrated.

## Lanes

Remaining work is the scout's estimate at intake, from code reading and executed probes. It is not a measured completion figure.

| Lane | Scope | Remaining at intake | Tracks and stages | Open work items |
| --- | --- | --- | --- | --- |
| 01 | EVM transaction-state reconciliation | 15% | 01-R1, 01-S1, 01c-S1, 01c-S2 | L01-1, L01-2, L01-3 |
| 02 | EVM escrow lifecycle | 12% | later wave | C02-02-1, C02-02-2 |
| 03 | Wallet authorization and signing | 12% | 03-S1, 03-S2, 05-R1, 05-R2, 05-R3, 05-S2 | L03-1, L03-2, L03-3, L03-4 |
| 04 | ERC-20 funding and allowance recovery | 7% | 04-R1, 04-S1 | C02-04-1 |
| 05 | Transaction cancellation and durable intent lifecycle (D9) | 12% | 05-R1, 05-S1 | L05-1, L05-2, L05-3 |
| 06 | Settlement, deferred credits and payout recovery | 35% | 06-R1, 06-S1, 06-S2, 06c-S1 | C02-06-1, C02-06-2, C02-06-3 |
| 07 | Solana transaction lifecycle | 8% | 08-S2, 09-R2 | L07-1 |
| 08 | Native SOL escrow | 12% | 08-S1, 09-R1 | L08-1 |
| 09 | Solana journal compatibility and recovery | 10% | 09-R1, 09-S1, 09c-S1 | L09-1 |
| 10 | Solana negotiation and SPL parity preparation | 80% | 10-S1, 10-S2 | L10-1, L10-2, L10-3 |
| 11 | Cross-chain state-machine consistency | 60% | 11-R1, 11-S1, 11b-R1, 11b-S1, 11c-S1, 11c-S2 | L11-1, L11-2, L11-3, L11-4, L11-5 |
| 12 | Bilateral negotiation (D1) | 10% | 14-S2 | C06-L12-W1, C06-L12-W2 |
| 13 | Discovery and relay | 18% | 13-R1, 13-S1, 13c-S1 | C06-L13-W1, C06-L13-W2, C06-L13-W3, C06-L13-W4 |
| 14 | Encrypted messaging | 25% | 14-R1, 14-S1 | C07-L14-1, C07-L14-2, C07-L14-3, C07-L14-4 |
| 15 | Manual fiat settlement | 15% | 15-S1 | C07-L15-1, C07-L15-2 |
| 16 | Encrypted vault | 8% | 16-R1, 16-S1, 16-S2, 16b-S1 | W16-1, W16-2 |
| 17 | Backup and disaster recovery | 25% | 09c-S2, 17-S1 | W17-1, W17-2, W17-3 |
| 18 | Independent financial exits | 20% | 18-S1 | C09-18-1, C09-18-2, C09-18-3, C09-18-4, C09-18-5 |
| 19 | Privacy | 8% | 19-S1 | C09-19-1 |
| 20 | Buyer and seller browser journeys | 9% | 15-S1, 15-S2 | C10-L20-W1, C10-L20-W2 |
| 21 | Mobile, wallet and offline | 15% | 09-S2, 15-S2, 21b-S1 | C10-L21-W1, C10-L21-W2, C10-L21-W3, C10-L21-W4 |
| 22 | Release trust | 6% | 22-R1, 22-R2, 22-S1, 22-S2, 22b-S1 | C11-22-1, C11-22-2 |
| 23 | Container and CI | 10% | 23-R1, 23-S1, 23b-S1, 23b-S2 | C11-23-1, C11-23-2 |
| 24 | Portable interfaces | 25% | 08-S1, 09-R1, 18-S2, 24-R1, 24-S1, 24b-S1, 24c-S1 | C12-1, C12-2, C12-3, C12-4, C12-5, C12-6 |

## Progress by lane

Counts are work items from the intake inventory. *Merged* means in the trunk after an independent approval. *Approved* means approved on its lane branch and waiting for integration. *In work* means implemented or under review, not yet approved. The last column scales the scout's intake estimate by the share of the lane's items that are not yet merged or delivered by #334, with equal weight per item. It is arithmetic on an estimate, not a measurement. Where the remaining scope is work the owner has not authorized, the intake figure is kept. Follow-up items found by reviews after intake are not part of the percentage; the last column names the ones still open for the lane.

| Lane | Scope | Items | Merged | Delivered by #334 | Approved | In work | Owner decision | Open | Remaining at intake | Remaining now (estimate) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | EVM transaction-state reconciliation | 3 | 2 | 0 | 0 | 0 | 0 | 1 | 15% | 5%; 3 follow-up items open (FU-01-1, FU-01-2, FU-01-3) |
| 02 | EVM escrow lifecycle | 0 | - | - | - | - | - | - | 12% | unchanged |
| 03 | Wallet authorization and signing | 4 | 0 | 0 | 1 | 1 | 0 | 2 | 12% | 12% |
| 04 | ERC-20 funding and allowance recovery | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 7% | 0% |
| 05 | Transaction cancellation and durable intent lifecycle (D9) | 3 | 0 | 0 | 1 | 0 | 0 | 2 | 12% | 12%; 2 follow-up items open (FU-04-1, FU-05-1) |
| 06 | Settlement, deferred credits and payout recovery | 3 | 2 | 0 | 0 | 0 | 1 | 0 | 35% | 12%; 1 follow-up item open (FU-06-1) |
| 07 | Solana transaction lifecycle | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 8% | 0% |
| 08 | Native SOL escrow | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 12% | 0% |
| 09 | Solana journal compatibility and recovery | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 10% | 0%; 1 follow-up item open (FU-09-1) |
| 10 | Solana negotiation and SPL parity preparation | 3 | 1 | 0 | 0 | 0 | 0 | 2 | 80% | unchanged: the remaining scope is owner-held |
| 11 | Cross-chain state-machine consistency | 5 | 3 | 0 | 0 | 1 | 0 | 1 | 60% | 24%; 1 follow-up item open (FU-11-1) |
| 12 | Bilateral negotiation (D1) | 2 | 0 | 0 | 0 | 0 | 0 | 2 | 10% | 10% |
| 13 | Discovery and relay | 4 | 2 | 0 | 0 | 0 | 0 | 2 | 18% | 9%; 2 follow-up items open (FU-13-1, FU-13-2) |
| 14 | Encrypted messaging | 4 | 0 | 0 | 0 | 1 | 0 | 3 | 25% | 25% |
| 15 | Manual fiat settlement | 2 | 1 | 0 | 0 | 0 | 0 | 1 | 15% | 8% |
| 16 | Encrypted vault | 2 | 1 | 0 | 0 | 1 | 0 | 0 | 8% | 4% |
| 17 | Backup and disaster recovery | 3 | 0 | 0 | 0 | 1 | 1 | 1 | 25% | 25% |
| 18 | Independent financial exits | 2 | 0 | 0 | 0 | 1 | 0 | 1 | 20% | 20% |
| 19 | Privacy | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 8% | unchanged: the remaining scope is owner-held; 2 follow-up items open (FU-19-1, HIST-S2) |
| 20 | Buyer and seller browser journeys | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 9% | 9% |
| 21 | Mobile, wallet and offline | 4 | 0 | 0 | 0 | 1 | 0 | 3 | 15% | 15% |
| 22 | Release trust | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 6% | unchanged: the remaining scope is owner-held; 1 follow-up item open (FU-22-1) |
| 23 | Container and CI | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 10% | 0%; 2 follow-up items open (FU-04-2, FU-23-1) |
| 24 | Portable interfaces | 6 | 5 | 0 | 0 | 0 | 0 | 1 | 25% | 4%; 1 follow-up item open (FU-24-1) |

## Tracks and exclusive ownership

A track is one isolated worktree and one local branch. Stages run in order inside a track; every stage is implemented test-first, then reviewed by an independent reviewer, then fixed and reviewed again.

### Wave 1

| Stage | Branch | Base | Tier | Items | Exclusively owned files | Hub regions (patch proposals) | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01-S1 | `lane/01-evm-reconcile` | main `f860818bb` | C | L01-3, L01-2 | `packages/domain/src/tx-lifecycle.ts`<br>`packages/wallet/src/evm-submit.ts`<br>`packages/domain/test/tx-lifecycle*.test.mjs (existing and new)`<br>`packages/wallet/test/evm-submit*.test.mjs (existing and new)`<br>`scripts/test-evm-reconcile-local.mjs`<br>`ONLY if L01-2 strictly requires admitting the EIP-1898 object form: apps/web/src/localnet/wallet-bridge.ts, scripts/lib/localnet-fixture.mjs, apps/web/test/support/localnet-resumption-fixture.mjs (minimal change + test)` | - | implemented; review cut off; reviewed as 01-R1 |
| 11-S1 | `lane/11-crosschain-journal` | main `f860818bb` | C | L11-1, L11-2 | `packages/domain/src/intent-journal.ts`<br>`packages/domain/test/intent-journal*.test.mjs (existing and new)`<br>`packages/schemas/src/journal-record.ts (new)`<br>`packages/schemas/src/solana-recovery-reference.ts`<br>`packages/schemas/test/journal-record.test.mjs (new)`<br>`apps/web/test/localnet-mixed-chain-profile.test.mjs (new)` | - | cut off mid-stage; finished as 11-R1 |
| 11b-S1 | `lane/11b-lifecycle-semantics` | main `f860818bb` | B | L11-3 | `packages/schemas/src/lifecycle-semantics.ts (new)`<br>`packages/schemas/test/lifecycle-semantics.test.mjs (new)`<br>`packages/chain-solana/test/lifecycle-semantics-conformance.test.mjs (new)`<br>`packages/domain/test/lifecycle-semantics-conformance.test.mjs (new)` | - | review found one blocker; fix landed and reviewed as 11b-R1 |
| 06-S1 | `lane/06-settlement-evidence` | main `f860818bb` | C | C02-06-1 | `packages/chain-evm/src/reader.ts`<br>`packages/chain-evm/localnet.ts`<br>`packages/chain-evm/test/reader*.test.mjs (existing and new)`<br>`scripts/recovery/evm-recovery.mjs`<br>`scripts/recovery/evm-cli.mjs`<br>`scripts/tests/evm-recovery*.test.mjs`<br>`scripts/test-evm-recovery-local.mjs`<br>`docs/recovery/CANONICAL-EVM.md` | - | approved on the old base; ported and reviewed again as 06-R1 |
| 06-S2 | `lane/06-settlement-evidence` | main `f860818bb` | A | C02-06-3 | `scripts/test-evm-recovery-local.mjs` | - | cut off mid-stage; finished inside 06-R1 |
| 13-S1 | `lane/13-relay-core` | main `f860818bb` | B | C06-L13-W1, C06-L13-W4 | `packages/relay/src/pool.ts`<br>`packages/relay/src/ad.ts`<br>`packages/relay/test/pool*.test.mjs (existing and new)`<br>`packages/relay/test/ad*.test.mjs (existing and new)`<br>`01_P2P_SHIELDED_OFFRAMP_ENGINE/feature_1.4_order_discovery/module_1.4.3_relay_resilience/spec-relay-failover-and-abuse-limits.md` | - | approved on the old base; reconciled with #334 as 13-R1 |
| 05-S1 | `lane/05-exit-isolation` | trunk `31e7ceb0` | C | L05-1 | `apps/web/test/localnet-refresh-isolation.test.mjs (new)` | `apps/web/src/localnet/controller.ts`: `#refresh` reconcile loop and trade-observation loop ONLY (NOT the chat-history loop: lane 14), the `Trade` interface (new field), the trade view object in `#snapshot` (new field lines only)<br>`apps/web/src/localnet/protocol.ts`: new optional field(s) on the trade view type<br>`apps/web/src/localnet/validation.ts`: only if a snapshot/command validator must admit the new field<br>`apps/web/src/localnet/LocalnetRoot.tsx`: a per-trade notice in the trade card explaining why that trade's actions are unavailable | implemented; review cut off; reviewed as 05-R1 |
| 05-S2 | `lane/05-exit-isolation` | trunk `31e7ceb0` | C | L03-1 | `apps/web/test/localnet-send-deadline.test.mjs (new)` | `apps/web/src/localnet/controller.ts`: `#confirm`, the markSending/submit wrapper around `#life.submit` (PR #326 `serialJournal` region), `#cancelReview` call site for the pre-marker case only | not started in wave 1; done as 05-R2 |
| 03-S1 | `lane/03-wallet-authorization` | trunk `31e7ceb0` | C | L03-2 | `apps/web/src/localnet/review-requests.ts`<br>`apps/web/test/localnet-signed-statement-review.test.mjs (new)`<br>`apps/web/test/localnet-review-requests*.test.mjs (existing/new)` | `apps/web/src/localnet/controller.ts`: `#prepare` offer/accept branches (review field construction only)<br>`apps/web/src/localnet/protocol.ts`: review public type (new field lines)<br>`apps/web/src/localnet/validation.ts`: only if a validator must admit the new field<br>`apps/web/src/localnet/LocalnetRoot.tsx`: the review panel rendering of signed statements | approved on the old trunk; ported and reviewed again inside 05-R1 |
| 03-S2 | `lane/03-wallet-authorization` | trunk `31e7ceb0` | C | L03-3 | `packages/wallet/src/evm-peer-verifier.ts`<br>`packages/wallet/localnet.ts`<br>`packages/wallet/test/evm-peer-verifier*.test.mjs (existing and new)`<br>`apps/web/test/localnet-signer-account-class.test.mjs (new)` | `apps/web/src/localnet/controller.ts`: `#prepare` offer/accept branches (account-class check before the review is shown and again immediately before the first prompt)<br>`apps/web/src/localnet/LocalnetRoot.tsx`: a specific message for UNSUPPORTED_ACCOUNT | cut off mid-stage; finished as 05-R3 |
| 14-S1 | `lane/14-comms-exit-independence` | trunk `31e7ceb0` | B | C07-L14-1 | `packages/messaging/src/durable-chat.ts`<br>`packages/messaging/test/durable-chat*.test.mjs (existing and new)`<br>`apps/web/test/localnet-chat-exit-independence.test.mjs (new)` | `apps/web/src/localnet/controller.ts`: chat session/authentication paths, `#sendChat`, the chat-history loop inside `#refresh` ONLY (NOT the reconcile/observation loops: lane 05), chat-related lines of `#activate`/`#resume`<br>`apps/web/src/localnet/protocol.ts`: chat availability field lines<br>`apps/web/src/localnet/LocalnetRoot.tsx`: chat panel notice | cut off mid-stage; package part continued as 14-R1, hub part not granted |
| 14-S2 | `lane/14-comms-exit-independence` | trunk `31e7ceb0` | B | C06-L12-W1 | `apps/web/src/localnet/negotiation-inbox.ts (new)`<br>`apps/web/test/localnet-negotiation-redelivery.test.mjs (new)`<br>`apps/web/test/negotiation-inbox.test.mjs (new)` | `apps/web/src/localnet/controller.ts`: `#drain` and the inbound queue plumbing only<br>`apps/web/src/localnet/protocol.ts`: one optional snapshot field if needed<br>`apps/web/src/localnet/LocalnetRoot.tsx`: one notice line if needed | not started; #334 keeps refused and overflowed inbound wraps; remaining scope to be re-checked |
| 08-S1 | `lane/08-sol-payout-readiness` | trunk `31e7ceb0` | C | L08-1, C12-1 | `packages/chain-solana/src/compose.ts`<br>`packages/chain-solana/src/plan.ts`<br>`packages/chain-solana/localnet.ts`<br>`packages/chain-solana/README.md`<br>`packages/chain-solana/docs/lifecycle.md`<br>`docs/consolidation/SOLANA_BROWSER_RECOVERY.md`<br>`packages/chain-solana/test/recipient-readiness.test.mjs (new)`<br>`packages/chain-solana/test/recovery-facade.test.mjs (new)`<br>`apps/web/test/solana-localnet-recipient-readiness.test.mjs (new)` | `apps/web/src/solana-localnet/controller.ts`: the payout prepare/review path only<br>`apps/web/src/solana-localnet/protocol.ts`: new field/code lines<br>`apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx`: payout section message | implemented in part; review cut off; reviewed inside 09-R1 |
| 08-S2 | `lane/08-sol-payout-readiness` | trunk `31e7ceb0` | C | L07-1 | `packages/chain-solana/src/submit.ts`<br>`packages/chain-solana/src/compose.ts`<br>`packages/chain-solana/localnet.ts`<br>`packages/chain-solana/docs/lifecycle.md`<br>`docs/consolidation/SOLANA_BROWSER_RECOVERY.md`<br>`packages/chain-solana/test/unresolved-evidence.test.mjs (new)`<br>`apps/web/test/solana-localnet-unresolved-intent.test.mjs (new)` | `apps/web/src/solana-localnet/controller.ts`: intent diagnostic view lines only<br>`apps/web/src/solana-localnet/protocol.ts`: new field lines<br>`apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx`: diagnostic panel | not started in wave 1; done as 09-R2 |
| 09-S1 | `lane/09-sol-watch-only` | trunk `31e7ceb0` | C | L09-1 | `apps/web/src/solana-localnet/client.ts`<br>`apps/web/src/solana-localnet/solana-localnet.worker.ts`<br>`apps/web/test/solana-localnet-watch-only.test.mjs (new)`<br>`apps/web/test/solana-funding-flow-ui-support.mjs` | `apps/web/src/solana-localnet/controller.ts`: wallet gating of open/restore/import/refresh only (NOT the payout prepare path: lane 08)<br>`apps/web/src/solana-localnet/protocol.ts`: command/snapshot field lines<br>`apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx`: watch-only presentation and disabled signing controls | approved on the old trunk; ported and reviewed again as 09-R1 |
| 09-S2 | `lane/09-sol-watch-only` | trunk `31e7ceb0` | B | C10-L21-W1 | `apps/web/src/solana-localnet/trade-status.ts (new)`<br>`apps/web/test/solana-localnet-trade-status.test.mjs (new)`<br>`apps/web/test/solana-funding-flow-ui-support.mjs` | `apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx`: status text rendering<br>`apps/web/src/solana-localnet/controller.ts` and `protocol.ts`: view field lines only if strictly needed | cut off mid-stage; draft saved; deferred (the new trunk already explains disabled exits and errors in plain text) |
| 10-S1 | `lane/10-spl-prep` | main `f860818bb` | C | L10-1 | `packages/chain-solana/src/spl-funding-source.ts (new)`<br>`packages/chain-solana/test/spl-funding-source.test.mjs (new)`<br>`packages/chain-solana/docs/spl-funding-source.md (new)` | - | review blocker closed (exact source list, README note); merged `bef2ad5e` |
| 10-S2 | `lane/10-spl-prep` | main `f860818bb` | A | L10-2, L10-3 | `packages/chain-solana/docs/acceptance.md`<br>`packages/chain-solana/src/peer-port-contract.ts (new)`<br>`packages/chain-solana/docs/peer-negotiation-plan.md (new)`<br>`packages/chain-solana/test/peer-port-contract.test.mjs (new)`<br>`packages/chain-solana/src/spl-funding-contract.ts (new)`<br>`packages/chain-solana/docs/spl-browser-funding-plan.md (new)`<br>`apps/web/test/solana-spl-remains-disabled.test.mjs (new)` | - | not started; #334 delivers decision packets for Solana negotiation and SPL funding; remaining scope to be re-checked |
| 22-S1 | `lane/22-release-trust` | trunk `31e7ceb0` | C | C11-22-1 | `apps/web/scripts/build.mjs`<br>`apps/web/scripts/scan-build.test.mjs`<br>`apps/web/scripts/artifact-policy.test.mjs`<br>`scripts/tests/verify-web-artifact.test.mjs` | - | implemented; review cut off; reviewed as 22-R1 |
| 22-S2 | `lane/22-release-trust` | trunk `31e7ceb0` | C | C11-22-2 | `apps/web/src/solana-localnet/config.ts`<br>`apps/web/test/solana-localnet-policy.test.mjs` | - | not started in wave 1; done as 22-R2 |
| 16-S1 | `lane/16-vault-runtime` | trunk `31e7ceb0` | B | W16-2 | `packages/schemas/src/runtime.ts`<br>`apps/web/src/runtime/worker-endpoint.ts`<br>`apps/web/src/ui/messages.ts`<br>`apps/web/test/worker-endpoint*.test.mjs (existing and new)` | - | implemented in part; review cut off; reviewed as 16-R1 |
| 16-S2 | `lane/16-vault-runtime` | trunk `31e7ceb0` | A | W16-1 | `scripts/test-vault-crash-browser.mjs (new)` | - | not started; queued |
| 19-S1 | `lane/19-diagnostics` | trunk `31e7ceb0` | B | C09-19-1 | `apps/web/src/diagnostics.ts`<br>`apps/web/src/OfflineRoot.tsx`<br>`apps/web/src/app-services.ts`<br>`apps/web/test/diagnostics-producers.test.mjs (new)`<br>`apps/web/test/diagnostics*.test.mjs (existing)` | - | approved; merged `87020e48` |
| 15-S1 | `lane/15-fiat-guidance` | trunk `31e7ceb0` | B | C07-L15-2, HIST-S1 | `apps/web/src/ui/trade/TradeStatusCard.tsx`<br>`apps/web/src/ui/locale/runtime.ts`<br>`apps/web/test/trade-status-dispute-guidance.render.test.mjs (new)`<br>`apps/web/src/trade/draft-controller.ts`<br>`apps/web/test/draft-controller.test.mjs (new)` | - | approved; merged `1fa33980` |
| 15-S2 | `lane/15-fiat-guidance` | trunk `31e7ceb0` | B | C10-L21-W4, C10-L20-W2 | `apps/portal/index.html`<br>`scripts/test-scriptless-portal-browser.mjs`<br>`scripts/portal/build.test.mjs`<br>`apps/web/src/ui/trade/review-field-format.ts (new)`<br>`apps/web/test/review-field-format.test.mjs (new)` | - | cut off mid-stage; draft saved; deferred (the new trunk already shows exact amounts and plain deadlines on EVM) |
| 23-S1 | `lane/23-ci-hardening` | trunk `31e7ceb0` | A | C11-23-1, C11-23-2 | `.github/workflows/*.yml`<br>`scripts/tests/workflow-policy.test.mjs (new)` | - | implemented; never reported or reviewed; reviewed as 23-R1 |
| 24-S1 | `lane/24-interfaces` | main `f860818bb` | A | C12-2, C12-3 | `packages/domain/src/authority.ts`<br>`apps/web/test/localnet-core-capability.test.mjs (new)`<br>`packages/chain-evm/test/authority-conformance.test.mjs (new)`<br>`scripts/check-import-boundaries.mjs`<br>`scripts/tests/import-boundaries.test.mjs`<br>`scripts/lib/package-layers.mjs (new)` | - | implemented; review cut off; reviewed as 24-R1 |
| 24b-S1 | `lane/24b-declarations` | trunk `31e7ceb0` | A | C12-4, C12-6 | `docs/engineering/capability-declaration.json (new)`<br>`packages/governance/test/capability-declaration.test.mjs (new)`<br>`docs/engineering/spec-traceability.json (new)`<br>`packages/governance/test/spec-traceability.test.mjs (new)` | - | one review round fixed; re-review cut off; reviewed inside 24-R1 |
| 04-S1 | `lane/04-erc20-nonconforming` | trunk `31e7ceb0` | A | C02-04-1 | `scripts/test-localnet-erc20-nonconforming.mjs (new)` | - | cut off mid-stage; finished as 04-R1 |

### Wave 1R

| Stage | Branch | Base | Tier | Items | Exclusively owned files | Hub regions (patch proposals) | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01-R1 | `lane/01-evm-reconcile` | trunk `0fa4c2be5` | C | L01-3, L01-2 | `packages/domain/src/tx-lifecycle.ts`<br>`packages/wallet/src/evm-submit.ts`<br>`packages/domain/test/tx-lifecycle*.test.mjs (existing and new)`<br>`packages/wallet/test/evm-submit*.test.mjs (existing and new)`<br>`scripts/test-evm-reconcile-local.mjs`<br>`ONLY if L01-2 strictly requires admitting the EIP-1898 object form: apps/web/src/localnet/wallet-bridge.ts, scripts/lib/localnet-fixture.mjs, apps/web/test/support/localnet-resumption-fixture.mjs (minimal change + test)` | - | approved by independent review; merged into the trunk (five minor review findings queued as a follow-up stage; see the owner question on the lifecycle parent walk) `16a1463167` |
| 05-R1 | `lane/05-exit-isolation` | trunk `0fa4c2be5` | C | L05-1, L03-2 | `apps/web/test/localnet-refresh-isolation.test.mjs (new)`<br>`apps/web/src/localnet/review-requests.ts`<br>`apps/web/test/localnet-signed-statement-review.test.mjs (new)`<br>`apps/web/test/localnet-review-requests*.test.mjs (existing/new)` | single owner of the EVM localnet hub files for wave 1R | approved by independent review after one fix round (two major findings fixed); integration waits on the lane's remaining stages |
| 05-R2 | `lane/05-exit-isolation` | trunk `0fa4c2be5` | C | L03-1 | `apps/web/test/localnet-send-deadline.test.mjs (new)` | single owner of the EVM localnet hub files for wave 1R | in progress |
| 05-R3 | `lane/05-exit-isolation` | trunk `0fa4c2be5` | C | L03-3 | `packages/wallet/src/evm-peer-verifier.ts`<br>`packages/wallet/localnet.ts`<br>`packages/wallet/test/evm-peer-verifier*.test.mjs (existing and new)`<br>`apps/web/test/localnet-signer-account-class.test.mjs (new)` | single owner of the EVM localnet hub files for wave 1R | queued behind 05-R2 |
| 06-R1 | `lane/06-settlement-evidence` | trunk `0fa4c2be5` | C | C02-06-1, C02-06-3 | `packages/chain-evm/src/reader.ts`<br>`packages/chain-evm/localnet.ts`<br>`packages/chain-evm/test/reader*.test.mjs (existing and new)`<br>`scripts/recovery/evm-recovery.mjs`<br>`scripts/recovery/evm-cli.mjs`<br>`scripts/tests/evm-recovery*.test.mjs`<br>`scripts/test-evm-recovery-local.mjs`<br>`docs/recovery/CANONICAL-EVM.md` | - | approved by independent review; merged into the trunk (review follow-ups 06-R1-F1 and F3 closed by the coordinator (`ec9af15d`)) `ec9af15d5e` |
| 09-R1 | `lane/09-sol-watch-only` | trunk `0fa4c2be5` | C | L09-1, L08-1, C12-1 | `apps/web/src/solana-localnet/client.ts`<br>`apps/web/src/solana-localnet/solana-localnet.worker.ts`<br>`apps/web/test/solana-localnet-watch-only.test.mjs (new)`<br>`apps/web/test/solana-funding-flow-ui-support.mjs`<br>`packages/chain-solana/src/compose.ts`<br>`packages/chain-solana/src/plan.ts`<br>`packages/chain-solana/localnet.ts`<br>`packages/chain-solana/README.md`<br>`packages/chain-solana/docs/lifecycle.md`<br>`docs/consolidation/SOLANA_BROWSER_RECOVERY.md`<br>`packages/chain-solana/test/recipient-readiness.test.mjs (new)`<br>`packages/chain-solana/test/recovery-facade.test.mjs (new)`<br>`apps/web/test/solana-localnet-recipient-readiness.test.mjs (new)`<br>`docs/consolidation/SOLANA_BROWSER_RECOVERY.md`<br>`scripts/test-solana-restore-browser.mjs` | single owner of the Solana localnet hub files for wave 1R | approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; minor findings queued as follow-up FU-09-1) `b52719bcee` |
| 09-R2 | `lane/09-sol-watch-only` | trunk `0fa4c2be5` | C | L07-1 | `packages/chain-solana/src/submit.ts`<br>`packages/chain-solana/src/compose.ts`<br>`packages/chain-solana/localnet.ts`<br>`packages/chain-solana/docs/lifecycle.md`<br>`docs/consolidation/SOLANA_BROWSER_RECOVERY.md`<br>`packages/chain-solana/test/unresolved-evidence.test.mjs (new)`<br>`apps/web/test/solana-localnet-unresolved-intent.test.mjs (new)` | single owner of the Solana localnet hub files for wave 1R | approved by independent review; merged into the trunk (six minor review findings queued as follow-up FU-09-1; two of them concern what a user with a stuck trade is told) `b52719bcee` |
| 11-R1 | `lane/11-crosschain-journal` | trunk `0fa4c2be5` | C | L11-1, L11-2 | `packages/domain/src/intent-journal.ts`<br>`packages/domain/test/intent-journal*.test.mjs (existing and new)`<br>`packages/schemas/src/journal-record.ts (new)`<br>`packages/schemas/src/solana-recovery-reference.ts`<br>`packages/schemas/test/journal-record.test.mjs (new)`<br>`apps/web/test/localnet-mixed-chain-profile.test.mjs (new)` | - | approved by independent review; merged into the trunk (open follow-up: `recover()` should skip a stored local Solana approve (11-R1-F1, pre-existing)) `3cbfe57956` |
| 22-R1 | `lane/22-release-trust` | trunk `0fa4c2be5` | C | C11-22-1 | `apps/web/scripts/build.mjs`<br>`apps/web/scripts/scan-build.test.mjs`<br>`apps/web/scripts/artifact-policy.test.mjs`<br>`scripts/tests/verify-web-artifact.test.mjs`<br>`apps/web/scripts/artifact-policy.mjs (pages-demo check only)` | - | approved by independent review; merged into the trunk (five minor findings on the limits of the static scan queued as a follow-up stage) `558887d641` |
| 22-R2 | `lane/22-release-trust` | trunk `0fa4c2be5` | C | C11-22-2 | `apps/web/src/solana-localnet/config.ts`<br>`apps/web/test/solana-localnet-policy.test.mjs` | - | approved by independent review; merged into the trunk (no findings) `558887d641` |
| 11b-R1 | `lane/11b-lifecycle-semantics` | trunk `0fa4c2be5` | B | L11-3 | `packages/schemas/src/lifecycle-semantics.ts (new)`<br>`packages/schemas/test/lifecycle-semantics.test.mjs (new)`<br>`packages/chain-solana/test/lifecycle-semantics-conformance.test.mjs (new)`<br>`packages/domain/test/lifecycle-semantics-conformance.test.mjs (new)` | - | approved by independent review; merged into the trunk (one blocker found, fixed and re-reviewed; restart case of the hashless failed cell stays open) `8b9807b269` |
| 04-R1 | `lane/04-erc20-nonconforming` | trunk `0fa4c2be5` | A | C02-04-1 | `scripts/test-localnet-erc20-nonconforming.mjs (new)` | - | approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; test harness only; the harness reports a defect that needs an owner decision (FU-04-1)) `fba92d604c` |
| 16-R1 | `lane/16-vault-runtime` | trunk `0fa4c2be5` | B | W16-2 | `packages/schemas/src/runtime.ts`<br>`apps/web/src/runtime/worker-endpoint.ts`<br>`apps/web/src/ui/messages.ts`<br>`apps/web/test/worker-endpoint*.test.mjs (existing and new)`<br>`apps/web/src/ui/trade/TradePages.tsx (one call site)`<br>`apps/web/src/ui/trade/TradeDraftPanel.tsx (one call site)` | - | approved by independent review; merged into the trunk (review follow-up 16R1-2 closed by the coordinator (`b11be510`)) `b11be510b7` |
| 23-R1 | `lane/23-ci-hardening` | trunk `0fa4c2be5` | A | C11-23-1, C11-23-2 | `.github/workflows/*.yml`<br>`scripts/tests/workflow-policy.test.mjs (new)`<br>`.github/workflows/*.yml`<br>`README.md (one sentence)` | - | approved by independent review; merged into the trunk (review follow-ups closed by the coordinator (`59dc2bac`); hosted proof of the runner Chrome path and the Solana disk step comes with the next hosted run) `59dc2bac96` |
| 13-R1 | `lane/13-relay-core` | trunk `0fa4c2be5` | B | C06-L13-W1, C06-L13-W4 | `packages/relay/src/pool.ts`<br>`packages/relay/src/ad.ts`<br>`packages/relay/test/pool*.test.mjs (existing and new)`<br>`packages/relay/test/ad*.test.mjs (existing and new)`<br>`01_P2P_SHIELDED_OFFRAMP_ENGINE/feature_1.4_order_discovery/module_1.4.3_relay_resilience/spec-relay-failover-and-abuse-limits.md` | - | approved by independent review; merged into the trunk (three minor review findings queued as follow-up FU-13-1; the reserved-author protection of the ad book is not wired into the localnet controller yet (FU-13-2)) `0eb0587b77` |
| 24-R1 | `lane/24-interfaces` | trunk `0fa4c2be5` | A | C12-2, C12-3, C12-4, C12-6 | `packages/domain/src/authority.ts`<br>`apps/web/test/localnet-core-capability.test.mjs (new)`<br>`packages/chain-evm/test/authority-conformance.test.mjs (new)`<br>`scripts/check-import-boundaries.mjs`<br>`scripts/tests/import-boundaries.test.mjs`<br>`scripts/lib/package-layers.mjs (new)`<br>`docs/engineering/capability-declaration.json (new)`<br>`packages/governance/test/capability-declaration.test.mjs (new)`<br>`docs/engineering/spec-traceability.json (new)`<br>`packages/governance/test/spec-traceability.test.mjs (new)` | - | approved by independent review; merged into the trunk (review follow-ups closed or documented by the coordinator (`d1c015ac`); widening the layer scan stays open) `d1c015acff` |
| 14-R1 | `lane/14-comms-exit-independence` | trunk `0fa4c2be5` | B | C07-L14-1 | `packages/messaging/src/durable-chat.ts`<br>`packages/messaging/test/durable-chat*.test.mjs (existing and new)`<br>`apps/web/test/localnet-chat-exit-independence.test.mjs (new)` | - | review findings being fixed: the package part is under a second review; the controller part is a patch proposal for the EVM hub that no reviewer has approved (see the first section) |

### Wave 2

| Stage | Branch | Base | Tier | Items | Exclusively owned files | Hub regions (patch proposals) | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01c-S1 | `lane/01c-lifecycle-followups` | trunk `2467c041a` | C | FU-01-1, FU-01-2 | `packages/domain/src/tx-lifecycle.ts`<br>`packages/domain/test/tx-lifecycle*.test.mjs (existing and new)`<br>`packages/domain/test/redteam-d9.test.mjs`<br>`packages/domain/test/redteam-pass2-d9.test.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 01c-S2 | `lane/01c-lifecycle-followups` | trunk `2467c041a` | C | FU-01-3 | `packages/domain/src/tx-lifecycle.ts`<br>`packages/domain/test/tx-lifecycle*.test.mjs (existing and new)` | - | queued behind 01c-S1 |
| 11c-S1 | `lane/11c-status-evidence` | trunk `2467c041a` | B | L11-5, FU-11-1 | `packages/domain/src/trade-status.ts`<br>`packages/domain/src/journey-view.ts`<br>`packages/domain/test/trade-status*.test.mjs`<br>`packages/domain/test/journey-view*.test.mjs`<br>`docs/ux/trade-status-model.json`<br>`apps/web/src/ui/trade/TradeStatusCard.tsx and its existing tests ONLY if a type change forces a mechanical update`<br>`packages/domain/test/lifecycle-semantics-conformance.test.mjs (the new restart case only)` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 11c-S2 | `lane/11c-status-evidence` | trunk `2467c041a` | C | L11-4 | `packages/schemas/src/recovery-reference.ts`<br>`packages/schemas/src/solana-recovery-reference.ts`<br>`packages/schemas/test/recovery-reference*.test.mjs (existing and new)`<br>`packages/schemas/test/solana-recovery-reference*.test.mjs (existing and new)`<br>`apps/web/src/ui/RecoveryReferencesPanel.tsx`<br>`apps/web/test/recovery-references*.test.mjs (existing and new)` | - | queued behind 11c-S1 |
| 17-S1 | `lane/17-backup-inspection` | trunk `2467c041a` | C | W17-3 | `packages/storage/src/backup-service.ts`<br>`packages/storage/test/backup-inspection.test.mjs (new)`<br>`packages/storage/test/backup*.test.mjs (existing)`<br>`packages/schemas/src/backup-inspection.ts (new)`<br>`packages/schemas/src/runtime.ts`<br>`apps/web/src/runtime/worker-endpoint.ts`<br>`apps/web/src/runtime/app-runtime.ts`<br>`apps/web/src/runtime/pending-metadata.ts`<br>`apps/web/src/app-services.ts`<br>`apps/web/src/ui/Pages.tsx`<br>`apps/web/src/ui/BackupInspectionForm.tsx (new)`<br>`apps/web/test/backup-inspection-ui.test.mjs (new)`<br>`apps/web/test/worker-endpoint*.test.mjs`<br>`apps/web/test/app-services*.test.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 22b-S1 | `lane/22b-scan-hardening` | trunk `2467c041a` | C | FU-22-1 | `apps/web/scripts/build.mjs`<br>`apps/web/scripts/scan-build.test.mjs`<br>`apps/web/scripts/artifact-policy.mjs`<br>`scripts/tests/verify-web-artifact.test.mjs`<br>`scripts/verify-web-artifact.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 16b-S1 | `lane/16b-vault-crash` | trunk `2467c041a` | A | W16-1 | `scripts/test-vault-crash-browser.mjs (new)` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 13c-S1 | `lane/13c-relay-followups` | trunk `2467c041a` | B | FU-13-1 | `packages/relay/src/pool.ts`<br>`packages/relay/test/pool*.test.mjs (existing and new)`<br>`packages/relay/README.md`<br>`01_P2P_SHIELDED_OFFRAMP_ENGINE/feature_1.4_order_discovery/module_1.4.2_discovery_policy/spec-orderbook-visibility-and-expiry.md (the Capacity paragraph only)` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 24c-S1 | `lane/24c-layer-scan` | trunk `2467c041a` | A | FU-24-1 | `scripts/check-import-boundaries.mjs`<br>`scripts/lib/package-layers.mjs`<br>`scripts/tests/import-boundaries.test.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 23b-S1 | `lane/23b-solana-ci-split` | trunk `2467c041a` | A | FU-23-1 | `.github/workflows/solana-escrow.yml`<br>`scripts/tests/workflow-policy.test.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 23b-S2 | `lane/23b-solana-ci-split` | trunk `2467c041a` | A | FU-04-2 | `.github/workflows/evm-escrow.yml`<br>`scripts/tests/workflow-policy.test.mjs` | - | queued behind 23b-S1 |
| 06c-S1 | `lane/06c-recovery-finality` | trunk `2467c041a` | C | FU-06-1 | `scripts/recovery/evm-recovery.mjs`<br>`scripts/tests/evm-recovery.test.mjs`<br>`packages/chain-evm/README.md (the section 'Receipts below the anchor (parent-hash walk)' only)` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 18-S1 | `lane/18-sol-recovery-cli` | trunk `2467c041a` | C | C09-18-4 | `scripts/recovery/solana-recovery.mjs (new)`<br>`scripts/recovery/solana-cli.mjs (new)`<br>`scripts/tests/solana-recovery.test.mjs (new)`<br>`docs/recovery/CANONICAL-SOLANA.md (new)` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| 18-S2 | `lane/18-sol-recovery-cli` | trunk `2467c041a` | A | C12-5 | `docs/examples/** (new)`<br>`packages/domain/test/developer-examples.test.mjs (new)` | - | queued behind 18-S1 |
| 09c-S1 | `lane/09c-sol-hub-followups` | trunk `2467c041a` | C | FU-09-1 | `apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx (the functions `localBlock`, `diagnosticText`, `intentDiagnostic` and their call sites only)`<br>`apps/web/test/solana-localnet-unresolved-intent.test.mjs`<br>`apps/web/test/solana-localnet-watch-only.test.mjs`<br>`apps/web/test/solana-localnet-recipient-readiness.test.mjs`<br>`packages/chain-solana/test/unresolved-evidence.test.mjs`<br>`packages/chain-solana/test/recipient-readiness.test.mjs`<br>`packages/chain-solana/README.md (the sentence about the recipient read only)` | - | in progress (started on 25 December 2026 at 01:58Z; single owner of the Solana localnet hub files in wave 2) |
| 09c-S2 | `lane/09c-sol-hub-followups` | trunk `2467c041a` | C | W17-2 | `apps/web/test/solana-localnet-deployment-mismatch.test.mjs (new)` | `apps/web/src/solana-localnet/controller.ts`: `#activate` record loading and the export path, following the existing `#retainedProposal` pattern<br>`apps/web/src/solana-localnet/protocol.ts` and `validation.ts`: new view state lines<br>`apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx`: read-only presentation | queued behind 09c-S1 |
| 21b-S1 | `lane/21b-portal-checklist` | trunk `2467c041a` | A | C10-L21-W4 | `apps/portal/index.html`<br>`scripts/test-scriptless-portal-browser.mjs`<br>`scripts/portal/build.test.mjs` | - | in progress (wave 2 started on 25 December 2026 at 01:51Z) |

## Work item register

| Item | Lane | Tier | Title | State |
| --- | --- | --- | --- | --- |
| L01-1 | 01 | C | Explicit adoption of a wallet replacement made outside the journal | wave 2, after 01-S1 and 11-S1: journal adoption operation, then controller and UI. Storing a user-supplied, natively proven replacement hash as a journal successor needs owner confirmation |
| L01-2 | 01 | C | Anchor the consumed-nonce read to the observed block | wave 1R, stage 01-R1: approved by independent review; merged into the trunk (five minor review findings queued as a follow-up stage; see the owner question on the lifecycle parent walk) at `16a1463167` |
| L01-3 | 01 | C | Treat a receipt newer than the observed head as a moving tip | wave 1R, stage 01-R1: approved by independent review; merged into the trunk (five minor review findings queued as a follow-up stage; see the owner question on the lifecycle parent walk) at `16a1463167` |
| C02-02-1 | 02 | C | Keep one unreconcilable intent from disabling other trades' exits | same work as L05-1 |
| C02-02-2 | 02 | C | Record a wallet speed-up as a verified journal successor | same work as L01-1 |
| L03-1 | 03 | C | Enforce the review deadline before the durable send marker | wave 1R, stage 05-R2: in progress |
| L03-2 | 03 | C | Show every signed statement in the terms review | wave 1R, stage 05-R1: approved by independent review after one fix round (two major findings fixed); integration waits on the lane's remaining stages |
| L03-3 | 03 | C | Refuse unsupported signer accounts before any signature request | wave 1R, stage 05-R3: queued behind 05-R2 |
| L03-4 | 03 | C | Apply the acceptance deadline to the TradeTerms signature | open; queued for the EVM hub wave (Tier C) |
| C02-04-1 | 04 | A | Prove the client fails safely with nonconforming tokens | wave 1R, stage 04-R1: approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; test harness only; the harness reports a defect that needs an owner decision (FU-04-1)) at `fba92d604c` |
| L05-1 | 05 | C | Isolate per-trade reconciliation failures in the controller refresh | wave 1R, stage 05-R1: approved by independent review after one fix round (two major findings fixed); integration waits on the lane's remaining stages |
| L05-2 | 05 | C | Settle a hashless approval by proof that another transaction used its nonce | open; queued behind the lifecycle follow-ups of wave 2 (same file) and the EVM hub wave (Tier C) |
| L05-3 | 05 | A | Controller-level two-tab regression test | open; queued for the EVM hub wave |
| C02-06-1 | 06 | C | Verify settlement and withdrawal receipts in the recovery tool | wave 1R, stage 06-R1: approved by independent review; merged into the trunk (review follow-ups 06-R1-F1 and F3 closed by the coordinator (`ec9af15d`)) at `ec9af15d5e` |
| C02-06-2 | 06 | C | Show an unsigned withdrawal plan and verified withdrawal in the app | wave 2, after 06-S1. Prepare-only; an app-sent journaled withdrawal needs a new intent action, which is an owner decision |
| C02-06-3 | 06 | A | Cover deferred ERC-20 payouts in the portable recovery test | wave 1R, stage 06-R1: approved by independent review; merged into the trunk (review follow-ups 06-R1-F1 and F3 closed by the coordinator (`ec9af15d`)) at `ec9af15d5e` |
| L07-1 | 07 | C | Explain why an uncertain Solana intent cannot be resolved and point to independent recovery | wave 1R, stage 09-R2: approved by independent review; merged into the trunk (six minor review findings queued as follow-up FU-09-1; two of them concern what a user with a stuck trade is told) at `b52719bcee` |
| L08-1 | 08 | C | Refuse a native payout that the recipient wallet cannot receive, before the wallet prompt | wave 1R, stage 09-R1: approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; minor findings queued as follow-up FU-09-1) at `b52719bcee` |
| L09-1 | 09 | C | Wallet-free watch-only mode for opening, restoring, importing and refreshing Solana trades | wave 1R, stage 09-R1: approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; minor findings queued as follow-up FU-09-1) at `b52719bcee` |
| L10-1 | 10 | C | Unwired SPL funding-source assessor | wave 1, stage 10-S1: review blocker closed (exact source list, README note); merged at `bef2ad5e` |
| L10-2 | 10 | A | Solana peer-negotiation interface contract and dependency inventory | wave 1, stage 10-S2: not started; #334 delivers decision packets for Solana negotiation and SPL funding; remaining scope to be re-checked |
| L10-3 | 10 | A | SPL browser funding contract, gate inventory and plan | wave 1, stage 10-S2: not started; #334 delivers decision packets for Solana negotiation and SPL funding; remaining scope to be re-checked |
| L11-1 | 11 | C | Keep EVM recovery available beside a valid Solana journal | wave 1R, stage 11-R1: approved by independent review; merged into the trunk (open follow-up: `recover()` should skip a stored local Solana approve (11-R1-F1, pre-existing)) at `3cbfe57956` |
| L11-2 | 11 | C | Refuse Solana intents in the shared EVM journal before any write | wave 1R, stage 11-R1: approved by independent review; merged into the trunk (open follow-up: `recover()` should skip a stored local Solana approve (11-R1-F1, pre-existing)) at `3cbfe57956` |
| L11-3 | 11 | B | Typed cross-chain lifecycle semantics contract | wave 1R, stage 11b-R1: approved by independent review; merged into the trunk (one blocker found, fixed and re-reviewed; restart case of the hashless failed cell stays open) at `8b9807b269` |
| L11-4 | 11 | C | Show unresolved submission evidence in recovery references | wave 2, stage 11c-S2: queued behind 11c-S1 |
| L11-5 | 11 | B | Separate settlement decision from delivery in shared status | wave 2, stage 11c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| C06-L12-W1 | 12 | B | Keep and re-process inbound wraps refused for transient reasons | wave 1, stage 14-S2: not started; #334 keeps refused and overflowed inbound wraps; remaining scope to be re-checked |
| C06-L12-W2 | 12 | B | Refuse buyer acceptance when the listing is withdrawn or conflicted | open; queued for the EVM hub wave |
| C06-L13-W1 | 13 | B | Do not drop stored relay history under the live-event rate limit | wave 1R, stage 13-R1: approved by independent review; merged into the trunk (three minor review findings queued as follow-up FU-13-1; the reserved-author protection of the ad book is not wired into the localnet controller yet (FU-13-2)) at `0eb0587b77` |
| C06-L13-W2 | 13 | B | Explicit re-send of the identical signed event after unknown delivery | re-checked on 25 December against the trunk (code reading, no new test): #334 gives an explicit `delivery.retry` that sends the identical signed message again for the running session, with a bounded number of attempts. Still open: the same for adverts and deletions, and keeping an offer or acceptance available after a relay acknowledgement. Surviving a restart is one of the decisions #334 leaves to the owner. Queued for the EVM hub wave |
| C06-L13-W3 | 13 | B | Explicit relay reconnect without locking the profile | open: #334 re-opens closed subscriptions within limits; an explicit reconnect command that keeps the sessions is not there. Queued for the EVM hub wave with FU-13-2 |
| C06-L13-W4 | 13 | B | Keep the user's own listing from being evicted by others | wave 1R, stage 13-R1: approved by independent review; merged into the trunk (three minor review findings queued as follow-up FU-13-1; the reserved-author protection of the ad book is not wired into the localnet controller yet (FU-13-2)) at `0eb0587b77` |
| C07-L14-1 | 14 | B | Stop chat re-authentication from holding up release and refund | wave 1R, stage 14-R1: review findings being fixed: the package part is under a second review; the controller part is a patch proposal for the EVM hub that no reviewer has approved (see the first section) |
| C07-L14-2 | 14 | B | Remove silent loss of inbound trade messages | re-checked on 25 December against the trunk (code reading, no new test): #334 keeps refused and overflowed inbound messages for a bounded number of replays and shows the relay as degraded when one is lost. Whether junk can still crowd out a real negotiation event within the relay limit was not re-tested. Queued for the EVM hub wave as a test-first check |
| C07-L14-3 | 14 | B | Per-message relay state and explicit resend | open; queued for the EVM hub wave |
| C07-L14-4 | 14 | B | Safe, ordered chat transcript | open; queued for the EVM hub wave |
| C07-L15-1 | 15 | B | Show exact fiat amount and deadlines where money decisions are made | wave 2 |
| C07-L15-2 | 15 | B | After-payment and dispute guidance in the live journey | wave 1, stage 15-S1: approved; merged at `1fa33980` |
| W16-1 | 16 | A | Process-kill qualification for commit, create and restore | wave 2, stage 16b-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| W16-2 | 16 | B | Show correct guidance when a fresh key is required | wave 1R, stage 16-R1: approved by independent review; merged into the trunk (review follow-up 16R1-2 closed by the coordinator (`b11be510`)) at `b11be510b7` |
| W17-1 | 17 | C | EVM: bind stored trades to their original deployment and isolate mismatches | owner decision on the record format; not started |
| W17-2 | 17 | C | Solana: retain mismatched recovery trades instead of blocking the profile | wave 2, stage 09c-S2: queued behind 09c-S1 |
| W17-3 | 17 | C | Read-only authenticated backup inspection | wave 2, stage 17-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| C09-18-1 | 18 | C | Isolate per-trade failures in EVM localnet refresh | same work as L05-1 |
| C09-18-2 | 18 | C | Prepare deferred EVM payout withdrawal in the localnet app | same work as C02-06-2 |
| C09-18-3 | 18 | C | Quarantine stored trades that no longer match their deployment | same work as W17-1 |
| C09-18-4 | 18 | C | Standalone Solana recovery CLI | wave 2, stage 18-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| C09-18-5 | 18 | B | Allow watch-only refresh without a wallet in EVM localnet | open; queued for the EVM hub wave |
| C09-19-1 | 19 | B | Feed typed failures into local redacted diagnostics | wave 1, stage 19-S1: approved; merged at `87020e48` |
| C10-L20-W1 | 20 | C | Prepare-only deferred payout withdrawal in the EVM localnet receipt | same work as C02-06-2 |
| C10-L20-W2 | 20 | B | Human-readable amounts and deadlines on localnet and Solana review screens | wave 1, stage 15-S2: cut off mid-stage; draft saved; deferred (the new trunk already shows exact amounts and plain deadlines on EVM) |
| C10-L21-W1 | 21 | B | Plain-language Solana trade and transaction status | wave 1, stage 09-S2: cut off mid-stage; draft saved; deferred (the new trunk already explains disabled exits and errors in plain text) |
| C10-L21-W2 | 21 | B | Visible pending state, review focus and origin note in both trading roots | wave 3 |
| C10-L21-W3 | 21 | A | Narrow-viewport browser gate for trading compositions | wave 3 |
| C10-L21-W4 | 21 | A | Portal checklist: Solana separate payout | wave 2, stage 21b-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| C11-22-1 | 22 | C | Fail closed on offline CSP and ReleaseEnabled for default, demo and testnet artifacts | wave 1R, stage 22-R1: approved by independent review; merged into the trunk (five minor findings on the limits of the static scan queued as a follow-up stage) at `558887d641` |
| C11-22-2 | 22 | C | Refuse public Solana cluster genesis hashes in the solana-localnet profile | wave 1R, stage 22-R2: approved by independent review; merged into the trunk (no findings) at `558887d641` |
| C11-23-1 | 23 | A | Stop the Solana job running out of runner disk before the browser refund gate | wave 1R, stage 23-R1: approved by independent review; merged into the trunk (review follow-ups closed by the coordinator (`59dc2bac`); hosted proof of the runner Chrome path and the Solana disk step comes with the next hosted run) at `59dc2bac96` |
| C11-23-2 | 23 | A | Harden workflows and enforce the CI rules with a test | wave 1R, stage 23-R1: approved by independent review; merged into the trunk (review follow-ups closed by the coordinator (`59dc2bac`); hosted proof of the runner Chrome path and the Solana disk step comes with the next hosted run) at `59dc2bac96` |
| C12-1 | 24 | C | Expose Solana document-only recovery through the public facade | wave 1R, stage 09-R1: approved by independent review; merged into the trunk (one major review finding fixed and reviewed again; minor findings queued as follow-up FU-09-1) at `b52719bcee` |
| C12-2 | 24 | A | Regression for EVM D4 refusal and chain read conformance | wave 1R, stage 24-R1: approved by independent review; merged into the trunk (review follow-ups closed or documented by the coordinator (`d1c015ac`); widening the layer scan stays open) at `d1c015acff` |
| C12-3 | 24 | A | Enforce package layering in the import boundary check | wave 1R, stage 24-R1: approved by independent review; merged into the trunk (review follow-ups closed or documented by the coordinator (`d1c015ac`); widening the layer scan stays open) at `d1c015acff` |
| C12-4 | 24 | A | Inert machine-readable capability declaration with drift test | wave 1R, stage 24-R1: approved by independent review; merged into the trunk (review follow-ups closed or documented by the coordinator (`d1c015ac`); widening the layer scan stays open) at `d1c015acff` |
| C12-5 | 24 | A | Offline developer integration examples using public facades | wave 2, stage 18-S2: queued behind 18-S1 |
| C12-6 | 24 | A | Checked specification traceability map | wave 1R, stage 24-R1: approved by independent review; merged into the trunk (review follow-ups closed or documented by the coordinator (`d1c015ac`); widening the layer scan stays open) at `d1c015acff` |
| HIST-S1 | 20 | B | Draft editor: clear dependent amounts (historical slice S1) | wave 1, stage 15-S1: approved; merged at `1fa33980` |
| HIST-S2 | 19 | C | Reviewed retention deletion (historical slice S2) | owner decision; not ported |
| HIST-S3 | D | A | Port the documentation reconcile from #328 (three files) | delivered by #334 (commit `51e1245a`), which is in the trunk; the separate port was dropped |
| FU-01-1 | 01 | C | Lifecycle receipt follow-ups from review 01-R1: retryable result when a lagging provider returns no transaction body for a receipt above the head; a test for the read-only argument of the anchored nonce read; a characterization test for a served receipt whose parent walk fails | wave 2, stage 01c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-01-2 | 01 | C | `recover()` should skip a stored, locally originated Solana approve instead of failing the unlock of the whole profile (review 11-R1-F1; present before lane 11) | wave 2, stage 01c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-11-1 | 11 | B | Restart case for the hashless `failed` cell of the lifecycle semantics table: the journal holds a locally cancelled value-moving record until native reconciliation (review 11b-R1-RR1-F1) | wave 2, stage 11c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-22-1 | 22 | C | Limits of the static build scan (review 22-R1): non-literal `ReleaseEnabled` forms, the referrer meta, active documents that are not HTML, extra policy or routing files, duplicate keys in `content-policy.json` | wave 2, stage 22b-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-23-1 | 23 | A | Split the Solana `program` job into two jobs that share one program build (estimate from step timings: about 38 minutes of wall time in place of 72; not measured) | wave 2, stage 23b-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-24-1 | 24 | A | Widen the package layer check to every non-test source under `packages/<name>/` (review 24-R1 F1; the limit is documented in `scripts/lib/package-layers.mjs`) | wave 2, stage 24c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-19-1 | 19 | B | The diagnostics closed error list does not name `REKEY_REQUIRED`, so that failure is not recorded in local diagnostics (found at integration of lanes 16 and 19) | owner decision (the list is a specified schema); behaviour pinned by a test |
| FU-06-1 | 06 | C | Standalone EVM recovery tool: compare a receipt with the finalized height it was classified against (today the session's first finalized height is used; the result is still a refusal and a retry corrects it) and pin the boundary with a test; correct two README bullets that hold for `receipt()` only (review of the coordinator commits, findings F4 and F5) | wave 2, stage 06c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-13-1 | 13 | B | Relay pool follow-ups from review 13-R1: a shed EOSE edge case, a forfeiture test that does not detect a missing forfeiture, a stale README sentence and the Capacity paragraph of the spec | wave 2, stage 13c-S1: in progress (wave 2 started on 25 December 2026 at 01:51Z) |
| FU-13-2 | 13 | B | Wire the reserved-author protection of the ad book and a separate own-adverts feed into the EVM localnet controller (interface request of stage 13-R1) | queued for the EVM hub wave, after lane 05 |
| FU-04-1 | 05 | C | A send that the wallet refused (no transaction hash) keeps its nonce reserved, also after the record expires. Reviews for other trades that would use the same nonce (approve, release, refund) are refused with `CONFLICT` and the profile locks, until the wallet uses that nonce. Found by the nonconforming-token harness of stage 04-R1; the behaviour was on the trunk before it | owner decision (it follows from the D9 rule that an uncertain send is never treated as safe to retry, and it conflicts with exit availability for other trades); the harness prints it as `# REPORTED:` and does not assert it |
| FU-04-2 | 23 | A | Run `test:localnet:erc20:nonconforming` in hosted CI (`evm-escrow.yml`, job `local-trade`; the run takes four to five minutes locally) | wave 2, stage 23b-S2: queued behind 23b-S1 |
| FU-01-3 | 01 | C | A terminal `expired` or `failed` EVM record can read `reorged` after its nonce is used, with no reorganization observed (review 04-R1, finding 04R1-4; not traced to its cause yet) | wave 2, stage 01c-S2: queued behind 01c-S1 |
| FU-09-1 | 09 | C | Solana localnet follow-ups from reviews 09-R1 and 09-R2: the diagnostic panel must not point to a new profile when the escrow is already paid out; the exit note and the panel must not contradict each other about refreshing; one guard test never reaches its guard; three behaviours have no failing test; one copy string | wave 2, stage 09c-S1: in progress (started on 25 December 2026 at 01:58Z; single owner of the Solana localnet hub files in wave 2) |
| FU-05-1 | 05 | C | EVM localnet follow-ups from review 05-R1: budget checks without a failing test; the isolation notice is also shown for commands that sent nothing | queued for the EVM hub wave, after lane 05 |

## Consolidation ledger

Donor pull requests were compared with main by test name, file content and sampled diffs. A closed pull request was not assumed to be finished or unfinished: each verdict below has its evidence in the scout notes. No branch was deleted, force-pushed or rewritten. The frozen head of [#325](https://github.com/djshellshoxxx/p2p-offramp/pull/325) was not modified.

### Team A (EVM)

| Donor | Lane | Verdict | Residual |
| --- | --- | --- | --- |
| [#296](https://github.com/djshellshoxxx/p2p-offramp/pull/296) | 01 | superseded by main | - |
| [#322](https://github.com/djshellshoxxx/p2p-offramp/pull/322) | 01 | superseded by main | Docs only: the written F1 owner decision is not recorded in main. |
| [#311](https://github.com/djshellshoxxx/p2p-offramp/pull/311) | 01 | superseded by main | - |
| [#311](https://github.com/djshellshoxxx/p2p-offramp/pull/311) | 02 | superseded by main | None. Do not port the spec text. |
| [#40](https://github.com/djshellshoxxx/p2p-offramp/pull/40) | 02 | superseded by main | - |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 02 | superseded by main | A bounded 65-block scan for an unknown hash is not in main, which uses a user-supplied hash instead. Design idea only. |
| [#26](https://github.com/djshellshoxxx/p2p-offramp/pull/26) | 02 | superseded by main | - |
| [#28](https://github.com/djshellshoxxx/p2p-offramp/pull/28) | 02 | superseded by main | - |
| [#320](https://github.com/djshellshoxxx/p2p-offramp/pull/320) | 03 | superseded by main | None |
| [#246](https://github.com/djshellshoxxx/p2p-offramp/pull/246) | 03 | superseded by main | Only the prose file EIP1271_NATIVE_ACCEPTANCE_RECOVERY_20261123.md is absent; no behaviour is missing. |
| [#249](https://github.com/djshellshoxxx/p2p-offramp/pull/249) | 03 | superseded by main | None in behaviour |
| [#250](https://github.com/djshellshoxxx/p2p-offramp/pull/250) | 03 | superseded by main | None in behaviour |
| [#40](https://github.com/djshellshoxxx/p2p-offramp/pull/40) | 03 | superseded by main | No wallet residual found. Its storage, security, Sepolia and formal files were compared by presence and test titles only, so those lanes should judge their own content. |
| [#311](https://github.com/djshellshoxxx/p2p-offramp/pull/311) | 04 | not applicable | - |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 04 | superseded by main | None required. |
| [#35](https://github.com/djshellshoxxx/p2p-offramp/pull/35) | 05 | not applicable | Test intent only. Do not copy the F01 300 s release margin. |
| [#247](https://github.com/djshellshoxxx/p2p-offramp/pull/247) | 05 | fully in main | - |
| [#248](https://github.com/djshellshoxxx/p2p-offramp/pull/248) | 05 | fully in main | - |
| `chatgpt/zero-codex/d9-marker-failure-20261110` | 05 | fully in main | - |
| `chatgpt/zero-codex/d9-restored-* and d9-restore-regression (9 residual branches)` | 05 | superseded by main | - |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 06 | superseded by main | - |

### Team B (Solana)

| Donor | Lane | Verdict | Residual |
| --- | --- | --- | --- |
| [#301](https://github.com/djshellshoxxx/p2p-offramp/pull/301) | 07 | superseded by main | None. Do not port the donor behaviour. |
| [#305](https://github.com/djshellshoxxx/p2p-offramp/pull/305) | 07 | superseded by main | None found. |
| [#300](https://github.com/djshellshoxxx/p2p-offramp/pull/300) | 07 | superseded by main | None found. |
| [#240](https://github.com/djshellshoxxx/p2p-offramp/pull/240) | 08 | superseded by main | Only historical execution evidence logs are absent. |
| [#241](https://github.com/djshellshoxxx/p2p-offramp/pull/241) | 08 | superseded by main | Only historical execution evidence logs are absent. |
| [#242](https://github.com/djshellshoxxx/p2p-offramp/pull/242) | 08 | superseded by main | Only historical execution evidence logs are absent. |
| [#244](https://github.com/djshellshoxxx/p2p-offramp/pull/244) | 08 | superseded by main | Only historical execution evidence logs are absent. |
| [#275](https://github.com/djshellshoxxx/p2p-offramp/pull/275) | 08 | fully in main | - |
| [#281](https://github.com/djshellshoxxx/p2p-offramp/pull/281) | 09 | superseded by main | None found. |
| [#290](https://github.com/djshellshoxxx/p2p-offramp/pull/290) | 09 | superseded by main | Only docs/development/AUTONOMOUS_FEATURE_LEDGER_20261201.md, a historical status record, is absent. |
| [#294](https://github.com/djshellshoxxx/p2p-offramp/pull/294) | 09 | superseded by main | None. Do not port. |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 10 | superseded by main | Outside this cluster: apps/web/test/trade-review-safety-disclosure.test.mjs is not in main. The UI lane should decide. |
| [#301](https://github.com/djshellshoxxx/p2p-offramp/pull/301) | 11 | superseded by main | - |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 11 | superseded by main | None for this lane. |

### Team C (application, recovery, privacy)

| Donor | Lane | Verdict | Residual |
| --- | --- | --- | --- |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 12 | not applicable | Nothing for this lane |
| [#295](https://github.com/djshellshoxxx/p2p-offramp/pull/295) | 12 | not applicable | - |
| [#28](https://github.com/djshellshoxxx/p2p-offramp/pull/28) | 12 | superseded by main | - |
| [#28](https://github.com/djshellshoxxx/p2p-offramp/pull/28) | 13 | superseded by main | Only a HttpFetchPort type re-export in transport/index.ts; no relay behaviour |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 13 | not applicable | - |
| `#297` | 13 | fully in main | - |
| `#304` | 13 | fully in main | - |
| `#307` | 13 | fully in main | - |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 14 | unique residual | Chat publish-failure handling and its test; also journal serialization (other lane) |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 14 | fully in main | - |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 15 | superseded by main | Cosmetic technical-details collapse in offline review |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 15 | unique residual | Crypto amount display and disclosures; does not close the fiat gaps |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 15 | superseded by main | - |
| [#239](https://github.com/djshellshoxxx/p2p-offramp/pull/239) | 16 | superseded by main | - |
| [#42](https://github.com/djshellshoxxx/p2p-offramp/pull/42) | 16 | superseded by main | - |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 17 | unique residual | Solana restore receipt, uncertain state, inventory recheck and tests; land through its own PR, do not reimplement. |
| [#243](https://github.com/djshellshoxxx/p2p-offramp/pull/243) | 17 | superseded by main | - |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 18 | unique residual | Land or rebase first; keeps exits fresh after chat publish failure and wallet changes. |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 18 | superseded by main | - |
| [#243](https://github.com/djshellshoxxx/p2p-offramp/pull/243) | 18 | unique residual | Test tooling only; not a lane gap. |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 19 | unique residual | Disclosure and error wording arrive with pr/326; do not duplicate. |
| [#243](https://github.com/djshellshoxxx/p2p-offramp/pull/243) | 19 | not applicable | - |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 20 | unique residual | All of it: disclosures, restore holds, serialized wallet revocation, funded exits on relay failure, Pages demo, CDL branding. Integrate first. |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 20 | superseded by main | TradeTermsReview reorder plus its test moves network/contract into collapsed details; not recommended. |
| [#295](https://github.com/djshellshoxxx/p2p-offramp/pull/295) | 20 | unique residual | Nothing beyond what pr/326 carries. |
| [#327](https://github.com/djshellshoxxx/p2p-offramp/pull/327) | 20 | unique residual | Nothing beyond what pr/326 carries. |
| [#328](https://github.com/djshellshoxxx/p2p-offramp/pull/328) | 20 | unique residual | Docs reconciliation only; no product behaviour. |
| [#43](https://github.com/djshellshoxxx/p2p-offramp/pull/43) | 20 | superseded by main | Its verified-backup precondition before a new trade is not in localnet; no spec text found requiring it. |
| [#326](https://github.com/djshellshoxxx/p2p-offramp/pull/326) | 21 | unique residual | Merge before lane 21 items to avoid conflicts in both roots. |
| [#302](https://github.com/djshellshoxxx/p2p-offramp/pull/302) | 22 | superseded by main | - |
| [#309](https://github.com/djshellshoxxx/p2p-offramp/pull/309) | 22 | fully in main | - |
| [#255](https://github.com/djshellshoxxx/p2p-offramp/pull/255) | 22 | superseded by main | - |
| [#317](https://github.com/djshellshoxxx/p2p-offramp/pull/317) | 23 | superseded by main | - |
| [#315](https://github.com/djshellshoxxx/p2p-offramp/pull/315) | 23 | fully in main | - |
| [#316](https://github.com/djshellshoxxx/p2p-offramp/pull/316) | 23 | fully in main | - |
| [#312](https://github.com/djshellshoxxx/p2p-offramp/pull/312) | 23 | superseded by main | - |
| [#324](https://github.com/djshellshoxxx/p2p-offramp/pull/324) | 24 | unique residual | Pages demo, CDL branding, trade safety-disclosure test: UX/distribution lanes, nothing for lane 24. Lifecycle edits not line-verified here. |
| [#45](https://github.com/djshellshoxxx/p2p-offramp/pull/45) | 24 | superseded by main | journey/retention/favorites files absent from main; do not restore for this lane. |
| [#46](https://github.com/djshellshoxxx/p2p-offramp/pull/46) | 24 | superseded by main | None actionable. |

### Team D (historical branches)

All 132 branches that are not plain ancestors of main were assigned to one of 19 families. No recorded claim that a branch was absorbed was contradicted. Three slices are recoverable: S1, the draft editor clearing dependent amounts (lane 20, Tier B, wave 1); S2, reviewed retention deletion (Tier C, destructive, needs owner confirmation, not ported); S3, the documentation reconcile from #328 (Tier A). The alternative D1 carrier (#159, #84) and the custodial ledger family conflict with accepted decisions and are never ported. #142 carries branch-deletion scripts; they were not run.

| Family | Branches | Verdict | Evidence |
| --- | --- | --- | --- |
| G01 aggregate compassionate-turing | 1 | superseded by main | Aggregate merge of open PR heads; non-ancestor heads are #255 #275 #290 #294 #295 #296 #246/249/250, covered below. Residue: pages demo, CDL exception, 4 docs. 539 added test names, 18 missing: demo/CDL plus one superseded stealth test. |
| G02 PR#26 journey/retention stacks | 18 | unique residual | Mostly superseded by the localnet journey (test intent only per CORE_INTEGRATION:19). Not in main: dependent-amount clearing in apps/web/src/trade/draft-controller.ts edit() (probe confirmed) and reviewed retention deletion UI/Worker ops. |
| G03 early stack slices s01-s05 | 11 | superseded by main | Only 2-3 test names missing per slice, all evolved variants. The blank-warning test is in main with more invisible cases (apps/web/test/locale-catalog.test.mjs:78). |
| G04 x-recoveries (#311 #306 #309) | 3 | superseded by main | Consolidated by #325. scripts/test-evm-reconcile-local.mjs on main has 17 pass sites including DATA01; residue is older wording. |
| G05 Nov 4-14 pr-merged chain | 22 | superseded by main | PRs merged into bases that reached main. Added test names are all present except one sepolia-hygiene name; that donor file passes 14/14 on main. Residue is later evolution. |
| G06 D9 restore tests | 10 | fully in main | 183 added test names, 0 missing; restore/nonce cases are in packages/domain/test/intent-journal.test.mjs. |
| G07 exchange v2 D1 carrier (#159/#84) | 1 | conflicting | Alternative D1 carrier; D1 Option B landed via #150 (LEDGER 'Overlap to resolve'). Do not import. Lane 12 may read exchange-v2.test.mjs for test intent (reorder, tombstone, ledger capacity); 31 v2-shaped names are absent. |
| G08 codex funding/startup continuations (#239-#244) | 6 | superseded by main | Absent files are evidence .gz/docs. Code residue 9-80 lines; 119 added tests, 0 missing by name; main startup.ts requiredApiStatus is stricter. |
| G09 Solana lifecycle/funding/retention | 7 | superseded by main | One test name missing (reverse slot race), covered at solana-payout-readiness-race.test.mjs:161 plus controller needsPostReconcileRead. Some donor tests fail on main only where main is stricter (sendRpc, manual risk). |
| G10 EVM lifecycle/EIP-1271/bindings | 7 | superseded by main | scripts/test-eip1271-local.mjs has modes 0-6 and a transport negative control. #296 lifecycle tests 35/36 on main; the one failure is owner decision F1 (tx-lifecycle.test.mjs:487-491). F1 patch applied. |
| G11 optional packages | 13 | superseded by main | Source is in packages/ via #224-#232 with later hardening (#331 and boundary fixes); locker.ts diff shows main is the hardened side. Activation stays off (D7). |
| G12 Semaphore research | 2 | optional deferred | Archived by accepted decision (BRANCH_CONSOLIDATION_MASTER.md ~L162-176); isolation finding unfixed, do not restore. |
| G13 custodial ledger | 1 | conflicting | payments/db/*.sql custodial ledger and holds; violates the non-custodial / no custodial ledger rule. Never port. |
| G14 #324 safety fixes and UX | 1 | superseded by main | Donor tests on main: tx-lifecycle 38/38 (incl. F1), evm-submit 10/10, b1b 7/7, chain lifecycle 19/19, prepared-actions 40/40. Safety copy is in locale/en.ts:660-668. Residue: demo/CDL (G15) and a disclosure layout choice. |
| G15 Pages demo (#295, #327) | 2 | optional deferred | #325 excluded Pages publication. pr/326 carries the same demo and CDL external-link policy exception (deploy by workflow_dispatch only). kind-johnson differs from pr/326 only by docs/handoffs/CLAUDE_SWARM_20261222.md. |
| G16 #328 docs reconcile | 1 | records only | 3 docs edits not in main. Count fix is correct: harness has 17 pass() sites, spec-transaction-lifecycle-journal.md:151 says 16. Also restores uncovered-limits list and pins #306/#176/#142. |
| G17 #326 journey completion (open PR) | 1 | unique residual | Open draft, merges cleanly: wallet-revocation journal serialization, funded exits on relay failure, Solana restore holds, disclosures, 4 tests. Integrate the PR; do not re-implement. It also lands the G15 demo. |
| G18 records, docs and prompts | 19 | records only | Docs, handoffs, inventories, prompts and evidence (#176, #142 etc). #142 carries branch-deletion scripts: do not run. Dated spec text has been superseded on main. |
| G19 CI/tooling chores | 6 | superseded by main | Main has persist-credentials:false, path filters, curl --proto and scripts/ci/install-evm-tools.sh instead of inline tool checks; ws and sha-pin tests/lines present; CLI argument case covered by a broader singleton-option test. |

## Owner decisions outstanding

These are recorded, not resolved. No lane may choose an answer.

- D2 trust root and key pin remain owner-only. `ReleaseEnabled=0`.
- Main has no branch protection. Whether to add it is the owner's call; no lane changes it.
- D1 open items: withdrawing an acceptance; latest versus finalized funding recheck; the wallet prompt for the second statement; mixed v1 and v2 sessions; inbox and relay-auth policy.
- D5 open items: production deadline margin; per-mint freeze policy. D6: invite signing-key profile.
- F1 edge cases: a finalized effect whose receipt is permanently unavailable; an approval with an omitted receipt classified as replaced; a wallet-chosen different nonce.
- Record formats: binding a stored trade to its deployment (W17-1) and the rule for version 1 records; a new intent action for an app-sent journaled withdrawal; storing a user-supplied, natively proven replacement hash as a journal successor (L01-1).
- Reviewed retention deletion (DATA01, slice S2); the whole-profile deletion contract; a message expiry envelope; kind 10050 and NIP-42 policy; page-hidden auto-lock on mobile.
- Every Tier C lane needs written owner approval and independent review before it may merge to main.
- Pages demo workflow: the owner's hold of 20 December on #326 stands. Three configurations exist: #326's (upload and deploy only on a manual dispatch on main), #334's (no workflow) and lane 23's (checks only, no deploy job, no artifact upload and no Pages permission). The trunk now carries lane 23's checks-only workflow as a proposed non-deploying configuration. It is a proposal, not the owner's approval. A policy test refuses any workflow that requests `write-all`, the `pages` or the `id-token` write permission, or that uses one of the three Pages actions; it cannot recognise a deployment made by an ordinary command in a `run` step, so workflow changes still need review. The owner chooses, and publication stays unauthorized. `docs/PUBLIC_DEMO.md` still records the 1 December publication request, with the owner's 20 December hold now quoted above it: the owner should confirm which stands. #326's CDL link-policy exception also needs confirmation.
- Documentation copy bindings: stages 15-S1 and 16-R1 change `apps/web/src/ui/locale/en.ts`. All six monitored strings still match, pull-request mode warns and passes, strict main fails until the bindings are refreshed from a reviewed main commit. The owner must agree to that two-step landing, as for #325.
- The 16 decisions that #334 records in [`COMPLETION_ROUND_20261224.md`](COMPLETION_ROUND_20261224.md) (in-app EVM withdrawal, SOL-4, SOL-5, SOL-7, SOL-8, NIP-42, kind 10050, session durability before acceptance, durable negotiation redelivery, contract review W4, the idle-lock disclosure text, the CI disk budget for the Solana program job, the Node floor and devcontainer pin, archive tags, the localnet harness, the non-deploying Pages workflow). None is resolved here.
- Whether a failed escrow observation for one trade should be isolated like an unreconcilable intent (stage 05-R1 implements only the ordered part).
- Whether watch-only mode may allow backup verification, which needs no wallet but reads the vault (stage 09-R1 keeps it closed).
- Whether contract-wallet users may act as local signers. Stage 05-R3 refuses them with a typed reason and adds no support.
- Journaled EVM lifecycle and the parent-hash walk (found by stage 01-R1, present on the trunk before it): the lifecycle checks a receipt's block by height only, so a provider that serves a consistent receipt, body and header from a fork below finality can make reconcile record `finalized` or `failed` although the receipt reader's 256-block parent walk refuses the same receipt. Requiring the walk needs an owner rule for receipts deeper than 256 blocks. Not changed here; a probe is saved.
- A latched intent whose stale receipt sits above a shrunken chain head (review 01-R1, finding R1-2): the trunk now writes nothing and returns a retryable `UNAVAILABLE`, where it recorded `reorged` before. Terminal authority is revoked in both. The owner may prefer the earlier label.
- Provider requirement implied by stage 01-R1: `eth_getTransactionCount` must accept the EIP-1898 block object. This was checked on local anvil only; a provider that silently ignores the object cannot be detected.
- Whether `REKEY_REQUIRED` joins the diagnostics closed error list (a specified schema). Today such a failure reaches the user with guidance but is not recorded in local diagnostics.
- CI workflow edits in lane 23 (pinned runner image and Node release, job timeouts, the preinstalled runner Chrome in place of a third-party action, the Solana disk-release step). #334's record says the Solana disk edit needs the owner's confirmation. None of them removes a check; hosted proof comes with the first hosted run of the new files.
- A wallet-refused send blocks other trades (FU-04-1). The journal keeps the nonce of a send that has no hash, also after the record expires, so a review for another trade on the same nonce is refused with `CONFLICT` and the controller locks the profile. That is fail-closed under D9, but one refused wallet prompt can stop release and refund of unrelated trades until the wallet uses that nonce outside the app. The owner must say when, if ever, such a nonce may be used for another trade. Nothing is changed here.
- The controller part of the lane 14 fix changes behaviour: a chat error would no longer fail refresh or connect, and a loaded chat history would not be read again on refresh. It needs the owner's acceptance together with an independent review before it lands.
- Relay limits found by review 13-R1: every reconnect re-arms the stored-history allowance, there is no byte budget beyond the frame cap, and a relay can get a fresh allowance on the same connection by closing a subscription (bounded by the resync limits). The reserved share of the ad book for the user's own adverts is proposed as 8 of 32. The owner accepts or changes these bounds.
- Solana (reviews 09-R1 and 09-R2): a recipient whose own account does not fit the 2 MiB RPC reply is refused a payout in this app (fail-closed, documented). Whether the app may advise funding the same proposal again from a new profile when an expired funding shows no escrow and its history is gone. Closing an intent whose history no node can prove would need a new class of terminal evidence; none is added.

From the lane scouts:

- Lane 01: May a finalized escrow effect settle a fund whose receipt and body are permanently unavailable at the provider? Refund is CONFLICT meanwhile. F1(a) does not cover it.
- Lane 01: Should an approval with a recorded hash and an omitted receipt stay replaced? F1 text says approve is unchanged; a successful approval was classified replaced in a scratch test.
- Lane 01: All three items are Tier C and need written owner approval to merge. They can be implemented and prepared now.
- Lane 02: Confirm that a user-supplied, natively proven replacement hash may be stored as a journal successor. The F1 decision requires such a successor but does not say how one is created for a transaction the wallet made itself.
- Lane 02: Decide how to recover when the wallet uses a different nonce than the reviewed one. Probe: the escrow is funded but reconcile always returns INTEGRITY_FAILURE, so that trade has no in-app exit.
- Lane 03: All four work items change signing or review behaviour, so D8 Tier C requires written owner approval before merge. They can be implemented and prepared now.
- Lane 03: The wallet prompt for the second D1 statement is still listed as open for the owner. L03-2 only displays what is already signed and must not be treated as closing it.
- Lane 03: Letting a local contract-wallet user sign: the adapter accepts only 65-byte EOA signatures. The accepted record covers verifying a peer's contract signature and does not clearly approve this path.
- Lane 03: Latest versus finalized block for funding rechecks, and withdrawal of an acceptance, remain open.
- Lane 04: Pinning a token's runtime hash would add a registry field and a trust rule for upgradeable tokens, so it needs an owner decision.
- Lane 05: L05-1 and L05-2 are Tier C and need written owner approval to merge.
- Lane 05: No approved semantics exist for a user abandoning a marked attempt beyond the drop rule and chain proof. None is proposed here.
- Lane 06: A withdrawal sent and journaled by the app needs a new Intent action. Older clients reject unknown journal content for the whole profile, so the record format needs an owner decision.
- Lane 06: A real recovery package needs an owner-pinned release key. With no pin the builder returns KEY_UNPINNED, so only fixture packages can be built and tested.
- Lane 07: Closing an intent whose history no node can prove would need a new terminal evidence class. That changes the meaning of financially significant records.
- Lane 07: Tier C work (signing, recovery) can be prepared but needs written owner approval to merge.
- Lane 08: Production deadline margin policy is still open (D5 question 4). Localnet uses explicit configured margins.
- Lane 08: Tier C work needs written owner approval to merge.
- Lane 09: Tier C work (recovery, journal) needs written owner approval to merge.
- Lane 09: A trade full of protected records (signed, marked, restored or successor-linked, 32-record cap) refuses new intents. The accepted policy excludes this case, so changing it needs a new decision.
- Lane 10: Owner must decide whether separate terms consent is still wanted, plus replay horizon and capacity values, and key rotation or restore policy.
- Lane 10: Per-mint freeze-authority policy, client deadline margin and any public mint list remain undecided.
- Lane 10: L10-1 sits on a Tier C path and needs written owner approval to merge.
- Lane 11: L11-1, L11-2 and L11-4 change recovery or journal code and need written owner approval to merge.
- Lane 12: D1 open items: withdrawing an acceptance, latest vs finalized funding recheck, second-statement wallet prompt, mixed v1/v2 sessions, inbox/relay-auth policy
- Lane 13: Recipient inbox discovery (kind 10050), NIP-42 AUTH policy and public-offer event profile
- Lane 14: Message expiration needs a frozen expiry/sequence envelope profile; do not invent a wire field.
- Lane 15: Buyer cannot re-read the paid beneficiary after the guidance window, and G17 mentions post-payment communication/evidence export; showing instructions outside a fresh preflight or exporting them is undecided.
- Lane 16: Whole-profile deletion has no approved contract; G02 forbids routine whole-vault deletion.
- Lane 17: W17-1 needs an owner decision on the new trade-binding record and on how to treat existing v1 trades with no corroborating record. Read-only retention is the proposed safe default.
- Lane 17: Tier C items need written owner approval to merge, though they can be implemented and prepared.
- Lane 18: Release-pinned (real) recovery packages need the D2 release key pin, still proposed and owner-only.
- Lane 18: App-sent journaled withdraw would extend the persisted intent format.
- Lane 18: Whether a mined tx with a wallet-chosen nonce may settle its intent is a lifecycle integrity rule change.
- Lane 18: Tier C items need written owner approval to merge (D8); implementation can proceed.
- Lane 19: Diagnostics can only be configured with a verified release, which depends on the owner's D2 key pin.
- Lane 20: pr/326 (which this lane builds on) is an unmerged draft. Its restore-hold and wallet-revocation journal changes look D8 tier C, so merging needs written owner approval.
- Lane 20: Sending the withdrawal from inside the app would need a new journaled intent action (financial record format change). Not proposed.
- Lane 21: Invite signing-key profile is open, so no invite verifier or authenticated invite creation can be built.
- Lane 21: Both trading roots lock the profile when the page is hidden, so a phone user switching to a bank app must unlock and reconnect. This is deliberate safety behaviour; changing it needs an owner call.
- Lane 22: D2: owner-controlled trust-root generation, pinning and signing. No testnet release, signed distribution or configured signed update until then.
- Lane 22: Merging release-verification changes (both work items) needs written owner approval under D8 tier C.
- Lane 23: main has no branch protection or ruleset, so no check (container build included) is required. Only the owner can change this.
- Lane 24: Binding a capability manifest digest into signed terms (D4 Option B) and any G14 to G16 mapping are not approved; declarations must stay inert.

## Release blockers

- `ReleaseEnabled=0` by decision; the D2 trust root is not established.
- Tier C written approvals are outstanding for #326 and for every Tier C lane here.
- The real-validator Solana gates and the browser gates must be re-run on the exact integrated source.
- No public deployment, signing or Pages publication is authorized.
- The devcontainer image has not been built in the engineering environment (no Docker daemon). The hosted `Build and qualify foundation lab` job is the only container evidence.
- Chat can block release and refund in the EVM localnet client (reproduced by stage 14-R1 and confirmed by its reviewer). The controller part of the fix is not reviewed and not in the trunk.
- A send that the wallet refused can block release and refund of other trades until the wallet uses that nonce (FU-04-1). The rule is the owner's to set.

## Milestones

- 24 December 2026: intake and baseline pins; 13 read-only scouts returned 66 evidence-backed work items and 28 shared-file claims, each resolved to one owner; wave 1 started with 19 tracks and 29 stages.
- 24 December 2026, about 15:10Z: wave 1 stopped by an account usage limit. Six stages approved by independent review (06-S1, 13-S1, 03-S1, 09-S1, 19-S1, 15-S1); seven implemented without a completed review; the rest interrupted.
- 24 December 2026, 23:29Z: trunk moved onto #334 (`0fa4c2be5`) and pushed. The red container check is green on that head. Wave 1R started: 13 tracks, 17 stages.
- 25 December 2026, 01:27Z: eleven lanes integrated on the local trunk `f6d732ebd` (01, 06, 10, 11, 11b, 15, 16, 19, 22, 23, 24). The full local gate run passes on that commit: `npm test` 4368 of 4368 under Node 24.19.0 and under Node 24.24.0, and every static check and named EVM script (four of them on a second run, after the worktree set-up was corrected).
- 25 December 2026, about 01:45Z: findings of the independent review of the coordinator commits closed (`5c3efbfd`); lanes 13, 04 and 09 integrated, fourteen lanes in all; trunk code head `2467c041a`. Wave 1R still has lane 05 (stages 05-R2 and 05-R3) and lane 14 (second review) in work.
- 25 December 2026, 01:51Z: wave 2 started from `2467c041a`: twelve tracks and seventeen stages. Eleven tracks touch neither localnet hub and run five at a time (lifecycle follow-ups, the finalized-height comparison of the EVM recovery tool, a standalone Solana recovery tool that only reads and prints, read-only backup inspection, status and recovery-reference evidence, build-scan hardening, relay follow-ups, a vault crash qualification, two CI changes, the layer scan, one portal checklist line). The twelfth is the new single owner of the Solana localnet hub files (review follow-ups, then read-only retention of recovery trades whose deployment does not match). The EVM localnet hub stays with lane 05 until its last stage is reviewed.
