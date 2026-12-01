# Autonomous feature qualification — December 1, 2026

## Scope and authorization

The owner's current task authorizes autonomous recovery, implementation, testing,
independent review, checkpoint pushes and merge of qualified features. It does
not authorize release activation, public deployment, real funds, custody changes,
owner-key generation or trust-policy changes. Preserve `ReleaseEnabled=0`.

## Repository intake

- The local Git repository was empty; no unique local work was present.
- Fetched remote branches and selected main
  `a8dec242a647f33bd4d64be03d38fb1e147d0dcc`.
- Read `agents.md`, `SECURITY.md`, accepted decisions, historical feature matrices,
  handoffs, open issues and open PR inventory. Historical status is not current
  verification evidence.
- GitHub connector authentication and Git fetch work. CLI GraphQL authentication
  failed; do not treat that CLI failure as a repository permission finding.
- Node 26.13.1, npm 12.0.2, Python, Git and Rust are available. Foundry and Solana
  validator/SBF tools are absent from PATH. Chromium and Playwright browser
  binaries are present. Context7 MCP is already available.
- Pinned dependency installation with lifecycle scripts disabled passed: 58
  packages installed and npm reported no advisories. The sandboxed attempt had
  failed on npm cache permissions; the approved retry completed without changing
  the lockfile.
- Machine-wide `core.autocrlf=true` converted exact-byte fixtures on checkout.
  Set this checkout's local setting to false and restored only clean text files
  whose LF bytes exactly matched their indexed Git object. Unique edits, binary
  files and the intentionally CRLF fixture were preserved. No fixture or digest
  was regenerated to hide a failure.
- Provisioned an isolated temporary Python oracle using cryptography 50.0.0,
  cffi 2.1.1 and pycparser 3.0. Windows wheels are local tooling; repository
  requirements retain their Linux hashes. Python tests run with UTF-8 enabled.

## Active feature: native SOL seller funding and finalized recovery

Status: **qualification in progress; not complete or merged**.

- Reuse PR #290, branch `integration/local-solana-seller-funding-20261128`.
- Preserved source: `3d926f92b5cc2d1606059e6a1716f67f97985d3b`.
- Merged current main without conflicts as
  `3f75691b4079056f2148105a234c71b1e0948607`; this retains the newer RPC
  accessor-regression protection and its evidence document.
- The original PR head has 15 successful hosted checks, including native Solana,
  EVM, browser, Nostr and CodeQL. Those checks do not qualify later commits.
- Existing test-only EVM admission PRs #247/#248 are preserved and deprioritized;
  #248 contains #247's implementation ancestry.
- PR #281 native journal migration is separate, unmerged work. Its application
  controls are absent; do not silently include it in seller funding.

| Ownership | Assigned scope | Current result |
| --- | --- | --- |
| Root | Integration, local qualification, scan, publication and ledger | Main reconciliation complete; verification pending |
| Independent admission reviewer | Funding, expiry, wallet ownership, finalized recovery | No confirmed send-safety defect; refusal repair and independent browser-extension review complete |
| Independent QA reviewer | Browser/native assertions, privacy origins, feature acceptance | Promoted-escrow acceptance extension and independent refusal-repair review complete |
| Independent security reviewer | All 34 frozen changed text files and supporting safety controls | Static review complete; no reportable security finding |

The 30-second review deadline controls confirmation admission. A wallet prompt
already explicitly started remains governed by session ownership and refreshed
chain eligibility/blockhash checks. No stricter wall-clock signing policy was
inferred or implemented.

### Remaining qualification

1. Run focused and full Node tests, types, boundaries, specs, docs, build policy,
   build artifacts, light stress/fuzz and supported browser checks.
2. Push meaningful checkpoints to the existing PR, require fresh
   current-head/current-target hosted checks, then perform a guarded merge and
   read back main ancestry/tree.

Coverage limit to retain: the original native browser test exercises uncertain
send, restore and replacement on a separate release transaction. It does not
establish actual uncertain-funding/restore/replacement browser acceptance.
No physical-device, public-network, production or external-audit acceptance is
claimed.

### Tested repair and acceptance checkpoint

- Standard numeric 4001 and literal `USER_REJECTED` wallet refusals now cross the
  document/Worker boundary as one fixed code. Only an own data descriptor is
  inspected; provider messages, data, arbitrary codes and accessors are not
  forwarded. The Worker reconstructs a fixed error and existing pre-send
  cancellation/retry semantics remain unchanged.
- Both refusal cases failed before the repair. All 19 focused UI cases passed
  afterward, including getter suppression and exact outgoing envelopes.
- The native browser test now requires finalized release and separate payout
  of the escrow created by its own funding flow, after fresh-key restore. It
  checks exact principal to the original buyer, retained rent, original
  provenance and separate physical prompts/intents. Existing seeded and
  withheld-release scenarios remain. Syntax, whitespace and isolated settlement
  helper checks passed; actual validator execution is pending.
- Both changes received independent source review with no actionable finding.
- Codex Security scan `16157978-4c9a-45c6-9b71-8aa4d2927964` completed for frozen
  `3f75691b4079056f2148105a234c71b1e0948607`, with no reportable vulnerability.
  Its report explicitly excludes runtime acceptance and the later two deltas;
  their separate independent reviews do not replace fresh runtime checks.
- Initial focused selection: 712 passed and two failed due to CRLF fixture and
  line-length effects. Initial Python selection: 25 passed, five failures and
  two errors from CRLF/legacy encoding/missing crypto tooling. These remain
  failed setup runs; fresh qualification after repair is in progress.
- Full Node, types, specification, boundary, documentation, build-policy and
  fuzz qualification are in progress. This checkpoint is not final feature or
  release qualification.
