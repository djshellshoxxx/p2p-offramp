# Repository State vs. Specifications & Continuation Prompt (2026-12-19)

**Baseline evaluated:** `main@d39e36a` (PR #323 merged 2026-12-16)
**Integration branch:** `feat/spec-completion-pages-20261219`
**Release gate:** `ReleaseEnabled=0` (unchanged; no real-funds readiness is claimed).

## 1. Current State vs. Specifications Summary

### Structural Specs (`scripts/spec_audit.py --check`)
- **173** spec files across `00_PLANNING_AND_THREAT_MODELING` (46), `01_P2P_SHIELDED_OFFRAMP_ENGINE` (39), `02_SMART_MEETUP_GEOLOCATION_ENGINE` (16), `03_CASH_IN_TRANSIT_BLIND_COURIERS` (17), `04_WEB3_DISPUTE_ARBITERS` (19), and `05_ADVANCED_PRIVACY_INFRASTRUCTURE` (36).
- `0` broken relative links, `0` unindexed specs.
- `171` specs remain `design-review-pending` (semantic review, interoperability, and production release qualification remain separate gates).

### Completed & Integrated in `feat/spec-completion-pages-20261219`
1. **EVM Lifecycle & Wallet Prompt Safety (PR #296 + Defect F1 Option (a) from PR #322 + PR #320):**
   - Rejects contradictory transaction inclusion evidence in `packages/domain/src/tx-lifecycle.ts` and `packages/wallet/src/evm-submit.ts`.
   - Applies owner-selected Defect F1 option (a): an omitted receipt for a recorded hash with a consumed nonce and visible escrow effect remains `pending` instead of retiring optimistically to terminal `replaced`.
   - Hardens `apps/web/src/localnet/wallet-bridge.ts` with reviewed-action/method binding and signing-deadline enforcement.
2. **Solana Core Safety & Symmetry (PR #301 + PR #305 + PR #322 §6/§7 fixes):**
   - Preserves unmarked unsigned `failed`/`expired` symmetry in `packages/chain-solana/src/adapter.ts`.
   - Hardens `toLaneAIntent` to fail closed (`UNSUPPORTED_PROVIDER`) when `record.state === 'signed'`, preventing round-trip conversion into cancellable own-unsigned `prepared`.
   - Separates `sendRpc` port and verifies `typeof sendRpc.sendTransaction === 'function'` via `isSolanaSendRpc` exported from `packages/chain-solana/src/submit.ts`.
   - Enforces signed non-cancellation across `packages/chain-solana` and updates `adapter.test.mjs` fixture accordingly.
3. **First-Time Trader UX Safety Disclosures (`apps/web/src/ui/trade/TradeTermsReview.tsx`):**
   - Collapses raw technical identifiers (network ID, chain ID, environment, deployment ID, escrow contract address, order ID, revision, seller nonce, and integrity hashes) into one accessible `<details className="disclosure">` collapsed by default while keeping all full values exact on expand.
   - Keeps core terms, amounts, deadlines, screened payment instructions, and full counterparty/ERC-20 token addresses visible outside the disclosure.
   - Adds an always-visible fiat payment safety and Confirmation-of-Payee warning callout (`REVIEW_SAFETY_COPY`).
4. **GitHub Pages Offline Functional Demo (PR #295 integrated with PR #321 design tokens):**
   - Adds `pages-demo` build profile (`npm run build:pages-demo`), `PagesDemoRoot.tsx` (wired with `entryModuleUrl`), `trade-simulation.ts`, CDL branding mark and strict policy checks (`cdl-brand-policy.mjs`), `apps/portal` branding updates, and `.github/workflows/pages-demo.yml`.
   - Preserves PR #321's design-token stylesheet in `apps/web/src/ui/app.css`, `ReleaseEnabled=0`, and offline CSP (`connect-src 'none'`).
   - Fixes Node 22 portability in `scripts/verify-web-artifact.mjs` by replacing `stat(..., { throwIfNoEntry: false })` with a portable `ENOENT` catch.

### Remaining Open / External / Owner-Gated Work
1. **Owner-Approval Tier C & Rebased PR Queue:**
   - Rebase and integrate **PR #290** (native SOL seller funding + finalized recovery) and **PR #281** (Solana journal migration + bounded cancellation retention) on top of the landed PR #301/#305 contract; close superseded **PR #300**.
   - Evaluate **PR #246–#250** (EIP-1271 native refusal/negative oracle, abort signal hook isolation, reentrant send admission hardening).
   - Resolve dependency advisories: **PR #315** (`packages/escrow-evm` `ws`), **PR #316** (root `ws@8.23.2` override while pinning `viem@2.57.10`), close **PR #318** (insufficient `8.23.0` intake bump), and upgrade `vite` past `GHSA-p4f5-76q4-ffq7` (`>=8.3.7`).
   - Rebase and land **PR #317** (CI hardening, after reconciling `cryptography` `50.0.0` vs `50.0.2`), **PR #302** (Sepolia forge SHA-256 pin), **PR #308** (desktop-zoom browser qualification), **PR #309** (HTTPS signed-asset update browser qualification), **PR #311** (native EVM reconcile harness), **PR #239/#243** (offline startup & sharing acceptance), and **PR #255** (docs binding preflight).
2. **Stale Tracking Documents:**
   - Refresh `docs/engineering/feature-matrix.json`, `FEATURE_MATRIX.md`, `docs/DEVELOPMENT_STATUS.md`, and `tasks/todo.md` to match post-December-2026 `main`.
3. **M2C Production Release Blockers (NO-GO; requires owner/external action):**
   - Set **D2** owner trust roots and signed network registry pins.
   - Apply **D8 Option 2** branch protection on `main`.
   - Complete public-testnet two-party qualification (Sepolia & Solana devnet), physical/hardware/mobile wallet matrix, moderated human usability testing, axe/screen-reader/Core Web Vitals checks, and an independent professional security audit before changing `ReleaseEnabled=0`.
   - Optional Phase 3–6 modules (`arbitration`, `courier`, `liquidity`, `privacy-policy`, `proof-inputs`, `proof-jobs`, `stealth`, `meetup`) remain default-off per D7.

## 2. Focused Continuation Prompt

Copy and reuse this prompt for the next autonomous engineering session:

> Continue work on `djshellshoxxx/p2p-offramp` starting from `main` after `feat/spec-completion-pages-20261219` (PR #296, F1 option (a), #320, #301, #305, TradeTermsReview safety disclosures, and PR #295 GitHub Pages demo integrated).
>
> Constraints: keep `ReleaseEnabled=0`, offline CSP (`connect-src 'none'` on default/demo/pages-demo), `npm run check:boundaries`, and `npm run test:build-policy` green. Never force-push or push directly to `main`. Never claim live-funds readiness.
>
> Priorities (use parallel workers with disjoint file ownership):
> 1. Reconcile stale docs (`docs/engineering/feature-matrix.json`, `FEATURE_MATRIX.md`, `docs/DEVELOPMENT_STATUS.md`, `tasks/todo.md`) against current `main` and merged PRs.
> 2. Rebase and qualify PR #290 (native SOL seller funding & finalized recovery) onto the updated 5-argument `SolanaRecoveryController` / `isSolanaSendRpc` contract; then rebase PR #281 onto #290. Close superseded #300 after owner sign-off.
> 3. Move `REVIEW_SAFETY_COPY` from `apps/web/src/ui/trade/TradeTermsReview.tsx` into `apps/web/src/ui/locale/en.ts` and wire `critical` severity labels.
> 4. Run full localnet/browser qualification (EVM Anvil/Foundry + Solana validator when installed) for #311, #308, #309, #243, and #246–#250.
> 5. Fix `packages/escrow-evm` `ws` override (#315), supersede #318 with an 8.23.2 intake re-evaluation, reconcile `cryptography` 50.0.0 vs 50.0.2 in #317, and pin `forge` SHA-256 (#302).
> 6. Prepare (do not self-approve) the D2 trust-root checklist, D8 Option 2 branch-protection checklist, public-testnet runbook, and independent audit handoff packet.
