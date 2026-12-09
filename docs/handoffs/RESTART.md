# P2P Offramp restart — one EVM trade

**Current restart contract (2026-12-09):** the 2026-11-04 plan to merge the split stack #36 to #48 in order is
withdrawn. On 2026-11-18 the owner chose per-area extraction onto fresh branches from `main` instead
([gameplan](../consolidation/2026-11-18-branch-consolidation-gameplan.md)). The living disposition record is
[the consolidation ledger](../consolidation/LEDGER.md). Start new work from `main`, not from any stack branch.

- **`main`:** `121212e` (PR #284) when this was written. D8 still governs every merge: Tier C (contracts,
  signing, terms binding, vault crypto, recovery, registry trust, release verification) needs owner approval.
- **Decisions** ([index](../adr/ACCEPTED-DECISIONS-2026-11-04.md)): D1 and D4 to D9 are accepted; D7 was revised
  on 2026-11-18 (optional packages accepted, one package per PR behind its own boundary check). D3 Option A is
  merged. D2 (testnet trust root) stays proposed until the owner generates the key.
- **Split stack:** #36 merged. #37, #38, #39, #41, #44 and #47 are closed as superseded by `main`. The
  remaining stage PRs are historical donors; do not merge them. Where each area's work is now:

  | Donor | Area | Merged on `main` / still open (2026-12-09) |
  | --- | --- | --- |
  | #40 | EIP-1271, admission, signed updates | Merged: release-update modules. Open: #246 to #250, `x-update-browser` |
  | #42 | Web runtime and UI | Merged: #267, #268, #270 to #272, #291. Open: #237 to #239, #258, #269, `x-zoom` |
  | #43 | Native journey and retention | Merged: #257. Open: #254, `x-reconcile` |
  | #45 | Intake evaluations | Open: #155 |
  | #46 | Optional packages | Merged: privacy-policy (#284). Open: #224 to #226, #228 to #232 |
  | #48 | Execution evidence | Archive only; do not import `docs/execution` history |

  The `x-*` branches (prefix `claude/loving-einstein-xgzvdy-`) port the last three units that exist only in the
  stack: the release-update browser test, the real desktop-zoom harness and reconcile scenarios 4 to 6. #26 and
  #28 are the umbrella and repair donors for all of the above; #35 (journey F01, F03, F06) is a historical donor
  for the S07 work and stays Tier C.
- **Blocked:**
  - `build:testnet`: needs the D2 testnet key.
  - The Sepolia drill: no secrets are configured.
- **Provenance (informational):** retained branches and PR heads are provenance. This contract does not ask
  anyone to delete them; agent tokens get HTTP 403 on branch deletion and tag pushes in any case.
- **Environment notes:**
  - Prefix every command with `PATH=/opt/node24/bin:$PATH`.
  - Foundry and solc: install the checksum-pinned Foundry 1.5.1 archive and solc 0.8.30 static binary named in
    `.devcontainer/Dockerfile`, then set `FOUNDRY_SOLC` to that solc and `FOUNDRY_OFFLINE=true`.
  - Run a real `npm ci` in each worktree, and run one heavy gate at a time.

**Previous restart contract (2026-11-04, historical):** M-0 (land PR #26) was split, fixed and waiting on
the owner. Kept as provenance only; do not follow its merge order or next tasks.

- **`main`:** `e9b9db3`, unchanged by the 2026-11-04 run. Nothing was merged: the merge policy (D8) is
  undecided, and Tier C stages always need owner approval.
- **Repair lane:** [PR #28](https://github.com/djshellshoxxx/p2p-offramp/pull/28) (`claude/loving-einstein-xgzvdy`,
  head `830b7d2`) is PR #26 with the browser-test, Qodo 2, F04, F05 and Sonar fixes. Qodo 1 stays open
  pending D9.
- **Split stack (M-0):** [#36](https://github.com/djshellshoxxx/p2p-offramp/pull/36) to
  [#48](https://github.com/djshellshoxxx/p2p-offramp/pull/48), stages s00 to s12. Each one is a draft whose
  base is the previous stage. The top (s12, `cfe4287`) is tree-equal to PR #28's head plus the s00 trigger
  change. Review and merge in order. Once s12 lands, close
  [PR #26](https://github.com/djshellshoxxx/p2p-offramp/pull/26) as superseded.
- **Decisions:** [PR #29](https://github.com/djshellshoxxx/p2p-offramp/pull/29) holds packets D1 to D9 under
  `docs/adr/proposed/`. D8 (merge policy) and D9 (durable send marker) unblock the most work.
- **Parked:** [PR #35](https://github.com/djshellshoxxx/p2p-offramp/pull/35) (journey F01, F03 and F06) waits
  on D9. D7 recommends parking the optional packages in stage s10.
- **Blocked:**
  - The Sonar issue list: `sonarcloud.io` is unreachable from agent containers. To unblock, allow the host or
    export the issues for the stack PRs. The local stand-in is eslint-plugin-sonarjs plus jscpd, run on the
    lines each stage adds.
  - `build:testnet`: needs the D2 testnet key.
  - The Sepolia drill: no secrets are configured.
  - `test:zoom:browser`: needs trusted X11 tools.
- **Environment notes:**
  - Prefix every command with `PATH=/opt/node24/bin:$PATH`.
  - Install solc 0.8.30 as the verified static binary under `~/.svm`.
  - Use the Python 3.12 venv for the hash-pinned oracle.
  - Run a real `npm ci` in each worktree.
  - `scripts/docs/validate.test.mjs` fails only inside git worktrees.
  - All agents share one 14 GB memory limit, so run one heavy gate at a time.
  - Fetch `f25de72` before running the docs tests.
- **Next tasks:**
  1. Read the Sonar re-runs on #36 to #48. Fix what remains on the PR that owns it, then merge forward with
     the per-stage pattern: merge the previous stage, then commit the stage's own files.
  2. After the D8 decision, the owner reviews and merges #36 to #48 in order, then closes PR #26.
  3. After the D9 decision, implement the durable send marker (Qodo 1, PR #31 F02), then un-park PR #35.
     M-1 hygiene (formatter, CI speed, `CLAUDE.md`) follows M-0.

**Previous restart contract (2026-10-31, historical):** use the
[source-derived inventory](../execution/INCOMPLETE-WORK-2026-10-31.md) and
[coordinated prompt](../execution/AUTONOMOUS-NEXT-PROMPT-2026-10-31.md).
Compatible work was merged through `eaa1fe5`; the discriminator, provider-error,
registry, adapter/drain and full local EVM slices described below are historical
and must not be rebuilt from these old next-step instructions. Retain the dated
receipts as provenance. Production trust/approval gates remain closed.

Latest: [runtime discriminator fix](P2P_RUNTIME_DISCRIMINATOR_2026-10-27.md), source6e5c42f:35focused/571Node/eight gates pass. Next typed G16 result-only contract, no Worker/app enablement; compact full-source checkpoint links v25.

Latest: [actual adapter Worker qualification](P2P_ADAPTER_BROWSER_2026-10-27.md), sourceb91c459:51assertions/9schedules, eight affected gates,570Node. App boundary conditions remain unmet; synthetic messageerror only. Library v24 contains previous adapter source; next guarded checkpoint must preserve browser source.

Latest: [private MessagePort adapter](P2P_PORT_ADAPTER_2026-10-27.md), source2c04460:11adapter/84focused/570Node/7affected gates pass. Actual browser Worker adapter route still needed; Library v23 predates these local slices.

Latest: [reply/provider boundary](P2P_REPLY_PROVIDER_2026-10-27.md), sourcec57e5c8:101focused/six affected gates pass. Next private MessagePort adapter; no app/trading approval.

Latest reviewed control source f94cda226c5338ad82e9318b9a2ad05203195fa0: stateful-ack proxy reproduced and fixed;41focused/6affected gates pass. Existing adjacent check-reply parser same issue reproduced, not yet fixed; see P2P_CONTROL076_INTEGRATED_2026-10-27.md.

Latest: [control076 integrated](P2P_CONTROL076_INTEGRATED_2026-10-27.md), source975d1de:40focused/556Node/6affected gates pass; privateparser only, app/trading disabled. G15 source795ad07 in ancestry.

Latest: [G15 error boundary](P2P_G15_FOREIGN_ERRORS_2026-10-27.md), source795ad07:68focused/530Node/11gates pass. Control076 outer provenance confirmed; prepared tests next. Separate importKey provider-exception classification remains unverified.

## Latest control076 intake (not applied) — 2026-10-27

[Exact intake and next step](P2P_CONTROL076_INTAKE_2026-10-27.md). Runtime783f9e7 remains latest tested source. Proposal full raw/code hashes and dependencies verified; producer outerchecksum/version pending. Reviewed tests safely prepared, syntaxcheckonly. Both reserved files absent. Private prepared-test artifactlibfile_48c4612947b4819191bb878827903c75/v0; existingfullsourcev22unchanged. DisjointG15foreign-error-classification failure reproduced read-only, notfixed.

Private checkpoint delivered: sameLibrary **libfile_b5734354657c81919d25ed4930348dc9 v22**, file_00000000415881f9b5022919a626dfba;18,194,184bytes/SHA256 **f549356b76971865251f8075f8f724dcf842537fdff900e10f4b803075c76ca1**. Guarded21→22 succeeded; whole exactv21 retained. Tested source783f9e7d781310f73a5ad034d27c0bf4df44aefe, docs d0778fc3d3a48f3d0edae666fa78724822651b13/tree4eacbd3eb56b640b06b61624e99147d0ced442e0. ZIP/xattrs and full1,096tracked-file isolated base+patch bytes/executable modes verified; not Git-history/consumer download acceptance.11gates/527Node/65focused/168Workerassertions remain source783f-specific; following receipt commit docs only. Brokercontrol paths still assigned/untouched; no active proposal/inference receipt in this executor. No GhostPay/sourcepublication/CI/paidcalls/app/trading/provider enablement.

## Latest G11 byte-bound bugfix — 2026-10-27

Source `783f9e7d781310f73a5ad034d27c0bf4df44aefe`: reproduced oversized view/getter foreign-error defects fixed with intrinsic bounds/native copy/typed refusal.10G11/65focused/527Node/15policy and11requiredgates pass, actualWorker168assertions13schedules rerun. [Handoff](P2P_REGISTRY_BYTE_BOUND_2026-10-27.md). Brokercontrol schema assigned/untouched; no app/trading/provider approval.

Private checkpoint: sameLibrary libfile_b5734354657c81919d25ed4930348dc9 **v21**, file_00000000607881f9949c7879f56f2f0c,14,397,655bytes/SHA256 **dc548505d41a2f6b5d6c36b222123ccf9a805be159481e018ddf05dc911b40bd**. Guarded20→21 success; whole v20 retained. Source4e786571c38be3643f09c8e44a474027725c3952/docs6e1f315d0271a7dada4d72d37f3be0d1e2890e4e/tree83649147dc60db5a34f809d1f2bfc6c2e7dabaf5. Full1,064tracked-file source restore bytes/modes, ZIP and xattrs verified; not Git-history/consumer retrieval. This receipt commit is docs only. Registry reproduction remains unfixed in the package; next local slice can proceed independently of assigned brokercontrol files. No new source publication/CI/paidcalls/app or release acceptance.

## Latest actual Worker-message qualification — 2026-10-27

Source `4e786571c38be3643f09c8e44a474027725c3952`:168assertions/13real MessagePort/Worker schedules; logical disposal separated from actual drain.13required gates have pass evidence after correcting one preserved socket-path launch failure;522Node/73focused/types/build/browser gates pass. [Handoff](P2P_PHYSICAL_BROWSER_2026-10-27.md). Brokercontrol schema remains assigned/untouched. Next disjoint registry byteLength spoof/foreign-getter error reproduced, not fixed. No app/provider/trading enablement.

## Private checkpoint delivery — 2026-10-27

Tested source16c224c4aecc6cbff7a2d7428f46d148b4e0b246 and documentationb922a992925bd1a200d4db601eaca59e06fe6e45/tree8142262c08736d1f156993be4a5682514602f87f saved to same Library **libfile_b5734354657c81919d25ed4930348dc9 v20**, file_00000000fea081f9b47c7aa43965526a.10,687,703bytes/SHA256 **c7fae1a053ea30ae59840b7358fcc5263f9ea6379979f339949629da9b340893**. Guarded19→20 replacement succeeded; entire previousv19bytes/hash retained. Local bytes/xattrs/ZIPCRC and isolated strict base+patch reproduction of all1,018tracked file bytes/executable modes verified. Full target and exact base archives included. This is tracked-source recovery, not fullGit history or consumer download acceptance.

Fresh14gates/522Node/73focused/31host/26fuzz-selftests/4096seeded cases remain source16c-specific; no results transferred to this documentation-only receipt. Ready control-schema packet libfile_a0a59b3c56648191891511b047aa71d2/v0/25106bytes/SHA c11500f064b947670ab6381dfc4100a5e9e4ebe81b8e0e0e1d62c0f3468a8a43 remains unassigned/unexecuted; two absent new paths only. No active broker inference assumed. Producer/checkpoint receipt is docs/evidence/P2P_PHYSICAL_DRAIN_LIBRARY_RECEIPT_20261027.json. No GhostPay/publication/CI/paidcall/app/provider/release enablement.


## Latest qualification physical-drain milestone — 2026-10-27

Source `16c224c4aecc6cbff7a2d7428f46d148b4e0b246`: private physicalState/disposeAndDrain; actual settlement retains held ownership after logical disposal.31host/73focused/522Node/15policy/26fuzz-selftests and4096actual seeded cases,strict types/build/boundaries/native+emitted browser/specs,14runner suites pass/no skips or drift. [Handoff](P2P_PHYSICAL_DRAIN_2026-10-27.md). Node physical-API qualification only; no app/trading/audit/provider acceptance. Ready UNASSIGNED private control-schema packet libfile_a0a59b3c56648191891511b047aa71d2/v0; no duplicate broker task or GhostPay writes.

## Durable guarded-registry checkpoint — 2026-10-27

Private Library `libfile_b5734354657c81919d25ed4930348dc9` v19,7075467bytes/SHA256`29b6355fda04fe39b5a5facdb74a4d0afef7473d51fe373aae4ad9903c91b635`; producer/xattrs verified;955tracked-file/executable-mode restore verified, consumer transfer/full Git history unverified. Contains tested463c9d998ae8b25b7f4c18c36b083a97a07e1c3c/docs3f7adf5 and previousv18 intact. [Receipt](../evidence/P2P_PRIVATE_CHECKPOINT19_20261027.json). Physical-drain host/test paths still unchanged and broker-assigned; no local duplicate implementation or paid request. This receipt commit is outside its own archive.

## Latest G15→G11 composition milestone — 2026-10-27

Source `463c9d998ae8b25b7f4c18c36b083a97a07e1c3c`: original in-memory release proof→exact registry asset/releaseId→guarded immutable lookups. Nested-revocation review finding reproduced6RED/fixed; terminal extra-callback1RED/fixed. Fresh60focused/509Node/15policy/types/build/boundaries/native+emitted browser/spec gates and66G15assertions per document+Worker pass. [Handoff](P2P_G15_REGISTRY_2026-10-27.md). No app/provider/live/release approval. Physical-drain host/test files remain unchanged and parent-broker assigned; no duplicate local implementation.

## Durable G15 receipt / ready physical-drain packet — 2026-10-27

Private checkpoint `libfile_b5734354657c81919d25ed4930348dc9` v18,5271245bytes/SHA256`da59e701b860f62e54bd73db27ba0ec300f686c29cbcf7efb1d9533142c77185`; producer/xattrs and908-file tracked-source restore verified, consumer retrieval/Git history unverified. Contains tested9ea7b6cd030e7315e96ba76883c305a9c94ee539/docs5aa9ebf and previousv17 intact. [Receipt](../evidence/P2P_PRIVATE_CHECKPOINT18_20261027.json). Next source-pinned2-file qualification-only drain packet `libfile_5b55209cac4081919f21c645a07dc3f4` v0/46565bytes/SHA256`5b22a0a5fafea3b5f426a67c39890091fa176b7bea99f6e9ff3090c44f66a405` verified natively, ready/unassigned, no request or runtime/test execution. [Ownership/evidence](../evidence/P2P_PHYSICAL_DRAIN_INPUT_20261027.json). One integrator; read-only G15 reviewer finished; no paid calls or app/release/trading permission. This receipt commit is outside its own source archive.

## Latest G15 offline verifier milestone — 2026-10-27

Tested source `9ea7b6cd030e7315e96ba76883c305a9c94ee539`:38G15/59focused/492Node/15policy/types/build/boundaries/native+emitted Chromium/12Python/specaudit plus36G15assertions per document+Worker passed. One read-only reviewer finished, no concrete defect; original TS/library/cancellation failures retained. New native G15 purpose remains pending/blocked for release, verifier excluded from app. Nonempty deployment schema/locator/bootstrap/archive/install gates open. [Current handoff](P2P_G15_VERIFICATION_2026-10-27.md). Transport09 exact embedded-body hash verified; no runtime applied; next prerequisite is internal host physical-state/terminal-drain observation, not logical-close→Worker replacement.

## Private checkpoint and reuse intake — 2026-10-27

Private Library `libfile_b5734354657c81919d25ed4930348dc9` v17,3494511bytes/SHA256`79b19c885a47e90619981120957e50d169953c4ad1c85786cb1ac716443747f3`; producer/xattrs verified. Contains previousv16 intact plus source/archive32d5661 and full tracked850-file patch restore verified (not Git history or consumer download). Tested runtime78418e89b4844e420409e23c520c6d4d5ceeecd2,454 Node/15 policy and all recorded gates GREEN. [Receipt](../evidence/P2P_PRIVATE_CHECKPOINT17_20261027.json); [selective research intake](../reviews/REUSE_ADOPTION_2026-10-27.md). No external code/dependency imported; viem upstream text checked, exact current providers preserved. PRIVATE-TRANSPORT09 remains broker-owned; ordinary G15 signed-manifest engineering remains open.

## Latest exact artifact inventory milestone — 2026-10-27

Source `78418e89b4844e420409e23c520c6d4d5ceeecd2`: raw-byte identity plus `__proto__` omission/secret/case-collision fixes. Three new substantive RED cases (4 Node failures incl parent)→15 policy GREEN; fresh454 Node/types/build/boundaries/native+emitted Chromium/12 Python/173-doc audit passed. [Current handoff](P2P_ASSET_PATH_2026-10-27.md). PRIVATE-TRANSPORT09 broker review and future signed-manifest engineering remain separate; no app/trust/release enablement or dependency adoption.

## Latest raw-byte inventory milestone — 2026-10-27

Source `2327719605dfd8dd59b4a1d5a8e99761053509e4`: exact raw-byte hashes/counts fixed; 2 intended RED failures→9 policy GREEN; frozen454 Node, types/build/boundaries, native+emitted browser,12 Python and173-doc audit passed. See [handoff](P2P_ASSET_BYTE_2026-10-27.md). Next confirmed disjoint G15 issue: root `__proto__` path omitted (7 actual/6 reported); reproduce retained, not fixed. PRIVATE-TRANSPORT09 remains broker-owned; no authority or scope change.

## Next disjoint Codex product work

Sameexecutor ready/accessverified; preservedd759d0c53f7c274569cf410e17730521fadb6d37code. PRIVATE-TRANSPORT-CONTRACT09 isparentbroker-owned/assigned, no requestactiveclaim. Codexnext G15-ASSET-BYTE-INTEGRITY10: existingbuild.mjs hashes UTF8-decodedstrings; owned4bytefixture reported8bytes/wrongrawhash. Reproduced, notfixed/TDDpassed. Two build/policytest paths only; no G16 overlap/newcrypto/keychoice/appenablement. [Nextslice and1.1recommendations](P2P_NEXT_PRODUCT_SLICE_2026-10-27.md). No actualscopedeferralsapproved; canonicalleanplan unchanged.

Privateincrementalcheckpoint **libfile_b5734354657c81919d25ed4930348dc9 v16**,1885884bytes/SHA256 `5b682b4d43c5ae463572d7bc3687d58719e1ce1aac48ba980bf75317bccc4d5e`, producer/identity verified. ArchiveHEAD2a7674174a34f9fc69fd5d291dc2127629ab0d88 contains qualifiedsourceff2d7622d8032be87a6074c1299a09050b0a2d9d; entirev15intact. Three-file content patch forward/reverse verified, not wholeGitrestore; binaryconsumer retrieval unverified. Host isqualification-only/testlib, production/app integration stillgated. Nextreadyread-only09packet and fixedsourcefeature report included. Following receiptcommit documentationonly.

## Current qualified source and next ready review

Clean qualification source/evidence **ff2d7622d8032be87a6074c1299a09050b0a2d9d**, tree0949b76b911448c80e59cfc14d0e0136af9957e7; source is3qualificationoutputs includinghostunderwallet/test/lib, not production/app inclusion. Final7suites pass with preserved earlierfailures/interruption evidence; source/runtime scopes in [handoff](P2P_PRIVATE_HOST_2026-10-27.md). **Ready, unassigned in this executor:** PRIVATE-TRANSPORT-CONTRACT09 libfile_e3b70f50f2bc8191947db56eba32238bv0/39055bytes/SHA497160fe2d09266f4bff1453f2fe79808a6371c2f85619a125342f29e6c57288, complete native readbackverified. Exactnewhostsource+test/fixturedeltas; read-only review and minimumprivateWorker control/ack contract. No runtimepath reserved or newmodelcall inferred. No optionalpolicies/masterplan/publicfacade/financialscope. Await actual broker assignment/return; do not duplicate implementation.

## Latest HOST07 qualification milestone

HOST07 qualification-only host is in wallet/test/lib, with no public/app/productionhost export.3reproducedclock-seamdefects minimallyfixed;2proposaltestbarriers corrected and realbackendcompletion replacesfixedpolling. Final7existing-runner suites pass:60focused/454aggregate/5policy,root4+explicithelperstrict typechecks/build,boundaries49production19core,and238Chromiumassertions in eachruntime. Appgraphs/fuzz08/runner unchanged. [Detailed handoff](P2P_PRIVATE_HOST_2026-10-27.md). Originalfocusedtest was interrupted/toolterminal130, not a passed/completedtest; originalchildcleanup unverified, correctedboundedrun cleanupverified. All originalfailureevidence retained. Next exact prerequisite is review/contract for actualprivateWorker transport and productionboundary, no financial/trust choice or appinclusion. Both returnedmodelrequests terminal; no inferenceactive claim.

Currentownerfeature report is [fixedsource9ec33bc assessment](../reviews/FEATURE_STATUS_2026-10-27.md), private native libfile_c5fc139e90248191b96bf27de217d2f9v0/SHA3b906475aecede6e1944cac716c89d536565b84c507367bba33dc53bf66010d1.25–45%leanimplementation/55–75%remaining, explicitweights/limits. LaterHOST07work is excluded; no audit or release readiness inferred. Previousqueueentries below are historical.

Private incremental checkpoint **libfile_b5734354657c81919d25ed4930348dc9 v15**,1594875bytes/SHA256 `b44266d867eeb4a8fe7e51d06bfb3c0fdb885ecc69f7ff82c6c88095f1e98717` producer/identity verified. Contains archiveHEADd92f0792f38aa1a55f85301a0003425f643d64b9 and testedsource465ea63d5391bfd924f12bf8aa5d22119d1e6ede; entirev14retained unchanged. Two-new-file patch forward/reverse verified, not whole Git restore; binaryconsumer retrieval unverified. Following receipt commit is documentation only. See ../evidence/P2P_PARSER_FUZZ_LIBRARY_RECEIPT_20261027.json. HOST07 remains assigned/broker-owned; await exact returned artifact, no duplicate writes.

## Latest integrated seeded-fuzz milestone

**FUZZ08 integrated:** source465ea63d5391bfd924f12bf8aa5d22119d1e6ede/tree08e4618aab48aa78a14bc26714b5b696c85a9f7e.26selftests and actual existing-runner deepcampaign4096uniquev2cases(seed1592598566;1352valid+2744mutations;512/family;112mutationlabels) passed;0counterexamples/fail/skip/timeout/drift/remainingPID.3reproducedharnessdefects minimallyfixed, parser untouched.436aggregate/5policy/typesbuildboundaries recorded with exactsource snapshots. See [handoff](P2P_PARSER_FUZZ_2026-10-27.md). HOST07 remains broker-owned, no returned implementation assumed. No duplicate host/parser/runnercore work; await artifact. Current earlier pendingrunner/assignedfuzz notes below are historical.

## Current fuzz08 validation checkpoint

Returned proposal fully verified; tests-first23cases4pass19fail, original23selftests22pass1fail, added26cases22pass4fail. Three demonstrated harness defects minimally corrected; parser untouched. Final26selftests/256actualseededcases and singlecase replay passed;436aggregate/5policy/types+build+boundaries pass, app graphs unchanged. [Detailed handoff](P2P_PARSER_FUZZ_2026-10-27.md). Freezing source before existing-runner deep campaign; no new runner/core/host/browser edits. HOST07 remains broker-owned/assigned, no execution/outcome inferred here. Earlier states below are historical.

## Current broker ownership — assigned, not execution-confirmed

Parent confirms HOST07 assigned to Fable and seeded parser FUZZ08 assigned to Sonnet through the existing broker. No request/start/result evidence received here; neither is labelled active. Preserve all five reserved output paths, original packet bytes/hashes and acceptance gates. No duplicate implementation, parser or runner-core edits. Next host bridge depends on reviewed HOST07 contract; actual seeded runner adapter depends on validated FUZZ08 CLI/metrics. Await exact returned artifacts. See [ownership ledger](P2P_READY_HOST_FUZZ_2026-10-27.md). Earlier ready status below is historical.

## Latest ready broker preparation — 2026-10-27

Documentation-only on9efb421a6d22ec23312d6bd8ffb466f87103fb1c, runtime stilla9135412158144ff2ac01461bc77654c5fab38ca. **Ready:** HOST07 libfile_7bce3324aea48191a60e89287fd4b2ec v0 (private host2newfiles+isolatedfixture); **ready independent:** PARSER-SEEDED-FUZZ08 libfile_c2cf0593aa80819195ab8d021c9ffb58 v0 (2newtest/helperfiles). Complete native byte verification done. No assignment/request, runtime edit, test/build/campaign/paidcall or newworker inferred. [Ownership and gates](P2P_READY_HOST_FUZZ_2026-10-27.md), exact hashes/manifests in ../evidence/P2P_READY_HOST_FUZZ_20261027.json. Source/private checkpoint14 and runner unchanged; historical queue below superseded by this entry.

Private checkpoint **libfile_b5734354657c81919d25ed4930348dc9 v14**,1362952bytes/SHA256 `d6617f40ee54e735821aa0b1512e580339c792fa7fd02ea0d957f68a59f1b197`, producer save and local identity verified. Archive HEAD727659414df6b5433747e6319df262cea37c63b7 includes exact tested sourcea9135412158144ff2ac01461bc77654c5fab38ca and source-bound runner evidence; entire v13 archive retained. Three-file source patch forward/reverse verified, not whole Git restore; binary consumer retrieval unverified. See `../evidence/P2P_PRIVATE_PROTOCOL_LIBRARY_RECEIPT_20261027.json`. Following receipt commit is documentation only.

## Latest frozen source and runner checkpoint — 2026-10-27

**Integrated:** PRIVATE-PROTOCOL06 source/evidence `a9135412158144ff2ac01461bc77654c5fab38ca` /tree `6de276d73153fb373d0f414b018baf819830e026`;14RED→42focused/436aggregate/5policy GREEN; strict types/build/boundaries and206private Chromium assertions per runtime. No app inclusion. **Integrated runner demonstration:** verified shared63file helper,2existing P2P suites/49fixed regressions passed on clean a913541;0drift/fail/skip/timeout. See [runner handoff](P2P_SHARED_RUNNER_2026-10-27.md) and [protocol handoff](P2P_PRIVATE_PROTOCOL_2026-10-27.md). **Ready preparation:** next private host lifecycle boundary; no currently assigned model call or executable operation inferred. **Blocked/excluded:** app/provider/trading gates and missing seeded campaigns, not fixed by deterministic reruns. One integrator, no extra workers/calls. Earlier queue below is historical/superseded.

## Latest protocol integration — 2026-10-27

PRIVATE-PROTOCOL06 is locally integrated and verified:14RED failures→42focused/436aggregate/5policy GREEN; types/build/boundaries and206private Chromium assertions in each runtime passed. See [current handoff](P2P_PRIVATE_PROTOCOL_2026-10-27.md). Three targets exactly match verified broker proposal; no app/UI/authority inclusion. Shared runner artifact is returned and all63member hashes verified; P2P demo pending on frozen source, no second runner. No independent ready host packet until protocol contract is frozen. Earlier queue entries below are historical and superseded by this section.

## Current handoff first — 2026-10-27

Read the [current coordinator queue](SESSION_STATUS.md#current-coordinator-queue--2026-10-27). PENDING05 has now passed local validation from docs-only incoming `e43f371e2779640c9fd1751f15112b894a550ede` / proposal base `6519f05f71e31579d1c5caad206089d85c2824f8`. Verified source/evidence commit is `265851ff963d326cb36ee26d8297aaa932b4caf5` (tree `c579816c4fd30e38ec5418f780cd1a7c1b3aded2`); private source ZIPv13/receipt is recorded in SESSION_STATUS; code hashes/results are in [PENDING05 handoff](P2P_PENDING_METADATA_2026-10-27.md). Historical remote pointers below are not current publication evidence.

- **Integrated locally:** PENDING05 metadata minimization,38focused/422aggregate/5policy/types+build/boundaries and emitted Chromium acceptance; original3pass/2fail RED retained. Three target files match broker proposal exactly, existing regression/authority files unchanged. Only direct private-command metadata references are removed; full command posting and lifecycle/profile checks remain. No G16 app inclusion.
- **Assigned externally:** sole portable-runner worker/17adapter mappings. Await exact verified returned artifact/interface before configuration, then coordinator reconciles its6519source pins and validates P2P; no duplicate runner. IDB301s timeout produced no report, not reviewed/retried. Seeded feedback-driven campaigns remain unexecuted/missing here.
- **Assigned to existing broker, not execution-confirmed here:** private G16 request/reply schema + isolated-fixture packet `libfile_a575afd14b888191aa86389b05d9bec2` v0/SHA256 `f45eddaf2f2650a51212f5aba0dae5dd9f12e044abcd460604cf50b052018bd3`, source basea74ff8ba5a29d958e026f6727e1ec999d22dfa5c. Its two absent schema/test paths and g16-browser fixture are reserved; do not implement or duplicate the proposal. Await request/outcome evidence before active status. Next useful Worker job/host preparation depends on the returned reviewed protocol. Documentation only here; actual host/job cancellation, application/UI/provider/native-primitive and trading gates remain closed. No alternate state engine, runner duplication or financial/trust choice.
- **Authority:** preparation timers govern their own work only; separate owner-authorized development retains its scope. Neither permits denial bypass, source publication or live funds. Preserve client-side architecture, ReleaseEnabled0/connectOrigins[], original checks/failures and the one shared broker ledger.

## Historical restart notes — retained unchanged

**Latest local follow-up, 2026-10-26:** source/evidence `163d05ac445aab36e0f7b04f1feaa410309917b3` records scoped G16 provider review; read the final SESSION_STATUS section and `../reviews/G06_UPSTREAM_REVIEW_2026-10-26.md` before older pending-evidence notes. Two public-data provider entries accepted; four other entries remain pending. No runtime capability or release enablement. Reuse inventory and exact file identities are retained in `../reviews/REUSE_INVENTORY_2026-10-26.md` and `../evidence/REUSE_FILE_IDENTITIES_20261026.json`.


**Local continuation, 2026-10-26:** preserve branch `work/p2p-restore-commit-reconciliation-test-2026-10-26`, tested source `e35fdb08745783686fbb7733953e7bd8d758f227` and its following documentation commit. Read the latest [SESSION_STATUS](SESSION_STATUS.md), [G16 review](../reviews/G16_2026-10-26.md) and [G06 evidence](../reviews/G06_QUALIFICATION_2026-10-26.md) before the historical PR pointers below. Current work is local only, with wallet/crypto test-only and release disabled. Independent vectors, 341 passing unit tests and two reproducible offline builds do not authorize live trading or close the remaining provider/trust evidence gates.

**2026-10-24 UTC.** Start here before the historical [next-agent prompt](NEXT_AGENT_PROMPT.md). Work follows the GhostPay core milestone. This handoff grants no implementation, push, merge, trading-enable, release or deployment authority; follow the active owner task and supported access.

## Read and verify

1. Confirm `djshellshoxxx/p2p-offramp`, current refs, concurrent authors/work and applicable repository instructions. The owner continuation branch was PR #5 `claude/adoring-wozniak-850ue6` at application checkpoint `a606743d4f417ee37158e69292ea0395b55b5675`.
2. Preserve the stack: PR #5 targets PR #4's `work/p2p-client-shell-2026-10-24` (`8a88d11d8e419cd402b28428947e8fe4fbcfe893`); PR #4 targets `main` (`28bc32f1c8ea98d6216b2e1509b1fb5e3374bcfa`). Neither app PR was merged at this checkpoint. The lean-docs PR targets PR #5's continuation branch, not main. Review application changes separately; do not merge them just to expose documentation.
3. Read [lean scope](LEAN_RELEASE_SCOPE.md), [SESSION_STATUS](SESSION_STATUS.md), [client-shell handoff](../HANDOFF-2026-10-24-CLIENT-SHELL.md), [work plan](../WORK-PLAN-2026-10-24.md) and [client-side ADR](../adr/ADR-CLIENT-SIDE-2026-10-24.md). Historical tests do not qualify a later source or close new cases.
4. Obtain the owner-supplied private review packet through the executor's supported channel before detailed reproductions. Do not assume automatic Claude access to private Library items, chats or local preparation paths; do not publish detailed unverified findings.

## First milestone and dependencies

Establish G09 durable-result/no-op-preflight acceptance, then source-bound G03 recovery/resealer reconciliation and typed quota behavior. Reproduce assigned cases on the exact source before the smallest authorized fix.

Preserve cap 16, exact persisted-envelope comparison, fresh-key recovery with the source retained, interrupted-resume and cross-tab cases. Never use source deletion/overwrite or a capacity increase as a shortcut.

Then complete approved G11/G15 registry/manifest trust → G16 signed terms → wallet/escrow/offer exchange/trade UI → a two-party local/test EVM trade and recovery proof. Keep `ReleaseEnabled=0` and `connectOrigins: []` until the applicable prerequisites and authority exist. The shell remains an offline foundation preview, not a working off-ramp.

Use existing validation commands/gates in SESSION_STATUS and repository instructions. Distinguish historical evidence, focused checks, full reruns and skipped/blocked gates; documentation checks are not full application tests. Record SHA, changed files/functions, exact commands/results, independent review, unresolved cases and next unreviewed area at each authorized milestone.

Do not merge the custodial-ledger branch, force-push, release, deploy or use production funds. Inspect workflow side effects and read back remote hashes before claiming any authorized publication succeeded.

Private checkpoint libfile_b5734354657c81919d25ed4930348dc9 v23/file_000000003a0481f9ba2daa0f6572bf53,22209236bytes/SHAa1e05923988bab4bac9e28ff8afed1100f4b8d7a68868015af78f03f2d1d2395. Guarded22→23, priorv22 whole; full1177tracked bytes/modes restored locally, no Githistory or consumerretrieval proof. Sourcef94cda226c5338ad82e9318b9a2ad05203195fa0/docs23bf2d10bee2700c8354d1ff55eb7491a6378f4b. Next existing check-reply changing-discriminator bug reproduced but notfixed; separate G15importKey foreignprovider error concern unverified. No app/trading/provider acceptance.

Private checkpoint delivered: libfile_b5734354657c81919d25ed4930348dc9 v24/file_000000006b2481f9853054d5bfdcec60;26360910bytes/SHA256 ad7aedb22eef496bca2ccaca54d2dfb401b25ec3eace82dac4d6a4114e91fd41. Guarded23→24, whole v23 retained. Source2c04460/docs5d51da1; isolated1231tracked bytes/modes restored, no Git history or consumer retrieval claim. Artifact is below direct-transfer50MiB limit. The next browser Worker adapter fixture remains separate from app integration.

Private checkpoint delivered: libfile_b5734354657c81919d25ed4930348dc9 v25/file_00000000cc2081f995026ed6c68d3c55;30581181bytes/SHA256 680b6e8a6ec112a3ee580d0c61d3abe2121b46d43744bc5ea595351197fc3a05. Guarded24→25, whole v24 preserved. Sourceb91c459/docs1214034;1259tracked-file bytes/modes restore and ZIP/xattrs verified, not Git-history or consumer retrieval. This receipt is docs only. App boundary prerequisites remain unmet; no release/trading/provider approval.
