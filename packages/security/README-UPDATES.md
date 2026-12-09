# Opt-in supported asset updates

## Consolidation scope

The November 19 extraction preserves the internal controller, bounded HTTP reader,
origin-local rollback store, and parser-only helpers from historical PR #81
(`a45e932a37153590bc329c1e9012cf18e37fe12c`). It also carries the malformed-envelope
repair `f5b12c6a4a6e59a28b5f522d868bc0c90a4e6532` and fixes failed/blocked IndexedDB
open retry and terminal-close handling. Current source and tests use the existing
transport broker without changing its policy or error types.

This is an internal implementation, not a completed application update feature.
The historical native-browser composition remains in its original branch. No
update UI, trust key, endpoint, gateway or navigation capability is registered by
this extraction, and no public facade export is added.

The generation 9 prerequisite adds current-profile backup verification to the
existing private application runtime. `AppServices.verifyBackup(bytes, passphrase)`
asks the Worker to authenticate the complete file through the maintained
`EncryptedVaultService.verifyBackup`; it returns only the existing scalar receipt.
`AppServices.checkBackupVerification()` freshly checks the persisted vault revision
and returns the Worker-owned fact or `null`. Neither command accepts an imported
receipt or a readiness flag. The fact is tied to the exact selected handle,
generation, profile and revision, and is cleared by a new verification attempt,
saved-review/favorite/template mutation attempt, lock, replacement selection,
timeout or disposal. Export and restore do not create a verification fact.

The document clears its owned verification request copy after `postMessage` has
synchronously cloned it; the Worker clears its separately parsed copy when
dispatch ends, including early refusal. Caller bytes are unchanged. This is
owned-copy cleanup, not a claim to erase all browser or JavaScript string copies.
This prerequisite adds no update UI, trust configuration, transport grant,
navigation adapter or wallet owner. The historical browser harness has since been
restored on the current runtime as a local qualification only; see
`npm run test:updates:browser` below.

## Optional review interface

Generation 13 adds `apps/web/src/ui/SignedUpdatePanel.tsx` and an optional
`AppProps.updates` injection. Settings displays the panel with `controller:null`
by default: it shows an unconfigured explanation and a disabled check button.
There is no default updater construction, discovery, trust configuration or
navigation. `packages/security/update-view.ts` exports only the existing
controller/review types, with no executable export. Actual default document,
vault-Worker and QR-Worker build graphs contain no updater constructor, HTTP
reader or accepted-release store.

An explicitly supplied, trusted controller supports a user-requested check,
complete public identity review, consent and a separate confirmation click. The
panel retains the exact opaque candidate; it does not reconstruct one from the
displayed manifest, import JSON, accept a backup receipt or create a wallet lease.
It shows current/candidate manifest and key fingerprints, release sequence,
source commit, predecessor, schema range, every asset identity, the full
destination as text, absent signed human release notes and origin recovery
requirements. No candidate destination becomes a link.

Explicit discard, document hiding, pagehide, controller replacement and unmount
retire the UI request and call the supplied controller's cancellation method.
Late results cannot repopulate that review. The caller owns controller disposal
and must supply an exclusive consumer. The UI does not cancel merely because a
profile becomes locked: acceptance intentionally locks its own selection, whose
exact ownership must be established by the controller's runtime lease. Real
gesture, fresh backup, exclusive physical wallet, transport and navigation
authority remain the constructor composition's responsibilities.

Ordinary synthetic-controller UI checks and the default static build qualify
only this interface. Generation 22 supplies the runtime-owned lease below,
completing the specific prerequisite recorded in the
[generation 10 report](../../docs/engineering/SECURITY_REVIEW_UPDATER_COMPOSITION_GENERATION10_20261120.md).
Its historical browser adapter was not revived. Configured application updates
and native origin transitions still require their own composition and qualification.
See the [generation 13 UI report](../../docs/engineering/SIGNED_UPDATE_UI_GENERATION13_20261120.md)
for that interface's source, commands and limits. F24 remains partial and trading
remains disabled.

## Runtime-owned backup selection

[`AppServices.captureBackupSelection()`](../../apps/web/src/app-services.ts)
returns an opaque, frozen lease for the currently unlocked selection, or `null`
when no selection can be captured. Its four methods expose neither the Worker
handle nor the private lifecycle identity owned by
[`AppRuntime`](../../apps/web/src/runtime/app-runtime.ts).

| Method | Contract |
| --- | --- |
| `current()` | Reports ownership of the captured selection or its own successfully acknowledged locked state. It is false while that acknowledgment is pending and supplies no backup-freshness proof. |
| `requireVerifiedBackup(signal)` | Freshly checks the existing Worker-owned verification and persisted revision on every call, while the captured profile remains selected. It accepts no receipt or readiness flag. |
| `lock(signal)` | Performs one owned lock and awaits its exact matching acknowledgment. Cancellation retires the lease while an already dispatched lock drains; it does not undo that command or manufacture success. |
| `dispose()` | Idempotently retires the lease without sending a vault command. |

An admitted `unlock` or `create` retires earlier ownership before its reply,
including a same-profile reopen or an eventual refusal. Another lock or another
lease's lock cannot become this lease's transition. Runtime invalidation,
timeout, closure and disposal also retire ownership; late replies cannot revive
it. The existing `selectionScope()` UI counter is unchanged and is not used to
attest lock ownership. Export, restore and successful locking do not establish
backup verification.

The facade's `AppBackupSelection` structurally matches the internal
[`UpdateBackupSelection`](src/release-update.ts) contract. Trusted composition
can supply `backup: { capture: services.captureBackupSelection }` directly;
no additional production adapter is needed. This binding provides only the
backup-selection port. It does not construct an updater or supply compiled trust,
origins, transport grants, physical-wallet ownership or navigation authority.

## Internal controller

This internal G15 controller implements local update discovery and explicit origin
transition for the existing asset-only manifest/locator profile. Its constructor
remains absent from the public security facade, default application graph,
public runtime protocol and enabled trading configuration. Default `trust:null`
returns `untrusted/UNCONFIGURED` without
inspecting source ports, fetching, requesting a route or opening accepted storage.
There is no trust/route registration setter.

Contracts: common content-addressed release manifest and G15 IPFS origin/update
policy in `00_PLANNING_AND_THREAT_MODELING/feature_0.3_system_integration/`, actual
G05 broker and T34 current-backup check. Nonempty deployment manifests, key
rotation, archive extraction, installation and bootstrap trust are unsupported.

The two `readUntrustedRelease*` helpers reuse the existing strict parsers only to
schedule bounded reads. They register no live proof and authenticate no key, CID
or executable. Publication requires `verifyRelease` over the complete exact asset
set, then `verifyReleaseLocator` against that SAME identity-branded live manifest
and signer. Outputs retain `releaseEnabled:false/deploymentsVerified:false`.

## Capabilities and bounds

`createAssetUpdateController` takes compiled trust, exact source address mapping,
actual `SessionTransportPolicy`, fetch, accepted store, owner/gesture, current
backup and physical wallet leases, navigation and clocks. These are trusted local
code, never imported configuration or a sandbox for compromised same-origin code.
No production source, gateway, issuer or key is selected. URL naming is constructor
configuration, not a new unsigned feed or signature format.

Every GET needs an existing update/read grant and exact expectedURL capture. The
generic 64KiB driver is unchanged. The new reader omits credentials/referrers,
rejects redirects/response-URL changes and checks declared/streamed byte counts and
at most16,384 reads/request. G05 supplies each30-second deadline. A stricter local
120-second aggregate deadline covers the complete check/accept attempt; monotonic
guards enforce it even if timers are delayed. No retry or route fallback.

Manifest<=1MiB, locator<=4KiB, each detached envelope<=4KiB (local defensive cap),
assets<=10,000 and complete asset bytes<=256MiB. Each asset fetch is bounded by
its index length before full verification. Retained assets total at most256MiB
plus bounded metadata. Assembly and verifier copies can approach twice that total;
these are owned-byte/count bounds, not JS heap/RSS/CPU/mobile feasibility claims.
Native response allocation may precede validation. Owned retained copies are
cleared; universal erasure is not promised.

One module-owned physical admission covers all controller instances per document,
before callbacks. Cancel can return early, but ignored fetch/read/storage retains
the slot until actual drain. No hidden queue. At most one opaque candidate is
retained; JSON/clones/imported `verified` flags and adjacent keys cannot accept it.
Original verifier leases expire/revoke normally.
Jobs and live proofs also bind the exact broker generation. A mode/route change
during an await or between discovery and acceptance requires a new check. Native
browser navigation is unsupported in strict mode until a separately reviewed
private-navigation profile exists; acceptance refuses rather than falling back
to a direct navigation. Discovery itself still uses the actual G05 policy.

## Floor and transition

`IndexedDbAcceptedReleaseStore` uses public origin-local
`p2p-offramp-accepted-releases`, separate from the encrypted vault so accepting a
floor does not invalidate a backup revision. Internal record:
`{v:1,channel,keyId,sequence,manifestSha256}`. The channel/compiled-key namespace
has one strict-durability atomic read/compare/write transaction. Same digest at
the same sequence is idempotent; malformed/foreign/lower/conflicting state refuses
without reset. Missing state means fresh-origin uncertainty. Effective rollback
floor includes the authenticated installed release. Another origin's maximum is
not known automatically.

A failed or blocked open is evicted only from its own connection slot, so a later
explicit operation can retry after remediation. A late result closes itself and
cannot replace a newer connection. Terminal close rejects pending open callers,
aborts active transactions and closes native connections that arrive afterward.
These paths do not clear or rewrite the accepted rollback record.

Review includes current/candidate fingerprints, sequence, source commit,
predecessor, storage schema, asset identities, destination and recovery need.
There is no signed human release-notes field, and the view states its absence.
Target must be the verified CID's subdomain under the exact compiled HTTPS
gateway/root, without credentials/query/hash; no path gateway or fallback.

Acceptance needs a real gesture, exact candidate, compatible schema, exclusive
physical wallet lease and actual current T34 backup. The backup port captures the
runtime-owned selection described above. The controller calls its fresh
verification before and after the durable floor write, then requires ownership
after its exact lock acknowledgment. Neither a supplied receipt nor the UI scope
counter substitutes for those checks.
The separate owner tracks document/trust/config lifetime; cancellation stays fatal.

Wallet owner returns no lease while any actual provider promise physically waits,
including after logical abort, and blocks new prompts while leased. It disconnects
the actual owner. No public pending-state setter exists. Wiring a common owner
into a future enabled trading App is separate; default App has no such wallet.

Persist floor BEFORE navigation; recheck owner/backup/wallet around awaits, then
lock/disconnect and open only the verified public URL. Failure/cancellation after
a durable write retains that floor, with no rollback/automatic retry. No profile,
passphrase, key, receipt or session transfers via URL/postMessage/clipboard. New
origin starts locked/disconnected and recovery is explicit with fresh keys.
Reconciliation never automatically submits a transaction.

## Local verification

```sh
node --import ./scripts/test-support/register-tsx.mjs --test packages/security/test/release-update*.test.mjs packages/security/test/release-manifest.test.mjs packages/security/test/release-locator.test.mjs packages/security/test/release-registry.test.mjs
node --import ./scripts/test-support/register-tsx.mjs --test apps/web/test/signed-update-ui.test.mjs
node --import ./scripts/test-support/register-tsx.mjs --test apps/web/test/runtime-backup-selection.test.mjs
npm run typecheck
npm run check:boundaries
npm run build
```

Current focused tests use the real transport broker and release verification with
synthetic signed fixtures. IndexedDB lifecycle tests model native event ordering;
they do not claim a real browser or native database execution. They cover retry,
late blocked success, disposal, fixed errors, unchanged rollback state, CAS
idempotence/conflicts, monotonic sequence and strict transaction durability.

Generation 22's runtime lease was independently reviewed at
`44b0caef274e52632b509a23c7f1b7c9410c0568`. Its
[dedicated Node cases](../../apps/web/test/runtime-backup-selection.test.mjs)
exercise ownership and cancellation, including the maintained Worker endpoint,
encrypted vault and backup services through an in-process port and local store
fixture. These checks qualify the runtime prerequisite; they do not establish
native Worker/IndexedDB execution, physical-wallet or device acceptance, or a
configured application origin transition. The default App still supplies no
configured updater or production trust/origin inputs; `ReleaseEnabled=0` remains.

`npm run test:updates:browser` restores the local HTTPS harness
(`scripts/test-release-update-browser.mjs` and its fixture) on current APIs. In
Chromium, over loopback with an ephemeral SPKI-pinned certificate and release key,
it runs the actual controller, HTTP reader, G05 broker, native IndexedDB floor,
AppServices with their vault Worker and the EVM adapter around a held synthetic
EIP-1193 provider. Each served fault is refused for its expected reason with the
floor left empty: a one-bit change to every signed candidate asset in turn,
including the JS entry, the vault Worker and the wallet registry; a corrupted
manifest signature or foreign manifest key; and a locator with altered bytes, a
corrupted signature, a signature under the manifest domain, a foreign key, or a
valid signature over a changed digest, channel, sequence or time binding. In five
two-document floor CAS rounds, both documents queue their transaction from the
same expected row behind one held read/write transaction; after its release,
exactly one writes. It also covers the runtime backup lease, and, before one real
cross-origin navigation, wallet disconnect, a profile lock the vault Worker
acknowledged while the captured lease stayed current, and a committed floor; the
accept then resolves successfully. Fresh-origin restore follows. It qualifies no
production trust, route, gateway, physical wallet, device, UI or configured
application update.

Distinct exact-source review remains required. No first hostile visit, production
trust/source/route/wallet integration, nonempty deployment wire, archive,
rotation, actual IPFS pin/retrieval, supported physical device or configured
application update operation is qualified. Trading stays disabled.
