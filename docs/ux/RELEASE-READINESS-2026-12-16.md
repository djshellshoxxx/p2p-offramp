# Release readiness: first-time trader UX increment (2026-12-16)

Scope: branch `nodata/gifted-cerf-5w0ukw`, draft PR #321. This change is display-only. It enables no trading, signing,
funding, network access or telemetry. `ReleaseEnabled=0` is unchanged. Escrow contracts, the Solana program, signing and
key handling are untouched.

## Verdicts

| Question | Verdict | Why |
|---|---|---|
| Merge this PR into `main` after human review | **CONDITIONAL GO** | All local gates and the previous head's CI pass; independent AI review findings fixed and re-verified. Needs the owner's review: no human has reviewed it, and merging is not authorized by this session. |
| Ship real-funds trading to users | **NO-GO** | Trading is disabled by design. There has been no professional audit, no human usability testing, no dispute process, and no measured performance or screen-reader evidence. |

## Readiness matrix

| Area | State | Evidence | Remaining |
|---|---|---|---|
| Trade status derivation (domain) | Done | `packages/domain/test/trade-status.test.mjs`: 33 tests, including a property sweep of more than 10,000 combinations, boundaries for the payment cutoff, the 2700 s funding recommendation and the 120 s funding margin (with a sweep of the localnet default acceptance window), rule precedence, the device-clock bound on advice (each threshold pinned to its clock), and the G16 funding window, hostile input, and model drift | Per-step states emitted by the domain (the UI enforces the pay-step rule today) |
| Exact effective rate | Done | `exchange-rate.test.mjs`: 4 tests, including a 3000-case property check that the price is never overstated | Market reference rate: out of scope, there is no price feed by design |
| Design tokens and CSS | Done | `design-tokens.test.mjs`: drift, AA contrast, 4 px grid, 44 px targets; `test:build-policy` 76/76 | Automated axe and forced-colors checks in a browser |
| First-time guide (Home) | Done | `trade-ux.render.test.mjs`; screenshots | Moderated usability test |
| Plain-language trade summary | Done | Render tests; `trade-terms-review.render.test.mjs` | Collapsing technical IDs into one disclosure |
| Status card | Done | Render sweep over every reachable status: no controls, one current step, pay step never done | Screen-reader pass |
| Localnet status integration | Done | `localnet-trade-status.test.mjs`, `localnet-trade-status-card.render.test.mjs`, `localnet-trade-status-wiring.test.mjs` (the pinned call site, list wiring, the 5 s refresh timer, the production clock, a default trade, the funding margin and a lagging chain timestamp through the real controller; each checked by mutation), `localnet-resumption-ui.test.mjs`; CI `local-trade`, `local-evm` and `browser` green on `26559a4` | CI on the latest head; a browser assertion on the card text |
| Navigation target (Home / Marketplace / My trades / Wallet / Settings) | Not started | — | Needs trading enabled; changes the shell and browser gates |
| Dispute specification | Not started | The copy avoids implying recovery | Product and legal review first |
| Performance (LCP, INP, CLS) | Not measured | — | Lab run against the demo build |
| UX research matrix | Done | 58 findings: 47 supported, 11 partially supported with corrections; no human participants | Moderated tests for the participant criteria |

## Checks run on this branch

| Check | Result |
|---|---|
| `npm test` (after the sixth remediation) | 3026 tests: 3025 passed, 0 failed, 1 skipped (already skipped before). Baseline before this branch: 2953 tests, 2952 passed, 1 skipped |
| `npm run build`, `build:demo` | Pass |
| `npm run test:build-policy` | 76/76 |
| `typecheck` | Pass |
| `check:boundaries` | PASS (298 files) |
| `check:docs` | Pass after the sixth remediation |
| `check:specs`, `test:tooling` | Pass (run before remediation; the remediation touched no files they check) |
| `check:governance` | Fails with `SHALLOW_HISTORY`: the container clone is shallow, not a code issue |
| Localnet and Solana browser gates | Not run locally (no anvil or foundry here); CI `local-trade`, `local-evm` and `browser` passed on heads `26559a4`, `dccebb9`, `0679206` and `48f5957` |
| Independent review | AI review in 3 lenses, each followed by an adversarial verifier: 34 findings in total, 28 confirmed (some reported by more than one lens). All confirmed defects were fixed in `a144b06` and the commits after it. The last fix shows the escrow time left on the status card, computed from chain time. A separate workflow then re-verified the fixes. Three unconfirmed but cheap items were also fixed: an exhaustive chain-reason map, the proof-jobs fixture's tokens import, and the localnet wiring test. This is not a professional audit. |
| Second review | A re-verification workflow confirmed the earlier fixes and found more defects (3 medium, the rest low). All but one are fixed on this branch: the release checklist on the refund path, restored sessions read as unavailable, duplicate card names, untested localnet wiring, a stale clock on the first render, a withdrawal while offered, seller and buyer cutoffs disagreeing, an overstated lock deadline, h3-only CSS, the wrong current step when too late to pay, the `expired` meaning, and a tautological test assertion. One (R8) was left for the owner and is fixed separately in PR #323; see the risks below. |
| Third review | Two adversarial verifiers re-checked the second-round fixes. Confirmed: a medium regression, found by both. The 3600 s funding cutoff equalled the localnet default escrow length, so every default trade told both people it was too late to lock. Fixed by lowering the cutoff to 2700 s and adding a sweep and a real-controller test. Five low items were also fixed: a current step and a release checklist shown next to "do not lock"; open offers inviting acceptance too late; restored terms hiding an expiry; README states that do not exist; and wiring and timer behaviour without tests. |
| Fourth review | Two more verifiers re-checked round 3: 7 findings, 1 medium and 6 low, all fixed. Medium: the wiring test pinned only part of the call site, so dropping the open-review busy state or freezing the clock passed every test. Low: the card advised funding in the last 120 s before the acceptance deadline, where the app refuses (`FUNDING_SAFETY_MARGIN_SECONDS`); dead-end states listed release checks; rule precedence was unpinned; the payment window was overstated in docs; the timer test ignored React's same-value bailout; and the production clock was untested. Each new test was checked by mutation. |
| Fifth review | Two more verifiers: 7 findings, 2 medium and 5 low, all fixed and checked by mutation. Medium: no test covered the funding margin on open offers, or the production clock path through the trades list. Low: the margin was applied to the finalized chain time while the exchange applies it to the device clock, so a lagging chain timestamp could still advise funding the app refuses (advice now uses the later of the two clocks; labels and countdowns stay chain-only); a docs threshold was misstated; the summary's acceptance-bound deadline was untested; the unlocked-profile condition was unpinned; and limit copy was not tied to the constants. |
| Sixth review | Two more verifiers found no behaviour defect. A differential sweep of 12.7 million cases showed the device clock only ever makes advice more cautious. Findings: 1 medium and 4 low, test pins and stale docs, all fixed and checked by mutation. Medium: the device-clock test could not tell which clock decided the 2700 s cutoff. Low: no pins kept wait-to-fund, the expiry half of the closed window, the release checks and the escrow countdown on chain time; and two sentences still described the old chain-only rule. The findings have converged from behaviour to test strength. |

## Completion (scope of this mission, by deliverable)

Completion is counted by deliverables, not by effort: done / total in each group.

- Engineering deliverables (status presenter, rate, tokens, guide, summary, status card, localnet wiring, fixtures): 8/8.
- Documentation deliverables asked for: research report and matrix, UX spec, information architecture, journeys, state
  diagram, machine-readable states, tokens doc, component doc, control guidelines, accessibility requirements, financial
  review spec, error guidelines, dispute note, release readiness: 14/16. Not delivered: module contracts and a test
  qualification matrix as separate documents; this file and the design-system doc cover them only in part.
- Mission UX targets: 5/9. Done: status, review, controls, tokens, accessibility basics. Not done: full navigation,
  wallet area, dispute flow, measured performance.

## Known risks carried forward

- The buyer payment cutoff (1800 s) is a policy choice equal to the G16 minimum escrow duration. Slow payment rails need
  a longer cutoff or a per-method setting.
- Funding at the last recommended moment leaves the buyer up to `BUYER_MIN_PAYMENT_WINDOW_SECONDS` (900 s), less
  confirmation time, to pay. That suits instant payment rails only. The owner confirmed this display policy on 2026-12-16.
  Raising it above 1020 s would shorten the localnet default funding window, which a test pins at 780 s.
- The domain mirrors the exchange's 120 s funding margin as its own constant (the exchange depends on the domain, so the
  domain cannot import it). A test fails if the two drift apart.
- Device-clock countdowns in the summary are for display only; the chain decides.
- The localnet status card re-checks freshness every 5 s. The controller's action gates are unchanged and remain the
  only authority.
- R8 (fixed separately in PR #323, as the owner asked): the localnet controller's funding gate had no 7-day upper
  bound, while the contract's `_bind` rejects deadlines more than 604800 s away. In that range the status card shows
  *wait to fund*, but on this branch alone the controller still offers the funding action. The spending preflight
  then refuses it at prepare, before any review, signature or send, so nothing reaches the chain. PR #323 makes the
  gate apply the full window at the finalized anchor time, the same time the card uses.
