// Expiry and cancellation guards of signed or possibly sent intents. One missing answer never settles a record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReservationEntries } from '../src/reservation.ts';
import { cancelIntent } from '../src/submit.ts';
import { connected, makeJournal, setupClient } from './lifecycle-support.mjs';
import { error, ok } from './support.mjs';

const FINALIZED = { commitment: 'finalized' };
const records = env => env.journalFake.records(env.binding);
async function released(t) {
  const env = setupClient('native');
  t.after(() => env.client.dispose());
  ok(await env.client.release(env.trade, await connected(env, 'seller')));
  const [record] = structuredClone(records(env));
  assert.equal(record.state, 'sent');
  return { ...env, record };
}
const expire = env => env.cluster.advance(Number(env.record.lastValidBlockHeight) + 1 - env.cluster.height);

test('a drop needs a finalized height, then a full-history status search for the exact signature', async t => {
  const env = await released(t);
  expire(env);
  const before = env.cluster.calls.length;
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'dropped');
  const calls = env.cluster.calls.slice(before);
  const statuses = calls.filter(call => call.method === 'getSignatureStatuses');
  assert.equal(statuses.length, 2);
  for (const call of statuses) {
    assert.deepEqual(call.params, [[env.record.signature], { searchTransactionHistory: true }]);
  }
  const heights = calls.filter(call => call.method === 'getBlockHeight');
  assert.deepEqual(heights.map(call => call.params), [[FINALIZED]]);
  assert.ok(calls.lastIndexOf(statuses[1]) > calls.indexOf(heights[0]), 'the last search follows the expiry proof');
  assert.equal(env.cluster.sendCalls.length, 1);
});

test('a blockhash that the processed bank still accepts keeps the record open', async t => {
  const env = await released(t);
  expire(env);
  env.cluster.handle = input => input.method === 'isBlockhashValid' && input.params[1].commitment === 'processed'
    ? { context: { slot: env.cluster.slot }, value: true } : undefined;
  error(await env.client.reconcile(env.trade), 'INTEGRITY_FAILURE');
  assert.deepEqual(records(env), [env.record]);
});

test('a landing newer than the finalized escrow read waits for that read instead of failing or settling', async t => {
  const env = await released(t);
  env.cluster.advance(2);
  const slot = env.cluster.slot + 1;
  env.cluster.land(env.record.signature, { slot });
  env.cluster.handle = input => input.method === 'getSignatureStatuses'
    ? { context: { slot }, value: [env.cluster.statuses.get(env.record.signature)] } : undefined;
  assert.deepEqual(ok(await env.client.reconcile(env.trade)), [env.record]);
  env.cluster.advance(1);
  env.cluster.setEscrow({ state: 1 });
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'finalized');
});

test('a preparation of another profile cannot be cancelled, even by a direct call', async t => {
  const origin = setupClient('native');
  t.after(() => origin.client.dispose());
  ok(await origin.client.prepare(origin.trade, await connected(origin, 'seller'), 'release'));
  const copy = makeJournal({ store: origin.journalFake.backup(), profileId: 'd'.repeat(32) });
  const [record] = copy.records(origin.binding);
  const context = { rpc: origin.cluster.rpc, journal: copy.journal, clock: { now: () => 5_000 },
    random: length => new Uint8Array(length).fill(1), timeoutMs: 2_000, floors: new Map() };
  const cancelling = cancelIntent(context, origin.trade, { record, revision: 1, identity: null });
  await assert.rejects(cancelling, { code: 'CONFLICT' });
  assert.deepEqual(copy.writes, []);
});

test('a reservation list with two open intents is refused as a whole', async t => {
  const prepared = [];
  for (const seed of ['one', 'two']) {
    const env = setupClient('native', { seed });
    t.after(() => env.client.dispose());
    ok(await env.client.prepare(env.trade, await connected(env, 'seller'), 'release'));
    prepared.push({ intent: records(env)[0], binding: env.binding });
  }
  const entries = prepared.map(({ intent }) => intent).sort((a, b) => a.intentId < b.intentId ? -1 : 1)
    .map((intent, index) => ({ generation: index + 1, intent, replaces: null }));
  assert.equal(parseReservationEntries([entries[0]], prepared[0].binding, 2).length, 1);
  assert.throws(() => parseReservationEntries(entries, prepared[0].binding, 2), { code: 'INTEGRITY_FAILURE' });
});
