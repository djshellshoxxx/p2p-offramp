# Refund payout diagnostic extension — December 3, 2026 (Pacific)

## Source and scope

This test-only extension continues [PR #290](https://github.com/djshellshoxxx/p2p-offramp/pull/290) on
`integration/local-solana-seller-funding-20261128`, based on
`5cf726b880ba7ee3e037778a4d0136258ffee468`. It implements the diagnostic work requested in the
[existing ownership note](https://github.com/djshellshoxxx/p2p-offramp/pull/290#issuecomment-7380003701).
No production, contract, dependency, workflow, timeout or release-policy changes are part of this extension.
`ReleaseEnabled=0` remains mandatory.

The [failed #294 job](https://github.com/djshellshoxxx/p2p-offramp/actions/runs/47043688915/job/144038063009)
checked out `04e6158e21139990ad2223b3185a1b35d5fbffd3`. Initial release/payout and recovered replacement
completed, but refund's **Review separate payout** button remained disabled for the existing 45-second click
timeout. The separate validator receipt recorded a successful refund with 1,853 real waiting seconds;
that measurement is not the browser's refund-wait duration. The
[source-bound investigation](https://github.com/djshellshoxxx/p2p-offramp/pull/294#issuecomment-7378574868)
identified that #244's initial-release diagnostics were present in #290 but absent at replacement and refund.
The failure remains evidence of an unresolved admission problem, not proof of a journal race or custody fault.

## Changes

The existing driver now wraps all four payout admissions: initial release, replacement after recovery,
restored recovery promoted from browser funding, and refund. The original initial-release refresh loop
still uses its existing 150,000 ms limit and 1,000 ms interval. Each actual payout review retains the direct
Playwright click and existing 45,000 ms default. The new paths introduce no refresh, retry, extra readiness
poll or forced click. Both native refund minimum waits remain unchanged.

Only an operation failure triggers observations. The diagnostic record has a fixed kind,
`SOLANA_PAYOUT_ADMISSION_DIAGNOSTIC`, and includes:

- A fixed scenario and stage: readiness wait, payout click, review visibility, UI acknowledgement,
  review assertions or journal assertions.
- The operation duration before diagnostic collection, plus send, wallet-prompt and connection counts
  before and after that operation.
- UI presence, profile presence, phase, busy flag, wallet trade/account match booleans, observed escrow
  state, paid-out flag and payout-control status. An account match is not a direct observation of the
  controller's private role binding.
- Separately observed UI and persisted journal action/state categories. Persisted summaries distinguish
  a finalized predecessor, unresolved predecessor attempts and unresolved attempts of other actions.
- Allowlisted public custody conditions: `rent-shortfall`, `rent-unknown` and `vault-frozen`.

The collector reads immediate DOM observations rather than waiting for locators. Each of the two concurrent
observation sources has a maximum 2,000 ms diagnostic budget **after the original operation has failed**.
Unavailable and timed-out sources are explicitly marked. A closed page, locked vault or failed diagnostic
logger does not replace the original thrown error. UI and vault observations are non-atomic and are not
presented as one controller snapshot.

Only explicit safe fields are serialized. Intent output is capped at 32 entries, condition output at eight
categories, and unknown strings become a fixed category. Identifiers, wallet addresses, signatures, messages,
input values, arbitrary error text, private documents and raw vault/HTML contents are not logged. Journal
summaries still inspect matching records beyond the displayed slice. Existing success receipts are unchanged.

Every successful payout preparation additionally requires a finalized preceding release/refund journal entry,
no unresolved entry of that preceding action, and finalized evidence for the exact preceding intent. These
assertions run before confirmation. Original release assertions, principal/fee accounting, send/prompt counts,
signature uniqueness, recovery provenance and zero-fixture-error assertions are retained. Admission itself
must not broadcast, prompt a wallet or reconnect it.

## Local validation and limits

The focused helper tests are included in the existing `npm run test:diagnostics` command, which is already
run by the foundation workflow. They cover error identity, failure-only capture, no diagnostic commands or
retries, bounded observation failures, independent source availability, count invariants, output bounds,
malicious private-string sentinels, and exact trade/action/intent-bound terminal evidence.
Three of these cases execute the actual DOM collector callback against a minimal synthetic document,
checking direct-text intent parsing, missing elements and wallet-match observations without a browser.

Executed checks:

- `npm run test:diagnostics`: final run 39/39 passed, with zero failures, cancellations or skips,
  including 23 new focused cases (29.5 seconds total). The earlier 36/36 result preceded the three
  synthetic-DOM cases.
- `npm run typecheck`: passed all four TypeScript projects.
- `npm run check:boundaries`: passed; 243 production files and 150 core graph modules checked.
- `npm run check:docs`: passed its engineering-consistency validation; this is not semantic or release approval.
- Syntax checks for the modified driver and diagnostic helper, and `git diff --check`: passed.
- Independent agent review: no outstanding High or Medium finding in this diagnostic scope. The identified
  stage-label accuracy issue was corrected. This is not a submitted GitHub approval or native qualification.

An attempted synthetic Chromium DOM check could not launch: `/usr/bin/chromium` exists but its referenced
`/usr/lib/chromium/chromium` binary is absent. Installing the browser selected by the existing Playwright
version failed with HTTP 403. No dependency version or browser configuration was changed. The native
validator/browser journey was not rerun, and the reported refund stall was not locally reproduced or fixed.
Existing hosted passes belong to their earlier source trees; they do not qualify this change.

## Next evidence to collect

On the next authorized qualification of this existing branch, retain the exact checked-out commit/tree and
run the existing `npm run test:solana:browser` gate with its pinned native setup. Keep both actual refund
waits and all financial assertions. If it fails, retain the original failure and the new diagnostic record
before changing runtime logic. Compare the UI and persisted journal categories, wallet matches, custody
conditions and side-effect counts; an observed discrepancy identifies the next hypothesis to test but is
not itself a root-cause proof. A single subsequent pass does not invalidate the original failure.

Current-main composition, exact-source native qualification and applicable independent review remain
prerequisites to any integration. This extension does not merge #244, #290 or #294, dispatch a workflow,
deploy, promote a release or authorize live funds.
