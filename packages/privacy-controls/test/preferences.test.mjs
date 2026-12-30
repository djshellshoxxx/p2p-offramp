import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_REVISION } from '../../schemas/index.ts';
import { Preferences, consentOf, requireVault } from '../src/preferences.ts';
import { LocalGate, MAX_LOCAL_BYTES, codeOf } from '../src/shared.ts';
import { setup, val, fail } from './support/native-vault.mjs';

const VALID_ID = '59f00000000000000000000000000001';

async function withPrefs(t) {
  const s = await setup(t);
  let prefs;
  const gate = new LocalGate(() => prefs !== undefined && prefs.current() !== null);
  prefs = new Preferences(s.vault, s.session, () => gate.close());
  t.after(() => {
    gate.close();
    prefs.dispose();
  });
  return { ...s, gate, prefs };
}

test('Preferences.put rejects unserializable and non-strict-JSON values before vault.commit without bricking read', async t => {
  const { storage, gate, prefs } = await withPrefs(t);
  const initialWrites = storage.writes;

  const circular = { label: 'loop' };
  circular.self = circular;

  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }; // depth 7 > strict limit 6
  const wideObject = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
  const wideArray = Array.from({ length: 257 }, (_, i) => i);
  const protoKey = JSON.parse('{"__proto__":1}');

  const invalidValues = [
    ['undefined', undefined],
    ['function', () => 'secret'],
    ['symbol', Symbol('local')],
    ['bigint', { count: 1n }],
    ['circular', circular],
    ['throwing toJSON', { toJSON() { throw new Error('PRIVATE_ERROR https://secret.invalid'); } }],
    ['throwing getter', { get value() { throw new Error('PRIVATE_ERROR https://secret.invalid'); } }],
    ['negative integer', { offset: -1 }],
    ['float', { ratio: 1.5 }],
    ['unsafe integer', { count: Number.MAX_SAFE_INTEGER + 1 }],
    ['depth > 6', deep],
    ['> 32 object keys', wideObject],
    ['> 256 array items', wideArray],
    ['__proto__ own key', protoKey],
    ['constructor own key', { constructor: 1 }],
    ['prototype own key', { prototype: 1 }],
  ];

  for (const [label, badValue] of invalidValues) {
    const res = await gate.run(job => prefs.put(VALID_ID, 0, badValue, job));
    assert.equal(res.ok, false, `${label} must fail closed`);
    assert.equal(res.error.code, 'INVALID_INPUT', `${label} must report INVALID_INPUT`);
    assert.doesNotMatch(JSON.stringify(res), /PRIVATE_ERROR|secret\.invalid/);
    assert.equal(storage.writes, initialWrites, `${label} must perform zero vault writes`);
  }

  // Oversized strict JSON payload fails with LIMIT_EXCEEDED and zero vault writes.
  const oversized = { pad: 'x'.repeat(MAX_LOCAL_BYTES + 16) };
  fail(await gate.run(job => prefs.put(VALID_ID, 0, oversized, job)), 'LIMIT_EXCEEDED');
  assert.equal(storage.writes, initialWrites);

  // Subsequent read and valid put still succeed cleanly at revision 0.
  const empty = val(await gate.run(job => prefs.read(VALID_ID, job)));
  assert.equal(empty.revision, 0);
  assert.equal(empty.row, null);
  assert.equal(empty.value, null);

  const written = val(await gate.run(job => prefs.put(VALID_ID, 0, { enabled: true, count: 7, tags: ['alpha', 'beta'], note: null }, job)));
  assert.deepEqual(written, {
    recordId: VALID_ID,
    revision: 1,
    persisted: true,
    sessionCurrent: true,
  });

  const roundTrip = val(await gate.run(job => prefs.read(VALID_ID, job)));
  assert.equal(roundTrip.revision, 1);
  assert.equal(roundTrip.row?.id, VALID_ID);
  assert.equal(Object.getPrototypeOf(roundTrip.value), null);
  assert.deepEqual({ ...roundTrip.value }, { enabled: true, count: 7, tags: ['alpha', 'beta'], note: null });
});

test('Preferences.read and Preferences.put reject malformed record ids and -0 / out-of-range expectedRevision before vault I/O', async t => {
  const { storage, vault, gate, prefs } = await withPrefs(t);
  const initialWrites = storage.writes;

  let listCalls = 0;
  const origList = vault.list.bind(vault);
  vault.list = (...args) => {
    listCalls++;
    return origList(...args);
  };

  const badIds = ['', 'short', '59F00000000000000000000000000001', 'zz'.repeat(16), '59f0'.repeat(9), null, 123];
  for (const badId of badIds) {
    fail(await gate.run(job => prefs.read(badId, job)), 'INVALID_INPUT');
    fail(await gate.run(job => prefs.put(badId, 0, { ok: 1 }, job)), 'INVALID_INPUT');
  }
  assert.equal(listCalls, 0, 'malformed record ids must not list vault rows');
  assert.equal(storage.writes, initialWrites, 'malformed record ids must not write vault rows');

  // -0 and non-integer / out-of-bounds expectedRevision fail with INVALID_INPUT even when s.revision === 0.
  for (const badRev of [-0, -1, 1.5, NaN, Infinity, MAX_REVISION + 1, '0', null]) {
    fail(await gate.run(job => prefs.put(VALID_ID, badRev, { ok: 1 }, job)), 'INVALID_INPUT');
  }
  assert.equal(storage.writes, initialWrites);

  // Stale integer revision fails with CONFLICT.
  fail(await gate.run(job => prefs.put(VALID_ID, 1, { ok: 1 }, job)), 'CONFLICT');
  assert.equal(storage.writes, initialWrites);
});

test('consentOf and requireVault enforce strict own-data descriptors and authorization flags', async t => {
  const { vault } = await withPrefs(t);
  assert.equal(requireVault(vault), vault);
  assert.deepEqual(consentOf({ explainedLimits: true, explicit: true }), { explainedLimits: true, explicit: true });

  const expectCode = (fn, expected) => {
    let caught;
    try {
      fn();
    } catch (error) {
      caught = codeOf(error);
    }
    assert.equal(caught, expected);
  };

  expectCode(() => consentOf({ explainedLimits: true, explicit: false }), 'UNAUTHORIZED');
  expectCode(() => consentOf({ explainedLimits: false, explicit: true }), 'UNAUTHORIZED');
  expectCode(() => consentOf({ explainedLimits: true }), 'INVALID_INPUT');
  expectCode(() => consentOf(true), 'INVALID_INPUT');
});
