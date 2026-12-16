# Codespaces and local test lab

[Home](Home.md) · **[User Guide](User-Guide.md)** · **[Developer Guide](Developer-Guide.md)** · [Security and Release](Security-and-Release.md)

**Status (merged `main@296e07f417d6546ca4c40599214e33fcb6157350`, 2026-12-09): a pinned `linux/amd64` fake-funds EVM devcontainer and bounded local lab runner are merged and active on `main`.** The active lab consists of [`.devcontainer/Dockerfile`](https://github.com/djshellshoxxx/p2p-offramp/blob/main/.devcontainer/Dockerfile) (checksum-pinned frontend updated in PR #299), [`.devcontainer/devcontainer.json`](https://github.com/djshellshoxxx/p2p-offramp/blob/main/.devcontainer/devcontainer.json) and `scripts/lab/{run,recipe,command}.mjs` (integrated via PR #174, with the `/dist-lab/` `.gitignore` entry restored in PR #259), [local lab documentation](../lab/README.md), and the CI qualification workflow [`.github/workflows/devcontainer.yml`](https://github.com/djshellshoxxx/p2p-offramp/blob/main/.github/workflows/devcontainer.yml) (PR #303). Opening a Codespace or passing `foundation` CI still does not prove real-funds readiness, physical wallets, or Solana validator parity; the [Codespaces and GitHub Pages design spec](https://github.com/djshellshoxxx/p2p-offramp/blob/main/00_PLANNING_AND_THREAT_MODELING/feature_0.12_product_completion/module_0.12.6_codespaces/spec-codespaces-test-lab-and-github-pages-release.md) remains a broader design baseline where noted below.

## Pinned devcontainer toolchain and port policy

`.devcontainer/Dockerfile` (`# syntax=docker/dockerfile:1.6.0`) pins a non-root `linux/amd64` container environment (`USER node`, `uid=1000`, `gid=1000`):

- **Node.js and npm:** `node:24.19.0-bookworm@sha256:107ceb6ad85808049dccef12414bf17b08eceb299eaf755c0339dc5fc8958d6b` (`linux/amd64` only), bundling **npm `11.17.0`** (verified at runtime by `scripts/lab/recipe.mjs` and `.github/workflows/devcontainer.yml`).
- **Foundry:** `v1.5.1` (`foundry_v1.5.1_linux_amd64.tar.gz`, SHA-256 `73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88`) unpacked to `/opt/p2p-lab/bin` with `FOUNDRY_BIN="/opt/p2p-lab/bin"` and `FOUNDRY_OFFLINE="true"`.
- **Solidity compiler:** `solc` `0.8.30` (`solc-static-linux`, SHA-256 `f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7`) installed at `/opt/p2p-lab/bin/solc-0.8.30` with `FOUNDRY_SOLC="/opt/p2p-lab/bin/solc-0.8.30"`.
- **Specification checks:** local or CI spec tooling (`npm run check:specs`, `npm run test:specs`) uses **Python 3.12+** (see the [operator guide](https://github.com/djshellshoxxx/p2p-offramp/blob/main/docs/OPERATOR.md) for the pinned independent crypto oracle requirements; `.devcontainer/Dockerfile` does not add a dedicated Python crypto venv).
- **Port policy:** `.devcontainer/devcontainer.json` sets `"forwardPorts": [3000]` with `"onAutoForward": "silent"` (and no declared `visibility` override, enforced by `validatePortPolicy` in `scripts/lab/recipe.mjs`) for static development preview only, and sets `"otherPortsAttributes": { "onAutoForward": "ignore" }` so RPC or wallet ports are never auto-forwarded.

## Lab modes and bounded `dist-lab/` evidence

On container creation, `.devcontainer/devcontainer.json` runs `postCreateCommand`: `npm ci --ignore-scripts && node --import ./scripts/test-support/register-tsx.mjs scripts/lab/run.mjs foundation`. Both maintained lab modes strip wallet/RPC/GitHub credentials via `cleanLabEnvironment` (`FOUNDRY_OFFLINE="true"`), enforce a 16 MiB log cap and 30-minute timeout per step with owned process-group cleanup (`scripts/lab/command.mjs`), and write isolated, non-overwriting evidence under `dist-lab/` (mode `0700` directories, `0600` files, excluded from git via `.gitignore`):

- **`foundation` mode** (`node --import ./scripts/test-support/register-tsx.mjs scripts/lab/run.mjs foundation`): executed by `postCreateCommand` and `.github/workflows/devcontainer.yml`. Runs `npm run typecheck`, `npm test`, `npm run check:boundaries`, `npm run test:build-policy`, and `npm run build`.
- **`journey` mode** (`node --import ./scripts/test-support/register-tsx.mjs scripts/lab/run.mjs journey`): exercises local fake-funds EVM chain ID `31337` (`supportedTargets: ['linux-amd64-evm-local']`) by running `npm run test:evm`, `npm run test:exchange:evm`, `npm run test:payment:preflight`, and `npm run test:recovery:evm`.
- **Recorded artifacts:** each run directory (`dist-lab/foundation-...` or `dist-lab/journey-...`) records `recipe.json` (binding `sourceCommit`, `sourceDirty`, `devcontainerDigest`, `imageDigest`, `toolVersions`, `lockfileDigest`, `fixturesDigest`, `chainIds: ['31337']`), `run.json` (`version: 1`, `recipeSha256`, per-step exit codes and log digests, `qualification: 'local-fake-funds-only'`), and `command-N.log` files.

## Existing developer commands

A local checkout or devcontainer with the pinned tools can also run the individual commands in `package.json` directly (browser suites require a separately provisioned Chromium discovered per the [operator guide](https://github.com/djshellshoxxx/p2p-offramp/blob/main/docs/OPERATOR.md)):

- `npm ci --ignore-scripts`
- `npm run typecheck`
- `npm test`
- `npm run check:boundaries`
- `npm run check:specs`
- `npm run check:docs`
- `npm run test:build-policy`
- `npm run test:browser`
- `npm run test:web:browser`
- `npm run test:evm`

A passing synthetic or local fake-funds test does not authorize peer trading or mainnet activity.

## Current verified limits and unsupported targets

- **Unsupported targets:** `scripts/lab/recipe.mjs` explicitly records `unsupportedTargets: ['solana-local-validator', 'physical-wallet', 'production']`. Non-`linux/amd64` host architectures are also unsupported by the pinned Foundry and `solc` binaries in `.devcontainer/Dockerfile`.
- **Port visibility attestation:** `recipe.json` records `privateRequirement: true`, `actualVisibility: 'unknown'`, and `hostVisibilityVerified: false` on port `3000`. Repository configuration cannot attest the hosting platform's runtime port visibility; verify in the Codespaces Ports UI that port `3000` stays private and no RPC endpoint is exposed.
- **No Chromium in devcontainer:** `.devcontainer/Dockerfile` does not install Chromium or Playwright browser dependencies, so browser QA commands (`npm run test:browser`, `npm run test:web:browser`) require a separate host or CI browser environment.
- **CI workflow scope:** `.github/workflows/devcontainer.yml` builds `.devcontainer/Dockerfile`, checks the non-root `node` UID/GID and pinned tool versions, and runs and verifies `scripts/lab/run.mjs foundation` only (`qualification: 'local-fake-funds-only'`). It does not run `journey` mode, Solana local-validator suites, or browser suites.
- **Secret hygiene:** do not insert live keys, production signing material, real financial identities, or sensitive transaction records into shared Codespaces, dotfiles, or forwarded ports.

## Limits and release gates

The web build emits development evidence, not a signed production release. The default build has no approved trading registry, `ReleaseEnabled=0`, and an offline network policy. The existing testnet build intentionally refuses an unpinned release key (`KEY_UNPINNED`); changing trust files does not establish owner approval. GitHub Actions and simulated browser checks do not establish real device/mobile compatibility, independent security review, network privacy or live hosting headers.

GitHub Pages publication and real-funds operation remain separately approval-gated. Codespaces is neither an anonymity boundary nor a trustworthy vault for production identities. For current limitations, consult [Privacy and Recovery](Privacy-and-Recovery.md), [Wallet and QR Safety](Wallet-and-QR-Safety.md), and [Security and Release](Security-and-Release.md). The **live GitHub Wiki has not been published** by this version-controlled docs update.
