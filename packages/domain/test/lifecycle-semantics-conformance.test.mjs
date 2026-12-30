import test from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../../schemas/index.ts';
import { EncryptedBackupService } from '../../storage/src/backup-service.ts';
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
function cells(state) {
  const found = Object.entries(schemas.LIFECYCLE_SEMANTICS?.evm[state] ?? {}).flatMap(([reference, row]) =>
    Object.entries(row).filter(([, entry]) => entry !== null)
      .map(([marker, entry]) => ({ reference, marker, entry, name: `${state} ${reference} ${marker}` })));
  assert.ok(found.length > 0, `unclassified EVM state ${state}`);
  return found;
}
// The labels whose transaction can still be included. expired: the node lost it while its nonce was unused. A hashless
// failed with an unknown marker: a restored or legacy preparation is cancelled without any never-sent proof.
const canStillLand = (state, { reference, marker }) =>
  state === 'expired' || state === 'failed' && reference === 'absent' && marker === 'unknown';

test('L11-3 the EVM transition table and the contract name the same states', () => {
  assert.ok(schemas.LIFECYCLE_SEMANTICS, 'missing lifecycle semantics contract');
  assert.deepEqual(Object.keys(schemas.LIFECYCLE_SEMANTICS.evm).sort(), Object.keys(LIFECYCLE_TRANSITIONS).sort());
  assert.deepEqual(LIFECYCLE_TRANSITIONS, REVIEWED);
});

test('L11-3 EVM labels are reversible exactly when the journal can relabel them reorged', () => {
  for (const [state, next] of Object.entries(LIFECYCLE_TRANSITIONS)) {
    for (const { entry, name } of cells(state)) assert.equal(entry.reversible, next.includes('reorged'), name);
  }
  assert.equal(cells('finalized').every(({ entry }) => entry.reversible && !entry.open), true);
});

test('L11-3 a settled EVM label has only reorged left and its transaction can no longer land', () => {
  for (const [state, next] of Object.entries(LIFECYCLE_TRANSITIONS)) {
    for (const cell of cells(state)) {
      const settled = next.length === 1 && next[0] === 'reorged' && !canStillLand(state, cell);
      assert.equal(cell.entry.open, !settled, cell.name);
    }
  }
});

// The transitions that put a freshly marked record into each state.
const PATHS = {
  prepared: [], 'broadcast-unknown': [], reorged: ['pending', 'reorged'],
  ...Object.fromEntries(['pending', 'confirmed', 'finalized', 'failed', 'expired', 'replaced'].map(state => [state, [state]])),
};
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const account = `0x${'12'.repeat(20)}`, passphrase = 'local conformance fixture passphrase';
const accept = () => ({ ok: true, value: undefined });
const classify = (intent, profileId) => schemas.lifecycleSemantics({ chain: 'evm', state: intent.state,
  hasReference: intent.submission.hash !== null,
  sendMarker: schemas.sendMarkerOf(intent.sendMarkedAt, intent.originProfileId === profileId) });
const fixtureIntent = (binding, seed, nonce, origin) => ({
  ...(origin === undefined ? { version: 1 } : { version: 2, sendMarkedAt: null, originProfileId: origin }),
  intentId: Buffer.alloc(32, seed).toString('base64url'), binding, account, action: 'fund', state: 'prepared',
  walletGeneration: 0, expectedEscrowState: 'absent', preparedRequest: '{}',
  submission: { chain: 'evm', hash: null, nonce }, replacementOf: null, createdAt: 1, updatedAt: 1,
});
function memoryStore() {
  const rows = new Map();
  return {
    get: async id => structuredClone(rows.get(id)),
    add: async row => { rows.set(row.profileId, structuredClone(row)); },
    compareAndSwap: async (_expected, next) => { rows.set(next.profileId, structuredClone(next)); },
    subscribeInvalidation: () => () => {},
  };
}

test('L11-3 an EVM label is settled exactly when the journal can release a record that carries it', async () => {
  const vault = new EncryptedVaultService(memoryStore(), crypto, { lifecycle: false });
  const session = value(await vault.create(passphrase));
  const hash = `0x${'ab'.repeat(32)}`;
  // The most favourable native answer there is: finalized and canonical, agreeing with the stored record.
  const readNative = async intent => ({ ok: true, value: {
    binding: intent.binding, account, action: intent.action, state: intent.state, hash, nonce: intent.submission.nonce,
    replacementHash: intent.state === 'replaced' ? `0x${'cd'.repeat(32)}` : null,
    anchor: { height: '1', hash }, canonical: true, finalized: true,
  } });
  const journal = createLifecycleJournal({ vault, session, readNative, validateCanonical: accept });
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
      // The record built here carries a marker (except prepared), so it speaks for its own cell first.
      const stored = value(await journal.list()).find(intent => intent.intentId === intentId);
      assert.equal(classify(stored, session.profileId).open, held.length === 1, state);
      // Cells of the same state share that answer, except the restored cancellation: see the hashless failed test.
      for (const cell of cells(state)) {
        const open = state === 'failed' && canStillLand(state, cell) || held.length === 1;
        assert.equal(cell.entry.open, open, cell.name);
      }
    }
  } finally {
    journal.dispose();
    vault.dispose();
  }
});

// Scope: a cancellation in the same journal session. After a restart the journal still holds a locally cancelled,
// value-moving record until native reconciliation: see the restart case below (FU-11-1).
test('L11-3 a hashless failed label cancelled in the same session is settled exactly when the journal admits another intent beside it', async () => {
  const store = memoryStore(), vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const session = value(await vault.create(passphrase));
  const journal = createLifecycleJournal({ vault, session, validateCanonical: accept });
  const trade = name => ({ chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: name });
  // The cancellation the block lease writes: no send marker, no hash.
  const cancel = async (target, intentId) =>
    value(await target.observe(intentId, { state: 'failed', hash: null, from: 'prepared' }));
  const admits = async (target, profileId, binding, seed) => {
    // A nonce per candidate: a shared one would collide across trades and hide the rule under test.
    const intent = fixtureIntent(binding, seed, String(10 + seed), profileId);
    const next = await target.reserve(intent, target.currentRevision());
    if (!next.ok) assert.equal(next.error.code, 'CONFLICT');
    return next.ok;
  };
  const backup = new EncryptedBackupService(store, crypto);
  const restoredVault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  let restored;
  try {
    // unknown: the backup predates the send, so the copy has no marker although its transaction was sent.
    const sent = fixtureIntent(trade('restored'), 1, '0', session.profileId);
    value(await journal.reserve(sent, journal.currentRevision()));
    const bytes = await backup.export(session.profileId);
    value(await journal.markSending(sent.intentId));
    const receipt = await backup.restore(bytes, passphrase, passphrase);
    // none: this profile cancels its own preparation.
    const local = fixtureIntent(trade('local'), 2, '1', session.profileId);
    value(await journal.reserve(local, journal.currentRevision()));
    const unsent = await cancel(journal, local.intentId);
    assert.equal(classify(unsent, session.profileId).open, !await admits(journal, session.profileId, local.binding, 3));
    // marked: a hashless failed follows only finalized same-nonce proof, which the coordinator then authorizes.
    const marked = fixtureIntent(trade('marked'), 4, '2', session.profileId);
    value(await journal.reserve(marked, journal.currentRevision()));
    value(await journal.markSending(marked.intentId));
    const excluded = value(await journal.observe(marked.intentId, { state: 'failed', hash: null }));
    value(await journal.authorizeTerminal(marked.intentId, { state: 'failed', hash: null }));
    const reserved = await admits(journal, session.profileId, marked.binding, 5);
    assert.equal(classify(excluded, session.profileId).open, !reserved);

    const restoredSession = value(await restoredVault.unlock(receipt.newProfileId, passphrase));
    // Even a native answer that agrees with the hashless record releases nothing.
    restored = createLifecycleJournal({ vault: restoredVault, session: restoredSession, validateCanonical: accept,
      readNative: async intent => ({ ok: true, value: {
        binding: intent.binding, account, action: intent.action, state: intent.state, hash: null,
        nonce: intent.submission.nonce, replacementHash: null, anchor: { height: '1', hash: `0x${'ab'.repeat(32)}` },
        canonical: true, finalized: true,
      } }) });
    const cancelled = await cancel(restored, sent.intentId);
    assert.deepEqual([cancelled.state, cancelled.submission.hash, cancelled.sendMarkedAt], ['failed', null, null]);
    assert.deepEqual(classify(cancelled, restoredSession.profileId),
      { open: true, mayHaveBroadcast: true, reversible: true });
    assert.equal(restored.isTerminalVerified(sent.intentId), false);
    const held = await restored.unresolved(sent.binding, account);
    assert.equal(held.ok, false);
    assert.equal(held.error.code, 'INTEGRITY_FAILURE');
    assert.equal(await admits(restored, restoredSession.profileId, sent.binding, 6), false);
  } finally {
    restored?.dispose();
    restoredVault.dispose();
    backup.dispose();
    journal.dispose();
    vault.dispose();
  }
});

// FU-11-1. The contract classifies the record (closed: nothing was sent). The journal is stricter after a restart: the
// in-memory never-sent proof is gone, so a cancelled fund, release or refund keeps its trade until it is reconciled.
test('FU-11-1 a hashless failed label cancelled before a restart is closed, yet the journal holds a value-moving record until reconciliation', async () => {
  const store = memoryStore(), first = new EncryptedVaultService(store, crypto, { lifecycle: false });
  const { profileId } = value(await first.create(passphrase));
  first.dispose();
  /** A new vault service, unlock and journal over the same stored profile: nothing in memory survives. */
  const start = async () => {
    const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
    const session = value(await vault.unlock(profileId, passphrase));
    assert.equal(session.profileId, profileId, 'the same profile, not a restored copy');
    const journal = createLifecycleJournal({ vault, session, validateCanonical: accept });
    return { journal, stop() { journal.dispose(); vault.dispose(); } };
  };
  const trade = name => ({ chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: name });
  const rows = [['fund', 'absent'], ['release', 'funded'], ['refund', 'funded'], ['approve', 'absent']].map(([action, expectedEscrowState], index) => ({
    action, intent: { ...fixtureIntent(trade(action), index + 1, String(index), profileId), action, expectedEscrowState } }));
  const successor = (row, seed) => fixtureIntent(row.intent.binding, seed, String(40 + seed), profileId);
  const reserve = (journal, intent) => journal.reserve(intent, journal.currentRevision());

  const before = await start();
  for (const { intent } of rows) {
    value(await reserve(before.journal, intent));
    value(await before.journal.observe(intent.intentId, { state: 'failed', hash: null, from: 'prepared' }));
    assert.equal(before.journal.isTerminalVerified(intent.intentId), true, 'released in the session that cancelled it');
  }
  before.stop();

  const after = await start();
  try {
    for (const [index, row] of rows.entries()) {
      const { action, intent } = row;
      const stored = value(await after.journal.list()).find(record => record.intentId === intent.intentId);
      assert.deepEqual([stored.state, stored.submission.hash, stored.sendMarkedAt, stored.originProfileId], ['failed', null, null, profileId]);
      assert.deepEqual(classify(stored, profileId), { open: false, mayHaveBroadcast: false, reversible: true }, action);
      // The one exception: an approval moves no principal, so its durable missing marker is proof enough.
      const held = action !== 'approve';
      assert.equal(after.journal.isTerminalVerified(intent.intentId), !held, action);
      const next = await reserve(after.journal, successor(row, 10 + index));
      assert.equal(next.ok, !held, action);
      if (!held) continue;
      assert.equal(next.error.code, 'CONFLICT');
      assert.deepEqual(value(await after.journal.unresolved(intent.binding, account)).map(record => record.intentId), [intent.intentId]);
      // The hold cannot be lifted by relabelling, by sending the cancelled preparation or by naming a successor.
      for (const state of ['finalized', 'expired', 'replaced', 'failed']) assert.equal((await after.journal.observe(intent.intentId, { state, hash: null })).ok, false);
      assert.equal((await after.journal.markSending(intent.intentId)).ok, false);
      assert.equal((await reserve(after.journal, { ...successor(row, 20 + index), replacementOf: intent.intentId })).ok, false);
    }
  } finally { after.stop(); }

  // Only the coordinator's reconciliation releases it, again for that session only: a further restart holds it again.
  const reconciled = await start();
  try {
    const [row] = rows, id = row.intent.intentId;
    assert.equal((await reserve(reconciled.journal, successor(row, 30))).ok, false, 'a second restart alone releases nothing');
    value(await reconciled.journal.authorizeTerminal(id, { state: 'failed', hash: null }));
    assert.equal(reconciled.journal.isTerminalVerified(id), true);
    assert.equal(reconciled.journal.isTerminalVerified(rows[1].intent.intentId), false, 'another trade stays held');
  } finally { reconciled.stop(); }
  const again = await start();
  try {
    assert.equal((await reserve(again.journal, successor(rows[0], 31))).ok, false);
  } finally { again.stop(); }
});
