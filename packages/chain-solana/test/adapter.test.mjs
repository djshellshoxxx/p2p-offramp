import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeIntentPayload, encodeBase64url, encodeIntentPayload, parseIntent } from '../../schemas/index.ts';
import { decodeSolanaJournalRecoveryHint } from '../../schemas/src/solana-recovery-reference.ts';
import { VaultStorageError } from '../../storage/src/idb-vault-store.ts';
import { EncryptedVaultService } from '../../storage/src/vault-service.ts';
import { fromLaneAIntent, toLaneAIntent } from '../src/adapter.ts';
import { isTerminal, parseSolanaIntent, transitionIntent, UNKNOWN_ORIGIN } from '../src/intent.ts';
import { admitIntent } from '../src/journal.ts';
import { planRelease, readTrustedSnapshot } from '../src/plan.ts';
import { SolanaChainReader } from '../src/reader.ts';
import { recheckPreparedBlockhash, signIntent } from '../src/submit.ts';
import { SOLANA_VAULT_JOURNAL_FORMAT, SolanaVaultJournal, solanaJournalRecordId } from '../src/vaultjournal.ts';
import { connected, makeJournal, MARGINS, setupClient } from './lifecycle-support.mjs';
import { error, key, ok, request } from './support.mjs';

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

test('signed-before-marker-is-refused-and-payout-unrepresentable', async () => {
  const { env: baseEnv, sent } = await records();
  const signed = parseSolanaIntent({
    ...structuredClone(sent),
    binding: { ...sent.binding },
    state: 'signed',
    sendMarkedAt: null,
  });
  // Exporting `signed` as unsigned `prepared` would let a round-trip downgrade a possibly broadcast tx into
  // cancellable own-unsigned `prepared`; adapter refuses it fail-closed until IntentV2 can carry it.
  error(toLaneAIntent(signed), 'UNSUPPORTED_PROVIDER');
  // An actual `prepared` intent with a signature is also rejected on import.
  const unsignedPrepared = parseSolanaIntent({
    ...structuredClone(sent),
    binding: { ...sent.binding },
    state: 'prepared',
    signature: null,
    sendMarkedAt: null,
  });
  const mappedPrepared = ok(toLaneAIntent(unsignedPrepared)).intent;
  assert.equal(ok(fromLaneAIntent(mappedPrepared, baseEnv.trade)).state, 'prepared');
  error(fromLaneAIntent({
    ...mappedPrepared,
    binding: { ...mappedPrepared.binding },
    submission: { ...mappedPrepared.submission, signature: sent.signature },
  }, baseEnv.trade), 'INVALID_INPUT');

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

test('b1b-f2-unmarked-unsigned-failed-and-expired-roundtrip-as-terminal', async () => {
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
  assert.equal(reimportedCancel.state, 'cancelled');
  assert.equal(isTerminal(reimportedCancel), true);
  assert.equal(reimportedCancel.signature, null);
  assert.equal(reimportedCancel.sendMarkedAt, null);
  assert.equal(reimportedCancel.outcome, null);
  assert.equal(reimportedCancel.originProfileId, cancelled.originProfileId);
  assert.equal(reimportedCancel.intentId, cancelled.intentId);
  assert.equal(reimportedCancel.updatedAt, cancelled.updatedAt);

  // Re-imported cancelled intent is terminal and cannot be re-armed for recheck or wallet signing.
  const reader = new SolanaChainReader({ rpc: env.cluster.rpc, registry: makeRegistryFor(env), now: () => 123 });
  const snap = ok(await readTrustedSnapshot(reader, env.trade, request()));
  const plan = ok(planRelease(env.trade, snap, 'seller', MARGINS));
  const submitCtx = {
    rpc: env.cluster.rpc,
    journal: env.journalFake.journal,
    clock: { now: () => 1_000 },
    random: () => new Uint8Array(32).fill(9),
    timeoutMs: 2_000,
    floors: new Map(),
  };
  await assert.rejects(() => recheckPreparedBlockhash(submitCtx, env.trade, reimportedCancel, plan),
    thrown => thrown?.code === 'CONFLICT');
  const session = await connected(env, 'seller');
  await assert.rejects(() => signIntent(submitCtx, env.trade, { record: reimportedCancel, revision: 1 }, session),
    thrown => thrown?.code === 'UNAUTHORIZED');

  // Unsigned dropped record also round-trips as terminal `dropped` preserving replacementOf.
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
  assert.equal(reimportedDrop.state, 'dropped');
  assert.equal(isTerminal(reimportedDrop), true);
  assert.equal(reimportedDrop.signature, null);
  assert.equal(reimportedDrop.sendMarkedAt, null);
  assert.equal(reimportedDrop.outcome, null);
  assert.equal(reimportedDrop.replacementOf, dropped.replacementOf);
  assert.equal(reimportedDrop.originProfileId, dropped.originProfileId);
});

function makeRegistryFor(env) {
  return {
    network: id => (id === env.binding.networkId ? env.trade.network : null),
    deployment: (networkId, id) =>
      networkId === env.binding.networkId && id === env.binding.deploymentId ? env.trade.deployment : null,
  };
}

class MemoryVaultStore {
  rows = new Map();
  subscribeInvalidation() { return () => {}; }
  async get(id) { return structuredClone(this.rows.get(id)); }
  async add(row, options) {
    options?.assertCurrent?.();
    this.rows.set(row.profileId, structuredClone(row));
  }
  async compareAndSwap(expected, next, options) {
    options?.assertCurrent?.();
    if (JSON.stringify(this.rows.get(expected.profileId)) !== JSON.stringify(expected)) {
      throw new VaultStorageError('CONFLICT');
    }
    this.rows.set(next.profileId, structuredClone(next));
  }
}

test('b1b-f2-multi-intent-vault-admission-payout-and-dropped-lineage', async t => {
  const { env, cancelled } = await unsignedCancelled();
  const c1 = parseSolanaIntent({
    ...structuredClone(cancelled),
    binding: { ...cancelled.binding },
    intentId: encodeBase64url(new Uint8Array(32).fill(1)),
  });
  const c2 = parseSolanaIntent({
    ...structuredClone(cancelled),
    binding: { ...cancelled.binding },
    intentId: encodeBase64url(new Uint8Array(32).fill(2)),
    createdAt: cancelled.createdAt + 10,
    updatedAt: cancelled.updatedAt + 10,
  });
  const sentEnv = setupClient('native', { seed: 'live-release' });
  const liveSubmission = ok(await sentEnv.client.release(sentEnv.trade, await connected(sentEnv, 'seller')));
  const rel = parseSolanaIntent({
    ...structuredClone(sentEnv.journalFake.records(sentEnv.binding)[0]),
    binding: { ...env.binding },
    intentId: encodeBase64url(new Uint8Array(32).fill(3)),
  });
  const fin = transitionIntent(rel, 'finalized', rel.updatedAt + 5, { outcome: { slot: '900', err: null } });

  const impC1 = ok(fromLaneAIntent(ok(toLaneAIntent(c1)).intent, env.trade));
  const impC2 = ok(fromLaneAIntent(ok(toLaneAIntent(c2)).intent, env.trade));
  const impRel = ok(fromLaneAIntent(ok(toLaneAIntent(fin)).intent, env.trade));
  assert.equal(impC1.state, 'cancelled');
  assert.equal(impC2.state, 'cancelled');
  assert.equal(impRel.state, 'unknown');

  const ordered = [impC1, impC2, impRel].sort((a, b) => (a.intentId < b.intentId ? -1 : 1));
  const vaultDoc = { format: SOLANA_VAULT_JOURNAL_FORMAT, binding: env.binding, revision: 6, records: ordered };
  const payload = encodeBase64url(new TextEncoder().encode(JSON.stringify(vaultDoc)));

  // Offline hint parser and SolanaVaultJournal both require <= 1 open intent per trade.
  const hint = decodeSolanaJournalRecoveryHint(payload);
  assert.equal(hint.intentId, impRel.intentId);
  assert.equal(hint.storedState, 'unknown');

  const store = new MemoryVaultStore();
  const vault = new EncryptedVaultService(store, crypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = ok(await vault.create('synthetic multi-intent test passphrase'));
  const record = { id: solanaJournalRecordId(env.binding), kind: 'journal', schemaVersion: 1, payload };
  ok(await vault.commit(session.sessionId, 0, [{ op: 'put', record }]));
  const vaultJournal = new SolanaVaultJournal(vault, session);
  t.after(() => vaultJournal.dispose());
  const loaded = ok(await vaultJournal.read(env.binding));
  assert.equal(loaded.records.length, 3);
  assert.equal(loaded.records.filter(r => !isTerminal(r)).length, 1);

  // Reconcile the live release, then verify payout is admitted and executes without CONFLICT.
  const clientEnv = setupClient('native', {
    terms: env.terms,
    cluster: sentEnv.cluster,
    journalFake: { journal: vaultJournal },
  });
  sentEnv.cluster.advance(2);
  sentEnv.cluster.land(liveSubmission.signature);
  sentEnv.cluster.setEscrow({ state: 1 });
  sentEnv.cluster.advance(1);
  const reconciled = ok(await clientEnv.client.reconcile(clientEnv.trade));
  assert.equal(reconciled.find(r => r.intentId === impRel.intentId).state, 'finalized');
  const payout = ok(await clientEnv.client.payout(clientEnv.trade, await connected(clientEnv, 'buyer')));
  assert.equal(payout.state, 'sent');

  // Cross-profile restore on a pruned RPC node does not block on imported unsigned cancelled records.
  const prunedCluster = setupClient('native').cluster;
  prunedCluster.firstAvailableBlock = 999_999;
  const crossStore = makeJournal({ profileId: 'f'.repeat(32) });
  await crossStore.journal.write(env.binding, 0, impC1);
  await crossStore.journal.write(env.binding, 1, impC2);
  const crossClient = setupClient('native', { terms: env.terms, cluster: prunedCluster, journalFake: crossStore });
  const recoveredCross = ok(await crossClient.client.recover(crossClient.trade));
  assert.deepEqual(recoveredCross.map(r => r.state), ['cancelled', 'cancelled']);
  assert.equal(ok(await crossClient.client.release(crossClient.trade, await connected(crossClient, 'seller'))).state,
    'sent');

  // Unsigned dropped record preserves 'dropped' and replacementOf lineage across same- and cross-profile recover().
  const prepDrop = parseSolanaIntent({
    ...structuredClone(c1),
    binding: { ...c1.binding },
    intentId: encodeBase64url(new Uint8Array(32).fill(4)),
    state: 'prepared',
  });
  const dropped = transitionIntent(prepDrop, 'dropped', c1.updatedAt + 1);
  const impDrop = ok(fromLaneAIntent(ok(toLaneAIntent(dropped)).intent, env.trade));
  assert.equal(impDrop.state, 'dropped');

  for (const profileId of [impDrop.originProfileId, 'e'.repeat(32)]) {
    const j = makeJournal({ profileId });
    await j.journal.write(env.binding, 0, impDrop);
    const c = setupClient('native', { terms: env.terms, cluster: setupClient('native').cluster, journalFake: j });
    const [afterRecover] = ok(await c.client.recover(c.trade));
    assert.equal(afterRecover.state, 'dropped', `recover(${profileId}) must preserve dropped state`);
  }

  const nextPrepared = parseSolanaIntent({
    ...structuredClone(c1),
    binding: { ...c1.binding },
    intentId: encodeBase64url(new Uint8Array(32).fill(5)),
    state: 'prepared',
    createdAt: dropped.updatedAt + 1,
    updatedAt: dropped.updatedAt + 1,
  });
  assert.throws(() => admitIntent([impDrop], nextPrepared), thrown => thrown?.code === 'CONFLICT');
  const validRebuild = parseSolanaIntent({
    ...structuredClone(nextPrepared),
    binding: { ...nextPrepared.binding },
    replacementOf: impDrop.intentId,
  });
  admitIntent([impDrop], validRebuild);
});

test('b1b-f2-signed-terminal-labels-never-trusted', async () => {
  const { env, sent } = await records();
  const signedOnly = parseSolanaIntent({
    ...structuredClone(sent),
    binding: { ...sent.binding },
    state: 'signed',
    sendMarkedAt: null,
  });
  assert.throws(() => transitionIntent(signedOnly, 'cancelled', signedOnly.updatedAt + 1), e => e?.code === 'CONFLICT');
  const signedCancelled = parseSolanaIntent({
    ...structuredClone(signedOnly),
    binding: { ...signedOnly.binding },
    state: 'cancelled',
    updatedAt: signedOnly.updatedAt + 1,
  });
  const signedDroppedUnmarked = transitionIntent(signedOnly, 'dropped', signedOnly.updatedAt + 1);
  const signedDroppedMarked = transitionIntent(sent, 'dropped', sent.updatedAt + 1);
  const signedFailedUnmarked = transitionIntent(signedOnly, 'failed', signedOnly.updatedAt + 1,
    { outcome: { slot: '900', err: 'BlockhashNotFound' } });
  const signedFailedMarked = transitionIntent(sent, 'failed', sent.updatedAt + 1,
    { outcome: { slot: '900', err: 'BlockhashNotFound' } });
  const signedFinalizedUnmarked = transitionIntent(signedOnly, 'finalized', signedOnly.updatedAt + 1,
    { outcome: { slot: '900', err: null } });
  const signedFinalizedMarked = transitionIntent(sent, 'finalized', sent.updatedAt + 1,
    { outcome: { slot: '900', err: null } });

  for (const [record, expectedState] of [
    [signedCancelled, 'signed'],
    [signedDroppedUnmarked, 'signed'],
    [signedDroppedMarked, 'unknown'],
    [signedFailedUnmarked, 'signed'],
    [signedFailedMarked, 'unknown'],
    [signedFinalizedUnmarked, 'signed'],
    [signedFinalizedMarked, 'unknown'],
  ]) {
    const mapped = ok(toLaneAIntent(record));
    assert.notEqual(mapped.intent.submission.signature, null);
    const reimported = ok(fromLaneAIntent(mapped.intent, env.trade));
    assert.equal(reimported.state, expectedState, record.state);
    assert.equal(isTerminal(reimported), false);
    assert.equal(reimported.outcome, null);
    assert.equal(reimported.signature, record.signature);
  }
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
