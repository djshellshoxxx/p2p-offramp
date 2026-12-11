# EIP-1271 native acceptance coverage — current-main recovery candidate (2026-11-23 UTC)

**Status: DRAFT / unqualified until exact-source CI on current `main` (`b759a9dc3b05bfcff7bfc75a12bef2b548533646`) and independent Tier C review.** No product code, wallet signing authority, releases or defaults change here.

## Provenance and scope

Originally recovered two Git blobs from the owner's still-open [PR #40](https://github.com/djshellshoxxx/p2p-offramp/pull/40), based on `7706859d2385cae0f8e49615392de08dfee83f84`:

- `contracts/evm/test/mocks/Eip1271RecoveryFixture.sol`, initial recovered blob `83ba7e42eeead97a6a99455b4a82b714dbcc8701`.
- `scripts/test-eip1271-local.mjs`, initial recovered blob `3f0ddfce4bb986b3423ecfffa40685614a16d28c`.

The prior [source-gap report](BRANCH_COHORT_S04_WALLET_RELEASE_20261123.md) documented these two files as absent from `main@01f6f4feca051d68de24a04299cd3bb444bce40c`. They were intentionally NOT recovered by merging PR #40's older product code. The main `packages/wallet/src/evm-contract-acceptance.ts` verifier, `packages/wallet/src/evm-peer-verifier.ts`, HTTP update reader, registry, financial harness and release controls remain untouched.

After syncing onto `origin/main` (`b759a9dc3b05bfcff7bfc75a12bef2b548533646`) and auditing all five PR #246 owned files, the recovery candidate was hardened in place while preserving the exact five-file surface (`.github/workflows/evm-escrow.yml`, `contracts/evm/test/mocks/Eip1271RecoveryFixture.sol`, `docs/engineering/EIP1271_NATIVE_ACCEPTANCE_RECOVERY_20261123.md`, `package.json`, `scripts/test-eip1271-local.mjs`):

- `Eip1271RecoveryFixture.sol` retains `pragma solidity 0.8.30;` matching `contracts/evm/foundry.toml`, modes 0–5 (with `mode == 5` clearing `[0x20..0x2000)` via `calldatacopy(0x20, calldatasize(), 8160)` so Solidity's `0x40` free-memory pointer does not dirty byte 95 of the 8192-byte return buffer), and adds `mode == 6` (`assembly { return(0, 0) }`) for empty 0-byte returndata coverage.
- `scripts/test-eip1271-local.mjs` fixes child-process signal/exit cleanup (`stopAnvil` handles `SIGINT`/`SIGTERM`, pre-exited signaled children, and `SIGKILL` fallback), replaces arbitrary-signature fixed 64-hex padding with general 32-byte-word calldata padding, verifies exact error codes and `eth_call` JSON-RPC execution errors (`RPC_ERROR_<code>` + pinned-block revert-data probe) with an `RPC_UNREACHABLE` negative control so transport failures cannot pass falsely, and adds native EIP-712 / D1 `PeerAcceptance` v2 verification against `createPeerAcceptanceVerifier` (`packages/wallet/src/evm-peer-verifier.ts`).

The script only starts Anvil on `127.0.0.1`, uses the public Anvil development key for fixture deployment/state setup, and sends no signing or funding transactions from either verifier.

## Expected executable oracles

The harness executes against the **actual** current-main `createContractAcceptanceVerifier` and `createPeerAcceptanceVerifier` with Foundry 1.5.1 and solc 0.8.30:

1. Deploy `BasicEscrow` and `Eip1271RecoveryFixture` to private Anvil, and bind a signed local registry to their exact runtime/code and genesis.
2. Verify a positive contract signature using the exact `TradeTerms` digest and ABI magic `0x1626ba7e` at a pinned canonical block, with `economicPreparationAllowed=false`.
3. Invalid signature bytes on an approved digest, revoked approval and mutated terms must each refuse as `UNAUTHORIZED` with verified `0xffffffff` ABI return and no cached authority.
4. Refuse wrong magic (`mode 1`), reverts (`mode 2`, verifying `RPC_ERROR_<code>` and `Error("synthetic wallet refuses")`), bounded-gas exhaustion (`mode 3`, verifying `RPC_ERROR_<code>` without `Error(string)` revert data), 4-byte raw return (`mode 4`), 8192-byte oversized return (`mode 5`), and empty 0-byte return (`mode 6`), plus an executable `RPC_UNREACHABLE` transport negative control ensuring transport errors cannot pass the negative oracles.
5. Refuse a chain reorganization mid-verification and an invalidated session (`LOCKED`); refuse code-less EOAs and undeployed addresses (`UNSUPPORTED_PROVIDER`) without EOA fallback.
6. Verify D1 `PeerAcceptance` v2 EIP-712 typed-data and `TradeTerms` dual ERC-1271 acceptance via `createPeerAcceptanceVerifier` (cross-checked against `viem` `hashTypedData`), including partial-approval refusal, wrong signature, modes 1–6, counterfactual/undeployed (`counterfactual-or-undeployed`), EIP-7702 (`eip7702-delegated`), reserved `0xef` code (`reserved-code-prefix`), signature-size cap (`LIMIT_EXCEEDED`), and mid-verification reorg refusal.
7. Keep verifier RPCs restricted to `eth_chainId`, `eth_getBlockByNumber`, `eth_getCode` and `eth_call`; only the separate fixture setup may send.

**Execution/acceptance distinction:** This document describes intended assertions on the post-merge audited head, not a new hosted Anvil run on that head. Prior historical pre-merge runs on older PR #246/`#249`/`#250` commits cannot qualify this updated commit. Current-source green native Anvil/Forge (`evm-escrow.yml`), unit/CI/security gates, independent Tier C review and applicable owner approvals must be evidenced on the actual branch/target before merge. Preserve any failures rather than weakening assertions. `ReleaseEnabled=0` stays unchanged.

## Ownership and integration boundaries

- PR #40 and its original stage branch remain unchanged. Do not merge older `release-update-http.ts`, whose encoded `Content-Length` flaw was subsequently corrected.
- The current EVM workflow is extended, not replaced (`local-trade` runs `npm run test:eip1271:local` directly without skipping or swallowing exit codes). Existing native reconcile, refund-wait, physical-send, browser, Solana, EVM and Nostr gates remain unchanged.
- Until hosted CI executes this exact updated candidate, classify its native acceptance on `b759a9dc3b05bfcff7bfc75a12bef2b548533646` as **pending**. No live network or real funds; no release or optional-feature enablement.
