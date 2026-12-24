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

1. Node: `package.json` sets `engines.node` to `>=24`. Node 22 gave 8 spurious failures
   (7 wallet, 1 build-policy). The wallet tests passed only on Node `>=24.22.0` before the
   `evm-execution` fix (H-T1), and the `verify-web-artifact` fix (H-T3) may change the real floor.
   Neither change was re-measured on Node 22 here, so keep Node 24 until that is done.
2. Full history: `check:docs` and `check:docs:bindings` need a full-history clone. Run
   `git fetch --unshallow origin` first. On a shallow clone they fail with a generic `DOCS_STALE`.
3. `node_modules` must be a real directory or a hardlink copy, never a symlink:
   `cp -al <main-checkout>/node_modules node_modules`. The static build rejects symlinked path
   parts (`apps/web/scripts/static-build-plugin.mjs`, `lstat` check that raises `NON_CORE_MODULE`).
   That breaks `artifact-policy.test.mjs` and `scan-build.test.mjs`. `.gitignore` does not ignore
   a symlink named `node_modules`, so it can be committed by accident.
4. Escrow EVM: `npm ci --ignore-scripts --prefix packages/escrow-evm`. The `anvil` binary comes
   from npm, so only tests that use anvil need this step.

`check:docs` checks docs claims. `check:docs:bindings` checks the bindings from docs to
`docs/wiki-source/claims-register.json`. This recipe is not bound there.
