# Local test tools

The native Node/Python tests remain dependency-free at runtime. Strict TypeScript 7.0.2 and
`playwright-core` 1.64.1 are exact development-only pins in the lockfile. Playwright is Apache-2.0
([upstream license](https://github.com/microsoft/playwright/blob/v1.64.1/LICENSE)); no Playwright
code is included in a production artifact. TypeScript retains its upstream Apache-2.0 license.
Installed packages retain their license files. No browser download/install hook is enabled.

`npm run test:browser` compiles the storage dependency graph into a temporary directory, starts
a loopback-only static server and uses an already installed Chromium at `/usr/bin/chromium`
(override with `P2P_CHROMIUM`). It checks actual IndexedDB transactions across two tabs and
blocks external egress. It does not certify a UI, real wallet, mobile device or independent audit.

### Diagnostics export in different browsers

`npm run test:diagnostics:browser` uses Chromium by default and accepts the same
`P2P_CHROMIUM` executable override. To run the keyboard, download, and refusal checks
in Firefox or WebKit, first install the matching browsers with the project's pinned Playwright CLI.

```sh
node node_modules/playwright-core/cli.js install firefox webkit
P2P_BROWSER_ENGINE=firefox npm run test:diagnostics:browser
P2P_BROWSER_ENGINE=webkit npm run test:diagnostics:browser
```

The test prints the selected engine and browser version on success.

## Fresh worktree recipe

Use this order in a new git worktree. Each step prevents a failure that looks unrelated to the code.

1. Node: `package.json` declares `engines.node` as `>=24`, and that stays the floor. Before the
   fixes in `packages/wallet/src/evm-execution.ts` and `scripts/verify-web-artifact.mjs`, Node
   22.24.0 gave 8 failures (7 wallet, 1 build-policy). With both fixes in place, Node 22.24.0
   passes the wallet suite (`node --test packages/wallet/test/*.test.mjs`: 287 pass, 0 fail,
   1 skipped) and `npm run test:build-policy` (78/78). The wallet suite also passes on Node
   24.19.0 and 24.21.0. The full test suite was not run on Node 22, so the declared floor stays
   at 24 until it is.
2. Full history: `check:docs` and `check:docs:bindings` need a full-history clone. Run
   `git fetch --unshallow origin` first. On a shallow clone they fail with a generic `DOCS_STALE`.
3. `node_modules` must be a real directory or a hardlink copy, never a symlink:
   `cp -al <main-checkout>/node_modules node_modules`. The static build rejects symlinked path
   parts (`apps/web/scripts/static-build-plugin.mjs`, `lstat` check that raises `NON_CORE_MODULE`).
   That breaks `artifact-policy.test.mjs` and `scan-build.test.mjs`. `.gitignore` does not ignore
   a symlink named `node_modules`, so it can be committed by accident. `cp -al` works only on the
   same filesystem, and the two trees then share inodes: do not run `npm install` or edit files
   inside the hardlinked `node_modules`. If the filesystems differ, use `cp -a`.
4. Escrow EVM: `npm ci --ignore-scripts --prefix packages/escrow-evm`. Needed for
   `npm run test:escrow` and any escrow-evm evidence script. The npm packages supply the `anvil`
   binary, `solc` 0.8.38, `ethers` and `@openzeppelin/contracts`.

`check:docs` checks docs claims. `check:docs:bindings` checks the bindings from docs to
`docs/wiki-source/claims-register.json`. This recipe is not bound there.
