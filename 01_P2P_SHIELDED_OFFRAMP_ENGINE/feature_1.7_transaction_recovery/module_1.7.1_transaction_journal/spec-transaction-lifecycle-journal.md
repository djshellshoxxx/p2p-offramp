# Durable transaction intent and reconciliation journal

## 1. Metadata

- **Specification ID:** G12
- **Version:** 2.0 (Iteration 3 baseline; implementation-status clarification dated 2026-11-30)
- **Owner:** p2p-offramp maintainers
- **Status:** Expanded design baseline — EVM localnet lifecycle and Solana localnet recovery implementation present; see the source-bound implementation-status note below. Independent review and release qualification remain separate.
- **Delivery phase:** 1 (journal) / 2 (EVM submit and reconciliation)
- **Reviewed source baseline:** docs/security-spec-expansion-20261021
- **Normative language:** MUST is a release gate; SHOULD deviations require a recorded reason.
- **Implementation:** Historical Iteration 3 description (not current integration status): journal [intent-journal.ts](../../../packages/domain/src/intent-journal.ts) (reservation-only `createIntentJournal` and lifecycle-mode `createLifecycleJournal`), coordinator [tx-lifecycle.ts](../../../packages/domain/src/tx-lifecycle.ts), EVM binding [evm-submit.ts](../../../packages/wallet/src/evm-submit.ts) over [evm-escrow.ts](../../../packages/wallet/src/evm-escrow.ts). None of these are exported from a package facade or bundled; `apps/web/**` and the runtime/Worker do not call them yet.

### Implementation-status clarification — 2026-11-30 UTC

Source observation: main `a8dec242a647f33bd4d64be03d38fb1e147d0dcc`. This is a documentation-only correction to the historical implementation-status assertions in this specification, not a new normative version or a financial acceptance result. All normative requirements and release gates remain in force.

- **EVM localnet integration is present.** The [localnet domain facade](../../../packages/domain/localnet.ts) exposes the lifecycle journal and coordinator to the explicit localnet build profile. The [EVM module Worker](../../../apps/web/src/localnet/localnet.worker.ts) constructs `LocalnetController`. The [controller](../../../apps/web/src/localnet/controller.ts) constructs `createLifecycleJournal` and `createEvmTxLifecycle`, recovers and reads the journal during activation, and consumes an explicit review before submitting its prepared action. This corrects the historical claim that the app/Worker does not call the lifecycle journal. It is not evidence of default-build or production activation.
- **D9 provenance and terminal verification are implemented in the observed EVM source.** [intent-journal.ts](../../../packages/domain/src/intent-journal.ts) validates V2 origin and marker fields at reservation, writes `sendMarkedAt` on marking, distinguishes a local unmarked preparation by the current profile identity, and provides session-local terminal verification. [tx-lifecycle.ts](../../../packages/domain/src/tx-lifecycle.ts) creates V2 preparations, uses the journal for send admission, revokes and re-establishes terminal verification through native reconciliation, and does not grant imported or legacy records the authority of a verified local never-sent preparation. Imported and legacy uncertainty, provider limitations and the other residual risks are not eliminated by these changes. A stored terminal label alone is not a release of restored-record authority.
- **Native Solana lifecycle and localnet recovery are distinct from the historical EVM interface examples.** The [Solana localnet facade](../../../packages/chain-solana/localnet.ts) exposes the native client and encrypted vault journal. The [Solana module Worker](../../../apps/web/src/solana-localnet/solana-localnet.worker.ts) constructs the [recovery controller](../../../apps/web/src/solana-localnet/controller.ts), which uses `SolanaVaultJournal`, the native client's prepare/confirm and recover/reconcile paths, and a bounded review. The current [recovery protocol](../../../apps/web/src/solana-localnet/protocol.ts) admits release, refund and separate payout, not seller funding, generic RPC or peer acceptance commands. See the [native lifecycle specification](../../../packages/chain-solana/docs/lifecycle.md) for the chain-specific record model; its older integration-status paragraph is historical relative to this source observation. The historical `IntentV1` and EVM state/interface examples below are not a complete description of the native Solana journal.
- **Acceptance boundary.** These are static observations of the pinned source, not freshly executed tests or an independent review. Current-source/current-target qualification, physical wallet/device evidence, any required owner authorization and public-network acceptance remain separate. No approval of funding, cancellation-history loss, native journal migration, or default feature activation is inferred. The observed [authority source](../../../packages/domain/src/authority.ts) still sets `RELEASE_ENABLED = 0`.

### EVM localnet update — 2026-12-20 UTC

Sections 3, 4 and 7 reflect the local reconciliation checks for lifecycle `c966e0cc` and Anvil harness `810f0f85`. The earlier source snapshot, V1 examples and Iteration 3 backlog remain historical. These checks grant no deployment or release approval.

The [EVM localnet client](../../../apps/web/README.md#recover-an-erc-20-approval)
can also recover a lost approval reply. The seller supplies a transaction hash
as a lookup key. `recoverApproval` applies only to a marked V2 `broadcast-unknown`
approval with no recorded hash. The original journal request determines the exact
call. A finalized receipt and transaction must agree on the canonical block and
index, sender, destination and hash. The chain, consumed nonce, value, spender and
amount must match the original request. Ambiguous ownership, missing evidence
or a conflicting observation leaves the hold in place. A verified success or
revert uses one guarded journal transition and preserves the original marker.
The check neither prompts the wallet nor grants authority to resume or fund.

## 2. Objective

Recover economic intent after tab crashes, uncertain wallet/provider responses and chain reorganization without blind resubmission. Journal status is an observation and reservation mechanism; it is not a ledger balance or proof of fiat payment.

Historical boundaries of Iteration 3 (not current integration status): EVM only (`chain: 'evm'` bindings and submissions). Gas, fee and nonce choice beyond "the account's pending nonce" belong to the wallet. Wallet-signed sending from a non-dev account, the app/Worker wiring and Solana are not implemented. Two-tab IndexedDB races for the lifecycle mode are covered by [test-lifecycle-tabs-browser.mjs](../../../scripts/test-lifecycle-tabs-browser.mjs) (real Chromium, two documents, one encrypted profile): reservation, `markSending`, conflicting hash observations, confirmed-vs-replaced outcomes, a stale document's write, and the successor race after finalized/replaced each commit exactly once. A mutant that disables the store's CAS comparison fails the suite. Errors are G13 `CoreResult` codes ([G13](../../../00_PLANNING_AND_THREAT_MODELING/feature_0.4_architecture_planning/module_0.4.5_failure_contract/spec-typed-errors-and-retries.md)).

## 3. Architecture and data contracts

```typescript
type IntentState = "prepared" | "broadcast-unknown" | "pending" | "confirmed" |
  "finalized" | "failed" | "reorged" | "expired" | "replaced";
interface IntentV1 {
  version: 1;
  intentId: string; // 32 random bytes as canonical unpadded base64url
  binding: TradeBinding;
  account: string; // canonical chain account from adapter
  action: "approve" | "fund" | "release" | "refund";
  state: IntentState;
  walletGeneration: number;
  expectedEscrowState: "absent" | "funded";
  preparedRequest: string; // bounded canonical adapter encoding, no private keys
  submission: { chain: "evm"; hash: string | null; nonce: string | null } |
    { chain: "solana"; signature: string | null; blockhash: string;
      lastValidBlockHeight: string };
  replacementOf: string | null;
  createdAt: number; // informational local ms
  updatedAt: number;
}
// EVM preparedRequest: exact canonical JSON, key order fixed, re-parsed and re-serialized on every read.
interface EvmPreparedRequest {
  v: 1; chainId: string /* decimal */; from: string; to: string; data: string; value: string /* decimal wei */;
  nonce: string /* decimal, equals submission.nonce */; preparedAtBlock: string /* latest block at prepare */;
}
type EvmOutcome = "prepared" | "pending" | "confirmed" | "finalized" | "replaced" | "dropped" | "reverted" | "reorged";
interface EvmFinalityPolicy { finality: { kind: "evm-finalized-tag" }; confirmations: number; dropAfterBlocks: number; }
```

Intent is a schema-versioned G02 journal record. Its storage record ID is a separate random 16-byte lowercase-hex G02 ID; intentId remains the 32-byte protocol-local intent identifier. Reservation scans the bounded authenticated journal records for matching binding/account and commits the inserted record through G02 CAS; an untrusted secondary index is never the uniqueness authority. The adapter bounds/canonicalizes preparedRequest to 64 KiB; G02 per-record cap still applies. At most one unresolved economic intent exists per `(networkId,deploymentId,tradeId,account)` regardless of action. Approvals and funding serialize; an approval must reconcile before funding preflight. Unknown/future intent schemas block new sends for the affected profile rather than silently dropping reservations.

Two journal modes exist. The reservation-only journal (`createIntentJournal`) keeps every record of a binding/account reserved forever and has no transition API. The lifecycle journal (`createLifecycleJournal`) is used only by the coordinator and differs in exactly three ways:

1. A new intent may follow records of the same binding/account only after session-local verification. Each prior record must be `finalized` or `failed`, unless it is `expired` or `replaced` and named by exactly one successor's `replacementOf`. A successor of an `expired` (dropped) intent MUST carry the same nonce.
2. `observe(intentId, {state, hash})` writes one CAS transition. Every field except `state`, `submission.hash` and `updatedAt` is immutable; a recorded hash can never change; a hash may be learned at most once.
3. `list()` returns all records for restart recovery.

Lifecycle transitions (anything else is `CONFLICT`, with no write):

| From | Allowed to |
| --- | --- |
| prepared | failed (cancel before any send-capable call) |
| broadcast-unknown | pending (hash required), confirmed, finalized, replaced, expired, failed |
| pending | confirmed, finalized, replaced, expired, failed, reorged |
| confirmed | finalized, reorged |
| finalized | reorged (an RPC contradiction; blocks actions again) |
| reorged | pending, confirmed, finalized, replaced, expired, failed |
| failed, expired, replaced | reorged when new evidence contradicts the recorded outcome |

The journal stores `dropped` as `expired` and `reverted` as `failed`. Pending observations without a hash preserve the unknown send marker. A different finalized journal transaction at the exact account, chain and nonce can settle a hashless intent as `failed` once the coordinator verifies exclusion. A contradictory terminal label must first move through `reorged`. A stored label alone never authorizes another send.

## 4. Reservation, send and recovery algorithm

1. Freshly reconcile chain/asset/deployment/state and validate wallet account/network/generation. Prepare the exact command and human-readable preview. Read current journal snapshot, reject if an unresolved binding reservation exists, and commit a new prepared intent with G02 CAS. Two tabs racing on the same revision yield one winner; the loser reloads and sees the durable reservation. *EVM implementation:* `prepare` reads `eth_chainId` (must equal the wallet context), refreshes the escrow state through the G08 authority (must equal `expectedEscrowState`), reads the latest block and the account's `pending` nonce (or the dropped intent's own nonce for a same-nonce successor, which is refused unless that nonce is still unused), and reserves. Calldata comes from `escrowCallFor` (evm-escrow.ts builders). A wallet change during any of these reads cancels the prepare; a reservation that committed after the change is durably cancelled (`failed`).
2. After explicit user confirmation and immediately before invoking any send-capable wallet method, persist broadcast-unknown using another CAS and recheck generation/policy/state. If this write fails, do not call the wallet. The state transition MUST be an atomic prepared-to-broadcast-unknown CAS against the current durable journal entry. Only that first successful transition authorizes one send-capable invocation. It is deliberately non-idempotent: repeated markSending/submit calls, including calls after reload, MUST return CONFLICT for broadcast-unknown, pending or any other non-prepared state and make zero wallet calls. Never authorize a send from a cached prepared status. The marker is conservative: a crash before invocation may still leave an unresolved record. It is safer than falsely concluding nothing was submitted. *EVM implementation:* `submit` accepts only a live prepare result of the current wallet generation, consumes it, preflights `eth_accounts`/`eth_chainId` (a mismatch invalidates the generation, cancels the intent and returns `LOCKED`/`WRONG_CHAIN` with zero sends), writes the marker, rechecks the generation, then calls `eth_sendTransaction` once with `from,to,data,value,nonce,chainId`.
3. Invoke the wallet once. On a returned valid hash/signature store it and mark pending. User rejection can become failed only if the wallet adapter can establish no submission occurred; ambiguous errors remain broadcast-unknown. A returned hash/signature is not inclusion/finality. If persistence after wallet success fails, keep the earlier reservation and reconcile; never immediately invoke the wallet again. *EVM implementation:* after `eth_sendTransaction` begins, EIP-1193 code 4001, every other error, a malformed result, or a failed hash write returns `BROADCAST_UNKNOWN` (action `reconcile`). A 4001 response does not clear the durable marker or authorize a fresh attempt; native reconciliation is required. A wallet preflight failure before the marker still cancels the prepared intent without sending.
4. EVM: reconcile known hash receipt, transaction sender/nonce/destination/call data and escrow state. A nonce replacement is linked to original intent and classified according to actual replacement payload/outcome. A null receipt or elapsed wall-clock time does not prove dropping. If hash/nonce is unknown or provider history is inadequate, keep broadcast-unknown and block fresh sends until chain-specific recovery establishes outcome or safe replacement. Any approved replacement requires fresh user consent and the same nonce semantics under the adapter; it is not generic retry. *EVM implementation* (`reconcile`, reads only, each through `retryRead`):
   - **Chain and block identity.** Check `eth_chainId` and refresh the escrow through G08. The finalized head cannot exceed the latest head. Tags, observations and numbered block reads must agree on the hash at every shared height. Before recording a drop or replacement, require a stable latest head matching the escrow observation. If another block arrives, return retryable `UNAVAILABLE` and reconcile on refresh. A journal write conflict remains `CONFLICT`.
   - **Known hash with receipt.** Verify the receipt against its canonical block and match the transaction hash, inclusion height, sender, nonce, destination, calldata and value. Check block hash, transaction index and receipt addresses where supplied. A successful fund requires funded, released or refunded escrow. Release and refund each require their own terminal effect. Contradictory inclusion data yields `INTEGRITY_FAILURE`. Finalized inclusion takes precedence over confirmation depth. A revert at depth records failure, with terminal verification only at finality.
   - **Known hash without a receipt (F1).** A previously confirmed or finalized intent becomes `reorged`. Otherwise a consumed nonce with no matching effect can indicate replacement. When the escrow already shows the action's effect, keep the attempt unresolved until its receipt returns or a verified successor explains the effect. This includes a wallet speed-up outside the journal. A noncanonical receipt cannot prove replacement or dropping.
   - **Unknown hash.** For a consumed nonce, check the escrow effect at the pinned finalized head and confirmation depth. Absent exclusion evidence or a verified successor, a matching effect at either anchor can establish `finalized` or `confirmed`. An effect that has reached neither anchor stays pending. An absent effect can indicate replacement. An approval has no escrow effect and needs separate nonce evidence. A lost nonce or effect after confirmation requires reconciliation of the reorganization.
   - **Unused nonce.** Initially classify a drop only when the transaction is absent from the pool, the pending count does not exceed its nonce and `latest ≥ preparedAtBlock + dropAfterBlocks`. A same-nonce successor in the pool may preserve an earlier drop while that successor stays unresolved.
   - **Explicit successors.** A fresh review may name one dropped or replaced intent via `supersedes`. Reuse a dropped nonce. For a replacement, verify consumption and use the next pending nonce. Follow a unique, acyclic `replacementOf` path with the same trade binding, chain and account. Identical retries may share a hash only with the same nonce, action and call. To explain a visible effect, verify the final successor's distinct canonical successful transaction against the same action, sender, destination, calldata and value. Preserve the immediate successor's nonce relationship across restarts and receipt interruptions. Never resend automatically.
5. Solana: track original signed message/blockhash/lastValidBlockHeight and signature when known. Query status with history search where available, read transaction error/finality and reconcile escrow state. A null recent-cache status does not prove absence. Blockhash validity uses chain-reported block height and recorded lastValidBlockHeight, never a hardcoded slot/time estimate. After expiry, require finalized chain reconciliation and available transaction history before declaring expired/allowing a newly signed intent. If evidence is unavailable, remain uncertain. Durable nonce transactions are unsupported in core until a separate lifecycle is specified. *Not implemented in this iteration.*
6. Confirmed/finalized labels follow registry policy and verified binding, not wallet callbacks. If an anchor disappears or contradicts earlier state, set reorged and reconcile again. Preserve prior observation history without reusing its authority. A finalized outcome is still an observed RPC result; RPC contradictions block actions. *EVM implementation:* the registry `evm-finalized-tag` policy plus a caller-chosen confirmation depth (`evmFinalityPolicy`). A G08 authority contradiction (lower anchor height, same height with another hash or state, funded → absent, terminal escrow state changed) never latches a confirmation and unlatches a latched one to `reorged`; the next consistent observation clears it.
7. Cancel before send-capable invocation may mark prepared failed after durable update. Cancel/lock after broadcast-unknown does not erase intent. Session restart reads unresolved entries before permitting economic commands. Imported backups start uncertain/stale and reconcile against original bindings. Resubmitting identical signed Solana bytes for network propagation, if supported, requires separate consent. Generic code never changes or re-signs the message automatically. *EVM implementation:* an account or chain change (`walletChanged`) synchronously invalidates every prepare result and durably cancels every unsent intent of this coordinator. On restart, `recover()` immediately cancels only abandoned approvals with verified local, unmarked provenance. Other abandoned preparations retain their block lease before reconciliation can cancel them. Every unresolved intent still needs recovery.

## 5. Interfaces and error recovery

```typescript
interface LifecycleJournal extends IntentJournal {
  observe(intentId: string, transition: { state: IntentState; hash: string | null }, signal?: AbortSignal): Promise<CoreResult<IntentV1>>;
  list(signal?: AbortSignal): Promise<CoreResult<readonly IntentV1[]>>;
  currentRevision(): number | null;
}
interface EvmChainReader { // idempotent reads only; retried exclusively through read-retry.ts
  chainId; head("latest" | "finalized"); blockHashAt(number); transactionCount(account, "latest" | "pending");
  transaction(hash); receipt(hash); escrowState(binding, blockNumber); escrowObservation(binding, reconcileRequest);
}
interface EvmTxLifecycle {
  walletChanged(next: { account: string; chainId: string; generation: number } | null): Promise<void>;
  prepare(input: { binding; action; expectedEscrowState; call: { to; data; value }; supersedes?: string }, signal?): Promise<CoreResult<PreparedEvmIntent>>;
  submit(prepared: PreparedEvmIntent, signal?): Promise<CoreResult<{ intent: IntentV1; hash: string }>>;
  reconcile(intentId: string, signal?): Promise<CoreResult<{ outcome: EvmOutcome; intent: IntentV1; escrowState; evidence }>>;
  recover(signal?): Promise<CoreResult<readonly IntentV1[]>>;
  dispose(): void;
}
```

`observe` accepts only the selected chain adapter's schema and verifies state-transition preconditions. Clients cannot overwrite records through arbitrary UI status changes. Finalized/failed/expired/replaced records are retained for recovery/export under explicit retention policy, not deleted automatically. G02 conflicts require reload/reconciliation. Timeouts, disconnects, locked vault and uncertain storage after sending surface BROADCAST_UNKNOWN with reconciliation action. No raw provider error is persisted.

The wallet is an injected EIP-1193 `request` function; the reader is `createEip1193ChainReader({ request, escrow })`, which normalizes thrown provider errors (no message copied) and turns malformed node output into `INTEGRITY_FAILURE`. Before the escrow's deployment block an empty `getTrade` return is `absent` only when `eth_getCode` is empty at that block. Error mapping: wallet/chain mismatch → `LOCKED`/`WRONG_CHAIN` (reconnect); stale or reused prepare result, unresolved reservation, invalid successor, illegal transition → `CONFLICT` (reload); contradictory receipt/body/escrow → `INTEGRITY_FAILURE` (change-provider, no write); read outage after retries → `UNAVAILABLE`/`TIMEOUT`; anything after send-started → `BROADCAST_UNKNOWN` (reconcile). The coordinator serializes its journal calls; the journal still allows one operation at a time per instance.

## 6. Threat assessment

Duplicate intents after crash, two tabs, optimistic callbacks, provider lies, reorgs, replacement confusion and replay across networks can cause repeated economic actions. Durable pre-send reservation, CAS, exact binding and no blind retry reduce these risks. Reservations do not prevent the user sending from another app/wallet; chain authorization/state invariants are still mandatory. A malicious RPC can hide history, so uncertainty may persist. Do not offer a generic clear-reservation button that resends without proving safe recovery. Signed transactions are public/broadcastable material and remain private in the local encrypted journal until needed.

Iteration 3 implementation-specific residual risks (the historical implementation gaps in (c) and (d) are superseded by the dated status note; other risks remain): (a) the unknown-hash `confirmed` label is evidence that the nonce was consumed and the escrow shows the effect, not proof that this exact transaction caused it (another app may have funded the same terms); the outcome is still the observed escrow state. (b) `dropped` is a single-node view (pool and nonce); the same-nonce successor rule, not the label, is what prevents a double inclusion. (c) New post-marker 4001 responses remain uncertain, but legacy `failed`/null-hash records still cannot durably distinguish a pre-marker cancellation from an older post-marker rejection. The versioned D9 write-once marker and restored/imported-record provenance rules remain unimplemented. (d) Lifecycle reservation trusts `finalized`/`failed` records in the authenticated vault; restored backups are not yet distinguished from locally written records. (e) The wallet may override the requested nonce; reconciliation then observes the real body and reports `INTEGRITY_FAILURE` or `replaced` rather than latching.

## 7. Verification and references

Crash at every boundary: before reservation, after prepared, after broadcast-unknown, during wallet invocation, after returned hash before persistence, and after inclusion before UI update. Assert one send-capable call and recoverable unresolved intent. Run real two-tab IndexedDB CAS races, simultaneous markSending for one intent, sequential duplicate submit calls and a duplicate submit after restart: exactly one prepared-state CAS may authorize a send, and all later attempts must refuse. EVM fixtures cover pending/replaced/reverted/missing receipt/unknown nonce and contradictory deployment data. Solana fixtures cover expired blockhash, null recent cache with later history hit, transaction error, unavailable history and confirmed-to-reorged observations. Unknown state must block a new intent. Sources: [Ethereum JSON-RPC](https://ethereum.org/en/developers/docs/apis/json-rpc/), [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193), [Solana transactions](https://solana.com/docs/core/transactions), [getSignatureStatuses](https://solana.com/docs/rpc/http/getsignaturestatuses), [G02 vault](../../../05_ADVANCED_PRIVACY_INFRASTRUCTURE/feature_5.7_local_data_isolation/module_5.7.2_indexeddb_vault/spec-indexeddb-encrypted-records.md).

The [lifecycle tests](../../../packages/domain/test/tx-lifecycle.test.mjs) cover crash boundaries, duplicate submissions, account changes, ambiguous sends, omitted receipts, replacement chains and conflicting block evidence. The [EIP-1193 reader tests](../../../packages/wallet/test/evm-submit.test.mjs) check inclusion metadata and provider errors. The [journal tests](../../../packages/domain/test/intent-journal.test.mjs) cover reservation semantics.

The [Anvil harness](../../../scripts/test-evm-reconcile-local.mjs) has 17 pass sites and runs with `npm run test:evm:reconcile`, BasicEscrow and a file-backed encrypted vault. An earlier revision of this paragraph recorded 16 checks; that count is superseded. The hosted EVM workflow reported the command successful at [#325 head `eb125872`](https://github.com/djshellshoxxx/p2p-offramp/commit/eb12587240af40fefe803f9c00ce55ee2846d6c3). That is hosted metadata, not an independent review or a fresh local execution. The immutable donor evidence for the original 14-check harness is [#311 at `66a5ab4c`](https://github.com/djshellshoxxx/p2p-offramp/commit/66a5ab4cb88c64d1fda9b7e56d293127c898c2bf). Three scenarios were added after it: an omitted receipt with a visible escrow effect, deferred-payout settlement evidence, and a timeout refund that is reviewed for retention after finality.

- Killing the client after broadcast preserves recovery without a resend. Hiding a known receipt holds the funded intent and blocks release until evidence returns. Explicit replacements and two successive drops, including an identical retry and later fee change, preserve the exit after restart.
- A finalized funding rollback removes the receipt and revokes terminal verification. A fresh client records `reorged` in one encrypted write and retains the original hash.
- An early refund and late release both revert. One explicit timeout refund returns principal to the seller, with gas accounted separately. A duplicate refund is refused.
- [DATA01 retention](../../../packages/storage/src/retention-service.ts) refuses deletion on funded or absent escrows. The test-only payout check withholds deletion while recipient credit remains outstanding. After finalized withdrawal to zero, one reviewed write deletes only the copied pair. Aggregate credit cannot identify a particular unpaid trade. This exercise supplies no production deletion authority.

**Not covered by the harness.** These limits come from the [#311 donor note](https://github.com/djshellshoxxx/p2p-offramp/blob/66a5ab4cb88c64d1fda9b7e56d293127c898c2bf/01_P2P_SHIELDED_OFFRAMP_ENGINE/feature_1.7_transaction_recovery/module_1.7.1_transaction_journal/spec-transaction-lifecycle-journal.md) and are not resolved by the shorter summary above. Only the first one changed: the timeout-refund scenario now reviews a refunded escrow and grants the retention review (4 reviewed records, none protected), so that case is no longer unproven.

- No unreadable (null) escrow state is reviewed.
- No scope of two or more intents on a funded escrow is reviewed without a reverted intent in it.
- Every refused scope contains a fund intent, so refusing a scope with no fund intent (a lone release or refund on a non-terminal escrow) is unproven.
- Every reviewed scope belongs to one trade, so applying the gate to every intent of a multi-trade profile is unproven.
- The authority's no-evidence and terminal-verified checks are not tested on their own.
- Anvil drops the original receipt on a rollback, so only the missing-receipt reorg branch runs. A node that still returns a receipt whose block hash is no longer canonical is not covered.

Historical outstanding list at Iteration 3 (not a current implementation inventory; see the dated status note; release qualification remains separate): app/Worker integration and UI preview/consent; wallet-signed sending from a non-dev account (wallets may ignore the nonce field); an approval allowance check for unknown-hash `approve`; transaction-history search for unknown hashes; Solana lifecycle; restored-backup provenance for releasable states; independent review.
