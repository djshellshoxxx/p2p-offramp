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
  test(`${action} ${landed ? 'landed' : 'not landed'}, node history gone: exact reason, unchanged record`, async () => {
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
    env.cluster.setEscrow({ state: 1 });
    error(await env.client.payout(env.trade, await connected(env, 'seller')), 'CONFLICT');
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

test('a valid escrow read older than the expiry evidence shows the effect but never its absence', async () => {
  for (const landed of [false, true]) {
    const env = await sent('release'), record = structuredClone(only(env));
    if (landed) env.cluster.setEscrow({ state: 1 });
    expire(env, record);
    prune(env, record);
    ok(await env.client.reconcile(env.trade));
    // A lagging node: clock, block and accounts agree with each other, one slot before the proven expiry.
    env.cluster.advance(-1);
    ok(await env.client.read(env.trade));
    const [found] = await explain(env);
    assert.deepEqual([found.effect, found.observedSlot],
      landed ? ['visible', String(env.cluster.slot)] : ['unknown', null]);
    env.cluster.advance(1);
    assert.equal((await explain(env))[0].effect, landed ? 'visible' : 'absent');
  }
});

test('an escrow read that contradicts the journal is unknown, never an absent effect', async () => {
  const env = await sent('release'), release = only(env).signature;
  env.cluster.advance(2);
  env.cluster.land(release);
  env.cluster.setEscrow({ state: 1 });
  env.cluster.advance(1);
  assert.equal(ok(await env.client.reconcile(env.trade))[0].state, 'finalized');
  ok(await env.client.payout(env.trade, await connected(env, 'seller')));
  const all = env.journalFake.records(env.binding);
  const payout = structuredClone(all.find(record => record.action === 'payout'));
  expire(env, payout);
  prune(env, payout);
  ok(await env.client.reconcile(env.trade));
  assert.equal((await explain(env))[0].effect, 'absent');
  env.cluster.setEscrow({ state: 0 });
  const [found] = await explain(env);
  assert.deepEqual([found.intentId, found.effect, found.observedSlot], [payout.intentId, 'unknown', null]);
});

test('a record another tab settled after the evidence was collected is no longer explained as open', async () => {
  const env = await sent('release'), record = structuredClone(only(env));
  expire(env, record);
  prune(env, record);
  ok(await env.client.reconcile(env.trade));
  assert.equal(Object.isFrozen(await explain(env)), true);
  const other = setupClient('native', {
    terms: env.terms, cluster: env.cluster, journalFake: env.journalFake, seed: 'tab',
  });
  env.cluster.firstAvailableBlock = 0;
  assert.equal(ok(await other.client.reconcile(other.trade))[0].state, 'dropped');
  assert.deepEqual(await explain(env), []);
});

test('a dropped record with a signature is settled by the full history and gets no doubt of its own', async () => {
  const env = await sent('release'), record = structuredClone(only(env));
  // Another device of the seller released the escrow. The complete history shows that this signature never landed.
  env.cluster.setEscrow({ state: 1 });
  expire(env, record);
  const [dropped] = ok(await env.client.reconcile(env.trade));
  assert.equal(dropped.state, 'dropped');
  assert.equal(dropped.signature, record.signature);
  assert.deepEqual(await explain(env), []);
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

test('a restored unsigned dropped record is annotated when its effect is visible, never held open', async () => {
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
  const payout = ok(await env.client.payout(env.trade, await connected(env, 'seller')));
  assert.equal(payout.state, 'sent', 'the payout stays available');
});

test('a dropped record is not annotated without a visible effect, a readable escrow or an unknown sender', async () => {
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
  const settled = ok(await absent.env.client.reconcile(absent.env.trade));
  assert.deepEqual(settled.map(r => r.state).sort(), ['dropped', 'finalized']);
  assert.deepEqual(await explain(absent.env), []);
});

test('only a finalized record of the same action explains a visible effect of an unsigned dropped record', async () => {
  const { env, record } = await restoredUnsigned();
  expire(env, record);
  ok(await env.client.reconcile(env.trade));
  const settle = async (signature, err = null) => {
    env.cluster.advance(2);
    env.cluster.land(signature, { err });
    env.cluster.setEscrow({ state: 1, ...(err === null ? { paid: 1 } : {}) });
    env.cluster.advance(1);
    ok(await env.client.reconcile(env.trade));
  };
  const annotated = async () => (await explain(env)).map(found => [found.intentId, found.reason]);
  // This profile's replacement failed on chain, because another device had released the escrow already.
  const seller = await connected(env, 'seller');
  const rebuilt = ok(await env.client.release(env.trade, seller, { rebuildOf: record.intentId }));
  await settle(rebuilt.signature, 'AccountNotFound');
  const doubted = [[record.intentId, 'dropped-effect-visible']];
  assert.deepEqual(await annotated(), doubted, 'a failed release released nothing');
  await settle(ok(await env.client.payout(env.trade, seller)).signature);
  assert.deepEqual(env.journalFake.records(env.binding).map(r => r.state).sort(), ['dropped', 'failed', 'finalized']);
  assert.deepEqual(await annotated(), doubted, 'a payout does not explain the release');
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
  // Also when the revocation happens in the journal read and nothing is left to explain.
  const closing = setupClient('native'), { journal } = closing.journalFake, read = journal.read;
  journal.read = async (...args) => { closing.client.dispose(); return read(...args); };
  error(await closing.client.explainIntents(closing.trade), 'CANCELLED');
});
