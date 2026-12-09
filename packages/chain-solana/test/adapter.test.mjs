import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeIntentPayload, decodeIntentPayload, parseIntent } from '../../schemas/index.ts';
import { fromLaneAIntent, toLaneAIntent } from '../src/adapter.ts';
import { parseSolanaIntent, transitionIntent, UNKNOWN_ORIGIN } from '../src/intent.ts';
import { connected, makeJournal, setupClient } from './lifecycle-support.mjs';
import { error, key, ok } from './support.mjs';

async function records() {
  const env = setupClient('native');
  const sent = ok(await env.client.release(env.trade, await connected(env, 'seller')));
  const [record] = env.journalFake.records(env.binding);
  return { env, sent: parseSolanaIntent(record), signature: sent.signature };
}

async function unsignedCancelled() {
  const env = setupClient('native', { wallet: { rejectSign: true } });
  error(await env.client.release(env.trade, await connected(env, 'seller')), 'USER_REJECTED');
  return { env, cancelled: parseSolanaIntent(env.journalFake.records(env.binding)[0]) };
}

test('maps-onto-lane-a-intent-v2', async () => {
  const { env, sent } = await records();
  const mapped = ok(toLaneAIntent(sent));
  assert.equal(mapped.intent.version, 2);
  assert.equal(mapped.intent.state, 'pending');
  assert.deepEqual(mapped.intent.submission, {
    chain: 'solana',
    signature: sent.signature,
    blockhash: sent.blockhash,
    lastValidBlockHeight: sent.lastValidBlockHeight,
  });
  assert.equal(mapped.intent.sendMarkedAt, sent.sendMarkedAt);
  assert.deepEqual(mapped.lossy, ['walletGeneration']);
  // Lane A's own codec accepts it byte for byte.
  assert.deepEqual(decodeIntentPayload(encodeIntentPayload(mapped.intent)), mapped.intent);
  const request = JSON.parse(mapped.intent.preparedRequest);
  assert.deepEqual(Object.keys(request), [
    'format',
    'genesisHash',
    'programId',
    'programDataSha256',
    'escrow',
    'role',
    'message',
    'blockhashSlot',
  ]);
  assert.equal(request.genesisHash, env.trade.network.genesisHash);
  const states = {
    sendMarked: 'broadcast-unknown',
    unknown: 'broadcast-unknown',
    finalized: 'finalized',
    failed: 'failed',
    dropped: 'expired',
  };
  const marked = parseSolanaIntent({ ...structuredClone(sent), binding: { ...sent.binding }, state: 'sendMarked' });
  for (const [state, expected] of Object.entries(states)) {
    const base = state === 'unknown' || state === 'sendMarked' ? marked : sent;
    const next =
      state === 'sendMarked'
        ? marked
        : state === 'unknown'
          ? parseSolanaIntent({ ...structuredClone(marked), binding: { ...marked.binding }, state: 'unknown' })
          : transitionIntent(
              base,
              state,
              1,
              state === 'dropped'
                ? {}
                : { outcome: { slot: '900', err: state === 'failed' ? 'InstructionError:0:Custom:6012' : null } },
            );
    const laneA = ok(toLaneAIntent(next)).intent;
    assert.equal(laneA.state, expected, state);
    assert.deepEqual(parseIntent(laneA), laneA);
  }
});

test('signed-before-marker-is-lossy-and-payout-unrepresentable', async () => {
  const { env: baseEnv, sent } = await records();
  const signed = parseSolanaIntent({
    ...structuredClone(sent),
    binding: { ...sent.binding },
    state: 'signed',
    sendMarkedAt: null,
  });
  const mapped = ok(toLaneAIntent(signed));
  assert.equal(mapped.intent.state, 'prepared');
  assert.equal(mapped.intent.submission.signature, null);
  assert.ok(mapped.lossy.includes('signature-before-marker'));
  const reimported = ok(fromLaneAIntent(mapped.intent, baseEnv.trade));
  assert.equal(reimported.state, 'prepared');
  assert.equal(reimported.signature, null);

  for (const [escrowState, expectedState] of [
    [1, 'released'],
    [2, 'refunded'],
  ]) {
    const env = setupClient('native');
    env.cluster.setEscrow({ state: escrowState });
    ok(await env.client.payout(env.trade, await connected(env, 'buyer')));
    const payout = parseSolanaIntent(env.journalFake.records(env.binding)[0]);
    assert.equal(payout.expectedEscrowState, expectedState);
    error(toLaneAIntent(payout), 'UNSUPPORTED_PROVIDER');
  }
});

test('import-never-trusts-terminal-labels', async () => {
  const { env, sent } = await records();
  const finalized = transitionIntent(sent, 'finalized', 1, { outcome: { slot: '900', err: null } });
  const laneA = ok(toLaneAIntent(finalized)).intent;
  const imported = ok(fromLaneAIntent(laneA, env.trade));
  assert.equal(imported.state, 'unknown', 'a stored "finalized" is re-observed from chain state');
  assert.equal(imported.outcome, null);
  assert.equal(imported.signature, sent.signature);
  const allStates = ['broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'expired', 'reorged',
    'replaced'];
  for (const state of allStates) {
    const marked = ok(fromLaneAIntent(
      { ...laneA, binding: { ...laneA.binding }, submission: { ...laneA.submission }, state },
      env.trade,
    ));
    assert.equal(marked.state, 'unknown', state);
    assert.equal(marked.sendMarkedAt, laneA.sendMarkedAt);
    if (state !== 'broadcast-unknown') {
      const unmarked = ok(fromLaneAIntent(
        { ...laneA, binding: { ...laneA.binding }, submission: { ...laneA.submission }, state, sendMarkedAt: null },
        env.trade,
      ));
      assert.equal(unmarked.state, 'signed', state);
      assert.equal(unmarked.sendMarkedAt, null);
    }
  }
  // V1 has no provenance: origin is UNKNOWN_ORIGIN and the record is possibly sent.
  const { sendMarkedAt, originProfileId, ...v1 } = laneA;
  assert.ok(sendMarkedAt !== null && originProfileId);
  const legacy = ok(
    fromLaneAIntent({ ...v1, version: 1, submission: { ...v1.submission }, binding: { ...v1.binding } }, env.trade),
  );
  assert.equal(legacy.originProfileId, UNKNOWN_ORIGIN);
  assert.equal(legacy.state, 'signed');
  // A marked shared-schema intent without its signature cannot be reconciled by signature: refused.
  const unsigned = {
    ...laneA,
    binding: { ...laneA.binding },
    state: 'broadcast-unknown',
    submission: { ...laneA.submission, signature: null },
  };
  error(fromLaneAIntent(unsigned, env.trade), 'UNSUPPORTED_PROVIDER');
  // Tampered or foreign prepared requests are refused.
  const request = JSON.parse(laneA.preparedRequest);
  const tamper = changes => ({
    ...laneA,
    binding: { ...laneA.binding },
    submission: { ...laneA.submission },
    preparedRequest: JSON.stringify({ ...request, ...changes }),
  });
  error(fromLaneAIntent(tamper({ programId: '11111111111111111111111111111111' }), env.trade), 'WRONG_CHAIN');
  error(fromLaneAIntent(tamper({ format: 'other' }), env.trade), 'UNSUPPORTED_VERSION');
  error(
    fromLaneAIntent(
      {
        ...laneA,
        binding: { ...laneA.binding },
        submission: { ...laneA.submission },
        preparedRequest: `${laneA.preparedRequest} `,
      },
      env.trade,
    ),
    'INVALID_INPUT',
  );
  error(fromLaneAIntent({ ...laneA, extra: 1 }, env.trade), 'INVALID_INPUT');
});

test('b1b-f2-unmarked-unsigned-failed-and-expired-roundtrip-as-prepared', async () => {
  const { env, cancelled } = await unsignedCancelled();
  assert.equal(cancelled.signature, null);
  assert.equal(cancelled.sendMarkedAt, null);

  const mappedCancel = ok(toLaneAIntent(cancelled));
  assert.equal(mappedCancel.intent.state, 'failed');
  assert.equal(mappedCancel.intent.submission.signature, null);
  assert.equal(mappedCancel.intent.sendMarkedAt, null);
  assert.ok(mappedCancel.lossy.includes('cancelled-as-failed'));
  assert.deepEqual(decodeIntentPayload(encodeIntentPayload(mappedCancel.intent)), mappedCancel.intent);

  const reimportedCancel = ok(fromLaneAIntent(mappedCancel.intent, env.trade));
  assert.equal(reimportedCancel.state, 'prepared');
  assert.equal(reimportedCancel.signature, null);
  assert.equal(reimportedCancel.sendMarkedAt, null);
  assert.equal(reimportedCancel.outcome, null);
  assert.equal(reimportedCancel.originProfileId, cancelled.originProfileId);
  assert.equal(reimportedCancel.intentId, cancelled.intentId);
  assert.equal(reimportedCancel.updatedAt, cancelled.updatedAt);

  // Same-profile recovery cancels its own never-marked preparation cleanly.
  const sameStore = makeJournal({ profileId: cancelled.originProfileId });
  await sameStore.journal.write(env.binding, 0, reimportedCancel);
  const sameProfile = setupClient('native', { terms: env.terms, cluster: env.cluster, journalFake: sameStore });
  const [localRecovered] = ok(await sameProfile.client.recover(sameProfile.trade));
  assert.equal(localRecovered.state, 'cancelled');

  // Unsigned dropped record also round-trips and never trusts the stored "expired" label without chain expiry.
  const prepared = parseSolanaIntent({ ...structuredClone(cancelled), binding: { ...cancelled.binding },
    state: 'prepared', replacementOf: 'A'.repeat(43) });
  const dropped = transitionIntent(prepared, 'dropped', cancelled.updatedAt + 1);
  assert.equal(dropped.signature, null);
  assert.equal(dropped.sendMarkedAt, null);

  const mappedDrop = ok(toLaneAIntent(dropped));
  assert.equal(mappedDrop.intent.state, 'expired');
  assert.equal(mappedDrop.intent.submission.signature, null);
  assert.equal(mappedDrop.intent.sendMarkedAt, null);
  assert.deepEqual(mappedDrop.lossy, ['walletGeneration']);

  const reimportedDrop = ok(fromLaneAIntent(mappedDrop.intent, env.trade));
  assert.equal(reimportedDrop.state, 'prepared');
  assert.equal(reimportedDrop.signature, null);
  assert.equal(reimportedDrop.sendMarkedAt, null);
  assert.equal(reimportedDrop.outcome, null);
  assert.equal(reimportedDrop.replacementOf, dropped.replacementOf);
  assert.equal(reimportedDrop.originProfileId, dropped.originProfileId);

  // Restored into another profile, imported "expired" stays open until chain height passes lastValidBlockHeight.
  const otherStore = makeJournal({ profileId: 'f'.repeat(32) });
  await otherStore.journal.write(env.binding, 0, reimportedDrop);
  const restored = setupClient('native', { terms: env.terms, cluster: env.cluster, journalFake: otherStore });
  assert.equal(ok(await restored.client.recover(restored.trade))[0].state, 'prepared');
  restored.cluster.advance(Number(reimportedDrop.lastValidBlockHeight) + 1 - restored.cluster.height);
  assert.equal(ok(await restored.client.reconcile(restored.trade))[0].state, 'dropped');
});

test('unsigned-marked-v1-and-hostile-inputs-fail-closed', async () => {
  const { env, cancelled } = await unsignedCancelled();
  const baseV2 = ok(toLaneAIntent(cancelled)).intent;
  const markedBase = { ...baseV2, binding: { ...baseV2.binding },
    submission: { ...baseV2.submission, signature: null }, sendMarkedAt: baseV2.updatedAt,
    updatedAt: baseV2.updatedAt + 1 };

  // sendMarkedAt !== null && signature === null must still fail closed for every non-prepared state.
  for (const state of ['broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired',
    'replaced']) {
    error(fromLaneAIntent({ ...markedBase, binding: { ...markedBase.binding },
      submission: { ...markedBase.submission }, state }, env.trade), 'UNSUPPORTED_PROVIDER');
  }

  // V1 lacks explicit sendMarkedAt === null provenance (D9: missing marker = possibly sent).
  const { sendMarkedAt: _m, originProfileId: _o, ...v1Base } = baseV2;
  const v1Prepared = ok(fromLaneAIntent({ ...v1Base, version: 1, binding: { ...v1Base.binding },
    submission: { ...v1Base.submission, signature: null }, state: 'prepared' }, env.trade));
  assert.equal(v1Prepared.state, 'prepared');
  assert.equal(v1Prepared.originProfileId, UNKNOWN_ORIGIN);
  for (const state of ['broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired',
    'replaced']) {
    error(fromLaneAIntent({ ...v1Base, version: 1, binding: { ...v1Base.binding },
      submission: { ...v1Base.submission, signature: null }, state }, env.trade), 'UNSUPPORTED_PROVIDER');
  }

  // V2 unmarked unsigned intents in broadcast/confirmed/finalized/reorged/replaced states fail closed.
  for (const state of ['pending', 'confirmed', 'finalized', 'reorged', 'replaced']) {
    error(fromLaneAIntent({ ...baseV2, binding: { ...baseV2.binding },
      submission: { ...baseV2.submission, signature: null }, sendMarkedAt: null, state }, env.trade),
    'UNSUPPORTED_PROVIDER');
  }

  // Invalid states, unsupported actions/expected states, wrong chain, and malformed/hostile inputs fail closed.
  const { sent } = await records();
  const signedV2 = ok(toLaneAIntent(sent)).intent;
  for (const change of [
    { state: 'dropped' },
    { state: 'cancelled' },
    { action: 'payout', expectedEscrowState: 'released' },
    { action: 'payout', expectedEscrowState: 'refunded' },
    { expectedEscrowState: 'released' },
    { expectedEscrowState: 'refunded' },
    { action: 'approve' },
    { state: 'prepared', submission: { ...signedV2.submission } },
  ]) {
    error(fromLaneAIntent({ ...signedV2, binding: { ...signedV2.binding },
      submission: change.submission ?? { ...signedV2.submission }, ...change }, env.trade), 'INVALID_INPUT');
  }

  // Wrong chain / EVM binding fails closed with WRONG_CHAIN.
  error(fromLaneAIntent({
    ...baseV2,
    binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' },
    account: `0x${'12'.repeat(20)}`,
    submission: { chain: 'evm', hash: null, nonce: null },
  }, env.trade), 'WRONG_CHAIN');

  // Unbranded trade object and wrong-network/tampered metadata fail closed.
  error(fromLaneAIntent(signedV2, { ...env.trade }), 'INVALID_INPUT');
  const req = JSON.parse(signedV2.preparedRequest);
  error(fromLaneAIntent({ ...signedV2, binding: { ...signedV2.binding }, submission: { ...signedV2.submission },
    preparedRequest: JSON.stringify({ ...req, escrow: key('other-escrow') }) }, env.trade), 'INTEGRITY_FAILURE');

  // Prototype and getter traps never execute accessors.
  let getterCalls = 0;
  const trappedV2 = { ...signedV2, binding: { ...signedV2.binding }, submission: { ...signedV2.submission } };
  delete trappedV2.state;
  Object.defineProperty(trappedV2, 'state', { enumerable: true, get() { getterCalls++; return 'failed'; } });
  error(fromLaneAIntent(trappedV2, env.trade), 'INVALID_INPUT');
  error(fromLaneAIntent(Object.setPrototypeOf({ ...signedV2 }, { extra: 1 }), env.trade), 'INVALID_INPUT');

  const trappedSolana = structuredClone(cancelled);
  delete trappedSolana.state;
  Object.defineProperty(trappedSolana, 'state', { enumerable: true, get() { getterCalls++; return 'cancelled'; } });
  error(toLaneAIntent(trappedSolana), 'INVALID_INPUT');
  error(toLaneAIntent(Object.setPrototypeOf(structuredClone(cancelled), { extra: 1 })), 'INVALID_INPUT');
  assert.equal(getterCalls, 0);
});
