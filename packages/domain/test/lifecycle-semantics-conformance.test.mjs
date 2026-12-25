import test from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../../schemas/index.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { createLifecycleJournal, LIFECYCLE_TRANSITIONS } from '../src/intent-journal.ts';

// The edges the contract was reviewed against. A change here must first be classified in lifecycle-semantics.ts.
const REVIEWED = {
  prepared: ['failed'],
  'broadcast-unknown': ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed'],
  pending: ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed', 'reorged'],
  confirmed: ['finalized', 'reorged'],
  finalized: ['reorged'],
  reorged: ['pending', 'confirmed', 'finalized', 'replaced', 'expired', 'failed'],
  failed: ['reorged'],
  expired: ['reorged'],
  replaced: ['reorged'],
};
function classified(state) {
  const values = Object.values(schemas.LIFECYCLE_SEMANTICS?.evm[state] ?? {})
    .flatMap(row => Object.values(row)).filter(value => value !== null);
  assert.ok(values.length > 0, `unclassified EVM state ${state}`);
  return values;
}

test('L11-3 the EVM transition table and the contract name the same states', () => {
  assert.ok(schemas.LIFECYCLE_SEMANTICS, 'missing lifecycle semantics contract');
  assert.deepEqual(Object.keys(schemas.LIFECYCLE_SEMANTICS.evm).sort(), Object.keys(LIFECYCLE_TRANSITIONS).sort());
  assert.deepEqual(LIFECYCLE_TRANSITIONS, REVIEWED);
});

test('L11-3 EVM labels are reversible exactly when the journal can relabel them reorged', () => {
  for (const [state, next] of Object.entries(LIFECYCLE_TRANSITIONS)) {
    for (const value of classified(state)) assert.equal(value.reversible, next.includes('reorged'), state);
  }
  assert.equal(classified('finalized').every(value => value.reversible && !value.open), true);
});

test('L11-3 a settled EVM label is one whose only remaining move is reorged, except expired', () => {
  for (const [state, next] of Object.entries(LIFECYCLE_TRANSITIONS)) {
    // expired only says the node lost the transaction while its nonce was unused: it can still be included.
    const settled = next.length === 1 && next[0] === 'reorged' && state !== 'expired';
    for (const value of classified(state)) assert.equal(value.open, !settled, state);
  }
});

// The transitions that put a freshly marked record into each state.
const PATHS = {
  prepared: [], 'broadcast-unknown': [], reorged: ['pending', 'reorged'],
  ...Object.fromEntries(['pending', 'confirmed', 'finalized', 'failed', 'expired', 'replaced'].map(state => [state, [state]])),
};
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };

test('L11-3 an EVM label is settled exactly when the journal can release a record that carries it', async () => {
  const rows = new Map();
  const store = {
    get: async id => structuredClone(rows.get(id)),
    add: async row => { rows.set(row.profileId, structuredClone(row)); },
    compareAndSwap: async (_expected, next) => { rows.set(next.profileId, structuredClone(next)); },
    subscribeInvalidation: () => () => {},
  };
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = value(await vault.create('local conformance fixture passphrase'));
  const account = `0x${'12'.repeat(20)}`, hash = `0x${'ab'.repeat(32)}`;
  // The most favourable native answer there is: finalized and canonical, agreeing with the stored record.
  const readNative = async intent => ({ ok: true, value: {
    binding: intent.binding, account, action: intent.action, state: intent.state, hash, nonce: intent.submission.nonce,
    replacementHash: intent.state === 'replaced' ? `0x${'cd'.repeat(32)}` : null,
    anchor: { height: '1', hash }, canonical: true, finalized: true,
  } });
  const journal = createLifecycleJournal({ vault, session, readNative, validateCanonical: () => ({ ok: true, value: undefined }) });
  try {
    for (const [index, state] of Object.keys(LIFECYCLE_TRANSITIONS).entries()) {
      const binding = { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: `trade-${index}` };
      const intentId = Buffer.alloc(32, index + 1).toString('base64url');
      value(await journal.reserve({
        version: 1, intentId, binding, account, action: 'fund', state: 'prepared', walletGeneration: 0,
        expectedEscrowState: 'absent', preparedRequest: '{}', submission: { chain: 'evm', hash: null, nonce: String(index) },
        replacementOf: null, createdAt: 1, updatedAt: 1,
      }, journal.currentRevision()));
      if (state !== 'prepared') value(await journal.markSending(intentId));
      for (const next of PATHS[state]) value(await journal.observe(intentId, { state: next, hash }));
      const held = value(await journal.unresolved(binding, account));
      assert.deepEqual(held.map(intent => intent.state), held.length ? [state] : [], state);
      for (const entry of classified(state)) assert.equal(entry.open, held.length === 1, state);
    }
  } finally {
    journal.dispose();
    vault.dispose();
  }
});
