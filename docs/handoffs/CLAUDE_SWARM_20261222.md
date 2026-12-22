# Swarm handoff, 2026-12-22 (session kind-johnson-oh1rnn)

Main `f860818b` includes #325 (merged 2026-12-22 00:58 UTC). Open PR count 16.

## Done
- Inventory of the 51 PRs at 2026-12-21: all donors absorbed in #325. Disposition table: `docs/engineering/CORE_INTEGRATION_20261220.md`.
- Stale-branch audit by `git cherry` (patch-id only): recover candidates `claude/compassionate-turing-efv38b` (22) and `claude/loving-einstein-xgzvdy-s12-evidence` (12), both optional-package work held under D7. `feat/custodial-ledger-foundation` conflicts with non-custodial design, owner decision. Others superseded or docs-only.
- Focused checks at #326+#325 merge: typecheck, boundaries, 827 EVM/domain/wallet/exchange/localnet tests (1 skip), 876 Solana tests, `build`, `build:pages-demo` + artifact verify all pass.
- Pages auto-publish hold: now in #326 (`49596238`). #327 closed as duplicate.

## Blockers (external, no retry)
1. GitHub Actions billing: every job on main `f860818b` fails with "recent account payments have failed or your spending limit needs to be increased". Hosted CI cannot qualify any merge until the owner fixes billing.
2. #326 head `7f89d227` job `program`: runner out of disk (15 MB left) in the real-time refund step, validator died, ECONNREFUSED 127.0.0.1:19699. Not a code failure. Candidate fix: free runner disk before the Agave build in `solana-escrow.yml`. Needs owner OK and working billing to prove.

## Owner questions
- D8 Tier C written approval for #326 (and #281/#290 if still wanted).
- Fix Actions billing.
- Strict-main docs-binding follow-up after #325: run `python scripts/docs/generate.py f860818b...`, review the two wiki-source files.

## Next
- Re-check #326 CI once billing works. Then disk-space step in `solana-escrow.yml` if the failure repeats.
- Nothing else unblocked: SPL browser funding, fresh Solana peer negotiation, public networks are out of scope.
