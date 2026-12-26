# Settings endpoint details — current-main qualification

Checkpoint: December 2, 2026 (America/Vancouver); execution and Git timestamps use UTC on December 3.

## Outcome and exact source

The existing [PR #291](https://github.com/djshellshoxxx/p2p-offramp/pull/291) branch,
`integration/settings-endpoint-details-nov28`, was composed with current main without conflicts.
The feature remains a candidate: current hosted checks and the accepted D8 Tier B CodeRabbit/Qodo review are still required.

| Identity | Exact value |
| --- | --- |
| Previous PR #291 head | `502e6865fe975cad1bc744563378d0fd259d0e67` |
| Observed current main | `976ed3a5a4249029d5c8a44786fc6097a471044a` |
| Locally tested merge | `41a500a280fd4f990a2aaebd70ae849a65508f86` |
| GitHub source merge | `e7477ca4a0ae0c5d510de1d826ac95e15cc54717` |
| Identical complete source tree for both merges | `37a5f479361d1857cf91566f4db840985f64e62d` |
| Ordered parents for both merges | previous PR head, then observed main |

The GitHub source merge was reconstructed through the connected GitHub service after the native Git push lacked credentials. Its complete tree and ordered parents were read back and verified. The later checkpoint commit adds this document and three compressed browser logs with their index only; it does not change tested product, test, workflow or dependency content.

An independent engineering worker verified that all 12 original PR #291 changed-file blobs and all 10 incoming current-main changed-file blobs are retained exactly. The two change sets do not overlap. No production-code repair was necessary for this composition.

The original feature supplies optional, read-only endpoint origins through App → Settings. Origins remain masked until explicitly revealed for the same unlocked service and selection. Hidden, locked, replaced and retired sources cannot continue inspection; displayed origins do not grant route or spending authority. Default offline composition remains unconfigured and ReleaseEnabled=0.

## Executed qualification

The following results concern the source tree above. They are not inherited from the older PR body.

| Command or review | Observed result |
| --- | --- |
| Independent reader/details/panel/transport/locale regression selection | 33 passed; 0 failed, skipped or cancelled |
| `npm test` | 2,519 passed; 0 failed; 1 existing Foundry-dependent `cast calldata` comparison skipped; 2,520 total |
| `npm run typecheck` | All four TypeScript projects passed |
| `.venv-oracle/bin/python -m unittest discover -s scripts/tests -v` | 32 passed |
| `.venv-oracle/bin/python scripts/spec_audit.py --check` | 173 specifications inventoried; 0 broken links and no unindexed specifications; design-review status remains separate |
| `npm run check:boundaries` | Passed: 241 production source files, 149 modules visited from the core entry |
| `npm run test:build-policy` | 58 passed; 0 failed or skipped |
| `node apps/web/scripts/build.mjs` | Default static build passed: 12 files, 799,244 bytes; signed release and release acceptance false |
| `node --import ./scripts/test-support/register-tsx.mjs scripts/docs/validate.mjs` | Engineering consistency passed; semantic approval and publication remain false; six existing stale privacy-claim records remain explicit |
| Independent composition/privacy review | No actionable finding in the inspected source, ancestry, masking, selection ownership, normalization, expiry and retired-callback scope |
| `npm run test:locale:browser` after environment recovery | All 7 checks passed, including Settings endpoint lifecycle; 0 unexpected requests |
| `npm run test:web:browser` after environment recovery | All 5 constituent fixture scripts passed; each reports 0 unexpected requests |
| `npm run test:browser` after environment recovery | All 5 constituent scripts passed, including actual SIGKILL/reopen recovery at five interruption points and two-tab lifecycle |

The independent focused command was:

```sh
node --import ./scripts/test-support/register-tsx.mjs --test \
  packages/domain/test/privacy-view.test.mjs \
  apps/web/test/privacy-status-details.test.mjs \
  apps/web/test/privacy-status-panel.render.test.mjs \
  apps/web/test/privacy-status-transport.render.test.mjs \
  apps/web/test/privacy-status-locale.test.mjs
```

Environment: Node 24.22.3; Python 3.12.16; TypeScript 7.0.2; playwright-core 1.64.1.
The repository's hash-pinned Python closure was installed successfully:
cryptography 50.0.0, cffi 2.1.1 and pycparser 3.0.

## Browser qualification and retained earlier failures

**All three complete browser commands passed after the execution environment recovered.** Product and test sources were unchanged, and the restored browser executable was byte-identical to the earlier runtime. The final runs were performed sequentially.

- Locale/Settings: all seven success markers and the final result record are present. Endpoint masking, normalized origins, expiry, revocation, observer exhaustion, replacement, lock/rebind and unmount passed; monitored endpoint requests, sockets and storage operations remained zero.
- Emitted web: shell, trade review, encrypted saved reviews, testnet-build refusals and public QR fixtures all completed, each with zero unexpected requests.
- Core browser: encrypted IndexedDB/two-tab boundaries, module Worker runtime, content policy, abrupt-process-kill resealing and two-tab lifecycle all completed. Actual SIGKILL at 0/200/600/1200/3000 milliseconds left the source byte-identical and unlockable, with no partial destination. Those process-kill results are scoped to Chromium/Linux.

[Browser log index](../../evidence/settings-endpoint-qualification-20261202/index.json) records exact raw and compressed hashes. The logs are retained as:
[locale/Settings](../../evidence/settings-endpoint-qualification-20261202/locale-browser-after-recovery.log.gz),
[emitted web](../../evidence/settings-endpoint-qualification-20261202/web-browser-after-recovery.log.gz), and
[core browser](../../evidence/settings-endpoint-qualification-20261202/core-browser-after-recovery.log.gz).
An independent evidence reviewer confirmed all result summaries, source identity and the available locale/web archives; the core raw-log hash independently matches the archived source.

The system Chromium wrapper originally pointed to a missing binary. The pinned Playwright Chromium Headless Shell 156.0.8078.4 installer returned HTTP 403. A task-private `@sparticuz/chromium@158.0.0` installation, with install scripts disabled, supplied Chromium **158.0.8127.0**. Registry package integrity and the extracted binary were verified; plain repository Playwright launch used only its normal options plus the existing `--no-sandbox` argument.

- Executable SHA-256: `1f698044a68e18c1ce0cce74be25413f176806f19f15a44de5bb02cd578996af`.
- The package's blanket launch arguments were not used: they include web-security and site-isolation changes unsuitable for this qualification.
- Repository manifests, lockfiles, fixtures and browser assertions were unchanged.

Earlier product runs remain failed historical attempts:

| Run before the environment restart | Observed failure |
| --- | --- |
| Locale suite, concurrent run | Four initial layout/accessibility checks passed, then the page crashed at `clock.runFor` around line 183 |
| Core browser suite | The first vault fixture's page crashed during `page.evaluate` around line 66; subsequent scripts did not run |
| Emitted-web suite | The page crashed while waiting for the Trade review heading around line 193; subsequent scripts did not run |
| Locale suite alone with browser debug logging | Four initial checks passed, then the page crashed while clicking Create encrypted profile around line 215 |

The successful post-recovery runs do not establish the earlier crash cause. Neither a product defect nor an environment-only cause, OOM or SIGBUS was proven. The serial failure prevents attributing the problem solely to parallel execution. Debug output included a denied NETLINK socket and a GPU sandbox warning. The proposed isolated endpoint extraction and minimal runtime probe were never executed; the final result instead comes from the unchanged complete suites.

Physical-device/camera acceptance, actual 400% browser zoom, reviewed translation, assistive-technology acceptance and deployed-host security remain outside these tests. Touch was emulated; zoom coverage is the 320 CSS-pixel reflow simulation. Synthetic trading fixtures and local framing checks do not authorize trading or release.

## Setup failures and evidence limits

An initial workspace-capacity failure occurred before the broad tests started. Moving dependencies outside the checkout then caused the strict build policy to reject their external paths. Physical in-checkout dependencies were restored; the full Node suite, build-policy suite and default build were rerun successfully without source or policy changes. The initial failed Node run is not treated as a pass.

Pre-restart command logs were written to task scratch storage, which was lost during the execution-environment restart. Earlier non-browser results and failed attempts are retained here from completed tool output and the independent worker's report; their raw logs are not archived. All three final browser logs were captured after recovery and archived in this checkpoint. No formal signed qualification receipt is claimed. Preserve historical evidence and failures.

## Merge gates and next worker handoff

1. Refresh live main, PR #291 head, its actual proposed merge parents, current checks and review discussion. This checkpoint pins main `976ed3a5...`; a later main change needs its own composition review.
2. Use the retained final browser logs and the executed command results above. Do not repeat unchanged-source local suites as reassurance. Qualify a changed integration target when needed, and diagnose any renewed hosted/native failure without weakening assertions or disabling web security.
3. Require current-source hosted checks and the D8 Tier B **CodeRabbit or Qodo** review with findings answered before any PR #291 merge. This independent engineering review is not a replacement for that named gate.
4. Preserve `ReleaseEnabled=0`, the default unconfigured endpoint source, all existing branches and the frozen journal-v2 work. Do not deploy or enable real funds.
5. Continue the existing consolidation lanes without duplicating work: #245 is the docs/G12 aggregate and was still waiting on hosted checks; #296 retains its explicit written-owner-approval gate; #297 retains its named automated-review gate. Refresh those observations before acting.
6. A future composition with #258 must preserve both the App endpoint prop and its screen-count integration, plus both sets of locale/browser lifecycle assertions.

Resume on the existing #291 branch; do not create another branch or PR for this checkpoint.
