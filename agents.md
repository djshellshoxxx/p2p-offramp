# P2P Off-ramp — Agent & Engineering Guide

Authoritative startup guide for autonomous agents and developers working in `p2p-offramp`.
Keep context lean: read this file first, run `node scripts/dev/repo-nav.mjs`, and open [`docs/ENGINEERING_MAP.md`](docs/ENGINEERING_MAP.md) only when you need the full package/feature/spec/test tables. **Do not bulk-read `docs/archive/`, `docs/evidence/`, `docs/execution/`, or legacy trackers for orientation.**

## 1. Fast Context Workflow (`scripts/dev/repo-nav.mjs`)

Use the zero-dependency CLI (<100 ms per command; supports `--json` for machine-readable output) before grepping the whole repo:

```sh
node scripts/dev/repo-nav.mjs summary                                  # <500-token live repo overview
node scripts/dev/repo-nav.mjs feature escrow                           # specs, packages, contracts, tests, active docs
node scripts/dev/repo-nav.mjs tests packages/domain/src/tx-lifecycle.ts # exact unit/integration tests + npm scripts
node scripts/dev/repo-nav.mjs deps exchange                            # direct, reverse, transitive, and app consumers
node scripts/dev/repo-nav.mjs changed HEAD                             # diff -> affected pkgs, D8 tier, minimal checks
```

Authoritative reference docs (only open when relevant to the task):
- [`docs/ENGINEERING_MAP.md`](docs/ENGINEERING_MAP.md) — 29-package inventory, feature-to-file index, 173-spec map, module-to-test matrix.
- [`docs/adr/ACCEPTED-DECISIONS-2026-11-04.md`](docs/adr/ACCEPTED-DECISIONS-2026-11-04.md) & [`docs/adr/ADR-CLIENT-SIDE-2026-10-24.md`](docs/adr/ADR-CLIENT-SIDE-2026-10-24.md) — Normative D1–D9 decisions and client-side boundary.
- [`docs/engineering/CORE_INTEGRATION_20261220.md`](docs/engineering/CORE_INTEGRATION_20261220.md) — Pinned integration scope and completion order.
- [`docs/OPERATOR.md`](docs/OPERATOR.md) & [`docs/recovery/CANONICAL-EVM.md`](docs/recovery/CANONICAL-EVM.md) — Build profiles, Sepolia trust inputs, offline recovery CLI.
- [`docs/archive/INDEX.md`](docs/archive/INDEX.md) — Index of archived historical handoffs and superseded inventories.

## 2. Quickstart Architecture

- **Static client (`apps/web/`):** React 19 / TypeScript 7 / Vite 8 + same-origin native module Worker (`apps/web/src/workers/vault.worker.ts`) owning the encrypted IndexedDB vault. Zero app-owned servers, custodians, or service workers.
- **Scriptless portal (`apps/portal/`):** Static HTML/CSS landing page (`scripts/portal/build.mjs`).
- **Contracts (`contracts/`):** Immutable EVM Solidity escrow (`contracts/evm/src/BasicEscrow.sol`, Foundry) and Solana Anchor escrow (`contracts/solana/programs/basic-escrow/`, Rust/Agave).
- **Packages (`packages/`):** 29 total = **20 core/chain/support** (`schemas`, `domain`, `storage`, `security`, `nostr-crypto`, `identity`, `messaging`, `relay`, `exchange`, `transport`, `qr`, `diagnostics`, `personalization`, `extensions`, `wallet`, `chain-evm`, `chain-solana`, `escrow-evm`, `claims`, `governance`) + **9 D7 optional reference packages** (`arbitration`, `courier`, `liquidity`, `meetup`, `privacy-controls`, `privacy-policy`, `proof-inputs`, `proof-jobs`, `stealth`).
- **Build profiles:** `default` (`npm run build`, offline vault only), `demo` (`npm run build:demo`, synthetic chain-31337 read-only review), `testnet` (`npm run build:testnet`, owner-signed Sepolia G15 bundle; refuses `KEY_UNPINNED` until D2), plus two library-only fixture profiles: EVM `localnet` (`buildWeb({ delivery: 'localnet', outDir, localnet: ... })`; `npm run build:localnet` exits 1 with `LOCALNET_CONFIG_REQUIRED`) and `solana-localnet` (`buildWeb({ delivery: 'solana-localnet', ... })`).
- **Specifications:** 173 numbered markdown specs across `00_PLANNING_AND_THREAT_MODELING/`..`05_ADVANCED_PRIVACY_INFRASTRUCTURE/`.

## 3. Hard Constraints (Non-Negotiable)

1. **`ReleaseEnabled=0` and `connectOrigins: []`:** Never enable live trading, release signing, real-funds flows, or outbound network origins in `default`, `demo`, or `testnet` builds.
2. **Client-side boundary:** No app-owned server, centralized database, or custodial ledger. Never weaken CSP or add external runtime dependencies to core pure packages.
3. **Import boundaries (`npm run check:boundaries`):**
   - `packages/domain` and `packages/schemas` are pure: zero npm imports, Node builtins, or browser/wallet globals (`window`, `document`, `indexedDB`, `fetch`, `ethereum`, `solana`).
   - All 9 D7 optional packages (`scripts/lib/optional-packages.mjs`) are statically barred from core app graphs.
   - `packages/personalization` facades are callable only from `apps/web/src/runtime/worker-endpoint.ts`.
   - `packages/{wallet,domain,chain-evm}/localnet.ts` are imported only inside `apps/web/src/localnet/`, `packages/chain-solana/localnet.ts` only inside `apps/web/src/solana-localnet/`, and other app code may only dynamically import `apps/web/src/{localnet,solana-localnet}/`.
4. **Monitored `en.ts` copy binding:** Six strings in `apps/web/src/ui/locale/en.ts` are hash-bound in `docs/wiki-source/claims-register.json` (`packages/claims/index.ts`). Editing `en.ts` causes `check:docs:bindings` drift; bindings may only be regenerated from reviewed `origin/main` via `python scripts/docs/generate.py <reviewed-main-sha>`.
5. **D8 Tier C approval gate:** Never merge or self-approve Tier C paths (`contracts/**`, `packages/{escrow-evm,wallet,chain-evm,chain-solana,nostr-crypto,identity,security}/**`, vault crypto/recovery storage, terms/registry/tx-lifecycle, `packages/exchange/src/{messages,peer-acceptance}.ts`, `docs/governance/**`, `security/**`, `registry/**`, `scripts/{recovery,sepolia}/**`, `docs/wiki-source/*-{register,manifest}.json`) without explicit written owner approval.
6. **Custody & vault invariants:** `MAX_VAULT_PROFILES = 16` (enforced inside IndexedDB add tx); max 8 unsaved / 8 saved reviews per profile; D9 `sendMarkedAt` written in `markSending` CAS before send and never cleared or auto-resent; chat/screenshots never prove fiat receipt.

## 4. D1–D9 Decisions Snapshot

| ID | Status | Summary |
| --- | --- | --- |
| **D1** | Accepted | v2 peer acceptance carrier (`TradeTerms` EIP-712 sig + wallet-signed `PeerAcceptance` by `(termsHash, role)`); tombstones cancel/reject; refuses EIP-7702 & ERC-6492. |
| **D2** | **Proposed (Owner)** | Owner generates/pins `SEPOLIA_RELEASE_KEY_ID` and signs first testnet bundle; remains `KEY_UNPINNED` until owner acts. |
| **D3** | Accepted Opt A | Single signed G15 manifest (`p2p-offramp/testnet-trust/v2`) over registry + `BasicEscrow.json` ABI; signed deployment IDs never rebound. |
| **D4** | Accepted Opt C | Core trades commit only count-zero `capabilitiesHash`; refuse any other value before signing/funding. |
| **D5** | Accepted Opt A | Immutable Anchor escrow; native SOL + original SPL only (Token-2022/wSOL refused); state-only release/refund + separate payout; "funded" at `finalized` only. |
| **D6** | Accepted Opt B | `P2POFFRAMP:1:` + RFC 8785 canonical JSON + RFC 9285 base45; no secrets; unverified invites shown as unauthenticated. |
| **D7** | Accepted | 9 optional reference packages isolated outside core builds unless explicitly gated. |
| **D8** | Accepted Tiered | Tier A (CI/tests/docs) & Tier B (non-custody): green CI + independent review (0 open High/Med). Tier B additionally requires one automated review pass (CodeRabbit or Qodo), with findings answered in the PR. Tier C (custody/crypto/contracts/trust): written owner approval. |
| **D9** | Accepted Opt A | `sendMarkedAt` monotonic in `markSending` CAS; legacy records treated as possibly sent; never auto-resend. |

## 5. Verification Commands & Environment

Prerequisites: Node `>=24` (`package.json` `engines`), Python 3.12, `npm ci --ignore-scripts` (never run lifecycle install scripts).

| Check | Command | Notes |
| --- | --- | --- |
| Targeted unit test | `node --import ./scripts/test-support/register-tsx.mjs --test <file>` | Fast single-file feedback (for pure `.mjs` dev scripts: `node --test <file>`) |
| Full unit suite | `npm test` | All `packages/*/test/*.test.mjs` and `apps/web/test/*.test.mjs` |
| TypeScript (4 configs) | `npm run typecheck` | Core + `apps/web` runtime, worker, and UI strict tsconfigs |
| Boundaries & policy | `npm run check:boundaries && npm run test:build-policy` | AST import boundaries + build/locale/artifact policy tests |
| Specs & docs | `npm run check:specs && npm run check:docs && npm run check:docs:bindings` | `check:docs*` requires full non-shallow git history |
| Governance | `npm run check:governance` | Checks `docs/governance/*.json` + `evidence-manifest.json`; needs full git history + `refs/remotes/origin/main` |
| Tooling & nav | `npm run test:tooling && node --test scripts/dev/repo-nav.test.mjs` | Note: `scripts/docs/validate.test.mjs` requires full git history |
| Builds & browser | `npm run build && npm run build:demo && npm run test:browser && npm run test:web:browser` | Uses Chromium (`/usr/bin/chromium` or `P2P_CHROMIUM`); run one heavy browser gate at a time |
| Python spec oracle | `.venv-oracle/bin/python -m unittest discover -s scripts/tests -v` | Requires hash-pinned `cryptography` wheels from `scripts/tests/requirements-crypto.txt` |

## 6. Autonomous Development & GitHub Synchronization

- Continue implementing incomplete features from the specifications and TODO lists.
- Run relevant tests and validate each completed change (`node scripts/dev/repo-nav.mjs changed HEAD` identifies minimal required gates).
- Commit completed, independently testable work frequently with descriptive commit messages.
- Push to the current dedicated development branch after each successful commit (unless coordinated otherwise in a worktree/team run); target a GitHub synchronization checkpoint every 15 minutes while actively working.
- Do not wait until the entire milestone is finished before pushing.
- Create or update a pull request for the development branch, and review existing branches and pull requests before duplicating work.
- Never force-push, discard unrelated changes, or overwrite another worker's work.
- Never push directly to `main`, and do not merge pull requests unless explicitly authorized (and under D8 Tier C, with written owner approval).
- If a test fails, investigate and repair it before marking the feature complete.
- Update README, specifications, TODO lists, and developer documentation as work progresses.
- If a push fails, report the failure and retain local commits.
- Continue to the next independent task after a successful checkpoint.

## Branching

- Branch new work from current `main` only. Do not branch from another unmerged feature branch.
- One pull request per lane or item. Do not open a second branch for work an open pull request already covers.
- Do not stack pull requests more than 2 deep without owner approval. Retarget or merge the lower pull request first.
- A branch that is 0 commits ahead of `main`, or whose pull request the owner closed as superseded, is finished. Archive it as an `archive/<branch>` tag at its tip, verify the tag, then delete the branch.
- Never delete a branch that is the base of an open pull request (GitHub closes that pull request), or whose tip moved since it was checked.
- Record consolidation progress in `docs/consolidation/2026-11-18-branch-consolidation-gameplan.md` §3a. Do not start a new dated ledger file.
