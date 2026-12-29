# SPL funding-source assessor (unwired)

Status: implemented with unit tests only. **Nothing in the product uses it.** Funding preparation (`planFund`,
`prepareFunding`) does not call it, no facade exports it and it enables no SPL trading. Wiring it in, and SPL browser
funding itself, need a separate owner decision. The module is on a D8 Tier C path.

`assessSplFundingSource(trade, { address, account })` in `src/spl-funding-source.ts` takes a branded, bound SPL trade
and one token account the caller has already read. It reports `ready` or the first blocker. It reads no RPC, builds no
instruction and signs nothing.

The result is advice about one moment, never authority. The owner, delegate, frozen state or balance can change before
funding lands, and the program checks the account again.

## Blockers, in precedence order

The rules are those of `contracts/solana/programs/basic-escrow/src/instructions/fund.rs`.

| Blocker | Program rule |
| --- | --- |
| `source-absent` | `Account<TokenAccount>` needs an existing account |
| `source-not-spl-token` | `Account<TokenAccount>` must belong to the original SPL Token program, not Token-2022 |
| `source-uninitialized` | `Account<TokenAccount>` refuses an uninitialized account |
| `source-wrong-mint` | `token::mint = mint` (fund.rs:68) |
| `source-wrong-authority` | `token::authority = seller` (fund.rs:69) |
| `source-frozen` | `!source.is_frozen()` (fund.rs:198) |
| `source-delegated` | `source.delegate.is_none()` (fund.rs:198) |
| `source-insufficient-balance` | `transfer_checked` of the exact principal (fund.rs:200-206) |

- `source-not-spl-token` also covers an executable account, a size other than 165 bytes and a data-less System account
  (lamports sent to an address that has no token account yet).
- Only the first blocker is named, so fixing it can reveal another. When several apply, the program may report a
  different one first: Anchor checks the authority before the mint, and frozen and delegated share one error.
- A source other than the seller's associated token account is allowed when the seller is its authority, as on chain.
- A close authority is not a blocker because fund.rs does not restrict one on the source.
- `source-delegated` also covers a leftover delegated amount without a delegate, as `classifyTokenAccount` does.

## Errors are not findings

`INVALID_INPUT`: an unbound or native trade, a malformed read, an accessor, an unknown field, an SPL Token account
whose 165 bytes were not supplied, or the trade's own escrow, vault or mint address as the source (`buildFundSpl`
refuses the same three). `INTEGRITY_FAILURE`: a token account that cannot exist, such as an unknown state or option
tag, no lamports, or an account of the bound mint marked as wrapped SOL. A caller must treat both as unknown, never as
`ready`.

The caller vouches that `account` was read at `address`, at finalized commitment. The module cannot check that.

## Not assessed

Every result lists these two open owner decisions in `notAssessed`. The module accepts no value for either (an extra
input field is refused) and assumes no default:

- `mint-freeze-authority-policy`: whether a mint that can freeze accounts is acceptable (D5 question 2).
- `client-deadline-margin`: how close to the acceptance deadline a client may still fund (D5 question 4).

It also does not check the seller's lamports for rent and fees, whether the source account is rent exempt, the funding
window, the escrow, vault and mint accounts on chain, the mint's decimals, or the program's compiled mint allowlist.

## Account layout

The 165-byte layout and field order were compared with `Account::unpack_from_slice` in `spl-token-interface` 2.0.0,
and the check order with `anchor-lang`, `anchor-spl` and `anchor-syn` 1.2.2. These are the versions in the program's
lockfile.
