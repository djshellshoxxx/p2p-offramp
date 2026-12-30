# Canonical Solana recovery tool

This command reads one original Solana escrow and prints unsigned messages for
your own wallet. It works without the app, a relay, chat or the other party.
It has no key, signing or sending code, and trading stays disabled.

Status: tested against a fake RPC built from the project's fixtures. **It has
not been run against a real Solana validator.** No public escrow deployment
exists. Mainnet is refused.

## What you need

- Node 24 or newer.
- The recovery JSON for the trade, format `p2p-offramp/solana-escrow-recovery/v1`.
  In the Solana localnet recovery app, unlock the profile and choose
  **Export public recovery JSON** on the escrow. Export it while you still can:
  the tool cannot rebuild it from the chain or from a trade ID.
- A Solana RPC endpoint you choose. There is no default. It must be `https`;
  `http` is accepted only for `localhost`, `127.x.x.x` and `[::1]`. The endpoint
  sees the escrow address and your IP address.

Run it from a checkout after `npm ci --ignore-scripts`, or build a directory
that needs only Node. The output directory must be new.

```sh
node scripts/recovery/build-solana.mjs --out ./solana-recovery
cd solana-recovery
```

The package contains `solana-cli.mjs`, this file and `checksums.json`. The
checksums detect damage; they do not prove who built the package. From a
checkout, use `scripts/recovery/solana-cli.mjs` in the commands below.

If an endpoint URL contains an API key, it is visible in your shell history
and process list. The tool never prints the URL.

## Check the program first

The file names the escrow program. The tool checks that the file agrees with
itself and that the chain agrees with the file. Neither check proves that the
file is honest. A forged file can name a harmful program, and **signing a
message for a harmful program can empty your wallet**. Get the program ID from
a source you trust, never from the file itself or from whoever sent it:

```sh
rpc='https://your-endpoint.example/'
program='program-id-from-a-trusted-source'
node solana-cli.mjs inspect --document ./recovery.json --rpc "$rpc" --expect-program "$program"
```

`plan` refuses to run without `--expect-program`. `inspect` runs without it, but
then carries the warning `program-pinned-by-document-only`: nothing outside the
file vouches for that program.

## Inspect

```sh
node solana-cli.mjs inspect --document ./recovery.json --rpc "$rpc"
```

- `finalized` is the state to rely on. `decision` is `absent`, `funded`,
  `released` or `refunded`. `payout` is `not-applicable`, `pending` or `complete`.
- A decision and a payout are separate transactions. `released` does not mean
  that the buyer was paid. `payout` comes from the escrow's own record, never
  from a wallet balance.
- `latest` is the same check on confirmed blocks that can still change. It is
  `null` when the endpoint cannot answer it.
- `originalRecipient` appears once a decision is finalized: the buyer after a
  release, the seller after a refund. No option can change it.
- `terms.expirySeconds` is the deadline. The tool compares it with the
  finalized chain clock in `finalized.chainTimeSeconds`, not your computer's clock.
- `exits` lists each action with `eligible` and a `reason`.

| Reason | Meaning |
|---|---|
| `open` | You can plan this action now. |
| `not-funded` | Nothing to release or refund: the escrow is absent or already decided. |
| `deadline-margin` | Too close to the deadline (300 seconds), or past it. A release could land too late. |
| `before-deadline` | The refund opens at the deadline. |
| `not-terminal` | No release or refund is finalized yet, so there is nothing to pay out. |
| `paid-out` | The escrow records a completed payout. |
| `rent-shortfall` | The escrow account is below Solana's minimum balance. See the top-up option below. |
| `rent-unknown` | The network's minimum-balance rule is not one this tool understands. |
| `recipient-rent-shortfall` | The recipient's wallet would stay below the minimum balance. Send it at least `shortfallLamports` first. |
| `recipient-executable` | The recipient address is a program and cannot receive this payout. |
| `recipient-unreadable` | The endpoint could not return the recipient's account. Try another endpoint. |
| `vault-frozen` | The token's freeze authority froze the escrow's token account. Only it can undo that. |
| `destination-…` | The recipient's standard token account is frozen, delegated, or has another owner, mint or program. |

Warnings: `newer-unfinalized-state` means a newer transaction is confirmed but
not final, so wait. `latest-state-unavailable` means that check was not
possible. `earlier-transaction-unresolved` is explained under references.

## Plan

```sh
node solana-cli.mjs plan release --document ./recovery.json --rpc "$rpc" --expect-program "$program" --role seller
node solana-cli.mjs plan refund --document ./recovery.json --rpc "$rpc" --expect-program "$program" --role seller
node solana-cli.mjs plan payout --document ./recovery.json --rpc "$rpc" --expect-program "$program" --role buyer
```

`--role` says whose wallet signs and pays the network fee. Release and refund
take `seller`. Either party can plan the payout; the recipient stays the same.

- `effect` states what the message does. A release or refund pays nobody. Plan
  the payout after that decision is finalized.
- `decoded` is read back from the message bytes: fee payer, signers, accounts
  and instructions. Compare it with what your wallet shows before signing.
- `unsigned.messageBase64` is the legacy message. `unsigned.transactionBase64`
  is the same message with an empty signature slot, for wallets that expect a
  transaction.
- `expires.lastValidBlockHeight` is the last block that accepts it, usually
  about a minute away. After that, an unsent message is useless; plan again.

Once you send a signed message, keep its signature. An unknown result is not
proof that it failed. Check the signature and run `inspect` before you plan
anything again. The tool never retries.

A token payout first creates the recipient's standard token account if it is
missing; the signer pays that rent. For a native payout with `rent-shortfall`,
add `--max-rent-top-up-lamports <n>` with at least `escrowRentShortfallLamports`.
The signer adds that amount to the escrow.

## Cross-check a journal reference

The app's private `p2p-offramp/offline-recovery-references/v1` export has no
terms, so it cannot replace the recovery JSON. You can add it to check that both
name the same trade and to see an earlier transaction:

```sh
node solana-cli.mjs inspect --document ./recovery.json --rpc "$rpc" --reference ./references.json --item 0
```

`earlier-transaction-unresolved` means that the stored record does not settle
whether an earlier transaction landed. Check its signature first. The stored
label never changes the reported escrow state.

## When a command refuses

A refusal prints `{"ok":false,"error":{"code":"…"}}`, sometimes with `reason`,
and exits with status 1. It never includes a message to sign.

| Code | What to check |
|---|---|
| `INVALID_INPUT` | The command, options or files. Run `--help`. With reason `rpc-url`, the endpoint URL is not allowed. With reason `expect-program-required`, `plan` needs `--expect-program`. |
| `LIMIT_EXCEEDED` | The file is too large (16 KiB for the recovery JSON). With reason `escrow-rent-top-up-needed`, the top-up limit is too low. |
| `UNSUPPORTED_VERSION` | The file is another format. |
| `UNSUPPORTED_PROVIDER` | Token-2022, wrapped SOL or mainnet (reason `mainnet`). |
| `ASSET_MISMATCH` | The file's program is not your `--expect-program`. Do not use the file. |
| `WRONG_CHAIN` | The endpoint serves another network, or the reference names another one. |
| `INTEGRITY_FAILURE` | The file contradicts itself, or the endpoint's answers contradict the file or each other: other program code, an upgradeable program, wrong escrow owner or data, or a state that went backwards. Do not sign. Try another endpoint. |
| `CONFLICT` | `reason` says why the action is closed. Without a reason, another trade uses this escrow address. |
| `UNAUTHORIZED` | Only the seller role can plan a release or refund here. |
| `UNAVAILABLE` | The endpoint failed, redirected, sent too much data, or could not read an account. This is uncertain, not a failed trade. |
| `TIMEOUT` | One operation took over 10 seconds or the whole run over 30. Also uncertain. |
| `CANCELLED` | The caller stopped the run. |

## Limits

- One endpoint is not consensus. A dishonest endpoint that lies consistently
  can hide or invent a state. Compare two independent endpoints.
- The program code hash is checked on chain. `artifactSha256` in the file is
  only a label and is not checked.
- The program lets anyone refund after the deadline. This tool plans it only
  for the seller, as the app does.
- A recipient account too large for a 4 MiB reply cannot be checked, so its
  payout is refused.
- Only the original SPL Token program is supported. Token support follows the
  program and decoders; the app currently exports native SOL trades only.
- The tool does not check a sent signature, prove a fiat payment or resolve a
  dispute.
