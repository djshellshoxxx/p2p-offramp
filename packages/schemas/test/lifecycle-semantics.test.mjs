import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent } from '../src/intent.ts';
import { SOLANA_RECOVERY_STATES } from '../src/solana-recovery-reference.ts';

const api = await import('../index.ts');
const MARKERS = ['unknown', 'none', 'marked'];
const REFERENCES = ['absent', 'present'];

// Independent oracle. Each cell is open / mayHaveBroadcast / reversible ('OBR', '-' for false), or 'x' for a
// combination that no record parser produces. Cell order within a list: unknown, none, marked.
const all = cell => [cell, cell, cell];
const none = all('x');
const EXPECTED = {
  evm: {
    prepared: [['OB-', 'O--', 'x'], ['OB-', 'x', 'x']],
    'broadcast-unknown': [['OB-', 'x', 'OB-'], ['OB-', 'x', 'OB-']],
    pending: [all('OBR'), all('OBR')],
    confirmed: [all('OBR'), all('OBR')],
    finalized: [all('-BR'), all('-BR')],
    failed: [['OBR', '--R', '-BR'], all('-BR')],
    reorged: [all('OB-'), all('OB-')],
    expired: [all('OBR'), all('OBR')],
    replaced: [all('-BR'), all('-BR')],
  },
  solana: {
    prepared: [['OB-', 'O--', 'x'], none],
    signed: [none, ['OB-', 'OB-', 'x']],
    sendMarked: [none, ['x', 'x', 'OB-']],
    sent: [none, ['x', 'x', 'OB-']],
    unknown: [none, ['x', 'x', 'OB-']],
    finalized: [none, all('-B-')],
    failed: [none, all('-B-')],
    dropped: [['-B-', '---', '-B-'], all('-B-')],
    cancelled: [['-B-', '---', 'x'], ['OB-', 'OB-', 'x']],
  },
};
const label = (chain, state, reference, sendMarker) =>
  ({ chain, state, hasReference: reference === 'present', sendMarker });
const encode = value => `${value.open ? 'O' : '-'}${value.mayHaveBroadcast ? 'B' : '-'}${value.reversible ? 'R' : '-'}`;
const refused = input => assert.throws(() => api.lifecycleSemantics(input),
  error => error.code === 'INVALID_INPUT' && !error.message.includes('SECRET'));
function cells(visit) {
  for (const [chain, states] of Object.entries(EXPECTED)) {
    for (const [state, rows] of Object.entries(states)) {
      REFERENCES.forEach((reference, r) => MARKERS.forEach((marker, m) =>
        visit(chain, state, reference, marker, rows[r][m])));
    }
  }
}

test('L11-3 the table covers exactly the two chains and their stored states', () => {
  assert.equal(typeof api.lifecycleSemantics, 'function', 'missing lifecycle semantics contract');
  assert.deepEqual(Object.keys(api.LIFECYCLE_SEMANTICS), ['evm', 'solana']);
  for (const chain of ['evm', 'solana']) {
    assert.deepEqual(Object.keys(api.LIFECYCLE_SEMANTICS[chain]).sort(), Object.keys(EXPECTED[chain]).sort());
  }
  assert.deepEqual(Object.keys(EXPECTED.solana).sort(), [...SOLANA_RECOVERY_STATES].sort());
});

test('L11-3 every state, reference and marker combination has the reviewed classification or is refused', () => {
  let count = 0;
  cells((chain, state, reference, marker, expected) => {
    count++;
    const name = `${chain} ${state} ${reference} ${marker}`;
    const stored = api.LIFECYCLE_SEMANTICS[chain][state][reference][marker];
    if (expected === 'x') {
      assert.equal(stored, null, name);
      return refused(label(chain, state, reference, marker));
    }
    const value = api.lifecycleSemantics(label(chain, state, reference, marker));
    assert.equal(encode(value), expected, name);
    assert.equal(value, stored, name);
    assert.deepEqual(Object.keys(value), ['open', 'mayHaveBroadcast', 'reversible'], name);
  });
  assert.equal(count, 2 * 9 * 2 * 3);
});

test('L11-3 the contract data is frozen at every level', () => {
  const check = value => {
    if (value === null || typeof value !== 'object') return;
    assert.equal(Object.isFrozen(value), true);
    Object.values(value).forEach(check);
  };
  check(api.LIFECYCLE_SEMANTICS);
});

test('L11-3 unknown, foreign and malformed labels are refused, never classified as closed', () => {
  const good = label('evm', 'finalized', 'present', 'marked');
  for (const change of [{ chain: 'btc' }, { chain: '__proto__' }, { chain: undefined }, { state: 'dropped' },
    { state: 'Finalized' }, { state: 'SECRET' }, { state: '__proto__' }, { state: 'toString' },
    { state: 'constructor' }, { state: undefined }, { state: ['finalized'] }, { hasReference: 'yes' },
    { hasReference: undefined }, { hasReference: 1 }, { sendMarker: null }, { sendMarker: undefined },
    { sendMarker: 'sent' }, { sendMarker: 'constructor' }]) {
    refused({ ...good, ...change });
  }
  // The vocabularies never cross: each chain refuses the other one's labels.
  refused(label('solana', 'broadcast-unknown', 'present', 'marked'));
  refused(label('solana', 'reorged', 'present', 'marked'));
  refused(label('evm', 'sendMarked', 'present', 'marked'));
  for (const input of [null, undefined, 'finalized', 7]) refused(input);
});

test('L11-3 an EVM cell exists exactly when the shared intent parser accepts such a record', () => {
  const base = {
    intentId: Buffer.alloc(32, 7).toString('base64url'),
    binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' },
    account: '0x' + '12'.repeat(20), action: 'release', walletGeneration: 0, expectedEscrowState: 'funded',
    preparedRequest: '{}', replacementOf: null, createdAt: 1, updatedAt: 3,
  };
  const accepts = input => { try { parseIntent(input); return true; } catch { return false; } };
  for (const state of Object.keys(api.LIFECYCLE_SEMANTICS.evm)) {
    for (const reference of REFERENCES) {
      const hash = reference === 'present' ? '0x' + 'ab'.repeat(32) : null;
      const record = { ...base, state, submission: { chain: 'evm', hash, nonce: null } };
      const v2 = sendMarkedAt => ({ ...record, version: 2, sendMarkedAt, originProfileId: 'a'.repeat(32) });
      const produced = { unknown: accepts({ ...record, version: 1 }), none: accepts(v2(null)), marked: accepts(v2(2)) };
      for (const marker of MARKERS) {
        assert.equal(api.LIFECYCLE_SEMANTICS.evm[state][reference][marker] !== null, produced[marker],
          `${state} ${reference} ${marker}`);
      }
    }
  }
});

test('L11-3 a missing send marker means never sent only for a record this profile wrote', () => {
  assert.equal(api.sendMarkerOf(0, true), 'marked');
  assert.equal(api.sendMarkerOf(5, false), 'marked');
  assert.equal(api.sendMarkerOf(null, true), 'none');
  // Restored or imported copies can predate the send; legacy records never had the field.
  assert.equal(api.sendMarkerOf(null, false), 'unknown');
  assert.equal(api.sendMarkerOf(undefined, true), 'unknown');
  assert.equal(api.sendMarkerOf(undefined, false), 'unknown');
  for (const [marker, local] of [[-1, true], [1.5, true], [NaN, true], ['5', true], [{}, true], [false, true],
    [null, 'true'], [null, 1], [null, undefined]]) {
    assert.throws(() => api.sendMarkerOf(marker, local), error => error.code === 'INVALID_INPUT');
  }
});
