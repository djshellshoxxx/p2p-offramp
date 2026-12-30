# Parallel engineering on 29 December 2026

Successor round to [the 24 December ledger](PARALLEL_ENGINEERING_20261224.md). It is stacked on [#336](https://github.com/djshellshoxxx/p2p-offramp/pull/336), whose head at intake was `c4f600ec` and which already contains #333, #334, #335 and #326. The concurrent #336 updates up to `66fe6234` are merged; its export-first removal of mismatched Solana records is kept, and its 32-record display cap is not, so that no saved trade is hidden. This is a development candidate: `ReleaseEnabled=0`, no contract changed, nothing deployed or published. Most of the change is D8 Tier C and needs written owner approval before any merge to main.

Lanes 05 and 14 and the wave 2 stages of the 24 December ledger were never pushed. Their items were implemented again here from the trunk source.

## What each track changed

Every track had its own branch and exclusive files, and a reviewer that did not write it. Fixes made by a reviewer are marked **R**; no second person has reviewed those.

| Track | Lanes | Items | Change |
| --- | --- | --- | --- |
| EVM client | 03, 04, 05, 12, 14, 18, 20 | C07-L14-1, L05-1, L03-1, L03-2, L03-3, FU-05-1 (in part) | Chat runs beside commands and cannot block or fail release, refund, withdrawal, connect or refresh. One unreadable record closes only its own trade. An expired review reaches neither the send marker nor a second prompt. Both signed statements are shown. Contract and delegated signer accounts are refused before signing. **R** A held nonce is reported as `NONCE_HELD` and no longer locks the profile. **R** A wallet event while a peer message is saved no longer locks the profile. |
| EVM lifecycle | 01, 02, 05 | FU-01-1, FU-01-2, FU-01-3, L05-2 (in part) | `submit` accepts a synchronous send guard. Terminal labels change only on canonical evidence. A known-hash approve or withdraw is not `replaced` while its body is served as mined. **R** Two states that closed the exits of a funded escrow for good now recover. |
| Solana client | 07, 08, 09, 11 | FU-09-1, W17-2 | Every read-only record from another configuration stays visible and exportable, within a bound that refuses new records. The v1 journal refuses to sign or mark a restored record. Expiry and evidence guards have tests. |
| Solana recovery tool | 10, 18, 24 | C09-18-4, C12-5 | `scripts/recovery/solana-cli.mjs` inspects an escrow and prints unsigned release, refund and payout messages; see [CANONICAL-SOLANA](../recovery/CANONICAL-SOLANA.md). **R** `plan` requires a user-supplied program ID. Offline developer examples run as a test. |
| Recovery evidence | 06, 11, 12, 17 | L11-4, L11-5, FU-11-1 | Decision, credit and delivery are separate settlement facts. Recovery references v2 list possibly sent submissions. **R** One odd Solana record can no longer hide a page of references. |
| Backup inspection | 16, 17, 19 | W17-3, W16-1 | A backup file can be opened read-only to see what is recoverable. A process-kill gate covers create, commit and restore. |
| Relay and EVM recovery | 06, 13, 14 | FU-06-1, FU-13-1, C06-L13-W2, C06-L13-W3 (package part) | A receipt is judged against the finalized head it was classified with. The relay pool has `reconnect()` and `awaitPublishSlot()`. A withdrawn or superseded advert cannot be sent again. The client does not use these three yet. |
| Build and CI | 21, 22, 23, 24 | FU-22-1, FU-23-1, FU-24-1, FU-04-2, C10-L21-W4 | The release scan refuses more forms of an enabled release. The Solana job is split around one shared program build. The layer check covers every package source. |

The two-party, two-tab and narrow-viewport browser gates from #335 failed on the trunk because #334 added a confirm field that they did not fill. No hosted job ran them. They are repaired and now run in the `local-trade` job.

## Historical branches

Of 334 remote branches at intake, 219 were ancestors of `c4f600ec`, 7 more had identical content and 108 differed. The test files of #296, #320, #300 and #301 were run against the trunk. They fail only where the trunk is stricter or its interface changed, so nothing was imported from them. The other residual branches were classified by content comparison only. No branch or pull request was closed or deleted.

## Owner decisions outstanding

The decisions of the 24 December ledger stay open. This round adds or sharpens:

- Whether a locally cancelled, never-marked release or refund may drop its nonce hold after an unlock. Today the exit reopens 12 blocks after preparation and two refreshes. A profile rolled back to an older copy cannot prove that nothing was sent, which is why accepted D9 limits the skip to approvals.
- FU-04-1: a send that the wallet refused keeps its nonce reserved.
- F1 control: a fund, release or refund with a consumed nonce, a missing receipt, no visible effect and a body served as mined still reads `replaced`; an existing test pins it.
- Whether to add a durable "wallet prompted" marker before a Solana signature request.
- Whether QR fingerprints accept recovery references v2. They are refused today.
- Whether one trade's failed escrow observation is isolated; the rule for receipts deeper than 256 blocks; ERC-1271 local signers.

## Known limits

- The Solana recovery tool ran against a fake RPC only.
- Recovery tools built before this round refuse v2 reference files; `--trade-id` still works there.
- The backup inspection and status copy is English only and outside the locale catalog.
- `reconnect()`, `awaitPublishSlot()` and the advert re-send rules need client wiring.
- More than one unfollowed dropped attempt in one trade can still lock the profile at prepare. This was found by reading and not reproduced.
