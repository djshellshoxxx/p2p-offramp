# P2P Off-ramp Engineering Map

Authoritative package, feature, spec, test, decision, and invariant map (`p2p-offramp`).
Pair with [`agents.md`](../agents.md) and `node scripts/dev/repo-nav.mjs`.

## 1. Layout & Build Profiles

- `apps/web/` — Static React 19 / TS 7 / Vite 8 client + native module Worker (`workers/vault.worker.ts`). No servers, custody, or service workers.
- `apps/portal/` — Scriptless HTML/CSS portal (`scripts/portal/build.mjs`).
- `contracts/` — Immutable EVM (`contracts/evm/src/BasicEscrow.sol`, Foundry) & Solana Anchor (`contracts/solana/programs/basic-escrow/`, Rust/Agave).
- `packages/` — 29 packages: 20 core/chain/support + 9 D7 optional packages barred from core builds.
- `00_*`..`05_*` — 173 specs checked by `scripts/spec_audit.py`.

| Profile | Command | Output | Scope & Flags |
| --- | --- | --- | --- |
| `default` | `npm run build` | `apps/web/dist` | Offline vault/backups/recovery refs (`ReleaseEnabled=0`, `connectOrigins: []`). |
| `demo` | `npm run build:demo` | `apps/web/dist-demo` | Synthetic chain-31337 registry (`__P2P_SYNTHETIC_DEMO__`), read-only review. |
| `testnet` | `npm run build:testnet` | `apps/web/dist-testnet` | Owner-signed Sepolia G15 bundle (`__P2P_TESTNET_TRUST__`, 11155111); refuses `KEY_UNPINNED` until D2. |
| `localnet` | `buildWeb({ delivery: 'localnet', outDir, localnet: ... })` | Fixture dir | Library-only Anvil + Nostr relay (`apps/web/src/localnet/`); `npm run build:localnet` exits 1 (`LOCALNET_CONFIG_REQUIRED`). |
| `solana-localnet` | `buildWeb({ delivery: 'solana-localnet', outDir, solanaLocalnet: ... })` | Fixture dir | Library-only native SOL localnet (`apps/web/src/solana-localnet/`); no CLI flag. |

## 2. Package Inventory (29 Packages)

### Core & Support (14)

| Package | Facade(s) | Direct Deps | Responsibility |
| --- | --- | --- | --- |
| `schemas` | `index.ts` | — | Strict JSON/runtime/vault/intent/backup/recovery/transport schemas (pure: no npm/Node/DOM). |
| `domain` | `index.ts`, `localnet.ts` | `schemas` | Terms, registry, authority, D9 `intent-journal`, `tx-lifecycle`, `terms-review`, `payment-preflight` (pure). |
| `storage` | `index.ts` | `schemas` | Encrypted IndexedDB vault (`vault-{crypto,service}`, `idb-vault-store`), backups, `recovery-slot`, retention. |
| `security` | `index.ts`, `release-context.ts`, `update-view.ts` | `domain`, `schemas`, `transport` | G15 release-manifest verifier, updates/locator, CSP `content-policy`, `acceptance-gates`, `crypto-inventory`. |
| `nostr-crypto` | `index.ts` | `domain`, `identity`, `schemas` | G20 NIP-01 events, NIP-44 v2, NIP-59 gift wrap, trade-bound NIP-17 chat crypto. |
| `identity` | `index.ts` | `messaging`, `nostr-crypto`, `schemas` | Vault-backed local Nostr messaging identity lifecycle. |
| `messaging` | `index.ts` | `domain`, `nostr-crypto`, `schemas` | Local text chat & encrypted durable trade chat (`durable-chat`). |
| `relay` | `index.ts` | `schemas`, `transport` | G19/G21 bounded Nostr relay pool (`pool.ts`), advert publishing (`ad.ts`), replay/freshness guards. |
| `exchange` | `index.ts` | `domain`, `nostr-crypto`, `relay` | NIP-17 encrypted G16 terms negotiation & checkpoints (communication only; chain is authority). |
| `transport` | `index.ts` | `schemas` | G05 transport selection policy & route verification contracts. |
| `qr` | `index.ts` | — | D6 QR codec (`P2POFFRAMP:1:`, RFC 8785 JSON, RFC 9285 base45, domain-separated invite digest). |
| `diagnostics` | `index.ts` | `security` | G26 fixed-enum local redacted diagnostics ring. |
| `personalization` | `index.ts`, `favorites.ts`, `templates.ts` | `schemas` | Vault-worker-only favorites & templates (sole app consumer: `worker-endpoint.ts`). |
| `extensions` | `index.ts` | `domain`, `schemas` | Offline G14 reviewed build-time extension registry. |

### Chain, Custody, Recovery & Governance (6)

| Package | Facade(s) | Direct Deps | Responsibility |
| --- | --- | --- | --- |
| `wallet` | `localnet.ts`, `contract-acceptance.ts` | `domain`, `exchange`, `schemas` | EVM wallet discovery, EIP-712 `evm-terms`, D1 `evm-peer-*`, ERC-1271, `evm-{escrow,execution,submit,payment-preflight}`. |
| `chain-evm` | `localnet.ts` | `domain`, `schemas` | Read-only EIP-1898 block-hash-anchored EVM chain/receipt reader (`src/reader.ts`). |
| `chain-solana` | `localnet.ts` | `domain`, `schemas` | D5 Solana adapter, native SOL/SPL planning, `v1->v2` retention, recovery export, finalized state sync. |
| `escrow-evm` | *(standalone)* | — | Legacy Hardhat/Node EVM evidence (keep nested `node_modules` out of core workspace). |
| `claims` | `index.ts` | `schemas` | DATA02 `CLAIM_CATALOG` & `CLAIM_COPY_BINDINGS` linking `en.ts` strings to evidence. |
| `governance` | `index.ts` | `domain`, `schemas` | Inert decision-packet & assurance manifest checker (`assurance.ts`; no release authority). |

### D7 Optional Reference Packages (9 — Statically Barred from Core)

Enforced by `scripts/lib/optional-packages.mjs` + `check-import-boundaries.mjs`:
`arbitration` (Sec 04), `courier` (Sec 03), `liquidity`, `meetup` (Sec 02), `privacy-controls` (T59), `privacy-policy`, `proof-inputs` (T72), `proof-jobs` (T58), `stealth`.

## 3. Feature-to-File Index

| Feature | Packages / Contracts | App / CLI (`apps/web/src/` unless noted) | Ref |
| --- | --- | --- | --- |
| Vault & backups | `packages/storage/src/*` | `workers/vault.worker.ts`, `runtime/worker-endpoint.ts`, `ui/{BackupVerificationForm,LocalBackupVerification}.tsx` | `ADR-CLIENT-SIDE-2026-10-24.md` |
| Terms & drafts | `packages/domain/src/{terms-review,trade-terms,trade-draft,registry}.ts`, `personalization` | `trade/`, `ui/trade/{TradeTermsReview,TradeDraftPanel,TradePages}.tsx` | `docs/OPERATOR.md` |
| EVM localnet | `contracts/evm/src/BasicEscrow.sol`, `packages/{wallet,chain-evm}/src/` | `localnet/{LocalnetRoot,LocalnetTradeStatus,SettlementReceipt}.tsx`, `localnet/{client,config}.ts` | `CANONICAL-EVM.md` |
| Solana localnet | `contracts/solana/programs/basic-escrow/src/`, `packages/chain-solana/src/` | `solana-localnet/SolanaLocalnetRoot.tsx`, `solana-localnet/{controller,funding-proposal,discovery}.ts` | `SOLANA_BROWSER_RECOVERY.md` |
| D1 & Nostr | `packages/wallet/src/evm-peer-*.ts`, `packages/{exchange,relay,nostr-crypto,messaging}/src/` | `localnet/`, `context-adapters/observations.ts` | `D1-peer-acceptance.md` |
| D6 QR codec | `packages/qr/src/` | `qr/{decode.worker,decode-client,capture-controller}.ts`, `qr/display.tsx` | `D6-qr-payload-profiles.md` |
| G15 & Sepolia | `packages/security/src/{release-manifest,release-update,release-locator}.ts`, `scripts/sepolia/` | `testnet/`, `apps/web/scripts/testnet-trust.mjs` | `OWNER-TESTNET-RELEASE-RUNBOOK.md` |
| EVM recovery | `scripts/recovery/{evm-cli,evm-recovery}.mjs`, `schemas/src/recovery-reference.ts` | `ui/RecoveryReferencesPanel.tsx` | `CANONICAL-EVM.md` |
| Locale/claims | `packages/claims/index.ts`, `scripts/docs/{validate,preflight,copy-source}.mjs` | `ui/locale/{en,catalog,bundled,runtime}.ts` | `claims-register.json` |
| Policy/bounds | `scripts/check-import-boundaries.mjs`, `scripts/verify-web-artifact.mjs` | `apps/web/scripts/{build,artifact-policy,static-build-plugin}.mjs` | `docs/OPERATOR.md` |

## 4. Spec-to-Code Map (173 Specs)

| Pillar | # | Realization | Status |
| --- | ---: | --- | --- |
| `00_PLANNING_AND_THREAT_MODELING` | 46 | `packages/{schemas,domain,storage,security,diagnostics,governance,claims}`, `apps/web`, `scripts/{governance,docs}` | Active core & gates |
| `01_P2P_SHIELDED_OFFRAMP_ENGINE` | 39 | `contracts/{evm,solana}`, `packages/{wallet,chain-evm,chain-solana,exchange,relay,nostr-crypto,messaging,identity,qr,liquidity,proof-inputs}` | EVM+SOL localnet active; zk/liq optional |
| `02_SMART_MEETUP_GEOLOCATION_ENGINE` | 16 | `packages/meetup` | D7 optional only |
| `03_CASH_IN_TRANSIT_BLIND_COURIERS` | 17 | `packages/courier` | D7 optional only |
| `04_WEB3_DISPUTE_ARBITERS` | 19 | `packages/arbitration` | D7 optional only |
| `05_ADVANCED_PRIVACY_INFRASTRUCTURE` | 36 | `packages/{transport,extensions,privacy-policy,privacy-controls,stealth,proof-jobs}` | `transport`/`extensions` core; rest D7 |

## 5. D1–D9 Decisions (`docs/adr/ACCEPTED-DECISIONS-2026-11-04.md`)

| ID | Status | Binding Rule |
| --- | --- | --- |
| **D1** | Accepted | v2 offer/accept carries `TradeTerms` EIP-712 sig + wallet-signed `PeerAcceptance` keyed by `(termsHash, role)`; cancel/reject tombstones; no downgrade; refuses EIP-7702 & ERC-6492. |
| **D2** | **Proposed** | Owner generates/pins `SEPOLIA_RELEASE_KEY_ID` & signs first Sepolia release; stays `KEY_UNPINNED` until then. |
| **D3** | Accepted Opt A | Single G15 manifest (`p2p-offramp/testnet-trust/v2`) over registry + `BasicEscrow.json` ABI; signed IDs never rebound. |
| **D4** | Accepted Opt C | Core trades commit only count-zero `capabilitiesHash`; refuse non-zero before signing/funding. |
| **D5** | Accepted Opt A | Immutable Anchor program; native SOL + original SPL only (Token-2022/wSOL refused); state-only release/refund + separate payout; "funded" at `finalized`; localnet only. |
| **D6** | Accepted Opt B | `P2POFFRAMP:1:` + RFC 8785 JSON + RFC 9285 base45; no secrets; unsigned/unverified invites labeled unauthenticated (signing profile open). |
| **D7** | Accepted | 9 optional packages isolated via `optional-packages.mjs`; barred from core builds without gate. |
| **D8** | Accepted Tiered | **Tier A** (CI/tests/docs) & **Tier B** (non-custody): green CI + independent review (0 open High/Med). Tier B additionally requires one automated review pass (CodeRabbit or Qodo), with findings answered in the PR. **Tier C** (contracts, signing/EIP-712, terms, vault crypto, recovery, registry trust, release verify): written owner approval. |
| **D9** | Accepted Opt A | `sendMarkedAt` written in `markSending` CAS before send, never cleared; legacy records treated as possibly sent; never auto-resend. |

## 6. Module-to-Test Matrix

| Area | Test Paths | Verification Command(s) |
| --- | --- | --- |
| Unit tests | `packages/*/test/*.test.mjs`, `apps/web/test/*.test.mjs` | `npm test` (single: `node --import ./scripts/test-support/register-tsx.mjs --test <file>`) |
| Typecheck | `tsconfig.json`, `apps/web/tsconfig.{runtime,worker,ui}.json` | `npm run typecheck` (+ `typecheck:proof-{inputs,jobs}`) |
| Boundaries | `scripts/check-import-boundaries.mjs`, `apps/web/scripts/*.test.mjs` | `npm run check:boundaries && npm run test:build-policy` |
| Specs (173) | `scripts/spec_audit.py`, `scripts/tests/test_*.py` | `npm run check:specs` (oracle: `npm run test:specs` in `.venv-oracle`) |
| Docs/`en.ts` | `scripts/docs/{validate,preflight}.mjs` | `npm run check:docs && npm run check:docs:bindings` (non-shallow git) |
| Governance | `scripts/governance/{check-all,refresh-evidence-manifest}.mjs` | `npm run check:governance` (non-shallow git + `origin/main`) |
| Tooling/nav | `scripts/{docs,lab,portal,distribution,dev}/` | `npm run test:tooling` & `node --test scripts/dev/repo-nav.test.mjs` |
| EVM/Solana | `contracts/{evm,solana}/`, `scripts/test-{evm,localnet,solana}-*.mjs` | `npm run test:evm`, `test:localnet:browser`, `test:recovery:evm`, `test:solana:browser` |
| Browser UI | `scripts/test-{vault,runtime,web-build,trade-review,qr}-browser.mjs` | `npm run build && npm run build:demo && npm run test:browser && npm run test:web:browser` |

## 7. Non-Negotiable Invariants

1. **`ReleaseEnabled=0`, `connectOrigins: []`** in default/demo/testnet builds.
2. **Client-side only:** static assets + same-origin native module Worker; no server, custodian, or service worker.
3. **Pure core:** `packages/domain` & `packages/schemas` forbid npm imports, Node builtins, and browser/wallet globals.
4. **Facade isolation:** D7 packages excluded from core; `personalization` only in `worker-endpoint.ts`; `packages/{wallet,domain,chain-evm}/localnet.ts` only in `apps/web/src/localnet/`, `packages/chain-solana/localnet.ts` only in `apps/web/src/solana-localnet/`, and other app code may only dynamically import `apps/web/src/{localnet,solana-localnet}/`.
5. **Monitored `en.ts`:** 6 strings hash-bound in `claims-register.json`; edits require `python scripts/docs/generate.py <reviewed-main-sha>` after `origin/main` review.
6. **Caps & custody:** `MAX_VAULT_PROFILES=16`, max 8 unsaved / 8 saved reviews, monotonic D9 `sendMarkedAt`, no auto-resend, chat/screenshots never prove fiat receipt.
