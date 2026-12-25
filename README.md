# P2P Off-ramp

<a href="https://djshellshoxxx.github.io/circuitdriftlabs/"><img src="docs/assets/cdl-mark.svg" alt="Circuit Drift Labs" width="48" height="48"></a>

[Explore Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/) · [Project index](https://djshellshoxxx.github.io/circuitdriftlabs/#projects)

**[Interactive demo](https://djshellshoxxx.github.io/p2p-offramp/)** — try a simulated trade,
including seller receipt confirmation and a timeout refund, then explore the real encrypted
local workspace. No wallet or real funds are involved. A demo build profile exists, but publication
is not enabled and needs explicit owner authorization. See the [public demo guide](docs/PUBLIC_DEMO.md)
for the explicit demo-only deployment profile and verification steps.

Start with the [User Guide](docs/wiki-source/User-Guide.md) or [Developer Guide](docs/wiki-source/Developer-Guide.md).
For the current development candidate, see the [pinned inventory and completion plan](docs/engineering/CORE_INTEGRATION_20261220.md).
The [November handoff](docs/engineering/CONSOLIDATION_HANDOFF.md), [reuse research](docs/research/reuse-2026-11-03/README.md)
and [task ledger](tasks/todo.md) preserve earlier evidence.

Experimental **software artwork** exploring client-side, noncustodial peer-to-peer exchange. The functional descriptions, development status, risks, licensing and acceptance gates below remain applicable.

A noncustodial peer-to-peer off-ramp under active development. The intended core is a static
React/TypeScript/Vite client using external wallets, immutable versioned escrow, relay discovery,
encrypted messaging and encrypted local recovery. Basic manual fiat settlement requires seller
confirmation; the application cannot guarantee that fiat is received or irreversible.

## Current state

The ordinary app is an offline, encrypted workspace for reviewing and recovering local data.
The synthetic demo adds example terms. Neither build can trade. The [client-side requirement](docs/adr/ADR-CLIENT-SIDE-2026-10-24.md)
remains in force. No application-owned server or custodian is required.

The following test compositions use disposable local assets only.

- **EVM localnet** supports relay discovery, listing withdrawal, negotiation, pre-acceptance cancellation and rejection,
  bilateral signatures, native and exact-transfer ERC-20 funding, seller release and timeout refund.
  While locked, [choose a test wallet](apps/web/README.md#choose-a-test-wallet) without requesting an account.
  Each transaction has a separate review with its nonce, native value and gas estimate when available.
  A finalized receipt can show the execution fee,
  original deferred credit and current total credit for a recipient and asset. The total cannot identify
  a specific withdrawal. Uncertain submissions require reconciliation before another send.
  Sellers can [check a missing ERC-20 approval receipt](apps/web/README.md#recover-an-erc-20-approval)
  against a transaction hash from the original wallet.
- **[Solana localnet](docs/consolidation/SOLANA_BROWSER_RECOVERY.md)** supports reviewed seller funding of a
  fixed native SOL proposal, watch-only recovery, release or timeout refund and a separate payout.
  [Journal upgrades](packages/chain-solana/docs/retention.md) require an explicit per-trade review.
  The browser has no fresh Solana negotiation or SPL funding flow.

Both local apps can [export encrypted profiles while locked and authenticate a saved file](apps/web/README.md#backups-in-the-local-trading-apps)
against the exact unlocked revision. Neither action moves funds or recovers an external wallet.

Never send real money in these builds. Basic escrow has no arbitrator. A seller who withholds release
can cause the buyer to lose a fiat payment. Check the agreed amount and beneficiary in your own
account before release. A chat message or screenshot cannot establish receipt or irreversibility.
QR decoding and matching fingerprints cannot establish invite authenticity or backup recoverability.

**Release remains disabled** (`ReleaseEnabled=0`). The [accepted decisions](docs/adr/ACCEPTED-DECISIONS-2026-11-04.md)
leave D2 testnet trust, signing and deployment with the owner. Local evidence does not qualify public
networks, external wallet products, physical devices or a production release.

## Future features

The proposed privacy enhancement backlog is documented in [Future privacy architecture and enhancements](docs/future-features/PRIVACY-ENHANCEMENTS.md) (PRIV-001 through PRIV-012). These features are not implemented or required for the core MVP, and do not change existing release or real-funds gates.

## Screenshots

Captured from the synthetic, test-only demo build (`npm run build:demo`), which has no signing or send capability. The separate localnet test profile uses disposable development assets only.

![Home: locked local workspace with funds disabled and the SYNTHETIC DEMO badge](docs/screenshots/startup.png)

![Offers page with built-in synthetic samples](docs/screenshots/offers-demo.png)

![Read-only trade terms review with full addresses, integrity checks and manual settlement risk](docs/screenshots/trade-terms-review-demo.png)

## Local checks

Use Node 24 and Python 3.12 with the pinned dependencies. Chromium runs the browser checks.
The [third-party notices](THIRD_PARTY_NOTICES.md) include the QR decoder’s Apache 2.0 license.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:specs
npm run check:specs
npm run check:boundaries
npm run test:build-policy
npm run build
npm run build:demo   # synthetic tests only
npm run build:pages-demo # explicitly labelled public simulation for GitHub Pages
npm run test:pages-demo:browser -- --artifact apps/web/dist-pages-demo
npm run test:browser
npm run test:web:browser
```

Use Python `cryptography` for the independent vault fixture check.

```sh
python packages/storage/test/fixtures/verify_vault_fixture.py
```

`npm run test:specs` also runs the independent G16 OpenSSL signature oracle (`scripts/vectors/check_g16_evm_openssl.py`), which imports `cryptography` and fails without it. CI uses the hash-pinned wheels for CPython 3.12 on Linux x86_64. Use a matching virtual environment for these checks.

```sh
python3.12 -m venv .venv-oracle
.venv-oracle/bin/python -m pip install --require-hashes --only-binary=:all: -r scripts/tests/requirements-crypto.txt
.venv-oracle/bin/python -m unittest discover -s scripts/tests -v
```

See the [developer and operator guide](docs/OPERATOR.md) for build modes and the terms file format. Start with [development status](docs/DEVELOPMENT_STATUS.md), [roadmap](DEVELOPMENT_ROADMAP.md),
[spec readiness inventory](docs/SPEC_READINESS.md) and [vault implementation plan](docs/superpowers/plans/2026-10-22-vault-foundation.md).

Local continuation: the demo review UI can explicitly save up to eight original terms documents encrypted in an
unlocked profile and revalidate them on load. Reload, cross-tab conflict, lock and fresh-key backup recovery are
covered in emitted-app Chromium checks. Independent-library EIP-712 vectors also check native/ERC-20 terms and
both parties' signatures outside the shipped app. See [delivery coordination](docs/handoffs/DELIVERY-2026-10-30.md).
Trading remains disabled; these checks do not qualify a real-funds release.

The [autonomous local EVM pass](docs/execution/EXECUTION-STATUS.md) adds immutable test escrow,
read-only chain/receipt validation, explicit journaled execution, bounded signed discovery/transport,
and a real two-party loopback-chain recovery test. Run `npm ci --ignore-scripts --prefix packages/escrow-evm`
in a separate clean checkout on Linux x64, then `npm run test:escrow` and `npm run test:local-evm`.
Keep that nested installation out of the ordinary build workspace to preserve the import boundary. These modules remain excluded from
the shipped app. The [full code audit](docs/execution/CODE-AUDIT-2026-10-30.md) records nine resolved
findings, verification and remaining human-input/later-integration gates.

