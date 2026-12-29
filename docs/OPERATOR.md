# Developer and operator guide

Status: development builds and a local simulated demo build (`pages-demo`, not published). No signed release, public deployment, or real-funds readiness is claimed.
`ReleaseEnabled` is `0` and `connectOrigins` is empty in every build mode.

The owner-requested [interactive Pages demo](PUBLIC_DEMO.md) uses a separate `pages-demo` profile for local simulated builds and verification checks only.
It is not published: publication is on hold pending separate owner authorization, and any future publication does not change the live trading, trust, or production release gates below.

Current implementation work and remaining gates are tracked in the
[source-derived inventory](execution/INCOMPLETE-WORK-2026-10-31.md) and
[task ledger](../tasks/todo.md); old milestone counts are historical.

## Requirements

- Node 24+ (the package `engines` contract; CI and current local verification use Node 24).
- Python 3.12+ for the spec tools (the documented supported baseline and CI version).
- Chromium for browser checks. `scripts/lib/chromium-path.mjs` uses `P2P_CHROMIUM`, then `/usr/bin/chromium`,
  then the newest `/opt/pw-browsers/chromium-*`. Chromium is a test tool, not an app server.

## Install and check

```sh
npm ci --ignore-scripts      # exact versions from package-lock.json; no install scripts run
npm run typecheck            # four strict tsconfigs (core, runtime, worker, UI)
npm test                     # node:test; .tsx is loaded through scripts/test-support/register-tsx.mjs
npm run check:boundaries     # core packages: no browser globals/npm imports; app graph has no advanced modules
npm run test:build-policy
npm run build                # default artifact -> apps/web/dist
npm run build:demo           # synthetic demo artifact -> apps/web/dist-demo
npm run build:testnet        # Sepolia testnet artifact (owner-signed registry) -> apps/web/dist-testnet
npm run test:browser         # vault, runtime, content policy, reseal crash (Chromium)
npm run test:web:browser     # emitted shell journeys + synthetic trade-review journey (Chromium)
npm run test:specs && npm run check:specs
```

Each successful build writes `local-build-evidence.json` with the asset lengths, SHA-256 digests and build profile.
Keep a copy from the trusted build outside the directory you intend to host. To check a copied Pages demo before upload, run

```sh
node scripts/verify-web-artifact.mjs --demo ./pages-candidate ./retained/demo/local-build-evidence.json
```

The scan mode comes from the command line, never from the reference file: `--default` (also used when no flag is
given), `--demo` or `--testnet`. A reference whose build profile disagrees with the requested mode is refused with
`BUILD_MODE_MISMATCH` before any scan, so a demo or testnet artifact cannot pass as a default one, even with a matching
reference. Usage errors exit 2 and failed verification exits 1. `--testnet` checks the testnet build profile only: it does
not establish owner approval, a pinned release key or local-proof status.
The command checks the copied inventory and every payload file, including the native Worker, against that reference.
A missing, changed or unexpected file fails verification. This comparison establishes local build integrity. Release
signing and authorization require their own evidence.

The ordinary testnet build currently refuses `KEY_UNPINNED`: no owner-approved
`SEPOLIA_RELEASE_KEY_ID` is configured. CLI signed verification/`--accept` and
runtime verification also refuse an unset pin. Replacing a key and signed bundle
together cannot establish trust. Browser/native proof harnesses use an explicit
independent fixture pin through their test-owned API composition and display
unapproved local-proof labels; no CLI/environment pin override is provided.
The existing manual `--unsigned-registry` experiment remains `verified:false`.

The offline acceptance report can be run with
`npm run acceptance:report -- candidate.json records.json`. Its local-v1 schemas
are defined in `packages/security/src/acceptance-gates.ts`. The CLI intentionally
has no review-policy override: imported review names and pass claims do not
authenticate approval. Exit 1 means blocked evidence; exit 2 means invalid input.
The library can receive a separately trusted review-verification capability.
Even a passing consistency report grants no promotion or runtime authority.

## Build modes

| Mode | Command | Registry | Trade-terms review |
|---|---|---|---|
| default | `npm run build` | none (G11/G15 trust root pending) | Shown as unavailable |
| demo | `npm run build:demo` | synthetic `test-local-only` registry, chain 31337, digest-pinned | Works on files and built-in samples |
| pages-demo | `npm run build:pages-demo` | same synthetic registry; local simulated demo wrapper (not published; publication on hold) | Works in the linked offline workspace; settlement is simulated |
| testnet | `npm run build:testnet` | owner-signed Sepolia registry (G15 manifest, owner's testnet-only P-256 key), chain 11155111 | Works on files; no samples |

- The demo flag is the compile-time constant `__P2P_SYNTHETIC_DEMO__` (`apps/web/vite.config.ts`). The synthetic
  module is reachable only through a dynamic import behind it.
- `scanBuild` (`apps/web/scripts/build.mjs`) fails the default build if a synthetic marker (registry release ID or
  digest) appears in any emitted file, and fails the demo build if the markers are missing.
- The demo build shows a "SYNTHETIC DEMO" badge on every page. Its samples still pass through the same validator
  as user files. Never deploy the demo build as a product, and never use its addresses, keys or amounts on a real network.
- **Testnet build: what it needs.** Before building, `apps/web/scripts/testnet-trust.mjs` reads five files and verifies them with the app's own G15 verifier:
  - `security/testnet-trust/sepolia-release-key.pub.json`;
  - `registry/testnet/sepolia.registry.json`;
  - `contracts/evm/abi/BasicEscrow.json` (proposed, D3 Option A: the one signed manifest covers the registry and this ABI; a registry-only manifest is `TESTNET_TRUST_INVALID: ASSET_MISMATCH`);
  - `registry/testnet/sepolia.release.json`;
  - `registry/testnet/sepolia.release.sig.json`.
- **Testnet build: when it stops.** A missing file stops the build with `TESTNET_TRUST_MISSING`. An expired or altered manifest or the wrong key ID stops it with `TESTNET_TRUST_INVALID`. So does any registry that is not exactly Sepolia (`TESTNET_TRUST_INVALID: NETWORK`): it must name one network, chain id 11155111 with Sepolia's genesis hash, whatever its `environment` labels say. The app repeats the signature, pinned key, exact asset set, expiry and Sepolia-only checks at runtime and fails closed. It does not repeat two build-time checks: it has no rollback floor (the accepted release is enforced at build time only), and it does not compare the embedded ABI with the committed file (the build refuses to embed any other). Once a release has been accepted (`npm run sepolia:verify -- --accept` writes `registry/testnet/sepolia.accepted.json`), an older signed release or a different manifest at the accepted sequence stops the build with `TESTNET_TRUST_INVALID: RELEASE_ROLLBACK`.
- **Testnet build: in the app.**
  - The verified bundle is embedded through `__P2P_TESTNET_TRUST__`. The app cannot fetch anything, because CSP sets `connect-src 'none'`.
  - The app verifies the bundle again with the device clock, so after the manifest expires the registry fails closed.
  - Lookups answer only for `testnet` networks.
  - Pages show a "SEPOLIA TESTNET" badge and a banner naming the key ID and the manifest expiry.
- **Testnet build: what it does not do.** It changes no permission: `ReleaseEnabled` stays 0 and `connectOrigins` stays empty. It does not accept, sign or fund anything.
- `scanBuild` fails every non-testnet build that contains the testnet bundle or the testnet modules, and fails the testnet build if they are missing.
- The terms files written by `npm run sepolia:trade` (`docs/deployments/sepolia/trades/*.terms-review.json`) can be reviewed in this build.

To view a build locally, serve the output folder over loopback HTTP, for example
`npx vite preview --config apps/web/vite.config.ts --mode demo --outDir dist-demo` (use `--outDir dist` without `--mode demo` for the default build; `outDir` is relative to `apps/web`), then open
`http://127.0.0.1:4173/#/offers`.

## Local terms-review file format

`p2p-offramp/local-terms-review/v1` is a local file container, not a relay protocol:

```json
{ "format": "p2p-offramp/local-terms-review/v1",
  "terms": { "orderId": "<64 hex>", "revision": "1", "networkId": "local-evm", "deploymentId": "escrow-local-v1",
             "seller": "0x<40 lowercase hex>", "buyer": "0x<40 lowercase hex>", "assetKind": "native" | "erc20",
             "asset": "0x<40 hex; zero address for native>", "amountBaseUnits": "<uint256 decimal>",
             "privateAgreementHash": "<sha256 hex>", "capabilitiesHash": "<sha256 hex>", "sellerNonce": "<64 hex>",
             "acceptBeforeSeconds": "<u64>", "escrowExpirySeconds": "<u64>" },
  "privateAgreement": { "v": 1, "orderId": "...", "revision": "1", "fiatCurrency": "USD", "fiatMinorUnits": "5000",
                        "fiatScale": 2, "paymentInstructions": "...", "capabilities": [], "agreementSalt": "<64 hex>" } }
```

The validator and the fixed rejection codes are documented in `packages/domain/src/terms-review.ts`. Worked
examples are the synthetic sets in `packages/domain/test/fixtures/local-evm-scenario/scenario.json`.

## What review does not do

Review never accepts, signs, computes the EIP-712 digest, connects a wallet, reads chain state or funds anything.
Remaining time uses the device clock for display only.

Reviews are kept in memory and cleared on reload. At most 8 unsaved reviews are kept.

While a profile is unlocked, **Save to profile** stores the original terms file, encrypted, in that profile. A profile holds at most 8 saved reviews, and a ninth save is refused rather than evicting one.

**Load saved reviews** checks every saved file again against the registry in the running build. Saved files that no longer pass are listed so they can be deleted. Locking the vault, or switching profile, removes loaded reviews from the page. Saved reviews are included in encrypted backups of the profile.
