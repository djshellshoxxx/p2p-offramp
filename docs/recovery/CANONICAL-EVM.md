# Canonical EVM recovery package

This package prepares unsigned calls to one original `contracts/evm` BasicEscrow
and verifies finalized settlement and withdrawal transactions by hash.
It requires Node 24 or newer; no frontend, browser storage, wallet plugin,
package installation or running app is needed. It cannot sign, send, fund,
approve a token allowance or replay a journal request. Trading stays disabled.

Authenticate the executable and `checksums.json` through an independently
trusted distribution source. Compare the package digest, original addresses,
chain identities and runtime hashes from two independent locations. A checker
and checksum delivered by the same hostile source cannot authenticate themselves.
Keep the whole directory: the executable checks the profile, registry, ABI and
these instructions against its embedded hashes before contacting an endpoint.

## Inspect a trade

Run the examples from the copied package directory. Set the endpoint ID and
trade ID to the actual values first. The trade ID is 64 lowercase hex digits
without a `0x` prefix.

```sh
endpoint='registered-endpoint-id'
trade_id='your-64-digit-trade-id'
node recover.mjs inspect --endpoint "$endpoint" --trade-id "$trade_id"
```

`profile.json` identifies the original network/deployment and signed release.
`registry.json` lists its approved endpoint IDs. Choose one explicitly; the tool
never selects an alternate or accepts an arbitrary URL. Running a command exposes
the escrow address, trade ID and public chain reads to that endpoint. A provider
can correlate these with the connection's IP address. Local profile labels and
exported journal states do not authenticate a node or establish fiat receipt.

### Using a private reference from the app

If you already have the exported JSON, go straight to the command below. To
create the file from a profile that contains transaction journal records:

1. Unlock that profile, open **Recovery**, and choose **Inspect recovery references**
   under **Offline transaction recovery references**.
2. Select the records you need on the current page. Each page scans up to 64
   journal records. The app counts records it cannot interpret and omits them
   from the available selections.
3. Confirm the privacy notice and choose **Preview selected private references**.
   Check the network, deployment and trade ID against your records, then choose
   **Download previewed private recovery file**. Review a fresh selection if
   the journal changes before download. Download each page's selection before
   moving to another page.

The download is readable JSON. Pass its path to `--reference`. The example
assumes the file is in the current directory. `--item` takes a zero-based
position in the downloaded object's `items` array. If “Reference 65” was the
only record selected, it is item 0 in the file.

```sh
node recover.mjs inspect --endpoint "$endpoint" --reference ./p2p-private-recovery-references.json --item 0
```

The exact `p2p-offramp/offline-recovery-references/v1` envelope contains
`authority: "unverified-offline-reference"`, `localSnapshotRevision`, and selected
`items` with `recordId`, `intentId`, `binding`, `account`, `action`, `storedState`,
`chainReference` and `nonce`. It contains no calldata or acceptance signatures.
Only its binding locates the trade; all monetary fields, parties, state and
deadline are reread from the escrow. Keep this private file away from public
hosting. The G12 encrypted journal keeps its version-1 record wrapper (the
intent inside is version 2 with the D9 `sendMarkedAt` marker); the recovery tool
never opens its vault or resubmits a stored prepared request.

### Reading the result

On success the CLI writes one JSON object to standard output with `ok: true`
and exits with status 0. In `value.binding`, match the trade ID, network ID and
deployment ID to your recovery records. Look up the numeric `chainIdentity` and
deployment `address` for those IDs in the authenticated `registry.json`. Compare
`value.trade` with the expected seller, buyer, token, base-unit amount and deadline.
`value.anchor` identifies the latest block used for the trade read.
`value.identityAnchor` identifies the finalized block used to check the runtime
code. An `absent` trade state means that the escrow reported no trade at that
ID at the observed block.

## Prepare an unsigned call

Choose the applicable command. For release, set `from` to the stored seller.
For refund or withdrawal, set it to the intended caller. Use a nonzero address
with a `0x` prefix and 40 lowercase hex digits.

```sh
from='your-lowercase-caller-address'
node recover.mjs prepare-release --endpoint "$endpoint" --trade-id "$trade_id" --from "$from"
node recover.mjs prepare-refund --endpoint "$endpoint" --trade-id "$trade_id" --from "$from"
node recover.mjs prepare-withdraw --endpoint "$endpoint" --trade-id "$trade_id" --from "$from"
```

Release requires the bound seller and latest chain time strictly before deadline.
At or after deadline anyone may trigger refund, which pays the bound seller.
The prepared result adds `value.transaction`, whose `chainId` is hexadecimal
and whose `to` is the escrow address. Check its network, sender, destination,
calldata and zero value before copying it into an external wallet. The wallet must choose its
current nonce, fees and adequate gas and perform its own fresh simulation.
These observations can change after reading; construction does not authorize or
guarantee inclusion. A request is unsigned and contains no private key.

A terminal trade can have a deferred payout. `pendingWithdrawal` names only its
immutable beneficiary and asset; its amount is aggregate credit for that pair,
not a new per-trade claim. `prepare-withdraw` always names that beneficiary,
regardless of the caller. A permanently rejecting recipient can still prevent
delivery. There is no alternate recipient, sweep, retry or automated send.

After manually sending through an external wallet, retain its transaction hash,
wait for the original registry's finalized policy, and verify it as described in
the next section. Rerun inspection before deciding
whether another action is needed. An uncertain broadcast is not proof that no
transaction was sent. Do not replay a journal or automatically submit again.

The package preserves an authenticated historical deployment snapshot. Its
release's later expiry does not disable original on-chain exits. It grants no
current-release, new-funding, deployment, wallet or fiat authority. Fresh reads
still require matching chain/genesis/runtime and stable block anchors. One RPC's
answers are not independent consensus verification. Wrong identity, malformed
state, unavailable RPC or changing anchors stops transaction construction.

## Verify a finalized transaction

Both commands only read. They need the transaction hash from your wallet, with
its `0x` prefix, in lowercase. They never take a hash from a reference file.
Running one shows the endpoint that hash together with your IP address.

Verify soon after the transaction is finalized, and keep the output. The tool
ties the transaction's block to the finalized head by reading every block
header in between, at most 256 blocks. It refuses an older transaction with
`UNAVAILABLE`, however often you try. A slow endpoint can hit the 10-second
limit (`TIMEOUT`) before that. Neither code says that the transaction failed.
For an older transaction, `inspect` still shows the trade's current state and
the recipient's current credit, but it cannot prove a withdrawal.

A payout can involve three separate facts, and the tool never infers one from another:

1. **Settlement**: the release or refund ended the trade.
2. **Credit creation**: the direct payment failed in that same transaction, so
   the escrow credited the recipient instead.
3. **Withdrawal**: a later transaction paid the recipient's credit out.

### Settlement

```sh
settlement_hash='0x-your-release-or-refund-transaction-hash'
node recover.mjs verify-settlement --endpoint "$endpoint" --trade-id "$trade_id" --hash "$settlement_hash"
```

`--reference` with `--item` works in place of `--trade-id`.

- `value.settlement` is the release or refund: its caller, recipient, token and amount.
- `value.creditCreated` is the credit made by this transaction. `null` means the
  escrow recorded no deferral. An amount means the recipient was not paid by
  this transaction.
- `value.aggregateCredit` is the current credit for that recipient and token at
  `value.anchor`, across all trades. It can rise or fall because of other
  trades. A zero here does not prove a withdrawal.
- `value.transaction` has the hash, block and network fee in wei.

### Withdrawal

Take the recipient and token from `value.settlement`. The token is the zero
address (`0x` and 40 zeros) for native currency.

```sh
withdrawal_hash='0x-your-withdrawal-transaction-hash'
recipient='your-lowercase-recipient-address'
token='your-lowercase-token-or-zero-address'
node recover.mjs verify-withdrawal --endpoint "$endpoint" --hash "$withdrawal_hash" --recipient "$recipient" --token "$token"
```

Success means one finalized transaction called the escrow's `withdraw` directly
for that recipient and token and emitted one matching `Withdrawn` event.
`value.withdrawal` gives its caller, recipient, token and amount.

The escrow pays out the whole credit for a recipient and token at once. Several
trades can share it, and the event names none of them. The result therefore has
`scope: "recipient-asset-bucket"` and no trade ID. Do not read it as payment of
one particular trade.

A withdrawal made through another contract, such as a smart-contract wallet or
a batching service, is refused. That refusal does not prove that no withdrawal
happened; this tool just cannot verify that route. Neither command says anything
about a fiat payment.

## When a command refuses

A refusal writes `{"ok":false,"error":{"code":"…"}}` to standard output and
exits with status 1. Check the exit status before consuming `value`.

| Code | What to check |
|---|---|
| `TRUST_CONTEXT_REQUIRED` | Use the authenticated package's `recover.mjs`. The source entry point lacks the embedded historical profile. |
| `ASSET_MISMATCH` | Check that all package files are present and match independently authenticated originals. Missing or edited sidecars (including the bundled README) fail with this code. |
| `INVALID_INPUT` | Check the command, flags, and values (run `node recover.mjs --help` or `-h` for usage). Unknown, repeated, or incomplete options fail with this code. Trade IDs must be 64 lowercase hex digits with no `0x` prefix; addresses and transaction hashes must be lowercase with a `0x` prefix. When using `--reference`, pass a readable, valid `p2p-offramp/offline-recovery-references/v1` regular file up to 128 KiB together with a zero-based `--item` index (oversized files fail with `LIMIT_EXCEEDED`). |
| `WRONG_CHAIN` | Compare the reference network and deployment with the package profile, and check the selected endpoint's chain identity. |
| `CONFLICT` | Inspect the trade again. Release and refund depend on state and chain time. Withdrawal requires a positive pending balance. For `verify-withdrawal`, the finalized transaction reverted and withdrew nothing. For `verify-settlement`, the finalized release or refund reverted and the trade was still funded when it was read. |
| `UNAVAILABLE` | For a verify command, the transaction is unknown to the endpoint or not finalized, the trade is not on the finalized chain yet, or a read failed. It is also returned when the transaction is more than 256 blocks below the finalized head, where checking again does not help. This is uncertain, not a failure. Otherwise check again later. Do not send another transaction because of this code. |
| `TIMEOUT` | The endpoint did not answer every read within 10 seconds. For a verify command this is as uncertain as `UNAVAILABLE`. |
| `INTEGRITY_FAILURE` | For a verify command, the transaction does not match. Check that the hash is of the right kind and belongs to this trade, or to this recipient and token. A reverted release or refund of a trade that another transaction has settled, a reorganized block at or below the finalized head, two different finalized blocks at the same height, and a call routed through another contract are also refused with this code. A release or refund of a still-funded trade in a block that is no longer canonical is `UNAVAILABLE` when that block is above the finalized head read together with the receipt. |
| `USER_REJECTED` | For `prepare-release`, compare `--from` with the stored seller. This code can occur before a wallet is involved. |

## Building the package

Maintainers build with the exported `buildEvmRecoveryPackage` API using the exact
live result of existing G15 `verifyRelease` over both registry and committed
canonical ABI assets. Copied approval JSON is rejected. The ordinary maintained
Sepolia builder is `node --import ./scripts/test-support/register-tsx.mjs
scripts/recovery/build-evm.mjs --out <new-directory> --deployment-id <id>` from
the checkout (`--deployment-id` defaults to `escrow-sepolia-v1`). It uses
the existing pinned release key and accepted-sequence policy without overrides;
an unset key pin returns `KEY_UNPINNED`, and a registry-only manifest cannot prove
the required ABI asset. Packaging requires a current proof; runtime recovery uses
only its original historical pins. This package implements no Solana recovery.

Proposed (D3 Option A, pending owner approval): the Sepolia testnet release is one
manifest over both the registry and the canonical ABI, so the same signed release
serves the testnet build, the app and this builder. Each signed deployment id is
packaged separately. Build and archive every release's packages before that
release's `expiresAt`, under its `manifestSha256`; never rebuild or replace an
archived package. The owner steps are in `OWNER-TESTNET-RELEASE-RUNBOOK.md`.
