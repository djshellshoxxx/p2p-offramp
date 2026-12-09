# Engineering checkpoint — December 9, 2026 UTC

This dated checkpoint records the current engineering iteration on branch
`codex/lifecycle-evidence-consistency-20261202` (PR #296). The older task ledger
below is preserved as historical evidence; its status labels are not the current
integration queue.

## Verified source work and integration

| Work | Exact evidence | State |
| --- | --- | --- |
| G12 consistent inclusion evidence (PR #296) | Synced onto `origin/main` `017166ccf4e0ff603d8f9a1f0b8c04e1c7804284` (containing `6b4166dee6f4240f2116e6cd1c371a2ca6c677cc`); hardened `tx-lifecycle.ts` and `evm-submit.ts` for receipt/tx/header consistency, canonical finalized & anchor headers, stale non-canonical receipt handling, superseded `expired`/`replaced` successor preservation, `hasLocalPreparation` gating, uint256 (`< 2^256`) bounds, hostile proxy/prototype/getter rejection, and `walletChanged` validation. | Hardened, fuzzed (6,000 cases, 0 violations), and verified locally; dedicated branch `codex/lifecycle-evidence-consistency-20261202`, awaiting hosted CI on pushed head and D8 Tier C owner review/merge. |
| Lab-output ignore repair | [PR #259](https://github.com/djshellshoxxx/p2p-offramp/pull/259), merged as `976ed3a5a4249029d5c8a44786fc6097a471044a`; final tree equals the qualified source, with ordered parents verified. | Integrated after independent source/Git fixture review, 14 successful checks and successful Snyk. Original branch retained. |
| Consolidation evidence links | [PR #245](https://github.com/djshellshoxxx/p2p-offramp/pull/245), repair `999ff790628bd3b3110b3820981a79836af48032`, synchronized head `5d961643793388b534e6d3750fc6d03df2e9b79f`. | Nine links repaired on the existing branch; 204 relative targets, six JSON files, 137 ancestor entries and 678 historical blob identities independently checked. Fresh hosted qualification pending. |
| Settings endpoint details | [PR #291](https://github.com/djshellshoxxx/p2p-offramp/pull/291), reviewed head `502e6865fe975cad1bc744563378d0fd259d0e67`. | No actionable finding in the bounded review; 33 focused tests, four typechecks and boundaries passed. D8 named CodeRabbit/Qodo review and current-target qualification remain separate. |

## Executed checks and limits

- G12 PR #296 owned unit suites (`packages/domain/test/tx-lifecycle.test.mjs` and `packages/wallet/test/evm-submit.test.mjs`): **46 passed, 0 failed** (`0/7` red before fixes for the 7 new regression cases; 46/46 green after fixes).
- Deterministic seeded fuzz campaign (`fuzz-pr296.mjs`, `--seed 20261209 --cases 6000`): **6,000/6,000 passed, 0 invariant violations** in **337,355 ms** across 6 families (1,000 cases each: `inclusion-evidence`, `block-headers-reorg`, `same-nonce-exclusion-and-successors`, `numeric-bounds-and-prototype-pollution`, `eip1193-reader-boundary`, `state-machine-wallet-lifecycle`).
- Full Node test corpus (100% of `npm test` globs across 6 disjoint `--test-concurrency=2` batches on 2-vCPU VM): **2,530 passed, 0 failed, 1 skipped** (`calldata equals cast calldata for the same ABI signature (skipped without foundry)` across 2,531 total tests). Monolithic `npm test` (`--test-concurrency=4`) on the 2-vCPU VM hit the 600s shell command limit (`exit -1`) and pushed `apps/web/test/localnet-readiness.test.mjs:12` over its 30s timeout (`30424ms`), whereas under `--test-concurrency=2` that case passed in `21215.68ms`.
- `npm run typecheck`: exited 0 across all 4 TypeScript configurations.
- `npm run check:boundaries`: `PASS: 241 production source files; core entry graph visited 148 module(s)`.
- `npm run test:fuzz`: **26 passed, 0 failed** (`13755.49ms`).
- `npm run check:docs`: `engineeringConsistency: true` (`7` documents, `6` claims).
- `npm run check:governance`: `checked: 12, historical: 12, pending: 0` + `evidence manifest current`.
- `npm run build`: exited 0 (`built in 4.05s`, `12` files, `795,725` bytes).
- Hosted CI on the updated PR #296 head and D8 Tier C review remain required; local environment has no Foundry (`anvil`/`cast`) or headless Chromium binary.

## Ownership, gates and next execution

Lane A work on `codex/lifecycle-evidence-consistency-20261202` (PR #296) is complete and pushed for hosted CI and orchestrator/owner Tier C review (do not merge without D8 approval). Settings #291, Solana funding #290, frozen migration #281, and demo #295 retain their separate owners and gates. Do not infer approval for migration or optional/default activation. Keep `ReleaseEnabled=0`, the default empty network allowlist, external-wallet spending authority, original funded exits, and archived optional work intact. Do not deploy, use real funds, invent trust roots, force-push, or discard unique branches.

---

# Autonomous task ledger — 2026-10-31

November 16 D1 continuation: [candidate EOA proof contract](../docs/integration/peer-acceptance-v1-candidate.md)
implements the offline two-signature primitive, exact proposed fields/vectors,
and encrypted replay/tombstone persistence. Full D1 remains unfinished: native
account classification, ERC-1271, authenticated session wiring, old-backup
freshness, version 2 carrier and browser integration are separate.

Current November 16 development continuation and evidence:
[canonical qualification report](../docs/consolidation/2026-11-16-canonical-qualification.md).
G3 canonical reading and G4/D9 migration are implemented on the cumulative
development branch; the older OPEN/OTHER LANE rows below remain historical.
D1 peer acceptance and emitted two-wallet browser trading are still unfinished.

Each task needs completed behavior, negative/lifecycle verification and an
independent reviewer. Root updates this ledger to prevent duplicate execution.

- [x] T1 Offline signed release-locator/CID/archive digest verification. Owner 83 focused tests and 25+25 browser assertions; independent review 83/83.
- [x] T2 Text application envelope and encrypted durable chat history/dedup. Owner/reviewer 16 capacity tests + 1 protocol-limit qualification; actual IndexedDB two-tab/reload/fresh-key browser proof. Allocation finding fixed and mutant verified.
- [x] T3 Bundled extension negotiation and revocable lifecycle registry. Owner and independent reviewer: 14/14.
- [x] T4 Canonical native finalized payment-guidance preflight. Owner/reviewer 14/14 unit + 6 native checks, including lagged finalized-state versus latest clock.
- [x] T5 Redacted local diagnostics, preview/selected export/locked clear. Model 14/14 + native UI proof; independent privacy mutation/cross-instance/locked-clear/quota probes pass after enum freeze fix.
- [x] T6 Offline acceptance-evidence evaluator and report CLI. Owner and independent reviewer: 21/21; default approval remains blocked.
- [x] T7 Safe offline journal-reference inspection/export. Revision-coherent 64-record pages; backend/schema 62/62 related tests; separate native UI/export review including actual stale-revision refusal.
- [x] T8 Current source-derived status, superseded entrypoints, reusable prompt and final report.
- [x] T9 Registered relay destination binding. Owner 118 transport/relay/exchange tests + 7 native exchange checks; independent reviewer 40/40. No insecure production scheme or issuer introduced.
- [x] Checkpoint: independent reviews and reproduced findings resolved.
- [x] Checkpoint: integrated local verification — 1,028 tests with zero failures/skips; all strict types, boundaries, policy, builds, tools and native/browser journeys pass.

Exact-head hosted checks, source publication, guarded merge and main tree/ancestry
readback are recorded in the final PR metadata. This immutable source checkpoint
cannot certify its own future merge. Verify live GitHub state on continuation;
the checked implementation tasks above must not be repeated.

Continuation from merged `b700085`:

| Task | Status | Owner / latest handoff |
| --- | --- | --- |
| T10 | DONE | continue_chain; owner/native and independent review pass; combined unit/native acceptance passes |
| T11 | DONE | continue_chat; 10-check native journey independently rerun and combined acceptance passes |
| T12 | INTEGRATING | root; whole-source audit and all combined checks pass; exact-head hosting/guarded merge readback pending |
| T13 | DONE | continue_foundations + root HTML integration; independent review, types, builds and all browser journeys pass |
| T14 | DONE | root; eight focused tests independently checked; native operator trade passes 13 checks |
| T15 | DONE | audit_runtime_build; deterministic recipe and explicit controlled offline settings independently reviewed; affected native compiler paths pass |
| T16 | DONE | audit_evm; geth-shaped reverted CREATE support independently reviewed; 15 focused + 11 native checks pass without weakening proof |
| T17 | DONE | continue_chain; strict bounded accepted-state reader, actual G15 rollback/resume and getter sensitivity independently verified; recovery 12 + schema 6 + native 6 pass |
| T18 | DONE | continue_foundations; shared Node-only entry detector with eval/print/preload/literal-path review; CLI 11 and combined entry/G24/fuzz/policy 80 pass |

All use `autonomous/continuation-20261031` with serialized shared edits and one
writer per assigned path. The plan defines outcomes, exclusions, dependencies,
contracts and required checks. Checkboxes become DONE only after combined
acceptance, not merely after an owner's handoff. Existing managed workspace and
tool slots are reused; no additional cloud instance or paid resource is created.

- [x] T10 Fix canonical chain-read consistency: latest-state veto for finalized payment guidance and reorg-safe numbered observations.
- [x] T11 Compose durable authenticated chat/reopen/fresh-key recovery into the existing canonical encrypted exchange/native settlement journey.
- [ ] T12 Reassess remaining work, independently audit whole-source subsystem coverage, run integrated checks, consolidate and merge with exact-head evidence. Owner root.
- [x] T13 Implement the specified English localization catalog, typed variable and metadata validation, current UI migration and draft pseudolocalization tests. Translated/funds/accessibility approval remains external.
- [x] T14 Reject torn state/header observations in the separate Sepolia operator tool before any funding decision.
- [x] T15 Prevent ambient Foundry build overrides from contradicting the recorded deployment recipe; preserve deliberate offline native-tool composition.
- [x] T16 Authenticate requested deployment/receipt/canonical block before recording finality or clearing known/unknown pending guards, including supported reverted-CREATE receipt shapes.
- [x] T17 Build and test a portable canonical-EVM recovery package with strict rollback-state validation, explicit read-only inspection and unsigned external-wallet exits. Live distribution/deployment/Solana approval remains outside local scope.
- [x] T18 Make direct/symlink CLI execution and eval/print/preload imports behave correctly across the supported Node 24 range.

This is the frozen-source checkpoint. T12's live hosted/merge status is recorded
in final PR metadata after publication; this document cannot certify its own
future merge. The result/audit documents record local evidence and retained gates.

## Invoked guidance continuation — 2026-11-01

| Task | Status | Owner / acceptance |
| --- | --- | --- |
| T19 | DONE | guidance_writer; strict help registry and visible-warning-preserving hover/focus/tap/keyboard lifecycle, focused and native review |
| T20 | DONE | layout_qualification; draft-only actual browser stress, canonical copy, focus/keyboard/status, accurate zoom evidence |
| T21 | DONE | guidance_writer; specified locale-purpose/direction/completeness gaps, strict negative tests and no approval inference |
| T22 | INTEGRATING | root; independent reviews, source reassessment, integrated checks, audit and guarded source delivery |
| T23 | DONE | remaining_inventory; G23 display-only independent channel/vault/encryption/chain/manual-settlement model with scope/freshness checks; trusted-port contract before edits |
| T24 | DONE | guidance_writer; bounded G22 read-only journey projection over existing authority/journal facts; no new economic reducer or fabricated setup/backup proof |
| T25 | DONE | audit_evm; reproduced hostile thrown provider prototype escapes wallet reader error boundary; minimal fixed-diagnostic repair and regression, independent review required |
| T26 | DONE | root; replace unnecessary sorted schema-key comparison with exact fixed key membership after current Sonar report; same strict negative behavior, independent review and refreshed exact-head checks |
| T27 | DONE | remaining_inventory + root docs; refresh expiring local privacy snapshot with owned timer/cleanup and native browser regression; reconcile three minor current review documentation findings; independent runtime reviewer |

Existing managed workspace reused; no paid infrastructure. Shared files have
one writer; reviewers must not silently edit another owner's implementation.



T19–T25 combined local acceptance: 1,074 package/UI tests, all four TS configs, boundaries118/59, build-policy22, Python12/spec173, CLI11/diagnostics16/fuzz26, default/demo and affected native Chromium journeys. Foundry82, canonical exchange/chat10, portable recovery12+6 pass. Different reviewers approved fixes; see docs/execution/GUIDANCE-AUDIT-2026-11-01.md. T22 remains INTEGRATING only for exact-head hosting/guarded merge; live PR metadata records actual delivery. T24 is partial G22, T23 absent providers stay unknown, real400% zoom unqualified. No funds release/deployment.

T27 final combined refresh: 1,074 package/UI zero failures/skips/cancellations; all four types, boundaries118/59, policy22, default/demo/specs pass; actual emitted locale/Settings browser5/5 with independently reviewed expiry/resume/unmount/real lock proof. Final hosting/merge remains T22 live PR metadata.

## Invoked journey/provider continuation — 2026-11-01

Baseline merged PR23 `f421fdcb1d127a087991270d0e5f60a3be323ba3`. T1–T27 implementation reused. T22's source INTEGRATING label is historical; live PR23 records DONE and guarded merge/tree/hash readback.

| Task | Status | Owner / scope / acceptance |
| --- | --- | --- |
| T28 | DONE | remaining_inventory owns domain journey-view + focused test; optional trusted actual G18 read/view, fresh finalized exact-match funded/no unresolved G12 -> read-only payment-coordination; existing receipts unchanged; independent review + actual native adapter journey |
| T29 | DONE | audit_domain_transport proposes existing broker lifecycle subscription + optional trusted privacy consumer integration; no default broker/evidence, contract before edits; disjoint ownership |
| T30 | INTEGRATING | root integrates, reassesses, audits changed authority/lifecycle/UX paths independently, runs final checks, publishes/guarded merge + live readback |
| T31 | DONE | audit_domain_transport; current Qodo inspection-expiry permission-isolation + missed reentrant invalidation findings; RED/GREEN fixed without notification loops, independent storage reviewer |
| T32 | DONE | guidance_writer; hosted native-fixture immediate-receipt race, deterministic pending receipt RED, bounded read-only wait with one send, independent runtime review |

T28/T29 combined acceptance:1,088package/UI zero failures/skips/cancels; allfourTS; boundaries118/59; policy22; Python12/spec173; default/demo; Foundry82; nativeexchange12/scopedreads128/zerojourneysends; emittedbrowser6 including independently reproduced/fixed sameidentitylease. Reviews/scope and final identities: docs/execution/JOURNEY-AUDIT-2026-11-01.md. T30 hosting/guardedmerge status remains live PR metadata. Trading stays disabled; no newdefaultbroker or protocol/crypto qualification.

T31 final combined refresh:1,091package/UI zero failures/skips/cancels, allfour types, boundaries118/59, policy22, default/demo, emittedbrowser6. Independent broker27/27 includes displayTTL/liveoperation isolation and63mutator finitecatchup; initial T29 approval superseded. Closed PR25 behavior subsumed; preserve branch/ancestry using unchanged testedtree. T30 finalhosted/merge stillpendinglivePR24.

T32 verified:6deterministic receipt regressions +pinned nativepreflight7/163adapterreads/zeroadapter sends. One fixture send remains one; nullreceipt polling bounded40reads/5s and badreceipt refusal unchanged. Production source unchanged afterT31; final hosted verification on latesthead pending underT30.

## 2026-11-04 constrained consolidation continuation

Baseline: `77fb7c5` (foundation PR53 checkpoint); cached main `a7e3062`.
Live fetch/PR metadata refresh BLOCKED: `.git/FETCH_HEAD` read-only and GitHub CLI network unavailable. Public web PR list disagrees with cached November 4 refs; it cannot establish exact live heads/checks. Existing four-line lockfile modification preserved. Current user prohibits protected-branch merge and production enablement.

| ID | Status | Owner / acceptance |
| --- | --- | --- |
| C54 | READY | foundation_review: focused cached PR37 Sepolia RPC credential/publication + durable per-action send-attempt safeguards; RED/GREEN hygiene/trade-state regressions, original source commit recorded, review by different owner |
| C55 | READY | messaging_review: cached PR39 relay subscription dedup, hostile input snapshots and durable-chat cancellation cleanup; RED/GREEN package regressions and independent review |
| C56 | READY | root: cached PR38 bounded HTTP Fetch decoding compatibility; gzip/br/CORS decoded length regressions, decoded caps and cancellation preserved; independent review |
| C57 | COMPLETE | solana_inventory read-only cached PR50/D5 acceptance inventory; no mainnet/deployment or parity claim |
| C58 | PARTIAL | root: four isolated local implementation commits completed in /tmp/p2p-consolidation-release; original Git metadata remains read-only; push/draft PR and exact live checks remain BLOCKED by GitHub connectivity |

C54 review admission: short nonempty RPC userinfo still evades the inherited six-character threshold; root owns RED regression and fix within frozen lib/hygiene files, with independent foundation rereview. C55 review admission: verifier-triggered inbound subscription/pool closure can still deliver; C55 writer owns regression and liveness fix, foundation reviewer rechecks.

| C59 | READY | solana_inventory owns cached PR38 IDB invalidation listener isolation only: snapshot original subscribers, contain callback exceptions on versionchange/terminal store; no schema/API/dependency change; RED/GREEN + independent review |

Frozen C54/C55/C56/C59 review completed by different owners. Sepolia32, offline relay/messaging50, HTTP10, storage96 (including IDB16) pass; counts overlap and are not summed. Four TypeScript projects, boundaries119/59, policy26, Python15/spec173 and default/demo builds pass. Full npm test:89 passing/6 failing **files**, with loopback/subprocess/starting-lockfile limitations retained. JS EVM66 pass/1 Foundry skip; native Foundry/Solana/browser qualification BLOCKED. Final inventory/evidence: docs/consolidation/autonomous-consolidation-2026-11-04.md.

## Recovered continuation — 2026-11-04

a3e9167 recovered and bundle verified in /tmp/p2p-consolidation-release; branch codex/core-continuation-20261104. Original .git still read-only; remote refresh blocked. npm ci --ignore-scripts --offline succeeded in isolated clone without changing contributor lockfile.

| ID | Status | Exclusive owner / acceptance |
| --- | --- | --- |
| C60 | READY | schema_consolidation: remaining self-contained PR38 schemas/parsers, hostile-input regressions |
| C61 | READY | inventory_repair: strict boolean npm peer metadata support, preserve integrity/graph checks, no lockfile modification |
| C62 | READY | wallet_consolidation: read-only EIP1271 acceptance three-file PR40 slice, no executor changes |
| C63 | READY | root: PR38 trade-draft builder, intrinsic byte-range review fix, constructor-held readonly observation dispatcher + tests/facade; depends C60 schemas |
| C64 | PARTIAL | root integration: cached branch ancestry ledger, independent reviews, baseline/final suites and publication/bundle |

| C65 | READY | wallet_consolidation after C62 freeze: PR38 current-profile backup verification and vault/backup/migration hostile-signal/error boundaries; four storage sources/three tests only. Root owns schema BUSY addition and shared export if needed. Native browser proof remains separate. |

| C66 | READY | schema_consolidation: PR38 current-native history retention closure service + test only; root shared facade; no deletion authorized by persisted terminal labels |

| C67 | READY | root: PR38 same-channel inspection renewal must retain earliest cached display deadline; explicit same-mode invalidation revokes scopes before callbacks; focused timer/reentrancy regressions, independent review |

C60–C63/C65–C67 implementation frozen and independently reviewed. Implementation SHAs:5808aec,534cf7a,b551d0d,2678b4a,c4f24b1,c14a67b,ce267a3. Final full suite and delivery tracked in docs/consolidation/core-continuation-2026-11-04.md; no production gates changed. C64 remains integration/evidence/publication, not roadmap completion.

Final isolated full run100pass/4failfiles104total, zero file-level skips/cancels. Product inventory failures corrected; remaining loopback/subprocess restrictions explicit. Complete storage136/transport40/schema+domain174 and scoped independent reviews pass. Native cast skip retained separately. Remote publication and owner-gated integration remain pending.

## EVM MVP integration — 2026-11-11

Branch `claude/p2p-offramp-evm-escrow-vc7stk`. Details in `docs/integration/` (matrix, gap closure,
architecture, test results, handoff). Gap IDs G1–G9 live in `docs/integration/mvp-gap-closure.md`.

| Task | Status | Scope / evidence |
| --- | --- | --- |
| I1 | DONE | Upstream matrix: viem and nostr-tools adopted as dev-only oracles; wagmi, NDK rejected; Synpress deferred; OpenZeppelin unchanged (already SafeERC20 + ReentrancyGuard) |
| I2 | DONE | `test:evm:viem`: 9 unit + 17 Anvil differential checks |
| I3 | DONE | nostr-tools NIP-01 differential: 6 pass, 1 skip; repo never looser |
| I4 | DONE | PR #83 relay failover: Node 22 runtime defect; fix reverted after review; bound tests added |
| G1 | BLOCKED | Web UI journey wiring needs owner decision (Issue #82 invariant, D8 Tier C) |
| G2 | BLOCKED | D1 PeerAcceptance field names and vectors |
| G3 | OPEN | `EvmChainReader.read()` does not read canonical `getTrade(bytes32)`; Tier C PR after layout decision |
| G4 | OTHER LANE | D9 `sendMarkedAt` (#69–#75) |
| G5 | BLOCKED by G1 | Two-wallet browser acceptance |
| G9 | NOT ATTEMPTED | Sepolia two-party run needs owner-held RPC and accounts |


## Pages demo and synthetic EVM consolidation, November 12, 2026 Pacific

| Status | Source and next action |
|---|---|
| Qualified locally and on hosted CI | PR #98 software at `9730000058c6aca0dd794128652c8cfad0a22285`. Reproducible Pages builds, keyboard recovery, offline argument handling, verified copies, signed offer and interrupted token payout tests. [Full handoff and component inventory](../docs/handoffs/PAGES_BETA_2026-11-12.md). |
| P0 awaiting authenticated ABI-layout decision | G3 generic reader and canonical Foundry contract. Use the existing viem oracle, reserve registry changes with the current owner. |
| P0/P1 active owner lanes | T41/T42 peer acceptance, T43 legacy send provenance, G1/D8 localnet browser composition. Independent review, exact-head Sonar A and real testnet acceptance remain outstanding. |


## Integration refresh — 2026-11-14

- **T33 DONE on consolidated staging:** malformed legacy saved-review wrappers remain encrypted and unchanged, are counted as skipped, and no longer wedge list/save/delete. PR #115; exact head passed Vault foundation, EVM escrow and specification inventory hosted workflows.
- **T34 DONE on consolidated staging:** artifact policy rejects quoted, unquoted and whitespace-padded meta refresh directives. PR #115; same exact-head CI.
- **T35 DONE on consolidated staging:** same-block release/refund race regression at deadline−1 and deadline, both fee orderings, one terminal event and one principal payout. PR #115; same exact-head CI.
- PR #65 remains a draft source record for T36–T40; its remaining audit and task status must be refreshed against the current tree before any of those are treated as active work.
- PR #49 imports the accepted D1/D4/D5/D6/D7/D8/D9 design decisions; D2 remains proposed. Acceptance records are design decisions, not implementation or release approval.
- The Pages beta follow-ups and G23 display-only privacy projection are consolidated through PR #114 and recorded in the current handoff.

<!-- Preserved 2026-11-18 from claude/compassionate-gauss-uyhfih@970ac80 (no PR). Status at preservation: T43 (D9) is
     implemented differently on the trunk (sendMarkedAt CAS lifecycle); T41 exists as the candidate EOA verifier; T42
     (exchange v2 carrier), T44 refusal surface review, T45/T46 (packages/qr) were never implemented on any ref. -->
## Invoked decision-implementation continuation — 2026-11-11

Baseline: main `cdde998`, branch `claude/compassionate-gauss-uyhfih`. Baseline suite on Node 24: 1,091 package/UI tests, 1,090 pass, 1 skipped, 0 failures. Owner-accepted packets D1 (Option B), D4 (Option C), D6 (Option B) and D9 (Option A) on `claude/gifted-faraday-73kydc` were unimplemented on every branch (`git grep` for `sendMarkedAt`, `PeerAcceptance`, `base45` across main, the #61 integration head and the zero-codex D9 test branches found nothing). PR #65 T33–T40 numbers are reserved; this tranche starts at T41. Trading stays disabled; nothing here is release approval, an independent professional review, or a live deployment.

| Task | Status | Owner / scope / acceptance |
| --- | --- | --- |
| T41 | IN_PROGRESS | d1_wallet; exact EIP-712 `PeerAcceptance` v1 profile, EOA-only verifier, typed-data builders, ethers-independent frozen vectors + OpenSSL cross-check; `packages/wallet/src/evm-peer-acceptance.ts` and its tests/fixtures only |
| T42 | IN_PROGRESS | d1_exchange; exchange protocol v2 (signed offer/accept, seller-first order, effective deadline, (termsHash, role) bindings, durable tombstones through an injected store port, byte budget), v1 byte-identical; `packages/exchange/**` only |
| T43 | IN_PROGRESS | d9_lifecycle; intent record v2 with write-once `sendMarkedAt` and journal origin, versioned parser keeping v1 byte-for-byte, approve-only never-sent skip, 4001 path reconciled never skipped, all eight D9 acceptance cases; `packages/schemas/src/intent.ts`, `intent-journal.ts`, `tx-lifecycle.ts` and their tests |
| T44 | IN_PROGRESS | d4_capabilities; `CORE_CAPABILITIES_SHA256`, review/verifier/Solana-encoder refusal of any non-empty capability set or non-core hash before signing/funding, Python hash cross-check, extensions README and spec checkpoints; `trade-terms.ts`, `terms-review.ts`, `evm-agreement.ts`, `domain/index.ts` |
| T45 | IN_PROGRESS | d6_codec; new `packages/qr`: RFC 9285 base45, RFC 8785 canonical JSON, exact envelope v1 per type, `P2POFFRAMP:1:` text codec with 2,048-byte decoded cap, secret refusal, invite digest with injected verifier (no default key), independent frozen codec vectors |
| T46 | IN_PROGRESS | d6_symbol; dependency-free ISO/IEC 18004 encoder (alphanumeric/byte, v1–40, L/M/Q/H, RS GF(256), masks/penalties) and SVG renderer, known-answer tests, independent `qrcode`/`jsqr` frozen cross-check |
| T47 | READY | root; independent reviews of T41–T46 by different agents, integration (harness v2 run, index facades, ledger/docs), combined checks, publish draft PR |

One writer per file; root owns `tasks/*`, `package.json`, docs and index facades not listed above. Checkboxes become DONE only after an independent review and the combined checks.

Deliberately not started: G22 browser journey composition (PR #26/#42/#43 stack and PR #65 T40 own that surface), Solana D5 program (PR #50 lane; no Anchor/Solana toolchain here), QR camera scanning UI, vault-backed peer-acceptance store (follow-on after T42 freezes the port), ERC-1271/EIP-7702 acceptance schemes (undecided policy).
