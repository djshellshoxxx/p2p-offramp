# Public interactive demo

The owner requested a functional P2P Off-ramp demo on GitHub Pages on December 1, 2026.
This authorizes publication of the explicit `pages-demo` presentation only. It does not
authorize a real-funds release, new trust keys, public RPC or relay connections, contract
deployment, or activation of the separate EVM and Solana localnet compositions.

**Publication is on hold.** On December 20, 2026 the owner wrote on
[pull request 326](https://github.com/djshellshoxxx/p2p-offramp/pull/326): "No Pages publication or
public activation is authorized by this work." About the Pages workflow the owner wrote the same day:
"The current owner directive prohibits deployment; `ReleaseEnabled=0` does not itself gate this
workflow. Keep the demo build, artifact verification and browser checks, but hold any integration
that would introduce automatic publication until the owner supplies an approved non-deploying landing
configuration or explicit deployment authority."

The checks-only workflow described under Publishing is a proposal for such a configuration. It is not
the owner's approval and it does not lift the prohibition on deployment. Nothing in this repository
publishes the demo.

## Try it

The intended destination, once the owner publishes it, is <https://djshellshoxxx.github.io/p2p-offramp/>.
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
existing offline content policy with `connect-src 'none'`. Assets and fonts are local.
The page footer has two outbound links, both plain anchors that only navigate on click:
the CDL home link (see `CDL_BRANDING.md`) and a "View source" link to the project repository,
`https://github.com/djshellshoxxx/p2p-offramp`. The repository link is a project link, not a
brand link. The artifact policy checks HTML `href`/`src` only, so no build check enforces the
repository link's target; it is disclosed here instead. The
app includes no analytics service or application backend; the hosting provider still receives
ordinary requests for the site's static files. The in-memory simulation does not create a
vault or store records. The existing workspace creates encrypted browser storage only through
its explicit user operations.

GitHub Pages does not apply the emitted `_headers` file. The meta content policy remains
in use; response-header framing protection is not claimed. Build evidence continues to state
`signedRelease=false`, `releaseAcceptance=false`, and `framingAttestation=false`.

## Publishing

The repository has the `pages-demo` build profile, its verification and a checks-only workflow,
`.github/workflows/pages-demo.yml`, that builds and verifies the demo. That workflow has no upload or
deploy step and requests no Pages permission. `scripts/tests/workflow-policy.test.mjs` refuses any
workflow that requests `write-all`, the `pages` or the `id-token` write permission, or that uses a
Pages action (`actions/configure-pages`, `actions/upload-pages-artifact`, `actions/deploy-pages`). The
test cannot recognise a deployment made by an ordinary command in a `run` step, so every workflow
change still needs review. Nothing here publishes automatically. Publication
requires a separate reviewed change that the owner approves, and a deployment run started by the
owner on `main`. Existing repository CI and review requirements still apply before merge.

If the owner later enables publication, the repository's **Settings → Pages → Build and deployment →
Source** must be **GitHub Actions**. This one-time repository setting needs the owner's GitHub
administration access. No personal access token or new secret is needed for a static upload.

After any deployment, verify the actual URL, both simulated outcomes, workspace navigation and
the browser console. `public-demo.json` identifies the intentionally simulated profile;
`local-build-evidence.json` records the emitted assets and SHA-256 digests. Neither is a signed
production-release attestation.

## Rollback

Revert the public-demo change through a reviewed PR and, if it was ever published, redeploy a
previously verified demo commit from `main`, or unpublish the Pages site in repository settings. Do not upload a
localnet/testnet directory or enable financial features as a deployment workaround. Local
browser profiles are not deleted by a site deployment or rollback.
