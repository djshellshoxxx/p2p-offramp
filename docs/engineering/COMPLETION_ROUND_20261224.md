# Completion round, 24 December 2026

Status: development branch `nodata/stoic-dijkstra-onzcpk`, stacked on main `f860818b`. `ReleaseEnabled=0` throughout. Nothing here deploys, publishes, signs or enables trading. No merge is implied: `agents.md` forbids merging without explicit owner authorization, and hosted CI could not run (see Blockers).

## Scope delivered

Seven implementation rounds, each task built in an isolated worktree, adversarially reviewed against its spec, and merged only after review. All changes stay inside existing constraints: noncustodial, client-side signing, no new contracts, custody or backend, no weakened financial invariant. No arbitrator authority was added.

| Area | Change |
| --- | --- |
| Relay | Stored-history burst is delivered per subscription (was capped by one shared bucket). `onClosed` signals event-cap and relay CLOSED instead of silent stop. |
| EVM localnet journal | Wallet revocation and journal writes serialized. A failed chat publish refreshes chain state and keeps direct release and refund exits reachable. |
| EVM localnet inbox | Refused or overflowed wraps are no longer lost silently. Closed subscriptions re-open. |
| EVM localnet trades | `trade.archive` frees capacity and tombstones terms. Offer and accept are refused at capacity before any wallet prompt. |
| EVM localnet negotiation | Explicit in-memory `delivery.retry` (identical held wrap, at most 5 attempts, no signing, lost on lock or reload). Awaits owner contract review. |
| EVM localnet UI | Honest unknown-outcome copy, auto-lock and review-countdown notices, exact amounts and plain deadlines, offer timing inputs, relay and wallet notes, confirm-passphrase on create, visible-tab refresh (read-only), hold status, offer context and refusal notices on sessions. |
| EVM chain reader | Receipts below the read anchor are bound to it by a bounded parent-hash walk (256 blocks, fail closed). Read-only recipient credit read. |
| Solana localnet | Restore hold and G03 alignment, network and signer disclosure, in-app seller proposal composer, plain error text, disabled-exit explanations, seller balance and rent warning. |
| Storage | Best-effort persistent storage request for the vault. |
| Wallet | AbortSignal isolation holds on Node 24.0 to 24.21 (was failing 6 tests on the pinned 24.19.0 image). |
| Recovery visibility | Profiles holding an unsupported saved trade unlock with that trade quarantined read-only (damaged records still abort). The receipt shows the recipient's pending credit for both roles, never a failed read as zero. |
| Tooling and records | Artifact verifier no longer needs `throwIfNoEntry`. `lines_on_main` helper fails closed. Governance check-all test ported. Pages demo build recovered from #324, #295 and #326 with no deploy workflow. Decision packets for Solana negotiation and SPL funding. Fresh-worktree recipe in `docs/TEST_TOOLCHAIN.md`. |

## Evidence

Local only. Node 24.24.0, Anvil, forge and cast 1.5.1, solc 0.8.30, Chromium 159 headless.

- Static: typecheck, import boundaries, build-policy, specs, docs and docs-bindings checks pass.
- Unit: wallet, storage, relay, exchange, chain-evm, chain-solana, messaging, domain and the web suites pass.
- Real-chain and browser: `test:localnet:controller`, `test:localnet:browser`, `test:localnet:erc20`, `test:localnet:erc20:browser`, `test:local-evm`, `test:evm:reconcile`, `test:recovery:browser`, `test:backup:browser`, `test:solana:restore:browser`, `test:web:browser`, `build:pages-demo` and `test:pages-demo:browser` pass at the wave 5 head.
- Not run: `forge test` (`npm run test:evm`), `npm run test:escrow`, the Solana validator suites (`test:solana:browser` and similar), the native nostr relay tests that need `P2P_NAK`, and any hosted check.

## Blockers

- GitHub Actions jobs fail before starting: recent account payments failed or the spending limit needs raising. Hosted qualification cannot run until the owner fixes billing.
- `check:docs` and `check:docs:bindings` need full git history (`git fetch --unshallow`).

## Owner decisions


- **evm-inapp-withdraw** In-app journaled withdraw of deferred credit (recipient only). Extends the persisted D9 intent action set and journal format (schemas/intent.ts, tx-lifecycle.ts EFFECTS/prepare whitelist, evm-submit.ts) and the spending-preflight surface; D8 Tier C. Owner must accept the format-compat policy (old v1/v2 records parse byte-for-byte). Alternative: keep scripts/recovery/evm-recovery.mjs as the exit (wave 1 W11 copy documents it).
- **evm-localnet-harness** Human-run dev launcher for the EVM localnet (scripts/serve-localnet-dev.mjs). Conflicts in spirit with the documented library-only policy (`LOCALNET_CLI_REFUSAL` in apps/web/scripts/build.mjs; scripts/lib/localnet-fixture.mjs is 'TEST ONLY'). Owner decides whether a loopback-only human launcher is acceptable. Needs Foundry, not available in the sandbox.
- **SOL-8** Human-runnable local launcher for the Solana localnet app. Same policy question as evm-localnet-harness: buildWeb solana-localnet is library-only by design (docs/consolidation/SOLANA_BROWSER_RECOVERY.md, "There is no ambient environment or CLI profile switch"). Needs pinned Agave 4.1.2/SBF tools and Chromium (hosted only), plus a package.json script. Decide both launchers together.
- **SOL-7** Discard abandoned unfunded Solana proposal to free a capacity slot. New deletion/retention semantics for locally retained trade records (MAX_TRADES=8, no discard command, lifecycle.md:175 'no deletion or pruning API'); precedent SOLANA_CANCELLATION_RETENTION_PROPOSAL_20261127.md needed explicit owner approval.
- **W12** Default app: disclose the 5-minute idle lock in the locale catalog. en.ts is hashed as copySource (scripts/docs/validate.mjs:117): any edit stales every docs claim and main/unsigned staging checks fail until python scripts/docs/generate.py <reviewed-main-sha> runs post-merge. Needs owner agreement on that temporary failure and D8 Tier C approval (CORE_INTEGRATION_20261220.md step 5). All planned tasks therefore avoid en.ts edits (inline English); bundle any wanted catalog changes with this one.
- **preacceptance-session-durability** Offer-stage checkpoint so reload before accept keeps the negotiation. Contradicts the documented contract that restore never reopens negotiation and seller-only history does not qualify (localnet-same-terms-resumption.md, exchange.ts header :193) and changes the D1 checkpoint wire format.
- **relay-inbox-discovery-10050** Kind-10050 inbox discovery and multi-relay routing. D1-peer-acceptance.md:227 and docs/adr/proposed/D1-peer-acceptance-carrier.md:99 leave inbox discovery and relay AUTH policy undecided; endpoint approval and consent policy is owner/ADR scope.
- **S1** NIP-42 AUTH handling in the relay client. Relay AUTH policy is explicitly undecided (D1-peer-acceptance.md:227, proposed ADR) and answering AUTH is a new signing surface with the client identity key (kind-22242 reveals identity to the relay). Decide together with relay-inbox-discovery-10050.
- **evm-negotiation-redelivery-durable** Durable (post-reload) redelivery via encrypted vault write-ahead record. GUIDANCE-REMAINING-2026-11-01.md:10 says no persisted outbound or automatic republish may be invented; durable redelivery needs a new persisted record kind (and exchange checkpoint change). Wave 4 delivers only the explicit in-memory retry.
- **W4-contract-review** Merge approval for in-memory negotiation redelivery (delivery.retry). FEATURE_COMPLETION_TRACKER.md:110 requires owner-coordinated current-contract review. The wave 4 PR stays unmerged until the owner confirms the explicit in-memory retry fits the contract.
- **SOL-4-approval** Approve Solana fresh negotiation scope after reading the wave 1 packet. D1 carrier scope, Tier C signing/terms binding and an import-boundary change. No implementation task may be spawned before written owner approval.
- **SOL-5-approval** Approve Solana SPL browser funding scope after reading the wave 2 packet. Needs a program allowlist change (new deployment), allowed-mint and freeze-authority policy; 'no new smart contracts' and 'no public network' constraints apply.
- **ci-solana-program-disk** solana-escrow.yml program job: free runner disk before Agave/Anchor build. Workflow edit needs owner OK per the swarm handoff, and hosted proof is impossible until GitHub Actions billing is fixed (all jobs on main f860818 fail on billing). Failure seen on 326 head: 'Free space left: 15 MB', validator died ECONNREFUSED 127.0.0.1:19699.
- **pr326-pages-workflow-nondeploy** Pages demo workflow: checks-only landing or explicit deploy authority. No public publish/Pages deploy without authority; coordinator hold on #326 (2026-12-20) requires an owner-approved non-deploying configuration or explicit deployment authority. Planned build task (wave 3) lands only the build profile, no workflow.
- **H-T2** Raise the Node floor/pin to >=24.22.0 instead of (or besides) the H-T1 code fix. New container image digest is a supply-chain pin and makes recorded v24.19.0 evidence fixtures historical (stealth comparison-vectors, security release-locator-openssl, distribution stage test). Choice between code fix (scheduled as H-T1) and toolchain bump is the owner's.
- **pr-T4** Push immutable archive tags for the 10 provenance-only PR heads. Pushing refs to the remote is an owner/D8 action (agents.md forbids it without authorization). Tags archive/pr-N-<shortsha>: 26 94554ecf, 28 b89a87a3, 35 4c5d01c6, 40 7706859d, 42 58b3c876, 43 bc549f47, 45 5a999748, 46 0baa3c1a, 48 494703e8, 176 25edde7b. Non-destructive.

Review before any merge (Tier C or recovery-adjacent): EVM journal and chat port, `trade.archive`, `delivery.retry`, the 256-block receipt bound, unlock quarantine and its journal cancel path (`isSetAside` in `packages/domain/src/intent-journal.ts` lets a never-sent local approve on a quarantined trade be cancelled so it stops holding the account nonce; marked approvals, funding and every other transition are unchanged), the relay pool `publishSlot` wait used before withdraw-cancels and manual negotiation end, the four browser-script edits that add the confirm-passphrase field, and `packages/wallet/src/evm-execution.ts` (AbortSignal isolation in the EVM send path). The new AbortSignal branch has no test in this diff; the existing wallet suite exercises it on Node 24.19.0 and 22.24.0 only, and the pinned devcontainer runs it only when its Node image is used.

Known follow-ups (not fixed here): a leftover prepared fund intent on a quarantined trade still holds its account nonce, so releasing another trade is refused until the wallet nonce moves (value-moving prepares carry no never-sent proof, so they are not cancelled); a never-sent failed intent at the same account nonce can still refuse a release on another trade until the nonce moves (lifecycle handling lives in `packages/domain`); a buyer cancelling a refused offer ends it on the buyer side only because the seller rejects the cancel on a terms-hash mismatch (needs a `packages/exchange` change); the full-chat notice covers the 64-message cap but not the 2 MiB byte cap; if only the relay is banned, `publishSlot` is false at once and a manual end is refused until the profile is reopened or the offer expires (it fails closed); `scripts/governance/check-all.mjs` does not enforce packet pairing (two todo tests record this).

## Not recovered, by design

PRs #26, #28, #35, #40, #42, #43, #45, #46, #48 and #176 remain provenance only. #324 and #295 are superseded by the recovered Pages demo build. #142 contributed only the fail-closed helper. No branch or PR was closed or deleted.
