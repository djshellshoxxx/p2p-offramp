# Explicit native journal migration and cancellation retention

The native client supports a versioned journal with immutable reservation
identities. The owner accepted this policy direction on 2026-11-28; the
[design and acceptance criteria](../../../docs/engineering/SOLANA_CANCELLATION_RETENTION_PROPOSAL_20261127.md)
remain the implementation contract. The isolated localnet application offers an
explicit per-trade upgrade using this API.

## Compatibility and user choice

An unmigrated v1 journal retains its current format and capacity behavior.
Opening a profile, restoring a backup and preparing a transaction do not migrate
it. Migration is a separate per-trade confirmation that preserves every existing
intent field, signature, send marker, outcome and original profile ID.

Before confirmation, the host must explain that older native clients cannot
recover the migrated journal and that subsequent explicit preparations may
retire narrowly eligible cancellation history when full. Keep encrypted-backup
export available. A backup preserves the payload; it does not make an older
native reader understand v2. The permanent vault locator remains unchanged, so
older native code refuses the version instead of seeing an empty parallel journal.

## Host API

1. Call `client.journalState(trade)` to inspect the version, revision, migration
   capability and current entries. Each v2 entry includes its complete identity.
2. Call `client.prepareJournalMigration(trade)` only for an explicit migration
   request. Display the returned trade binding, record count, version change
   and `requiresUpgradedReader` consequence, plus the history-retention policy.
3. In the user's confirmation handler, call
   `client.confirmJournalMigration(review.value)` with that exact opaque review.
   Copies and serialized objects have no authority. Confirmation is one-shot
   and checks the captured revision and profile before its atomic commit.
4. Reload state after completion. On conflict, reopen and reconcile; on an
   uncertain result, inspect durable state explicitly. Do not automatically
   retry migration or open a wallet request.

These three methods make no RPC or wallet calls. A port without the migration
capability reports it unavailable; the host must not simulate migration with
ordinary writes. Unlock and restore retain their existing recovery behavior.

## Reservation and rebuild identity

Every v2 reservation has a generation allocated from the embedded trade revision.
The identity also binds the trade, original profile and random intent ID. Updates
retain this captured identity while refreshing only the expected write revision.
A later record with the same random ID is a different reservation.

For an explicit v2 rebuild, select a dropped predecessor from a fresh
`journalState` result and pass its complete `identity` as `rebuildOf`. The existing
string form remains available for v1 only. Do not replace an old handle's
generation by looking up its random ID in a newer snapshot. Migration assigns
registration identities, so generation order does not describe historical time.

Migration invalidates this client's earlier transaction reviews. Cross-client
identity changes detected before dispatch refuse continuation. Vault state and
network dispatch are separate operations: migration cannot revoke an already
initiated broadcast. Durable signed records and markers remain for reconciliation;
no migration or recovery step automatically resends them.

## Retirement and backup limits

The journal keeps at most 32 entries. Only a new explicit v2 reservation at
capacity may retire one cancellation in the same atomic write. Eligibility
requires current-profile provenance, no stored signature, marker or outcome,
no replacement relationship, and no role as the latest record for its action.
Null stored signature does not prove that a wallet never produced one.

Migration itself removes nothing. Protected-only saturation, counter exhaustion
and encoded-payload limits refuse admission. There is no growing retired-ID log,
counter reset, generic deletion or background cleanup.

Fresh-key restore preserves generations, the embedded revision, complete
predecessor references and all intent fields. The outer vault revision resets
and the destination profile changes; restored history remains foreign and cannot
qualify for local retirement. The design does not provide an external high-water
mark surviving arbitrary same-profile storage rollback.

The upgraded pure recovery-summary reader recognizes v2 without exposing
generation, provenance, message bytes or replacement metadata. It still emits
an unverified offline hint and grants no transaction authority. An empty migrated
journal has no hint and remains counted in the opaque/unsupported total.

## Localnet application controls

In the saved proposal or escrow settlement section, **Review journal upgrade**
opens a separate review for one trade. Check the network, deployment, terms
hash, record count and revision. **Back up before upgrade** exports the
existing encrypted profile. Older readers cannot open the upgraded journal.

**Cancel journal upgrade** leaves the journal unchanged. **Confirm journal
upgrade** performs one local compare-and-swap. A review lasts at most 30
seconds and cannot coexist with a transaction review. Only the Worker holds
the native handle. The document receives a bounded display and a one-use ID.
Locking, changing profile or wallet, expiry and disposal retire the review.
Reopen the vault after an uncertain write to inspect the stored version.

The Worker updates its private journal view without refreshing chain state.
The upgrade creates no wallet grant and makes no RPC call. It preserves
outstanding signatures, including signed cancellations from older builds.
Those signatures require reconciliation before another transaction can be
prepared. Migration reserves the revisions needed for those observations.

When a dropped transaction is rebuilt, the private localnet view passes the
complete captured identity for v2 or the legacy intent ID for v1. The Worker
compares it with the current journal before preparing the transaction. A
replacement requires its own explicit review and confirmation.

Run `npm run test:solana:restore:browser` with the configured Chromium
executable to exercise the compiled document and Worker. The diagnostic
upgrades a populated journal in encrypted IndexedDB, exports it and restores
it with a fresh key. The script checks that cancellation preserves the
original row, that every intent survives migration, and that the browser
issues zero RPC requests and wallet prompts. Native validator qualification
has a separate gate.
