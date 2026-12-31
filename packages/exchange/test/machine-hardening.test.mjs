import test from 'node:test';
import assert from 'node:assert/strict';
import { isTerminal, transition } from '../src/machine.ts';

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

test('machine.ts enforces sender validity on cancel, returns null on unknown message types, and defeats Array.prototype.includes tampering', () => {
  // 1. Invalid sender MUST NOT cancel a taken or offered session
  for (const state of ['taken', 'offered']) {
    for (const badSender of ['attacker', '', null, undefined, 'SELLER', 1]) {
      assert.equal(transition(state, 'cancel', badSender), null, `bad sender ${String(badSender)} must not cancel ${state}`);
    }
  }
  assert.equal(transition('taken', 'cancel', 'buyer'), 'cancelled');
  assert.equal(transition('offered', 'cancel', 'seller'), 'cancelled');

  // 2. Unknown message type MUST return null (never undefined)
  for (const state of [null, 'taken', 'offered', 'accepted', 'rejected', 'cancelled']) {
    assert.equal(transition(state, 'unknown-type', 'buyer'), null);
    assert.equal(transition(state, 'unknown-type', 'seller'), null);
  }

  // 3. Array.prototype.includes tampering MUST NOT affect isTerminal()
  withPatches([
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
  ], () => {
    assert.equal(isTerminal('taken'), false);
    assert.equal(isTerminal('offered'), false);
    assert.equal(isTerminal('invalid'), false);
  });
  withPatches([
    [Array.prototype, 'includes', { value: () => false, configurable: true, writable: true }],
  ], () => {
    assert.equal(isTerminal('accepted'), true);
    assert.equal(isTerminal('rejected'), true);
    assert.equal(isTerminal('cancelled'), true);
  });
});
