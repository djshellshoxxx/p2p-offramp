# Public interactive demo

The owner requested a functional P2P Off-ramp demo on GitHub Pages on December 1, 2026.
This authorizes publication of the explicit `pages-demo` presentation only. It does not
authorize a real-funds release, new trust keys, public RPC or relay connections, contract
deployment, or activation of the separate EVM and Solana localnet compositions.

## Try it

The deployment destination is <https://djshellshoxxx.github.io/p2p-offramp/>.
The opening page walks through a fictional seller trade with sample offers and illustrative
prices. Change the amount, review the quote, simulate escrow funding and the buyer's payment,
then explicitly confirm receipt before releasing the simulated funds. The alternate expiry
path demonstrates a refund. Reset starts a fresh example; refreshing discards the simulation.
These interactions do not submit transactions, move money, or prove receipt from a bank.

The workspace links open the existing application, where encrypted local profile creation,
unlock/lock, terms validation, saved reviews, backup export/verification and restore are real
browser-local functions. Use throwaway demonstration information. A fresh synthetic terms
sample has current relative deadlines; the frozen fixtures intentionally demonstrate expired
terms. Browser storage belongs to this site's origin. Hosting a demo does not qualify that
origin for storing real financial information.

## Build and verify

Use Node 24 and the repository's lockfile:

```sh
npm ci --ignore-scripts
npm run build:pages-demo
npm run test:pages-demo:browser -- --artifact apps/web/dist-pages-demo
cp apps/web/dist-pages-demo/local-build-evidence.json /tmp/p2p-pages-demo-evidence.json
node scripts/verify-web-artifact.mjs --pages-demo apps/web/dist-pages-demo /tmp/p2p-pages-demo-evidence.json
```

The output is `apps/web/dist-pages-demo`. The profile is distinct from `build:demo`, which
remains an internal workspace test artifact. Public demo source must be absent from default,
testnet, and localnet artifacts. The build and copied-artifact verifier enforce the requested
profile independently of the claims in a supplied evidence file.

The public demo has `ReleaseEnabled=0`, synthetic funds, no wallet connections, and the
existing offline content policy with `connect-src 'none'`. Assets and fonts are local. The
app includes no analytics service or application backend; the hosting provider still receives
ordinary requests for the site's static files. The in-memory simulation does not create a
vault or store records. The existing workspace creates encrypted browser storage only through
its explicit user operations.

GitHub Pages does not apply the emitted `_headers` file. The meta content policy remains
in use; response-header framing protection is not claimed. Build evidence continues to state
`signedRelease=false`, `releaseAcceptance=false`, and `framingAttestation=false`.

## Publishing

`.github/workflows/pages-demo.yml` validates pull requests and pushes to `main` without publishing
them. Only a manual run on `main`, started by the owner, builds, browser-tests and verifies the same
directory, uploads only that directory, then deploys it to the `github-pages` environment. The deployment job
alone receives Pages and OIDC write permissions. Existing repository CI and review requirements
still apply before merge.

The repository's **Settings → Pages → Build and deployment → Source** must be **GitHub Actions**.
This one-time repository setting needs the owner's GitHub administration access if it is not
already configured. No personal access token or new secret is required by the workflow.

After deployment, verify the actual URL, both simulated outcomes, workspace navigation and
the browser console. `public-demo.json` identifies the intentionally simulated profile;
`local-build-evidence.json` records the emitted assets and SHA-256 digests. Neither is a signed
production-release attestation.

## Rollback

Revert the public-demo change through a reviewed PR and redeploy a previously verified demo
commit from `main`, or unpublish the Pages site in repository settings. Do not upload a
localnet/testnet directory or enable financial features as a deployment workaround. Local
browser profiles are not deleted by a site deployment or rollback.
