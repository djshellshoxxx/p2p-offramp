# Solana SPL browser funding: owner decision packet

Status: **PROPOSED. No owner decision is recorded. Nothing here is implemented or authorized.**

Source baseline: `38e4d7ff18704e73d7f8cfd6938bbe48d8b54d77`. This is a source review only. No wallet, validator or
browser run was made for it. Line numbers refer to that commit.

## Decision needed

Should the Solana localnet browser app fund escrows with an SPL token, or stay native SOL only?

**Recommendation: Option A, stay native SOL only.** SPL funding cannot be added in the app alone. The program that the
browser fixture deploys refuses every mint, so the smallest working version changes the compiled mint allowlist and
deploys a different program binary. That conflicts with the current "no new smart contracts" constraint unless the
owner grants a written exception. The app would also need an SPL review screen and a mint policy.

[CORE_INTEGRATION_20261220.md:35](CORE_INTEGRATION_20261220.md) already lists SPL browser funding as out of scope.

## What exists today

D5 Option A accepted native SOL and the original SPL Token program, and refused Token-2022 and wrapped SOL
([accepted decisions](../adr/ACCEPTED-DECISIONS-2026-11-04.md)). The design is not the open question. The browser
profile, app and policy are.

| Piece | State at the baseline |
| --- | --- |
| Program source | `fund_spl` and `payout_spl` exist, with LiteSVM tests in [spl.rs](../../contracts/solana/programs/basic-escrow/tests/spl.rs). |
| Client package | Binding, reader, funding plan, payout and recovery document handle `spl`. The funding review does not. |
| Command-line localnet run | [client-run.mjs](../../contracts/solana/localnet/client-run.mjs) scripts an SPL lifecycle on the synthetic `localnet` profile. It is not browser evidence, and it replaces the `getGenesisHash` answer with a compiled constant (lines 19-21 and 155). |
| Browser app | Native SOL only, by design. |

## Blockers

### 1. The browser program allows no mint

The `browser-localnet` profile compiles `MINT_ALLOWLIST` as an empty list
([network.rs:36-42](../../contracts/solana/programs/basic-escrow/src/network.rs)). `fund_spl` requires an allowlisted
mint with matching decimals ([fund.rs:196](../../contracts/solana/programs/basic-escrow/src/instructions/fund.rs)), so
an otherwise valid SPL funding fails on chain with `MintNotAllowed`. No app change can get past this, and none should.

The fixture already compiles and deploys a fresh immutable program for each disposable validator
([solana-localnet-fixture.mjs:102-110](../../scripts/lib/solana-localnet-fixture.mjs)). A mint entry would not add a
new instruction or a public deployment. It would still change program source under `contracts/`, produce a different
binary with new hash pins, and widen what the program accepts. Treat it as a new program deployment that needs owner
approval.

### 2. The app configuration accepts exactly one native asset

[config.ts:75-81](../../apps/web/src/solana-localnet/config.ts) requires one asset, of kind `native` with 9 decimals,
and one deployment that supports only that asset. The registry schema itself already has an `spl` kind.

### 3. Proposal, controller and review are native only

| Location | Native-only rule |
| --- | --- |
| [funding-proposal.ts:12-13, 51 and 90-93](../../apps/web/src/solana-localnet/funding-proposal.ts) | Terms must have `assetKind: 'native'` and null `mint` and `tokenProgram`. The installed asset must be native. |
| [controller.ts:373, 385 and 401](../../apps/web/src/solana-localnet/controller.ts) | Refresh and import fail with `FUNDED_ESCROW_REQUIRED` unless custody is `native`. |
| `controller.ts:511` and `522` | A proposal's funded observation has the same rule. Line 465 fails with `INTEGRITY_FAILURE` instead. |
| `controller.ts:322` | A recovery document with a non-native asset fails with `WRONG_CHAIN`. |
| `controller.ts:77-78` and `642` | Review text is fixed to "Native SOL" and "Principal (lamports)". |
| [funding-review.ts:60-69](../../packages/chain-solana/src/funding-review.ts) | `projectNativeFundingReview` refuses an SPL asset or any seller token account. |

These checks fail closed and are correct for the current scope. Relaxing one alone could show a token amount as
lamports, or accept an SPL deposit that the app cannot show or recover. Funding and recovery must change together.

### 4. The SPL funding review does not exist

The seller needs a separate SPL projection, not a widened native one. At minimum it must show:

- the mint, token program, asset id, decimals and exact base-unit amount. Never infer a token name or a dollar value;
- the seller's source token account, and whether it is the seller's canonical associated token account (ATA);
- the escrow and the vault as different addresses. Tokens go to the vault, not to the escrow;
- the mint's freeze authority, or that it has none, with the effect of a frozen vault in plain words;
- that SOL is still needed for the network fee and for rent on both the escrow and the vault. D5 leaves that rent locked;
- that a payout goes to the recipient's canonical ATA, and that the payout caller pays the rent if it must be created.

The reader checks the mint and the absence of a vault before funding. It does not read the seller's source account, so
a wrong owner or mint, a low balance, a delegate or a frozen account would first show up as a failed transaction. An
SPL slice should check these at `finalized` before opening a review. The program remains the authority.

### 5. Mint and freeze-authority policy is not settled

- D5 leaves freeze-authority mints undecided. Each compiled allowlist entry is an owner choice. A frozen vault stalls
  payout after both release and refund until someone with the freeze authority thaws it.
- The client default is strict. A mint with a freeze authority is refused before funding unless a permit names that
  exact key ([policy.ts:53-103](../../packages/chain-solana/src/policy.ts)). The browser controller passes no permits
  (`controller.ts:151-153`), so such a mint would be refused today.
- The policy file describes its defaults as PROPOSED pending the owner (`policy.ts:4`). The constants marked that way
  are the 300-second funding and release margins. SPL would rely on those margins too.
- The registry has no freeze-authority field. [OPTIONAL_MODULE_ADMISSION_20261127.md](OPTIONAL_MODULE_ADMISSION_20261127.md)
  records that this needs an explicit registry version or a signed-sidecar decision. Do not hide a permit in app code.

## Options

| | A. Stay native only | B. One fixture mint on the browser localnet |
| --- | --- | --- |
| Program | Unchanged | One test mint in the `browser-localnet` allowlist. New binary and pins. No new instruction. |
| App | Unchanged | SPL config, proposal, review, funding, observation, recovery and payout display |
| Mint | None | Synthetic, 6 decimals, no freeze authority, created only on the disposable validator |
| Owner exception to "no new smart contracts" | Not needed | **Required, in writing, before any work** |
| Merge tier under D8 | Tier A, this document only | Tier C: contracts, signing review and recovery |
| Main risk | SPL browser behavior stays untested | A native and token mix-up in amounts or addresses, and a wider program allowlist |

### Not offered

- **Use the synthetic `localnet` program in the browser.** Its allowlist has two test mints, but its compiled genesis
  is not a real validator's. It works only when the RPC genesis answer is replaced. The browser path must never do that.
- **Add the mint at run time.** An initializer or admin instruction is a new authority. D5 chose a compiled list to
  avoid one.
- **Send tokens to the vault without `fund_spl`.** No escrow record would exist, so there would be no release or refund.
- **Ship the app screens first.** Every funding attempt would fail on chain and could still cost the seller a fee.
- **Use wrapped SOL, Token-2022 or a real stablecoin mint.** D5 refuses the first two. A real mint implies a public
  network, which is outside this scope.

### Option B slices

Each slice is a separate reviewed pull request. Stop after any slice that fails its gate.

1. **B0, policy.** Record the owner's answers below, including the exact mint rule and the program exception.
2. **B1, fixture program.** Add the one mint to `browser-localnet` only. The default build must still refuse to compile
   without a profile, and `localnet` must stay unchanged. Independent contract review.
3. **B2, review projection.** Add the SPL funding review and source-account checks in `packages/chain-solana`, with no
   app import. The native projection and its tests stay unchanged.
4. **B3, app.** Add a new versioned SPL proposal format, the asset configuration, funding, observation, recovery and
   payout together. Existing native records must parse to the same bytes and hashes.
5. **B4, browser evidence.** Run both parties through release and refund on the local validator.

## Constraint check

| Constraint | Option A | Option B, required behavior |
| --- | --- | --- |
| Noncustodial, client-side signing | Unchanged | Unchanged. The seller signs funding, and the escrow PDA owns the vault. |
| `ReleaseEnabled=0` | Unchanged | Unchanged. |
| No new smart contracts | Met | **Not met without the owner's exception**, even though no instruction is added. |
| No public network, no real funds | Met | Disposable local validator and synthetic mint only. No devnet or mainnet entry. |
| No backend | Met | Met. No token list, price or metadata service. |
| Immutable program | Unchanged | Unchanged. Upgrade authority is removed after the local deployment. |
| Funding authority | Chain state at `finalized` | Same. A wallet result or token balance never proves funding. |
| Separate payout | Unchanged | Never bundle release with payout. A failed token payout would roll the release back. |
| No automatic resend (D9) | Unchanged | Unchanged. ATA creation and payout each need an explicit user action or one reviewed transaction. |

## Test plan for Option B

These are future requirements. None was run for this packet.

| Area | Required evidence |
| --- | --- |
| Program | Existing LiteSVM suites pass unchanged. In the browser profile, an unlisted mint, wrong decimals, wrapped SOL and Token-2022 are refused. |
| Review | Refuse a wrong mint, vault, token program, source account, amount or decimals, and a native message shown as SPL or the reverse. |
| Source account | Missing, wrong owner, wrong mint, low balance, delegated and frozen accounts are refused before a prompt opens. |
| Mint policy | A freeze authority without a permit, a rotated authority and a wrong permit are refused before funding. A funded escrow keeps its exits. |
| Recovery | Reload, backup restore and recovery document import for a funded SPL trade. Native records are unchanged. |
| Payout | Missing ATA, frozen ATA, frozen vault, reassigned ATA owner and donated surplus. Failure leaves the release in place. |
| Send safety | Rejected prompt, expired blockhash, unknown send outcome and reload never cause a second send. |
| Browser | Two profiles on a local validator, SPL funding to payout for release and for refund. `npm run test:solana:browser` still passes for native SOL. |

Also require `npm run typecheck`, `npm run check:boundaries`, exact-head hosted runs, and an independent security
review with no open High or Medium finding. Wallet display of SPL transactions is unverified for every named wallet.

## Owner decision record

Please answer in writing on the pull request. A merge of this document, silence, or an agent's summary is not approval.

| # | Question | Recommendation | Owner answer |
| --- | --- | --- | --- |
| 1 | Option A or Option B? | A | Not recorded |
| 2 | If B: is one test mint in the `browser-localnet` allowlist, with the resulting new local program binary, an approved exception to "no new smart contracts"? | Only for a disposable local validator | Not recorded |
| 3 | If B: may an allowlisted mint have a freeze authority? | No in the first slice | Not recorded |
| 4 | If B: where do freeze-authority permits live if they are ever allowed? | Decide the registry version or signed sidecar first | Not recorded |
| 5 | If B: may the seller fund from a token account other than the canonical ATA? | No in the first slice | Not recorded |
| 6 | If B: are the 300-second funding and release margins confirmed for SPL? | Confirm or replace them before B3 | Not recorded |

Until questions 1 and 2 have written answers, no implementation task for this scope should be started. Approval to
start is not approval to merge. Tier C merge approval remains a separate step under D8.
