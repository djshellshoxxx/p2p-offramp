# Solana peer negotiation and signature carrier: owner decision packet

Status: **PROPOSED. No owner decision is recorded. Nothing here is implemented or authorized.**

Source baseline: `f860818bb8f914f3c894ef84f737cf16c6dd5dc5`. This is a source review only. No wallet, relay,
validator or browser run was made for it. Line numbers refer to that commit.

## Decision needed

Should the Solana localnet app gain fresh discovery, negotiation and bilateral signatures, or stay with a proposal
that the parties exchange by hand?

**Recommendation: Option A, stay manual for now.** Choose Option B only if in-app Solana negotiation is wanted enough
to justify a new signing surface, a new wire format and a wider app import graph. Each of those is a trust boundary
that needs its own review. Option B must not start before the written approval in [the last section](#owner-decision-record).

## What exists today

| Piece | State at the baseline |
| --- | --- |
| Solana app | A seller pastes fixed native SOL terms, saves them and funds. Either party can recover a funded escrow. The funding review says "Peer acceptance: Not established" ([controller.ts:83](../../apps/web/src/solana-localnet/controller.ts)). |
| Solana statements | Terms consent, peer acceptance, strict Ed25519 verifier and `SolanaPeerReplayLedger` exist with vectors. They are verify-only and wired to nothing ([acceptance.md:3-6](../../packages/chain-solana/docs/acceptance.md)). |
| Localnet facade | [localnet.ts](../../packages/chain-solana/localnet.ts) exports neither the statements nor the ledger. |
| EVM localnet app | Adverts, relay, NIP-17 exchange, the D1 version 2 carrier and two wallet signatures are composed. This is the pattern to follow, not code that accepts Solana values. |

### Authority gap

The accepted D1 row describes the EVM carrier only: EIP-712 `TradeTerms` plus a wallet-signed `PeerAcceptance`
([accepted decisions](../adr/ACCEPTED-DECISIONS-2026-11-04.md)). The D5 notes leave off-chain Solana signatures to
the D1 carrier without defining one. The Solana statement format calls itself D1 Option B, but it is still a review
candidate. [FEATURE_MATRIX.md:248](FEATURE_MATRIX.md) records the consequence: "No new protocol authority is
inferred." An owner answer is therefore needed before a Solana carrier is adopted. This packet does not supply one.

## What Option B would have to change

### (a) Wallet signing surface

The [wallet bridge](../../apps/web/src/solana-localnet/wallet-bridge.ts) has two requests, `connect` and
`signTransaction`. Lines 88 and 113-114 refuse anything else, and
[protocol.ts:1](../../apps/web/src/solana-localnet/protocol.ts) states that there is no acceptance command.

- Add one purpose-bound statement request, never a generic message signer. Its input must come from
  `solanaTermsConsentRequest` or `solanaPeerAcceptanceRequest` in the Worker.
- Prefer `solana:signOffchainMessage` 1.0.0. Whether `solana:signMessage` is allowed as a fallback is an owner choice.
  It lets a wallet prefix or change the message.
- Refuse the result unless the returned signed bytes equal the requested bytes exactly and the signature is 64 bytes.
  The Worker then verifies it with the strict verifier. Never use `signTransaction` for a statement.
- Show the full statement text before the prompt. Keep the current one-shot grant, account and chain checks, expiry,
  and revocation on a wallet change. Do not reopen a prompt automatically.
- Each party signs twice, so there are two prompts. The consent names both wallets as signers. Whether a wallet will
  sign a two-signer message when it holds only one of the keys is unverified.

This is a new signing surface and therefore **Tier C** under D8.

### (b) Carrier, session and replay ledger

Lane A is the open item in [acceptance.md:257-262](../../packages/chain-solana/docs/acceptance.md). Its three-field
summary hides several EVM-only assumptions in the [exchange package](../../packages/exchange/src/exchange.ts):

| Current rule | Why Solana cannot use it as is |
| --- | --- |
| The version 1 `take-request` body requires an EVM address ([messages.ts](../../packages/exchange/src/messages.ts)) | A buyer cannot even open a request with a base58 wallet. |
| The version 2 binding has an EVM `account` and no genesis, program or registry ids ([peer-acceptance.ts](../../packages/exchange/src/peer-acceptance.ts)) | The Solana statement binds a base58 `wallet` plus `networkId`, `deploymentId`, `genesisHash` and `programId`. |
| Signatures are `0x` hex of 1 to 2,048 bytes | Lane A specifies exactly 64 bytes in lowercase hex. |
| Offers go through `reviewTermsBytes`, which rejects a non-EVM network ([terms-review.ts](../../packages/domain/src/terms-review.ts)) | A Solana review is needed. The current proposal JSON has only `privateAgreementHash`, so the offer must also carry the private agreement and check it against that hash. |
| Verified evidence has scheme `eoa` or `erc1271` and a block anchor | Solana verification is offline Ed25519 with no block anchor. Do not fill in a fake one. |
| Checkpoints require an EVM buyer address ([checkpoint.ts](../../packages/exchange/src/checkpoint.ts)) | Resume needs a Solana form or must be left out of the first slice. |

Requirements for the carrier:

- Give the Solana form an unambiguous discriminator that both existing EVM parsers refuse. EVM bytes and vectors must
  stay identical. Reusing `v: 2` or taking a new version or topic is a protocol choice for the owner.
- Build the verification context only from the authenticated NIP-17 session: role from the session, own key from self,
  peer key from the seal author, and expiry from the authenticated envelope. Bind the trade from the local registry
  with `bindSolanaTrade`. The message supplies none of these.
- Keep request binding to the take rumor ID and the "no downgrade" rule. A bare terms signature or a `{revision}` accept
  must never show as accepted.
- The Solana app has no messaging identity today. It needs the existing
  [identity service](../../packages/identity/src/identity-service.ts), with the key kept in the Worker and the vault.
  This also changes what a Solana backup contains.

Requirements for wiring `SolanaPeerReplayLedger` ([replay.ts](../../packages/chain-solana/src/replay.ts)):

- Call `admit` after authentication and session checks and before the state changes. Call `tombstone` on both sent and
  received cancel and reject, before the state changes. A failed tombstone refuses the cancel.
- It is not a drop-in for the exchange replay port. That port is keyed by `termsHash` plus a scope. The ledger takes a
  bound trade, reports a tombstone as `CONFLICT` instead of `TOMBSTONED`, and has no per-peer or per-advert quota.
- Capacity is weaker than the EVM ledger. Its 64 tombstones can fill, after which a cancel is refused until a deadline
  passes. EVM reserves a tombstone slot for each live entry. Decide whether to accept or fix this before exposing the
  ledger to untrusted peers.
- A restored backup cannot know later tombstones. Status must stay "local history".

### (c) Import boundary and network policy

The Solana graph rejects EVM, exchange, relay and wallet packages
([SOLANA_BROWSER_RECOVERY.md:82](../consolidation/SOLANA_BROWSER_RECOVERY.md)). The rule is enforced in
`assertModuleAdmitted` ([static-build-plugin.mjs:80-88](../../apps/web/scripts/static-build-plugin.mjs)).

- Admit only the exact exchange and relay modules that are needed. Keep `chain-evm`, `wallet`, `extensions` and the
  EVM localnet app refused. The ledger and verifier would be exposed through the existing Solana facade only.
- The exchange stays free of wallet and chain imports. Inject the Solana review, verifier and ledger from the app,
  as the EVM ports are.
- The artifact scanner treats any exchange or relay module as EVM localnet content ([build.mjs](../../apps/web/scripts/build.mjs)).
  It needs a precise Solana rule, not a blanket exemption.
- The Solana content policy permits exactly one loopback HTTP RPC origin
  ([content-policy.ts](../../packages/security/src/content-policy.ts)). It would need one additional exact loopback
  WebSocket origin, and the single WebSocket allowance would have to extend to this profile. No public relay.
- Default, demo, testnet and EVM localnet builds must keep refusing the Solana graph.

### (d) Advert and order book

The [G19 advert](../../packages/relay/src/ad.ts) is mostly chain-neutral, but not ready for Solana:

- `networkId` accepts lowercase letters, digits, `:`, `_` and `-` only. Base58 genesis values contain uppercase, so a
  `solana:<genesis>` id does not parse. A lowercase registry id such as `solana-localnet` does. Use the registry id
  first. Widening the pattern changes a shared public format.
- The exchange matches an advert by registry id or `eip155:<chainId>`. Solana needs the registry id match only, and the
  book must drop adverts for any other network or asset before display.
- Amounts are integer base units, so lamports fit. The first slice is native SOL. SPL is a separate decision.
- An advert is discovery only. It proves neither the wallet nor any balance, and must not publish a wallet address.

## Options

| | A. Stay manual | B. Scoped Lane A wiring |
| --- | --- | --- |
| User flow | Seller composes terms in the app and shares the proposal outside it. The composer is separate task SOL-1 and is not in this baseline. | Advert, take, offer, accept, cancel and reject in the app, on loopback only. |
| Peer proof | None. The label stays "Not established". The seller's funding transaction is the seller's acceptance (D5). | Both wallets sign the terms and the chat-key binding before the app reports verified signatures. |
| New trust surface | None | Statement signing, wire format, messaging identity, relay socket, wider import graph |
| Merge tier | Per task, under D8 | Tier C |
| Main risk | Copying mistakes and no authenticated counterparty. The seller must check the buyer address by another channel. | More attack surface, and wallets may not support the statements at all. |

Not offered: exchanging the signatures by copy and paste without a session. The acceptance binds two messaging keys,
and only the authenticated NIP-17 session shows that the peer controls its key ([acceptance.md, section 9](../../packages/chain-solana/docs/acceptance.md)).

### Option B slices

Each slice is a separate reviewed pull request. Stop after any slice that fails its gate.

1. **B0, wallet evidence.** Test statement signing with named wallets and versions using throwaway keys. No product
   wiring. If no target wallet returns the exact bytes, stop and return to Option A.
2. **B1, format.** Freeze the envelope, terms container and vectors. Obtain an independent protocol review.
3. **B2, exchange and ledger.** Add the Solana parser and ports without any app import. EVM vectors stay unchanged.
4. **B3, wallet bridge.** Add the statement request and its review screen.
5. **B4, composition.** Add identity, relay, advert book, boundary and content policy changes, then the two-party UI.

## Constraint check

| Constraint | Option A | Option B, required behavior |
| --- | --- | --- |
| Noncustodial, client-side signing | Unchanged | Wallet keys stay in the wallet. Only the messaging key is held, encrypted, in the user's vault. |
| `ReleaseEnabled=0` | Unchanged | Unchanged. Localnet profile and test funds only. |
| No new program or contract | Unchanged | No program change. The program never sees these signatures (D5). |
| No backend | Unchanged | Relay is a message transport on loopback, not an authority. No server or account service. |
| Funding authority | Chain state at `finalized` | Same. `economicPreparationAllowed` stays `false`. Acceptance never authorizes funding by itself. |
| Release, refund, payout | Independent | Must stay independent of acceptance, relay and chat state, including after a tombstone or expiry. |
| No automatic resend (D9) | Unchanged | Unchanged. Statements are not transactions, and a failed or late prompt still needs a new user action. |

## Wallet interoperability: UNVERIFIED

No physical or browser wallet has signed these statements. Byte compatibility with `@solana/offchain-messages` and
the Ledger behavior in [acceptance.md, section 10](../../packages/chain-solana/docs/acceptance.md) come from reading
source, not from execution. Wallets that offer only `solana:signMessage` and alter the message will fail closed. PDA,
multisig and smart wallets cannot produce these signatures. A synthetic test wallet passing does not change this
status. Do not claim support for any named wallet until B0 records its name, version, feature and result.

## Test plan for Option B

These are future requirements. None was run for this packet.

| Area | Required evidence |
| --- | --- |
| Existing behavior | `packages/chain-solana/test/{acceptance,acceptance-vectors,offchain,replay}.test.mjs`, `scripts/tests/test_solana_peer_acceptance_vectors.py`, all exchange, relay and EVM peer tests pass with no weakened assertion. |
| Envelope | Frozen vectors from two implementations. Refuse EVM and Solana cross-parsing, downgrade, extra keys, wrong signature length, wrong role, swapped keys, wrong genesis, program or registry entry, and oversize input. |
| Terms review | Tampered agreement, hash mismatch, wrong wallet, amount outside the advert, wrong currency, expired or beyond-horizon deadline, u64 bounds. |
| Session and ledger | Replay, duplicate, reciprocal-key conflict, cancel against accept in both orders, tombstone write failure, full ledger, lock in flight, two-tab CAS, clock rollback, older backup restore. |
| Wallet bridge | Rejection, altered message, wrong account, wallet change during a prompt, expiry before and after signing, second prompt refused, no transaction signed for a statement. |
| Boundaries | `npm run check:boundaries`, `npm run test:build-policy`. Add negative cases for each newly admitted package, nested look-alike paths and every other build profile. |
| Two-party browser | Two profiles on a loopback relay and local validator: advert to payout, cancel, reject and re-take, relay loss, and reload. Release and refund still work with acceptance expired and relay offline. |
| Wallets | The B0 record. Report untested wallets as unverified. |

Also require `npm run typecheck`, exact-head hosted runs including `npm run test:solana:browser`, and independent
protocol and security review with no open High or Medium finding.

## Owner decision record

Please answer in writing on the pull request. A merge of this document, silence, or an agent's summary is not approval.

| # | Question | Recommendation | Owner answer |
| --- | --- | --- | --- |
| 1 | Option A or Option B? | A | Not recorded |
| 2 | If B: does D1 Option B extend to the Solana statement formats in `acceptance.md`? | Yes, after independent review | Not recorded |
| 3 | If B: is the separate terms consent kept, given that the acceptance already names `terms-sha256`? | Decide after B0. Dropping it saves a prompt but changes the verifier and vectors. | Not recorded |
| 4 | If B: allow `solana:signMessage` when the returned bytes are exact? | No in the first slice | Not recorded |
| 5 | If B: envelope discriminator, and ledger capacity, horizon and quota values? | Settle in B1 | Not recorded |
| 6 | If B: messaging-key rotation and restore policy? | Same rule as EVM: new keys need new terms | Not recorded |

Until questions 1 and 2 have written answers, no implementation task for this scope should be started. Approval to
start is not approval to merge. Tier C merge approval remains a separate step under D8.
