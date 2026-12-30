# Read-only EVM adapter (local qualification)

`src/reader.ts` provides `EvmChainReader` with an injected `rpc.request` and a previously loaded registry view. It creates no connection, provider, wallet or signing capability. The default app build excludes this package; no production endpoint or registry is approved by these tests.

- `validateLive(networkId, deploymentId, signal?)` checks `eth_chainId`, block-zero genesis hash, finalized block, deployment runtime Keccak and a repeated anchor.
- `read(binding, request, expectation)` returns both a `ChainObservation` and decoded immutable escrow fields. `readValidated` returns just the observation for the existing authority reducer. Without an explicit layout policy, the six-word `escrows(bytes32)` getter remains pinned to the legacy local basic escrow interface. `binding.tradeId` is the 64 lowercase hex EIP-712 terms digest without `0x`.
- `receipt(binding, expectedTransaction, signal?)` checks the exact expected transaction hash, sender, destination, optional nonce, calldata and principal against native transaction and receipt responses. The trusted preparation layer must bind that expected calldata to the requested action and accepted terms. A receipt alone does not establish escrow state; call `read` to check the actual stored trade.
- `credit(binding, recipient, token, signal?)` reads `pendingWithdrawals(recipient, token)` of a canonical deployment and needs no transaction hash. `token` is the zero address for the native asset. It returns `{recipient, token, assetId, aggregateCredit, anchor}`. See "Recipient credit" below.
- `withdrawal({networkId, deploymentId, hash, recipient, token}, signal?)` proves one finalized direct `withdraw(recipient, token)` call from its own receipt and event. It reads no credit and no balance, because neither can prove a withdrawal. It returns `{scope: 'recipient-asset-bucket', transactionHash, caller, recipient, token, amount, feeWei, blockHash, height, anchor}`. The amount is the whole bucket and is never attributed to a trade.

Expectations use canonical lowercase EVM addresses, decimal base-unit strings and `expirySeconds`. Transactions use canonical even hex calldata and decimal `value`. Registry entries remain the source for permitted assets, genesis, runtime identity and finalized policy. Absent slots must be all zero. Existing slots must match every expected immutable field.

Canonical `contracts/evm` reads use a trusted constructor policy:

```ts
const reader = new EvmChainReader({ rpc, registry,
  escrowLayouts: { [reviewedRuntimeKeccak]: 'canonical-get-trade-v1' },
});
```

The policy keys are 64 lowercase hex runtime hashes (without `0x`), already
authenticated by the loaded registry and matched against finalized `eth_getCode`.
The canonical layout uses `getTrade(bytes32)` with seller/deadline/state/buyer/token/amount.
The other supported value is `legacy-escrows-v1`. Supplying a policy makes unlisted
runtime hashes fail closed before `eth_call`; omission retains legacy behavior.
The policy is copied and frozen at construction. No selector probing, RPC-suggested
layout, mutable caller mapping or registry format migration is involved. This is
trusted bundled configuration, never an imported UI setting. Production runtime
hash approval and independent review remain required; test fixture hashes grant
no production authority.

Reads always use the registry's `finalized` policy. Unsupported/null/malformed finalized headers fail closed; there is no fallback to `latest` and no wall-clock confirmation threshold. A receipt above the finalized height is pending. A canonical failed receipt has `succeeded:false`; a changed receipt anchor is reorged and its success is unknown. A missing receipt remains unknown, never expired or safe to resend. Independent RPC corroboration and chain light-client verification are not implemented: a dishonest RPC can consistently lie.

### Block-hash-bound state reads (EIP-1898)

Each job resolves the `finalized` header once (number `N`, hash `H`). Every state read names that block by hash with the [EIP-1898](https://eips.ethereum.org/EIPS/eip-1898) object, never by number or tag:

```json
{"method":"eth_getCode","params":["<deployment address>",{"blockHash":"H","requireCanonical":true}]}
{"method":"eth_call","params":[{"to":"<deployment address>","data":"0x<selector><tradeId>"},{"blockHash":"H","requireCanonical":true}]}
```

`requireCanonical` is always `true`, and the object is frozen per job. These are the only block-parameter state reads the reader makes (`credit()` and `settlement()` send the `pendingWithdrawals` getter through the same `eth_call` form); it does not call `eth_getBalance`, `eth_getStorageAt`, `eth_getTransactionCount` or `eth_getProof`. The final recheck asks `eth_getBlockByNumber(N)` and requires the same hash and timestamp.

What this establishes, within one result:

- The runtime code and the escrow state come from the single block `H` that the observation reports, even when one RPC URL fronts several honest backends that disagree (a load balancer over a node on a short fork, or nodes at different heights). With number pinning, such a backend could answer `N` from a different block while the recheck landed on a node that agreed with the anchor, so the old reader could report a state that block `H` does not hold.
- A backend that does not have `H`, or has it only off its canonical chain, must refuse the read (EIP-1898 recommends -32001 for not found and -32000 for not canonical). The reader then fails closed with `UNAVAILABLE`. A finalized anchor that is reorged out before a state read fails the same way.
- A node or proxy that rejects the object form (for example -32602 invalid params) fails closed with `UNAVAILABLE`. A non-hex or malformed answer fails with `INTEGRITY_FAILURE`. There is no retry and no fallback to block-number pinning.

What it does not establish:

- That `H` is really finalized or canonical on the actual chain, or that the returned bytes are the state at `H`. The reader checks no state proof (`eth_getProof` against the header's `stateRoot`) and runs no light client. A dishonest RPC, or a non-compliant node that ignores the object and answers from another block, can still lie consistently.
- Liveness. Behind a load balancer with lagging or forked backends, more reads fail closed than before. A caller may retry the whole read later; each job takes a new anchor.
- Other readers. The wallet's payment preflight, submit and contract-acceptance readers and the historical recovery
  tool also pin state by canonical block hash. The transaction lifecycle passes its observed finalized hash to its
  escrow-state reader, so that lookup cannot silently choose another block at the same height. Separate observations
  still require honest RPC responses; no reader verifies state proofs, and only the receipt walk below checks ancestry between heights.

### Receipts below the anchor (parent-hash walk)

`receipt()`, `settlement()` and `withdrawal()` bind a receipt's block to `H`:

- At height `N` the header must equal `H`, otherwise the read fails with `INTEGRITY_FAILURE`.
- Below `N` the reader starts from the `parentHash` in the finalized header response that named `H`, and reads one header per height with `eth_getBlockByNumber`, down to the receipt's height. Each header must have the hash its child names. A null, malformed, mislabelled or mismatched header fails with `INTEGRITY_FAILURE`; a refused request fails with `UNAVAILABLE`. A backend on a short fork can no longer make its own receipt, transaction and header at an older height look final.
- If the walk completes and the receipt names a different block at that height, `receipt()` returns `reorged` with unknown success. `settlement()` and `withdrawal()` return no evidence and fail with `INTEGRITY_FAILURE`.
- Above `N` the header is matched by height only. For `receipt()` such a receipt is never more than `pending`, but a forked backend can still affect whether it reads `pending` or `reorged`. `settlement()` and `withdrawal()` report neither: they fail with `UNAVAILABLE` for a well-formed inclusion above `N`.

Each `receipt()` result names the head it used as `classifiedAgainst` (`N` and `H` of that call). Judge the receipt's height against that value, not against the head of an earlier call: heads can advance, and behind a load balancer they can also go back.

The walk covers at most `MAX_ANCESTOR_WALK` (256) blocks. A receipt further below `H` fails with `UNAVAILABLE` before any ancestor header is read. The reads are sequential, use one job slot and share the job's deadline, so a slow RPC can reach `TIMEOUT` earlier. Neither result says anything about the transaction, and neither makes it safe to resend. Nothing falls back to a height-only match or to `latest`. Older receipts would need a state or receipt proof, which is not implemented; `read()` still reports the escrow state at `H`.

The reader compares the hashes the RPC reports. It does not recompute a header's Keccak hash or check a receipt against `receiptsRoot`, so a dishonest RPC can still invent a linked chain. In `settlement()`, the two earlier observations are still compared with headers at their own heights and are not part of the walk.

### Recipient credit

The canonical escrow pushes a payout and, if the push fails, credits `pendingWithdrawals[recipient][token]`. `credit()` reads that amount with the same steps as the other reads: chain, genesis, finalized anchor `H`, runtime hash, one `eth_call` bound to `H`, then the anchor recheck. It requires an explicit `canonical-get-trade-v1` layout and an asset the registry allows for the deployment, otherwise it fails with `UNSUPPORTED_PROVIDER` before the call.

- A failed read means the credit is unknown. Only an exact 32-byte zero word is reported as `aggregateCredit: "0"`; an empty, short, long or non-hex answer fails with `INTEGRITY_FAILURE` and a refused call with `UNAVAILABLE`. Callers must not show either as zero.
- The amount is the total for that recipient and token across every trade of the deployment. It does not show that a particular trade's payout was deferred, and zero does not show that a payout was delivered: a credit may already have been withdrawn.
- The binding selects the network and deployment only. The trade's state and parties are not read, so take `recipient` and `token` from validated terms and use `read()` for the state.
- Each call takes its own anchor. Compare `anchor` with the one from `read()` before presenting the two as one observation.

It builds no transaction and does not withdraw. [CANONICAL-EVM.md](../../docs/recovery/CANONICAL-EVM.md) covers preparing a withdrawal for an external wallet.

Evidence for the node behaviour: the success path with the object form runs against real Anvil in CI through
`npm run test:evm:viem` (Anvil 1.5.1) and `npm run test:evm:local` (Anvil 1.7.1). The refusal codes (-32001 for an
unknown hash or one dropped by `evm_revert`, -32602 for a malformed object) were checked by hand on 2026-11-18 against
both versions and are not reproduced by a committed test. Public RPC providers have not been tested.

The reader has at most four physically outstanding jobs, each with a 10-second default deadline (configurable up to 60 seconds). Abort, timeout and dispose reject promptly, but an RPC which ignores abort retains its slot until the actual request settles. Late responses cannot issue another RPC or publish observations. Runtime code is capped at EIP-170's 24,576 bytes; ABI output must be exactly six words. Fixed error metadata excludes provider exception details.

Keccak uses the repository's pinned `@noble/hashes` 2.4.0. Its inventory review remains pending; this local adapter is not release qualification or an independent crypto audit.

```sh
node packages/chain-evm/test/reader.test.mjs
npm run typecheck
```

Tests cover native finalized-state validation, immutable mismatches, bad chain/genesis/code/anchors, malformed ABI/quantities, hostile response accessors, exact receipt bindings, pending/failure/reorg/unknown outcomes, cancellation, physical drain bounds and timeouts. The C-L1 tests use injected round-robin RPCs over honest EIP-1898 fake nodes (forked, ahead, behind). They check the exact block parameter, rejection of the object form, a reorged-out anchor, and that no result pairs the anchor with state from another block. The load-balancer regression test fails on the earlier number-pinned reader. The S2 tests cover the parent-hash walk: a linked chain, a consistent fork, one inconsistent backend, broken links, the depth bound, and stopping on abort, dispose or timeout. The credit tests cover the exact getter call, input and layout refusals, malformed or refused answers, a moved anchor, inconsistent backends, and abort, dispose and timeout. Real local-EVM integration is owned by the coordinator/escrow harness.
