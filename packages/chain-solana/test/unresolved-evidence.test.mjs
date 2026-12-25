// Read-only diagnosis of intents the node cannot settle. It never changes a record, a proof rule or an admission rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connected, makeJournal, setupClient } from './lifecycle-support.mjs';
import { error, ok } from './support.mjs';

const only = env => {
  const records = env.journalFake.records(env.binding);
  assert.equal(records.length, 1);
  return records[0];
};
const expire = (env, record) => env.cluster.advance(Number(record.lastValidBlockHeight) + 1 - env.cluster.height);
/** The node keeps no block at or before the blockhash slot, and its status cache has no answer. */
const prune = (env, record) => {
  env.cluster.firstAvailableBlock = Number(record.blockhashSlot) + 1;
};
/** Journal bytes and write count, wallet connections and signatures, and physical sends. */
const footprint = env => JSON.stringify([
  [...env.journalFake.backup().values()].map(entry => [entry.revision, [...entry.records]]), env.journalFake.writes,
  env.walletFake.calls.connect, env.walletFake.calls.sign.length, env.cluster.sendCalls.length,
]);
const explain = async env => ok(await env.client.explainIntents(env.trade));
const ACTIONS = {
  release: { options: {}, role: 'seller', state: 'released', landed: { state: 1 } },
  refund: { options: {}, role: 'seller', state: 'refunded', landed: { state: 2 }, late: true },
  payout: { options: {}, role: 'buyer', before: { state: 1 }, landed: { state: 1, paid: 1 } },
  fund: { options: { clusterOptions: { absent: true } }, role: 'seller', landed: {} },
};
async function sent(action) {
  const shape = ACTIONS[action], env = setupClient('native', shape.options);
  if (shape.before) env.cluster.setEscrow(shape.before);
  if (shape.late) env.cluster.advance(1, Number(env.terms.escrowExpirySeconds) - env.cluster.time);
  assert.equal(ok(await env.client[action](env.trade, await connected(env, shape.role))).state, 'sent');
  return env;
}

for (const action of Object.keys(ACTIONS)) for (const landed of [true, false]) {
  test(`${action} ${landed ? 'landed' : 'not landed'}, but the node lost the history: exact reason, unchanged record`, async () => {
    const env = await sent(action), record = structuredClone(only(env));
    if (landed) env.cluster.setEscrow(ACTIONS[action].landed);
    expire(env, record);
    prune(env, record);
    const before = footprint(env);
    assert.deepEqual(ok(await env.client.reconcile(env.trade)), [record], 'the record stays open');
    assert.deepEqual(await explain(env), [{
      intentId: record.intentId, reason: 'expired-history-unavailable', effect: landed ? 'visible' : 'absent',
      observedSlot: String(env.cluster.slot), historyFromSlot: String(Number(record.blockhashSlot) + 1),
      requiredSlot: record.blockhashSlot,
    }]);
    assert.equal(footprint(env), before, 'no write, wallet request or send');
    // Admission is unchanged: the open record still blocks every new action in this profile.
    const [, session] = [env.cluster.setEscrow({ state: 1 }), await connected(env, 'seller')];
    error(await env.client.payout(env.trade, session), 'CONFLICT');
  });
}

test('no diagnosis before expiry, and full history settles the record through the unchanged drop proof', async () => {
  const env = await sent('release'), record = structuredClone(only(env));
  prune(env, record);
  env.cluster.advance(Number(record.lastValidBlockHeight) - env.cluster.height);
  assert.deepEqual(ok(await env.client.reconcile(env.trade)), [record]);
  assert.deepEqual(await explain(env), [], 'height == lastValidBlockHeight can still land');
  env.cluster.advance(1);
  assert.deepEqual(await explain(env), [], 'only a reconciliation establishes evidence');
  ok(await env.client.reconcile(env.trade));
  assert.equal((await explain(env)).length, 1);
  env.cluster.firstAvailableBlock = Number(record.blockhashSlot);
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'dropped');
  assert.deepEqual(await explain(env), []);
});

test('a status found by the node settles the record and retires the diagnosis', async () => {
  const env = await sent('release'), record = structuredClone(only(env));
  env.cluster.setEscrow({ state: 1 });
  expire(env, record);
  prune(env, record);
  ok(await env.client.reconcile(env.trade));
  assert.equal((await explain(env)).length, 1);
  env.cluster.land(record.signature);
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'finalized');
  assert.deepEqual(await explain(env), []);
});

test('a failed or older escrow read is reported as unknown, never as absent', async () => {
  const cases = {
    offline: input => { if (input.method === 'getMultipleAccounts') throw new Error('SECRET provider detail'); },
    'before the expiry evidence': (input, cluster) => {
      if (input.method !== 'getMultipleAccounts') return undefined;
      const value = input.params[0].map(address => structuredClone(cluster.world.accounts.get(address) ?? null));
      return { context: { apiVersion: '4.1.2', slot: cluster.slot - 1 }, value };
    },
  };
  for (const [name, handle] of Object.entries(cases)) {
    const env = await sent('release'), record = structuredClone(only(env));
    expire(env, record);
    prune(env, record);
    ok(await env.client.reconcile(env.trade));
    const before = footprint(env);
    env.cluster.handle = handle;
    const [found] = await explain(env);
    assert.equal(found.reason, 'expired-history-unavailable', name);
    assert.equal(found.effect, 'unknown', name);
    assert.equal(footprint(env), before, name);
    assert.doesNotMatch(JSON.stringify(found), /SECRET/);
  }
});

test('a later reconciliation that cannot be trusted retires the earlier evidence', async () => {
  const env = await sent('release'), record = structuredClone(only(env));
  expire(env, record);
  prune(env, record);
  ok(await env.client.reconcile(env.trade));
  assert.equal((await explain(env)).length, 1);
  env.cluster.handle = input => (input.method === 'getGenesisHash' ? env.cluster.hashOf(7) : undefined);
  error(await env.client.reconcile(env.trade), 'WRONG_CHAIN');
  env.cluster.handle = undefined;
  assert.deepEqual(await explain(env), []);
  assert.deepEqual(only(env), record);
});

/** A preparation another device backed up unsigned, then restored here under a new profile id. */
async function restoredUnsigned() {
  const origin = setupClient('native', { seed: 'p' });
  ok(await origin.client.prepare(origin.trade, await connected(origin, 'seller'), 'release'));
  const env = setupClient('native', { terms: origin.terms, cluster: origin.cluster, seed: 'q',
    journalFake: makeJournal({ store: origin.journalFake.backup(), profileId: 'd'.repeat(32) }) });
  const [record] = ok(await env.client.recover(env.trade));
  assert.equal(record.state, 'prepared');
  return { env, record };
}

test('a restored unsigned record marked dropped is annotated when its effect is visible, and never held open', async () => {
  const { env, record } = await restoredUnsigned();
  env.cluster.setEscrow({ state: 1 });
  expire(env, record);
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'dropped', 'the drop rule is unchanged');
  const before = footprint(env);
  assert.deepEqual(await explain(env), [{
    intentId: record.intentId, reason: 'dropped-effect-visible', effect: 'visible',
    observedSlot: String(env.cluster.slot), historyFromSlot: null, requiredSlot: record.blockhashSlot,
  }]);
  assert.equal(footprint(env), before);
  assert.equal(ok(await env.client.payout(env.trade, await connected(env, 'seller'))).state, 'sent', 'the payout stays available');
});

test('a restored unsigned record is not annotated without a visible effect, a readable escrow or an unknown sender', async () => {
  const absent = await restoredUnsigned();
  expire(absent.env, absent.record);
  assert.equal(ok(await absent.env.client.reconcile(absent.env.trade))[0].state, 'dropped');
  assert.deepEqual(await explain(absent.env), []);
  absent.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts') throw new Error('offline'); };
  assert.deepEqual(await explain(absent.env), []);
  absent.env.cluster.handle = undefined;
  // This profile's own replacement released the escrow, so the sender is known.
  const replacement = ok(await absent.env.client.release(absent.env.trade, await connected(absent.env, 'seller'),
    { rebuildOf: absent.record.intentId }));
  absent.env.cluster.advance(2);
  absent.env.cluster.land(replacement.signature);
  absent.env.cluster.setEscrow({ state: 1 });
  absent.env.cluster.advance(1);
  assert.deepEqual(ok(await absent.env.client.reconcile(absent.env.trade)).map(r => r.state).sort(), ['dropped', 'finalized']);
  assert.deepEqual(await explain(absent.env), []);
});

test('a restored unsigned record whose history is gone stays open with the same reason', async () => {
  const { env, record } = await restoredUnsigned();
  env.cluster.setEscrow({ state: 1 });
  expire(env, record);
  prune(env, record);
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'prepared');
  const [found] = await explain(env);
  assert.deepEqual([found.reason, found.effect], ['expired-history-unavailable', 'visible']);
});

test('a profile without a doubtful record reads nothing, and a disposed or foreign capability is refused', async () => {
  const env = setupClient('native');
  assert.deepEqual(await explain(env), []);
  assert.equal(env.cluster.calls.length, 0);
  error(await env.client.explainIntents({ ...env.trade }), 'INVALID_INPUT');
  const stuck = await sent('release');
  expire(stuck, only(stuck));
  prune(stuck, only(stuck));
  ok(await stuck.client.reconcile(stuck.trade));
  stuck.cluster.handle = input => { if (input.method === 'getMultipleAccounts') stuck.client.dispose(); };
  error(await stuck.client.explainIntents(stuck.trade), 'CANCELLED');
  error(await stuck.client.explainIntents(stuck.trade), 'CANCELLED');
});
