import test from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../../schemas/index.ts';
import { LIFECYCLE_TRANSITIONS } from '../src/intent-journal.ts';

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

test('L11-3 a settled EVM label is one whose only remaining move is reorged', () => {
  for (const [state, next] of Object.entries(LIFECYCLE_TRANSITIONS)) {
    const settled = next.length === 1 && next[0] === 'reorged';
    for (const value of classified(state)) assert.equal(value.open, !settled, state);
  }
});
