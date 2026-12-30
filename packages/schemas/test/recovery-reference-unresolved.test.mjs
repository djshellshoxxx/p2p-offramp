import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeIntentPayload, parseRecoveryReferenceExportBytes, parseRecoveryReferences, parseRuntimeMessage, projectRecoveryReferences } from '../index.ts';

// L11-4: a public recovery reference says which stored submissions may be live, and never lets that warning disappear.
const V1 = 'p2p-offramp/offline-recovery-references/v1', V2 = 'p2p-offramp/offline-recovery-references/v2';
const LOCAL = 'a'.repeat(32), OTHER = 'b'.repeat(32), HASH = `0x${'cd'.repeat(32)}`;
const binding = { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' };
const intentId = n => Buffer.alloc(32, n).toString('base64url');
const intent = (n, change = {}) => ({ version: 2, intentId: intentId(n), binding, account: `0x${'12'.repeat(20)}`, action: 'release', state: 'broadcast-unknown',
  walletGeneration: 0, expectedEscrowState: 'funded', preparedRequest: 'PRIVATE_CALLDATA COUNTERPARTY_NAME PAYMENT_TEXT CHAT_LINE',
  submission: { chain: 'evm', hash: null, nonce: '7' }, replacementOf: null, createdAt: 3, updatedAt: 9, sendMarkedAt: 5, originProfileId: LOCAL, ...change });
const v1 = value => { const { sendMarkedAt, originProfileId, ...rest } = value; return { ...rest, version: 1 }; };
const record = (value, n = 1) => ({ id: n.toString(16).padStart(32, '0'), kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(value) });
const project = (values, profile = LOCAL) => projectRecoveryReferences(values.map((value, i) => record(value, i + 1)), 0, 4, profile);
const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const exported = (page, change = {}) => ({ format: V2, authority: page.authority, localSnapshotRevision: page.revision, items: page.items,
  evidenceScope: 'listed-items-only', unresolvedSubmissions: page.unresolvedSubmissions, ...change });
const hashed = hash => ({ submission: { chain: 'evm', hash, nonce: '7' } });

test('each marked, unsettled EVM intent is listed with its action, chain, known hash and the no-resend rule', () => {
  const page = project([intent(1), intent(2, { action: 'fund', expectedEscrowState: 'absent', state: 'pending', ...hashed(HASH) })]);
  assert.deepEqual(page.unresolvedSubmissions, [
    { recordId: '1'.padStart(32, '0'), intentId: intentId(1), chain: 'evm', action: 'release', storedState: 'broadcast-unknown', chainReference: null,
      sendMarker: 'recorded', mayHaveBeenSent: true, resend: 'never' },
    { recordId: '2'.padStart(32, '0'), intentId: intentId(2), chain: 'evm', action: 'fund', storedState: 'pending', chainReference: HASH,
      sendMarker: 'recorded', mayHaveBeenSent: true, resend: 'never' }]);
  assert.ok(Object.isFrozen(page.unresolvedSubmissions) && Object.isFrozen(page.unresolvedSubmissions[0]));
  for (const state of ['confirmed', 'reorged', 'expired']) assert.equal(project([intent(1, { state, ...hashed(HASH) })]).unresolvedSubmissions.length, 1, state);
  for (const state of ['finalized', 'failed', 'replaced']) assert.deepEqual(project([intent(1, { state, ...hashed(HASH) })]).unresolvedSubmissions, [], state);
});

test('a missing marker is never read as proof that nothing was sent unless the open profile wrote the record', () => {
  const unsent = change => intent(1, { sendMarkedAt: null, ...change });
  const markers = (value, profile) => project([value], profile).unresolvedSubmissions.map(entry => entry.sendMarker);
  for (const state of ['prepared', 'failed']) {
    assert.deepEqual(markers(unsent({ state }), LOCAL), [], state);
    // A restored copy, or a caller that does not say which profile is open, can predate the send.
    for (const profile of [OTHER, null]) assert.deepEqual(markers(unsent({ state }), profile), ['not-recorded'], state);
    assert.deepEqual(markers(v1(intent(1, { state })), LOCAL), ['not-recorded'], `legacy ${state}`);
  }
  // A v1 record has no marker field, but the state itself is the durable marker.
  assert.deepEqual(markers(v1(intent(1)), LOCAL), ['recorded']);
});

test('no private intent field reaches the page or the export', () => {
  const page = project([intent(1), intent(2, { state: 'prepared', sendMarkedAt: null, originProfileId: OTHER })]);
  const text = JSON.stringify([page, parseRecoveryReferenceExportBytes(bytes(exported(page)))]);
  assert.doesNotMatch(text, /PRIVATE|COUNTERPARTY|PAYMENT|CHAT|preparedRequest|originProfileId|sendMarkedAt|walletGeneration|createdAt|updatedAt/);
  assert.ok(!text.includes(LOCAL) && !text.includes(OTHER));
});

test('an old v1 export parses to exactly what it said: submissions are not recorded, not "none"', () => {
  const page = project([intent(1)]), { unresolvedSubmissions, ...oldPage } = page;
  const old = { format: V1, authority: page.authority, localSnapshotRevision: 4, items: page.items };
  const parsed = parseRecoveryReferenceExportBytes(bytes(old));
  assert.deepEqual(parsed, old); assert.equal('unresolvedSubmissions' in parsed, false);
  assert.equal('unresolvedSubmissions' in parseRecoveryReferences(oldPage), false);
  // The versions do not mix: evidence needs the v2 name, and v2 needs its evidence.
  for (const bad of [exported(page, { format: V1 }), { ...old, format: V2 }, { ...old, format: 'p2p-offramp/offline-recovery-references/v3' },
    exported(page, { evidenceScope: 'whole-journal' }), { ...old, format: V2, unresolvedSubmissions }, { ...old, evidenceScope: 'listed-items-only' }])
    assert.throws(() => parseRecoveryReferenceExportBytes(bytes(bad)));
  // What the v1 reader required, field for field: the v2 format name and key set both fail it.
  assert.notEqual(exported(page).format, V1); assert.equal(Object.keys(exported(page)).length, Object.keys(old).length + 2);
});

test('v2 round-trips, and a dropped, foreign, softened or contradictory entry is refused', () => {
  const page = project([intent(1), intent(2, { state: 'finalized', ...hashed(HASH) })]), [entry] = page.unresolvedSubmissions;
  assert.deepEqual(parseRecoveryReferenceExportBytes(bytes(exported(page))), exported(page));
  assert.deepEqual(parseRuntimeMessage({ version: 1, requestId: 1, generation: 0, operation: 'listRecoveryReferences', kind: 'response',
    result: { ok: true, value: page } }).result.value, page);
  const other = page.items[1].recordId;
  for (const unresolvedSubmissions of [[], null, {}, [entry, entry], [{ ...entry, mayHaveBeenSent: false }], [{ ...entry, resend: 'safe' }], [{ ...entry, resend: true }],
    [{ ...entry, sendMarker: 'none' }], [{ ...entry, chain: 'solana' }], [{ ...entry, action: 'fund' }], [{ ...entry, storedState: 'pending' }],
    [{ ...entry, chainReference: HASH }], [{ ...entry, chainReference: 'https://SECRET.invalid' }], [{ ...entry, intentId: intentId(9) }],
    [{ ...entry, recordId: 'f'.repeat(32) }], [{ ...entry, counterparty: 'x' }],
    [entry, { ...entry, recordId: other, intentId: intentId(2), storedState: 'finalized', chainReference: HASH }]]) {
    assert.throws(() => parseRecoveryReferences({ ...page, unresolvedSubmissions }), undefined, JSON.stringify(unresolvedSubmissions));
    assert.throws(() => parseRecoveryReferenceExportBytes(bytes(exported(page, { unresolvedSubmissions }))));
  }
  let reads = 0;
  const trap = [entry]; Object.defineProperty(trap, '0', { enumerable: true, get() { reads++; return entry; } });
  assert.throws(() => parseRecoveryReferences({ ...page, unresolvedSubmissions: trap })); assert.equal(reads, 0);
});

test('no structurally valid intent can hide the page it is on, and each one that is not settled keeps its entry', () => {
  const solana = { chain: 'solana', networkId: 'solana-devnet', deploymentId: 'escrow-v1', tradeId: 'trade-1' };
  const states = ['prepared', 'broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired', 'replaced'];
  let checked = 0;
  for (const chain of ['evm', 'solana']) for (const legacy of [false, true]) for (const state of states) for (const known of [false, true])
    for (const sendMarkedAt of legacy ? [5] : [null, 5]) for (const profile of [LOCAL, OTHER, null]) {
      const native = chain === 'evm' ? hashed(known ? HASH : null) : { binding: solana, account: '1'.repeat(32),
        submission: { chain, signature: known ? '2'.repeat(80) : null, blockhash: '1'.repeat(32), lastValidBlockHeight: '9' } };
      const value = intent(1, { state, sendMarkedAt, ...native }), stored = legacy ? v1(value) : value;
      try { encodeIntentPayload(stored); } catch { continue; } // the journal schema refuses this combination
      const label = JSON.stringify({ chain, legacy, state, known, sendMarkedAt, profile });
      let page;
      assert.doesNotThrow(() => { page = project([stored, intent(2)], profile); }, label);
      assert.equal(page.items.length, 2, label); assert.equal(page.unsupported, 0, label);
      const own = page.unresolvedSubmissions.filter(entry => entry.intentId === intentId(1));
      // A settled Solana label without its signature names no transaction, so nothing shows that it is settled.
      if (chain === 'solana' && !known) {
        assert.equal(own.length, 1, label);
        if (['finalized', 'failed', 'replaced'].includes(state)) assert.throws(() => parseRecoveryReferences({ ...page,
          unresolvedSubmissions: page.unresolvedSubmissions.filter(entry => entry !== own[0]) }), undefined, label);
      }
      assert.deepEqual(parseRecoveryReferenceExportBytes(bytes(exported(page))), exported(page), label);
      checked++;
    }
  assert.ok(checked > 100);
});
