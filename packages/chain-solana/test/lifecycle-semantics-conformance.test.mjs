import test from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../../schemas/index.ts';
import { SOLANA_RECOVERY_STATES } from '../../schemas/src/solana-recovery-reference.ts';
import {
  isLegacySignedCancellation, isTerminal, parseSolanaIntent, SOLANA_TRANSITIONS, TERMINAL_STATES, transitionIntent,
} from '../src/intent.ts';
import { admitIntent } from '../src/journal.ts';
import { connected, setupClient } from './lifecycle-support.mjs';
import { ok } from './support.mjs';

// The edges the contract was reviewed against. A change here must first be classified in lifecycle-semantics.ts.
const REVIEWED = {
  prepared: ['signed', 'cancelled', 'dropped'],
  signed: ['sendMarked', 'finalized', 'failed', 'dropped'],
  sendMarked: ['sent', 'unknown', 'finalized', 'failed', 'dropped'],
  sent: ['finalized', 'failed', 'dropped'],
  unknown: ['finalized', 'failed', 'dropped'],
  finalized: [],
  failed: [],
  dropped: [],
  cancelled: [],
};
const table = () => {
  assert.ok(schemas.LIFECYCLE_SEMANTICS, 'missing lifecycle semantics contract');
  return schemas.LIFECYCLE_SEMANTICS.solana;
};

/** A real signed release, so that restored variants carry a signature that verifies. */
async function sentRecord() {
  const env = setupClient('native');
  ok(await env.client.release(env.trade, await connected(env, 'seller')));
  return parseSolanaIntent(env.journalFake.records(env.binding)[0]);
}
const variant = (record, state, signed, marked) => ({
  ...record, binding: { ...record.binding }, state,
  signature: signed ? record.signature : null,
  sendMarkedAt: marked ? record.sendMarkedAt : null,
  outcome: state === 'finalized' ? { slot: '1', err: null }
    : state === 'failed' ? { slot: '1', err: 'BlockhashNotFound' } : null,
});
const parsed = input => { try { return parseSolanaIntent(input); } catch { return null; } };

test('L11-3 the Solana tables, the offline parser and the contract name the same states', () => {
  const states = Object.keys(table()).sort();
  assert.deepEqual(states, Object.keys(SOLANA_TRANSITIONS).sort());
  assert.deepEqual(states, [...SOLANA_RECOVERY_STATES].sort());
  assert.deepEqual(SOLANA_TRANSITIONS, REVIEWED);
});

test('L11-3 Solana terminal labels have no move left and no label is reversible', () => {
  assert.deepEqual([...TERMINAL_STATES].sort(),
    Object.keys(SOLANA_TRANSITIONS).filter(state => SOLANA_TRANSITIONS[state].length === 0).sort());
  for (const [state, rows] of Object.entries(table())) {
    const values = Object.values(rows).flatMap(row => Object.values(row)).filter(value => value !== null);
    assert.ok(values.length > 0, `unclassified Solana state ${state}`);
    for (const value of values) assert.equal(value.reversible, false, state);
  }
});

test('L11-3 a Solana cell exists exactly when the native parser accepts it, and open mirrors isTerminal', async () => {
  const record = await sentRecord(), states = Object.keys(SOLANA_TRANSITIONS);
  const semantics = table();
  let accepted = 0;
  for (const state of states) {
    for (const [reference, signed] of [['absent', false], ['present', true]]) {
      for (const [marker, marked] of [['unknown', false], ['none', false], ['marked', true]]) {
        const name = `${state} ${reference} ${marker}`;
        const stored = parsed(variant(record, state, signed, marked));
        assert.equal(semantics[state][reference][marker] !== null, stored !== null, name);
        if (stored === null) continue;
        accepted++;
        assert.equal(semantics[state][reference][marker].open, !isTerminal(stored), name);
        if (signed || marked) assert.equal(semantics[state][reference][marker].mayHaveBroadcast, true, name);
      }
    }
  }
  assert.ok(accepted > states.length);
});

test('L11-3 a Solana label is settled exactly when the journal admits another intent beside it', async () => {
  const record = await sentRecord(), semantics = table();
  // Another action, so that the rule naming a dropped predecessor does not apply.
  const intentId = Buffer.alloc(32, 9).toString('base64url');
  const next = { ...record, intentId, action: 'refund', replacementOf: null };
  for (const state of Object.keys(SOLANA_TRANSITIONS)) {
    for (const [reference, signed] of [['absent', false], ['present', true]]) {
      for (const [marker, marked] of [['unknown', false], ['none', false], ['marked', true]]) {
        const stored = parsed(variant(record, state, signed, marked));
        if (stored === null) continue;
        let released = true;
        try { admitIntent([stored], next); } catch (error) { assert.equal(error.code, 'CONFLICT'); released = false; }
        assert.equal(semantics[state][reference][marker].open, !released, `${state} ${reference} ${marker}`);
      }
    }
  }
});

test('L11-3 a legacy signed Solana cancellation is unresolved and an unsigned one is closed', async () => {
  const record = await sentRecord();
  const legacy = parseSolanaIntent(variant(record, 'cancelled', true, false));
  const unsigned = parseSolanaIntent(variant(record, 'cancelled', false, false));
  assert.equal(isLegacySignedCancellation(legacy), true);
  assert.equal(isLegacySignedCancellation(unsigned), false);
  const classify = input => schemas.lifecycleSemantics({ chain: 'solana', state: input.state,
    hasReference: input.signature !== null, sendMarker: schemas.sendMarkerOf(input.sendMarkedAt, false) });
  assert.deepEqual(classify(legacy), { open: true, mayHaveBroadcast: true, reversible: false });
  assert.equal(classify(unsigned).open, false);
  // The signature can still land: the native transition accepts the chain result it was waiting for.
  assert.equal(transitionIntent(legacy, 'dropped', legacy.updatedAt).state, 'dropped');
  assert.throws(() => transitionIntent(unsigned, 'dropped', unsigned.updatedAt), error => error.code === 'CONFLICT');
});
