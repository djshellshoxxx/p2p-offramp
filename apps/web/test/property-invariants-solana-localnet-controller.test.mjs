import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { SOLANA_FUNDING_PROPOSAL_FORMAT as FORMAT } from '../src/solana-localnet/funding-proposal.ts';
import { riskKey, riskRecordId } from '../src/solana-localnet/manual-risk.ts';
import { SolanaUiFailure } from '../src/solana-localnet/validation.ts';
import { configOption } from './solana-localnet-support.mjs';
import { fixture, success, PASS, DEST } from './solana-funding-flow-support.mjs';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

function makeManualRiskAck(termsHash, role = 'seller') {
  return {
    termsHash,
    role,
    disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true,
    deadlineRiskAcknowledged: true,
  };
}

function assertSnapshotInvariants(snap, tag) {
  assert.equal(snap.version, 1, `${tag}: snapshot version=1`);
  assert.equal(snap.tradeCapacity.limit, 8, `${tag}: tradeCapacity.limit=8`);
  assert.ok(snap.tradeCapacity.used >= 0, `${tag}: tradeCapacity.used >= 0`);
  if (snap.phase === 'locked') {
    assert.equal(snap.profileId, null, `${tag}: locked profileId=null`);
    assert.equal(snap.wallet, null, `${tag}: locked wallet=null`);
    assert.equal(snap.review, null, `${tag}: locked review=null`);
    assert.equal(snap.migrationReview, null, `${tag}: locked migrationReview=null`);
    assert.deepEqual(snap.trades, [], `${tag}: locked strips trades`);
    assert.deepEqual(snap.proposals, [], `${tag}: locked strips proposals`);
    assert.equal(snap.tradeCapacity.used, 0, `${tag}: locked tradeCapacity.used=0`);
  } else {
    assert.ok(typeof snap.profileId === 'string' && /^[0-9a-f]{32}$/.test(snap.profileId), `${tag}: open profileId format`);
  }
}

test('PBT: SolanaRecoveryController constructor guards, exportOnly lockdown, observer isolation, BUSY serialization, and post-dispose LOCKED', async t => {
  const SEED = 0x97010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-ctor`;
  const f = await fixture(t);

  // 1. Constructor fail-closed checks
  for (const [label, badCfg] of [
    ['ReleaseEnabled=1', { ...f.config, ReleaseEnabled: 1 }],
    ['ReleaseEnabled=-1', { ...f.config, ReleaseEnabled: -1 }],
    ['ReleaseEnabled=NaN', { ...f.config, ReleaseEnabled: Number.NaN }],
    ['non-solana-chain', { ...f.config, network: { ...f.config.network, chain: 'evm' } }],
    ['testnet-env', { ...f.config, network: { ...f.config.network, environment: 'testnet' } }],
  ]) {
    assert.throws(
      () => new SolanaRecoveryController(badCfg, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc),
      err => err instanceof SolanaUiFailure && err.code === 'WRONG_CHAIN',
      `${tag}: ${label} -> WRONG_CHAIN`,
    );
  }
  const throwingSend = { get sendTransaction() { throw new Error('getter-boom'); } };
  for (const [label, rpc, sendRpc] of [
    ['null-rpc', null, f.env.cluster.sendRpc],
    ['primitive-rpc', 'rpc', f.env.cluster.sendRpc],
    ['empty-sendRpc', f.env.cluster.rpc, {}],
    ['throwing-sendRpc-getter', f.env.cluster.rpc, throwingSend],
    ['aliased-rpc-sendRpc', f.env.cluster.sendRpc, f.env.cluster.sendRpc],
  ]) {
    assert.throws(
      () => new SolanaRecoveryController(f.config, f.env.walletFake.wallet, rpc, sendRpc),
      err => err instanceof SolanaUiFailure && err.code === 'INVALID_INPUT',
      `${tag}: ${label} -> INVALID_INPUT`,
    );
  }

  // 2. exportOnly mode denies every non-locked command with WALLET_REQUIRED, isolates throwing onSnapshot, and permits locked export only for known profile
  let observerCalls = 0;
  const exportOnly = new SolanaRecoveryController(
    f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
    {
      store: f.data,
      exportOnly: true,
      onSnapshot: () => {
        observerCalls++;
        throw new Error('observer-must-not-grant-authority');
      },
    },
  );
  try {
    const statusRes = success(await exportOnly.dispatch({ type: 'status' }));
    assertSnapshotInvariants(statusRes.snapshot, `${tag}:exportOnly-status`);
    assert.ok(statusRes.snapshot.profileIds.includes(f.id), `${tag}: exportOnly status discovers profile`);

    const rpcBefore = f.env.cluster.calls.length;
    const writesBefore = f.data.writes;
    const denied = [
      { type: 'profile.create', passphrase: PASS },
      { type: 'profile.unlock', profileId: f.id, passphrase: PASS },
      { type: 'backup.export' },
      { type: 'refresh' },
      { type: 'recovery.export', tradeId: randHex(rng, 64) },
      { type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'seller' },
      { type: 'funding.proposal.import', text: JSON.stringify(f.proposal(99)) },
      { type: 'funding.wallet.connect', proposalId: randHex(rng, 32) },
      { type: 'funding.prepare', proposalId: randHex(rng, 32) },
      { type: 'wallet.connect', tradeId: randHex(rng, 64) },
      { type: 'journal.migration.prepare', tradeId: randHex(rng, 64) },
      { type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(randHex(rng, 64), 'seller') },
    ];
    for (const cmd of denied) {
      const res = await exportOnly.dispatch(cmd);
      assert.equal(res.ok, false, `${tag}: exportOnly refuses ${cmd.type}`);
      assert.equal(res.code, 'WALLET_REQUIRED', `${tag}: exportOnly ${cmd.type} -> WALLET_REQUIRED`);
      assertSnapshotInvariants(res.snapshot, `${tag}:exportOnly-${cmd.type}`);
    }
    const verifyBytes = new Uint8Array([1, 2, 3, 4]);
    const vRes = await exportOnly.dispatch({ type: 'backup.verify', profileId: f.id, bytes: verifyBytes, passphrase: PASS });
    assert.equal(vRes.code, 'WALLET_REQUIRED', `${tag}: exportOnly backup.verify -> WALLET_REQUIRED`);
    assert.equal(verifyBytes.every(b => b === 0), true, `${tag}: exportOnly backup.verify zeroes caller bytes`);
    assert.equal(f.env.cluster.calls.length, rpcBefore, `${tag}: exportOnly makes 0 RPC calls`);
    assert.equal(f.data.writes, writesBefore, `${tag}: exportOnly makes 0 vault writes`);

    const badLockedExport = await exportOnly.dispatch({ type: 'backup.exportLocked', profileId: randHex(rng, 32), uncheckedAcknowledged: true });
    assert.equal(badLockedExport.code, 'UNAUTHORIZED', `${tag}: exportOnly unknown profile exportLocked -> UNAUTHORIZED`);

    const lockedExport = success(await exportOnly.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true }));
    assert.equal(lockedExport.backupAuthentication, 'not-checked', `${tag}: exportOnly locked backup authentication`);
    assert.ok(lockedExport.backupBytes instanceof Uint8Array && lockedExport.backupBytes.byteLength > 0, `${tag}: exportOnly backup bytes non-empty`);
    assert.ok(observerCalls >= 2, `${tag}: throwing onSnapshot was invoked and isolated`);

    const lockRes = success(await exportOnly.dispatch({ type: 'profile.lock' }));
    assertSnapshotInvariants(lockRes.snapshot, `${tag}:exportOnly-lock`);
  } finally {
    exportOnly.dispose();
  }
  assert.equal((await exportOnly.dispatch({ type: 'status' })).code, 'LOCKED', `${tag}: post-dispose status -> LOCKED`);
  assert.equal((await exportOnly.dispatch({ type: 'profile.lock' })).code, 'LOCKED', `${tag}: post-dispose profile.lock -> LOCKED`);
  const postDisposeBytes = new Uint8Array([7, 8, 9]);
  assert.equal(
    (await exportOnly.dispatch({ type: 'backup.verify', profileId: f.id, bytes: postDisposeBytes, passphrase: PASS })).code,
    'LOCKED',
    `${tag}: post-dispose backup.verify -> LOCKED`,
  );
  assert.equal(postDisposeBytes.every(b => b === 0), true, `${tag}: post-dispose backup.verify zeroes caller bytes`);

  // 3. BUSY serialization & review.cancel interrupting busy operation via walletChanged()
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const origCas = f.data.compareAndSwap.bind(f.data);
  let holdNextCas = true;
  f.data.compareAndSwap = async (before, after, options) => {
    if (holdNextCas) {
      holdNextCas = false;
      entered.resolve();
      await release.promise;
    }
    return origCas(before, after, options);
  };
  const writesBeforeBusy = f.data.writes;
  const pendingImport = f.save(f.proposal(77));
  pendingImport.catch(() => {});
  try {
    await entered.promise;
    assert.equal(f.controller.snapshot().phase, 'working', `${tag}: phase=working while busy`);
    for (const cmd of [{ type: 'refresh' }, { type: 'backup.export' }]) {
      const busyRes = await f.controller.dispatch(cmd);
      assert.equal(busyRes.ok, false, `${tag}: concurrent ${cmd.type} refused`);
      assert.equal(busyRes.code, 'BUSY', `${tag}: concurrent ${cmd.type} -> BUSY`);
    }
    const busyVerifyBytes = new Uint8Array([5, 6, 7]);
    const busyVerify = await f.controller.dispatch({ type: 'backup.verify', profileId: f.id, bytes: busyVerifyBytes, passphrase: PASS });
    assert.equal(busyVerify.code, 'BUSY', `${tag}: concurrent backup.verify -> BUSY`);
    assert.equal(busyVerifyBytes.every(b => b === 0), true, `${tag}: BUSY backup.verify zeroes caller bytes`);

    const cancelDuringBusy = await f.controller.dispatch({ type: 'review.cancel' });
    assert.equal(cancelDuringBusy.ok, true, `${tag}: review.cancel succeeds while busy`);
  } finally {
    f.data.compareAndSwap = origCas;
    release.resolve();
  }
  const importRes = await pendingImport;
  assert.equal(importRes.ok, false, `${tag}: interrupted commit failed closed after walletChanged`);
  assert.equal(importRes.code, 'CANCELLED', `${tag}: walletChanged aborts held CAS -> CANCELLED`);
  assert.equal(f.data.writes, writesBeforeBusy, `${tag}: interrupted CAS wrote 0 vault commits`);
  assertSnapshotInvariants(importRes.snapshot, `${tag}:post-interrupted-cas`);
});

test('PBT: SolanaRecoveryController MAX_TRADES=8 shared capacity, manual-risk gates, and full native funding + auto-promotion lifecycle', async t => {
  const SEED = 0x97020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-capacity-funding`;
  const f = await fixture(t);

  // 1. Seed slot 0 with env.terms proposal + slots 1..7 with distinct proposals -> MAX_TRADES = 8
  const primaryProposal = { format: FORMAT, terms: f.env.terms };
  const firstRes = success(await f.save(primaryProposal));
  assert.equal(firstRes.snapshot.tradeCapacity.used, 1, `${tag}: primary proposal used=1`);
  const primaryId = firstRes.snapshot.proposals[0].id;

  for (let i = 1; i <= 7; i++) {
    const res = success(await f.save(f.proposal(i)));
    assert.equal(res.snapshot.tradeCapacity.limit, 8, `${tag}: limit=8 iter=${i}`);
    assert.equal(res.snapshot.tradeCapacity.used, i + 1, `${tag}: used=${i + 1}`);
    assert.equal(res.snapshot.proposals.length, i + 1, `${tag}: proposals=${i + 1}`);
  }

  // Exact duplicate re-import at capacity is a 0-write idempotent no-op
  const writesAtFull = f.data.writes;
  const dupOk = success(await f.save(f.proposal(3)));
  assert.equal(dupOk.snapshot.tradeCapacity.used, 8, `${tag}: identical proposal re-import keeps used=8`);
  assert.equal(f.data.writes, writesAtFull, `${tag}: identical proposal re-import performs 0 writes`);

  // Same sellerNonce (PDA seed collision) with randomized altered amount -> CONFLICT (drops session? No, check code & 0 writes!)
  const delta = BigInt(1 + Math.floor(rng() * 50_000));
  const collidingAmount = (BigInt(f.env.terms.amountBaseUnits) + delta).toString();
  const collisionRes = await f.save(f.proposal(2, { amountBaseUnits: collidingAmount }));
  assert.equal(collisionRes.ok, false, `${tag}: same sellerNonce with different amount refused`);
  assert.equal(collisionRes.code, 'CONFLICT', `${tag}: reservation collision -> CONFLICT`);
  assert.equal(f.data.writes, writesAtFull, `${tag}: collision wrote 0 commits`);
  // CONFLICT drops the session -> reopen cleanly to continue testing capacity & funding
  assert.equal(collisionRes.snapshot.phase, 'locked', `${tag}: CONFLICT drops session`);
  success(await f.reopen());

  // 9th distinct proposal -> LIMIT_EXCEEDED (keeps session open!)
  const ninthRes = await f.save(f.proposal(9));
  assert.equal(ninthRes.ok, false, `${tag}: 9th proposal refused`);
  assert.equal(ninthRes.code, 'LIMIT_EXCEEDED', `${tag}: 9th proposal -> LIMIT_EXCEEDED`);
  assert.equal(ninthRes.snapshot.phase, 'ready', `${tag}: LIMIT_EXCEEDED keeps session open`);

  // 2. Manual risk consent enforcement
  const p0 = f.controller.snapshot().proposals.find(p => p.id === primaryId);
  assert.ok(p0, `${tag}: primary proposal present`);
  assert.equal(p0.manualRiskAcknowledged, false, `${tag}: proposal starts unacknowledged`);
  assert.equal(
    (await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: p0.id })).code,
    'MANUAL_RISK_REQUIRED',
    `${tag}: funding.wallet.connect requires manual risk acknowledgement`,
  );
  assert.equal(
    (await f.controller.dispatch({ type: 'funding.prepare', proposalId: p0.id })).code,
    'WALLET_REQUIRED',
    `${tag}: funding.prepare without connected wallet -> WALLET_REQUIRED`,
  );
  assert.equal(
    (await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(randHex(rng, 64), 'seller') })).code,
    'UNAUTHORIZED',
    `${tag}: unknown termsHash manualRisk -> UNAUTHORIZED`,
  );
  assert.equal(
    (await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(p0.binding.tradeId, 'buyer') })).code,
    'UNAUTHORIZED',
    `${tag}: buyer role on funding proposal manualRisk -> UNAUTHORIZED`,
  );

  // Valid seller manualRisk acknowledgement persists and is 0-write idempotent
  const acked = success(await f.controller.dispatch({
    type: 'manualRisk.acknowledge',
    acknowledgement: makeManualRiskAck(p0.binding.tradeId, 'seller'),
  }));
  assert.equal(acked.snapshot.proposals.find(p => p.id === p0.id).manualRiskAcknowledged, true, `${tag}: manualRisk acknowledged`);
  const writesAfterAck = f.data.writes;
  success(await f.controller.dispatch({
    type: 'manualRisk.acknowledge',
    acknowledgement: makeManualRiskAck(p0.binding.tradeId, 'seller'),
  }));
  assert.equal(f.data.writes, writesAfterAck, `${tag}: duplicate manualRisk acknowledgement is 0-write no-op`);

  // Corrupted pre-existing record at reserved riskRecordId for proposal 1 -> MANUAL_RISK_CONFLICT
  const p1 = f.controller.snapshot().proposals.find(p => p.id !== primaryId);
  const corruptRiskId = await riskRecordId(f.id, riskKey(p1.binding.tradeId, 'seller'));
  success(await f.seed([{
    id: corruptRiskId,
    kind: 'preference',
    schemaVersion: 1,
    payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ future: true }))),
  }]));
  const conflictAck = await f.controller.dispatch({
    type: 'manualRisk.acknowledge',
    acknowledgement: makeManualRiskAck(p1.binding.tradeId, 'seller'),
  });
  assert.equal(conflictAck.ok, false, `${tag}: corrupted risk slot refused`);
  assert.equal(conflictAck.code, 'MANUAL_RISK_CONFLICT', `${tag}: corrupted risk slot -> MANUAL_RISK_CONFLICT`);

  // 3. Full funding flow: connect -> prepare -> funding.review.expire -> wall-clock expiry -> sign refusal -> valid confirm -> finalized auto-promotion!
  const connected = success(await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: primaryId }));
  assert.equal(connected.snapshot.proposals.find(p => p.id === primaryId).walletConnected, true, `${tag}: funding wallet connected`);

  // Prepare #1: verify review fields & funding.review.expire (wrong ID preserves review; matching ID cancels intent & keeps wallet)
  const prep1 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const rev1 = prep1.snapshot.review;
  assert.ok(rev1 && rev1.action === 'fund' && rev1.proposalId === primaryId, `${tag}: funding review prepared`);
  assert.equal(rev1.walletRequest.method, 'signTransaction', `${tag}: walletRequest.method=signTransaction`);
  assert.equal(rev1.walletRequest.chain, 'solana:localnet', `${tag}: walletRequest.chain=solana:localnet`);
  const fieldMap = Object.fromEntries(rev1.fields.map(item => [item.label, item.value]));
  assert.equal(fieldMap['Peer acceptance'], 'Not established', `${tag}: Peer acceptance field`);
  assert.equal(fieldMap['Network fee (lamports)'], 'Unknown', `${tag}: Network fee field`);

  const wrongExpire = await f.controller.dispatch({ type: 'funding.review.expire', reviewId: randHex(rng, 32) });
  assert.equal(wrongExpire.code, 'REVIEW_EXPIRED', `${tag}: wrong funding.review.expire -> REVIEW_EXPIRED`);
  assert.equal(wrongExpire.snapshot.review?.id, rev1.id, `${tag}: wrong funding.review.expire preserves live review`);

  const rightExpire = await f.controller.dispatch({ type: 'funding.review.expire', reviewId: rev1.id });
  assert.equal(rightExpire.code, 'REVIEW_EXPIRED', `${tag}: matching funding.review.expire -> REVIEW_EXPIRED`);
  assert.equal(rightExpire.snapshot.review, null, `${tag}: matching funding.review.expire clears review`);
  assert.equal(rightExpire.snapshot.proposals.find(p => p.id === primaryId).walletConnected, true, `${tag}: funding.review.expire keeps wallet connected`);
  const intentsAfterExpire1 = rightExpire.snapshot.proposals.find(p => p.id === primaryId).intents;
  assert.equal(intentsAfterExpire1.length, 1, `${tag}: 1 intent after first expire`);
  assert.equal(intentsAfterExpire1[0].state, 'cancelled', `${tag}: expired funding intent cancelled`);

  // Prepare #2: exact wall-clock expiry at REVIEW_MS (30_000ms) -> REVIEW_EXPIRED, 0 signs, 0 sends
  const prep2 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  f.advanceNow(30_000);
  const expiredConfirm = await f.controller.dispatch({ type: 'review.confirm', reviewId: prep2.snapshot.review.id });
  assert.equal(expiredConfirm.code, 'REVIEW_EXPIRED', `${tag}: exact 30000ms funding review -> REVIEW_EXPIRED`);
  assert.equal(expiredConfirm.snapshot.review, null, `${tag}: expired confirm clears review`);
  assert.equal(f.env.walletFake.calls.sign.length, 0, `${tag}: expired confirm triggers 0 signs`);
  assert.equal(f.env.cluster.sent.length, 0, `${tag}: expired confirm triggers 0 sends`);

  // Prepare #3: wallet sign rejection cancels intent locally without broadcasting
  const prep3 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const signFeature = f.env.walletFake.wallet.features['solana:signTransaction'];
  const origSign = signFeature.signTransaction;
  signFeature.signTransaction = async () => { throw new Error('User rejected signing'); };
  try {
    const refusedSign = await f.controller.dispatch({ type: 'review.confirm', reviewId: prep3.snapshot.review.id });
    assert.equal(refusedSign.ok, false, `${tag}: wallet sign rejection fails confirm`);
    assert.equal(refusedSign.snapshot.review, null, `${tag}: sign rejection clears review`);
    const intentsAfterReject = refusedSign.snapshot.proposals.find(p => p.id === primaryId).intents;
    assert.equal(intentsAfterReject.length, 3, `${tag}: 3 intents after sign rejection`);
    assert.equal(intentsAfterReject.every(i => i.state === 'cancelled'), true, `${tag}: sign rejection cancels intent locally`);
    assert.equal(f.env.cluster.sent.length, 0, `${tag}: sign rejection sends 0 txs`);
  } finally {
    signFeature.signTransaction = origSign;
  }

  // Prepare #4: valid confirm -> signs once, broadcasts once, one-shot replay refused -> finalized landing promotes paired recovery trade!
  const prep4 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const rev4 = prep4.snapshot.review;
  const confirmed = success(await f.controller.dispatch({ type: 'review.confirm', reviewId: rev4.id }));
  assert.equal(confirmed.snapshot.review, null, `${tag}: confirmed funding clears review`);
  assert.equal(f.env.walletFake.calls.sign.length, 1, `${tag}: confirmed funding signs once`);
  assert.equal(f.env.cluster.sent.length, 1, `${tag}: confirmed funding broadcasts once`);
  assert.equal(confirmed.snapshot.trades.length, 0, `${tag}: pre-finality funding does not promote recovery trade`);
  assert.equal((await f.controller.dispatch({ type: 'review.confirm', reviewId: rev4.id })).code, 'REVIEW_EXPIRED', `${tag}: one-shot funding review replay -> REVIEW_EXPIRED`);
  assert.equal(f.env.cluster.sent.length, 1, `${tag}: replay sends 0 extra txs`);

  // Finalize funding on cluster and refresh -> auto-promotes paired recovery trade without consuming an extra capacity slot!
  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();
  f.env.cluster.land(f.env.cluster.lastSentSignature());
  const promoted = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(promoted.snapshot.trades.length, 1, `${tag}: finalized funding auto-promotes paired trade`);
  assert.equal(promoted.snapshot.trades[0].id, f.recovery.termsHash, `${tag}: promoted trade id matches termsHash`);
  assert.equal(promoted.snapshot.proposals.find(p => p.id === primaryId).recoveryRetained, true, `${tag}: paired proposal marked recoveryRetained=true`);
  assert.equal(promoted.snapshot.tradeCapacity.used, 8, `${tag}: paired trade + proposal share one binding capacity slot (still 8)`);
  assert.equal(
    (await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId })).code,
    'RECOVERY_REQUIRED',
    `${tag}: funding.prepare on promoted proposal -> RECOVERY_REQUIRED`,
  );
  const exportedRec = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.recovery.termsHash }));
  assert.deepEqual(JSON.parse(exportedRec.recoveryJson), f.recovery, `${tag}: promoted recovery.export matches canonical document`);
});

test('PBT: SolanaRecoveryController backup verify/restore zeroing, BACKUP_MISMATCH vs CONFLICT, config-mismatch retention, and monotonic idle/refresh clocks', async t => {
  const SEED = 0x97030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-backup-clock`;
  const f = await fixture(t);

  success(await f.save(f.proposal(1)));
  const exported = success(await f.controller.dispatch({ type: 'backup.export' }));
  const backupBytes = exported.backupBytes;
  const expectedBackupSha = createHash('sha256').update(backupBytes).digest('hex');
  const expectedEnvelopeSha = JSON.parse(new TextDecoder().decode(backupBytes)).checksum;
  const expectedRevision = f.data.rows.get(f.id).revision;

  // 1. backup.exportLocked refused while unlocked -> UNAUTHORIZED
  assert.equal(
    (await f.controller.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true })).code,
    'UNAUTHORIZED',
    `${tag}: backup.exportLocked refused while unlocked`,
  );

  // 2. backup.verify exact receipt + byte-zeroing across valid, SharedArrayBuffer, and all error branches
  const copyValid = new Uint8Array(backupBytes);
  const verifyOk = success(await f.controller.dispatch({
    type: 'backup.verify',
    profileId: f.id,
    bytes: copyValid,
    passphrase: PASS,
  }));
  assert.equal(copyValid.every(b => b === 0), true, `${tag}: valid backup.verify zeroes caller buffer`);
  assert.deepEqual(verifyOk.backupVerification, {
    profileId: f.id,
    revision: expectedRevision,
    scope: 'complete-profile-v1',
    envelopeSha256: expectedEnvelopeSha,
    backupSha256: expectedBackupSha,
  }, `${tag}: exact backupVerification receipt`);

  const sharedBytes = new Uint8Array(new SharedArrayBuffer(8)).fill(0x5a);
  const sharedRes = await f.controller.dispatch({ type: 'backup.verify', profileId: f.id, bytes: sharedBytes, passphrase: PASS });
  assert.equal(sharedRes.code, 'INVALID_INPUT', `${tag}: SharedArrayBuffer rejected -> INVALID_INPUT`);
  assert.equal(sharedBytes.every(b => b === 0x5a), true, `${tag}: SharedArrayBuffer bytes untouched`);

  for (const [label, cmd, expectedCode] of [
    ['wrong-profile', { type: 'backup.verify', profileId: randHex(rng, 32), bytes: new Uint8Array(backupBytes), passphrase: PASS }, 'UNAUTHORIZED'],
    ['wrong-pass', { type: 'backup.verify', profileId: f.id, bytes: new Uint8Array(backupBytes), passphrase: DEST }, 'AUTHENTICATION_FAILED'],
    ['corrupt-bytes', { type: 'backup.verify', profileId: f.id, bytes: new Uint8Array([1, 2, 3, 4]), passphrase: PASS }, 'INVALID_INPUT'],
    ['extra-field', { type: 'backup.verify', profileId: f.id, bytes: new Uint8Array(backupBytes), passphrase: PASS, extra: 1 }, 'INVALID_INPUT'],
  ]) {
    const res = await f.controller.dispatch(cmd);
    assert.equal(res.ok, false, `${tag}: ${label} refused`);
    assert.equal(res.code, expectedCode, `${tag}: ${label} -> ${expectedCode}`);
    assert.equal(cmd.bytes.every(b => b === 0), true, `${tag}: ${label} zeroes caller bytes`);
    assert.equal(res.snapshot.error, null, `${tag}: ${label} does not poison open snapshot.error`);
  }

  // 3. Stale backup on unchanged backing row -> BACKUP_MISMATCH (session stays ready!)
  success(await f.save(f.proposal(2)));
  const staleCopy = new Uint8Array(backupBytes);
  const staleRes = await f.controller.dispatch({
    type: 'backup.verify',
    profileId: f.id,
    bytes: staleCopy,
    passphrase: PASS,
  });
  assert.equal(staleRes.code, 'BACKUP_MISMATCH', `${tag}: stale backup -> BACKUP_MISMATCH`);
  assert.equal(staleCopy.every(b => b === 0), true, `${tag}: stale backup zeroes caller bytes`);
  assert.equal(staleRes.snapshot.phase, 'ready', `${tag}: BACKUP_MISMATCH keeps profile open`);
  assert.equal(staleRes.snapshot.error, null, `${tag}: BACKUP_MISMATCH does not poison snapshot.error`);

  // 4. External backing-row revision bump during backup.verify -> CONFLICT (drops session!)
  const latestBackup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  const savedRow = structuredClone(f.data.rows.get(f.id));
  const conflictCopy = new Uint8Array(latestBackup);
  try {
    f.data.rows.get(f.id).revision += 1;
    const conflictRes = await f.controller.dispatch({
      type: 'backup.verify',
      profileId: f.id,
      bytes: conflictCopy,
      passphrase: PASS,
    });
    assert.equal(conflictRes.code, 'CONFLICT', `${tag}: externally bumped backing row -> CONFLICT`);
    assert.equal(conflictCopy.every(b => b === 0), true, `${tag}: CONFLICT backup.verify still zeroes caller bytes`);
    assert.equal(conflictRes.snapshot.phase, 'locked', `${tag}: CONFLICT drops session`);
    assert.equal(conflictRes.snapshot.profileId, null, `${tag}: CONFLICT clears profileId`);
  } finally {
    f.data.rows.set(f.id, savedRow);
  }
  success(await f.reopen());

  // 5. backup.restore defensively copies caller buffer (without mutating caller input), opens new profile ID, marks restored proposals restored=true
  const restoreInput = new Uint8Array(latestBackup);
  const restored = success(await f.controller.dispatch({
    type: 'backup.restore',
    bytes: restoreInput,
    sourcePassphrase: PASS,
    destinationPassphrase: DEST,
  }));
  assert.deepEqual(restoreInput, latestBackup, `${tag}: backup.restore leaves caller buffer intact (zeroes internal copy)`);
  assert.notEqual(restored.restoredProfileId, f.id, `${tag}: restore creates distinct profileId`);
  assert.equal(restored.snapshot.profileId, restored.restoredProfileId, `${tag}: restored profile active`);
  assert.equal(restored.snapshot.proposals.length, 2, `${tag}: restored both proposals`);
  assert.equal(restored.snapshot.proposals.every(p => p.restored === true), true, `${tag}: restored proposals marked restored=true`);

  // 6. Retained proposals under mismatched configs (margins & rpcUrl) open read-only with configuration-mismatch
  for (const [label, override] of [
    ['margins-mismatch', { margins: { submitMarginSeconds: '301', releaseMarginSeconds: '300' } }],
    ['rpcUrl-mismatch', { rpcUrl: 'http://127.0.0.1:19991/' }],
  ]) {
    const opt = configOption(network => {
      network.genesisHash = network.chainIdentity = f.env.terms.genesisHash;
      network.deployments[0].artifactSha256 = f.env.trade.deployment.artifactSha256;
      network.deployments[0].runtime.programDataSha256 = f.env.trade.deployment.runtime.programDataSha256;
      if (override.rpcUrl) network.endpoints[0].url = override.rpcUrl;
    });
    const mismatchCfg = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument({ ...opt, ...override }));
    const mismatchCtrl = new SolanaRecoveryController(
      mismatchCfg, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
      { store: f.data },
    );
    try {
      const rpcBefore = f.env.cluster.calls.length;
      const openedMismatch = success(await mismatchCtrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
      assert.equal(openedMismatch.snapshot.proposals.length, 2, `${tag}: ${label} retains proposals`);
      assert.equal(
        openedMismatch.snapshot.proposals.every(p => p.bindingStatus === 'configuration-mismatch' && p.escrow === null),
        true,
        `${tag}: ${label} marks proposals configuration-mismatch with null escrow`,
      );
      assert.equal(f.env.cluster.calls.length, rpcBefore, `${tag}: ${label} makes 0 RPC calls on unlock`);
      const blockedConnect = await mismatchCtrl.dispatch({
        type: 'funding.wallet.connect',
        proposalId: openedMismatch.snapshot.proposals[0].id,
      });
      assert.equal(blockedConnect.code, 'WRONG_CHAIN', `${tag}: ${label} refuses funding.wallet.connect -> WRONG_CHAIN`);
    } finally {
      mismatchCtrl.dispose();
    }
  }

  // 7. Monotonic clock invariants: refresh does NOT extend idle deadline; backup.export DOES extend idle deadline; rollback & NaN lock synchronously
  for (const mode of ['refresh-no-extend', 'export-extends', 'clock-rollback', 'clock-nan']) {
    let mono = 10_000;
    const ctrl = new SolanaRecoveryController(
      f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
      { store: f.data, monotonicNow: () => mono },
    );
    try {
      success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
      assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: ${mode} unlocked`);
      if (mode === 'refresh-no-extend') {
        mono += 299_000;
        success(await ctrl.dispatch({ type: 'refresh' }));
        assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: refresh at 299_000ms still ready`);
        mono += 1_000; // reaches original 300_000ms deadline because refresh did NOT #touch()
      } else if (mode === 'export-extends') {
        mono += 299_000;
        success(await ctrl.dispatch({ type: 'backup.export' }));
        mono += 2_000; // crosses original 300_000ms deadline; must stay ready because backup.export called #touch()
        assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: backup.export extended idle deadline past original 300_000ms`);
        mono += 298_000; // reaches extended deadline (10_000 + 299_000 + 300_000)
      } else if (mode === 'clock-rollback') {
        mono -= 1;
      } else {
        mono = Number.NaN;
      }
      assert.equal(ctrl.snapshot().phase, 'locked', `${tag}: ${mode} locks synchronously on snapshot()`);
      assertSnapshotInvariants(ctrl.snapshot(), `${tag}:${mode}`);
      const after = await ctrl.dispatch({ type: 'refresh' });
      assert.equal(after.code, 'LOCKED', `${tag}: ${mode} subsequent refresh -> LOCKED`);
    } finally {
      ctrl.dispose();
    }
  }
});

test('PBT: SolanaRecoveryController recovery freshness cutoff, dropped-intent REPLACEMENT_REQUIRED, v1->v2 migration barrier, and buyer role isolation', async t => {
  const SEED = 0x97040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-recovery-migration`;
  const f = await fixture(t);
  // Override wall clock via a fresh controller with controllable now() for exact 60_000ms freshness & rollback boundary
  let ctrlWall = Date.now();
  const ctrl = new SolanaRecoveryController(
    f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
    { store: f.data, now: () => ctrlWall },
  );
  t.after(() => ctrl.dispose());
  success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));

  // 1. recovery.import absent escrow -> FUNDED_ESCROW_REQUIRED; funded -> succeeds; duplicate -> CONFLICT
  const absentRes = await ctrl.dispatch({ type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'seller' });
  assert.equal(absentRes.code, 'FUNDED_ESCROW_REQUIRED', `${tag}: absent escrow -> FUNDED_ESCROW_REQUIRED`);

  f.env.cluster.setEscrow();
  const imported = success(await ctrl.dispatch({ type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'seller' }));
  const tradeId = f.recovery.termsHash;
  assert.equal(imported.snapshot.trades.length, 1, `${tag}: recovery imported`);
  assert.equal(imported.snapshot.trades[0].id, tradeId, `${tag}: trade id matches termsHash`);

  assert.equal(
    (await ctrl.dispatch({ type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'seller' })).code,
    'CONFLICT',
    `${tag}: duplicate recovery.import -> CONFLICT`,
  );
  // CONFLICT drops session -> reopen
  success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));

  // recovery.export round-trips exact document with 0 RPC/wallet/vault writes
  const rpcBeforeExp = f.env.cluster.calls.length;
  const writesBeforeExp = f.data.writes;
  const exportedDoc = success(await ctrl.dispatch({ type: 'recovery.export', tradeId }));
  assert.deepEqual(JSON.parse(exportedDoc.recoveryJson), f.recovery, `${tag}: recovery.export exact round-trip`);
  assert.equal(f.env.cluster.calls.length, rpcBeforeExp, `${tag}: recovery.export 0 RPC calls`);
  assert.equal(f.data.writes, writesBeforeExp, `${tag}: recovery.export 0 vault writes`);
  assert.equal((await ctrl.dispatch({ type: 'recovery.export', tradeId: randHex(rng, 64) })).code, 'TRADE_NOT_FOUND', `${tag}: unknown recovery.export -> TRADE_NOT_FOUND`);

  // 2. wallet.connect requires manualRisk + exact 60_000ms freshness cutoff & wall-clock rollback!
  assert.equal((await ctrl.dispatch({ type: 'wallet.connect', tradeId })).code, 'MANUAL_RISK_REQUIRED', `${tag}: wallet.connect requires manualRisk`);
  success(await ctrl.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, 'seller') }));
  success(await ctrl.dispatch({ type: 'wallet.connect', tradeId }));
  assert.equal(ctrl.snapshot().trades[0].state, 'funded', `${tag}: fresh state=funded`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: fresh canRelease=true`);

  ctrlWall += 59_999;
  assert.equal(ctrl.snapshot().trades[0].state, 'funded', `${tag}: at +59999ms still funded`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: at +59999ms still canRelease=true`);
  ctrlWall += 1; // exact 60_000ms cutoff
  assert.equal(ctrl.snapshot().trades[0].state, 'unverified', `${tag}: at +60000ms state=unverified`);
  assert.equal(ctrl.snapshot().trades[0].chainTimeSeconds, null, `${tag}: at +60000ms chainTimeSeconds=null`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: at +60000ms canRelease=false`);
  success(await ctrl.dispatch({ type: 'refresh' }));
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: refresh restores freshness`);
  ctrlWall -= 1; // wall-clock rollback < observedAt
  assert.equal(ctrl.snapshot().trades[0].state, 'unverified', `${tag}: wall-clock rollback -> unverified`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: wall-clock rollback -> canRelease=false`);
  ctrlWall += 2;
  success(await ctrl.dispatch({ type: 'refresh' }));

  // 3. fiatReceiptConfirmed gate, active review blocks backup.verify & migration, walletChanged clears review & wallet
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: false })).code,
    'FIAT_RECEIPT_REQUIRED',
    `${tag}: release requires fiatReceiptConfirmed=true`,
  );
  const prep = success(await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
  const rev = prep.snapshot.review;
  assert.equal((await ctrl.dispatch({ type: 'review.confirm', reviewId: randHex(rng, 32) })).code, 'REVIEW_EXPIRED', `${tag}: wrong reviewId -> REVIEW_EXPIRED`);
  const blockedVerifyBytes = new Uint8Array([9, 9, 9]);
  assert.equal(
    (await ctrl.dispatch({ type: 'backup.verify', profileId: f.id, bytes: blockedVerifyBytes, passphrase: PASS })).code,
    'REVIEW_PENDING',
    `${tag}: active review blocks backup.verify`,
  );
  assert.equal(blockedVerifyBytes.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes bytes`);
  assert.equal((await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId })).code, 'REVIEW_ACTIVE', `${tag}: active review blocks migration prepare`);

  ctrl.walletChanged();
  assert.equal(ctrl.snapshot().review, null, `${tag}: walletChanged clears review`);
  assert.equal(ctrl.snapshot().wallet, null, `${tag}: walletChanged clears wallet`);
  assert.equal((await ctrl.dispatch({ type: 'review.confirm', reviewId: rev.id })).code, 'REVIEW_EXPIRED', `${tag}: confirm after walletChanged -> REVIEW_EXPIRED`);
  // Unsent prepared intent abandoned by walletChanged() recovers cleanly as cancelled (never dropped)
  success(await ctrl.dispatch({ type: 'wallet.connect', tradeId }));
  const intentsAfterReconnect = ctrl.snapshot().trades[0].intents;
  assert.equal(intentsAfterReconnect.length, 1, `${tag}: 1 intent after reconnect`);
  assert.equal(intentsAfterReconnect[0].state, 'cancelled', `${tag}: unsent abandoned prepared intent recovers as cancelled`);

  // Uncertain transport failure during confirm leaves intent unknown (sendMarkedAt != null); after 200 slots + refresh it drops -> REPLACEMENT_REQUIRED!
  ctrlWall += 1000;
  const prepDrop = success(await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
  const origSendBehavior = f.env.cluster.sendBehavior;
  f.env.cluster.sendBehavior = () => { throw new Error('test transport uncertain'); };
  try {
    success(await ctrl.dispatch({ type: 'review.confirm', reviewId: prepDrop.snapshot.review.id }));
  } finally {
    f.env.cluster.sendBehavior = origSendBehavior;
  }
  const intentsAfterSend = ctrl.snapshot().trades[0].intents;
  assert.equal(intentsAfterSend.length, 2, `${tag}: 2 intents after uncertain send`);
  assert.ok(intentsAfterSend.some(i => i.state === 'unknown'), `${tag}: uncertain transport leaves intent unknown`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: unknown pending intent blocks canRelease`);
  f.env.cluster.advance(200);
  success(await ctrl.dispatch({ type: 'refresh' }));
  const droppedIntent = ctrl.snapshot().trades[0].intents.find(i => i.state === 'dropped');
  assert.ok(droppedIntent, `${tag}: uncertain-send intent transitioned to dropped after 200 slots`);
  assert.equal(droppedIntent.canRebuild, true, `${tag}: dropped intent marked canRebuild=true`);

  // Without rebuildOf -> REPLACEMENT_REQUIRED; wrong rebuildOf -> REPLACEMENT_REQUIRED; v2 object rebuildOf on v1 journal -> REPLACEMENT_REQUIRED
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: omitted rebuildOf after dropped intent -> REPLACEMENT_REQUIRED`,
  );
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true, rebuildOf: encodeBase64url(new Uint8Array(32).fill(1)) })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: unknown rebuildOf string -> REPLACEMENT_REQUIRED`,
  );
  assert.equal(
    (await ctrl.dispatch({
      type: 'review.prepare',
      tradeId,
      action: 'release',
      fiatReceiptConfirmed: true,
      rebuildOf: {
        intentId: droppedIntent.id,
        originProfileId: f.id,
        generation: 1,
        binding: { chain: 'solana', networkId: f.config.network.id, deploymentId: f.config.network.deployments[0].id, tradeId },
      },
    })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: v2 object rebuildOf on v1 journal -> REPLACEMENT_REQUIRED`,
  );
  // Valid v1 string rebuildOf succeeds -> cancel cleanly
  const rebuilt = success(await ctrl.dispatch({
    type: 'review.prepare',
    tradeId,
    action: 'release',
    fiatReceiptConfirmed: true,
    rebuildOf: droppedIntent.id,
  }));
  assert.equal(rebuilt.snapshot.review.action, 'release', `${tag}: valid v1 rebuildOf prepares release`);
  success(await ctrl.dispatch({ type: 'review.cancel' }));

  // 4. Journal migration v1 -> v2 review barrier + uncertain CAS drop
  const migPrep1 = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  const mig1 = migPrep1.snapshot.migrationReview;
  assert.ok(mig1 && mig1.fromVersion === 1 && mig1.toVersion === 2, `${tag}: migration review prepared v1->v2`);
  assert.equal((await ctrl.dispatch({ type: 'refresh' })).code, 'REVIEW_ACTIVE', `${tag}: migration review blocks refresh`);
  assert.equal((await ctrl.dispatch({ type: 'wallet.connect', tradeId })).code, 'REVIEW_ACTIVE', `${tag}: migration review blocks wallet.connect`);
  assert.equal((await ctrl.dispatch({ type: 'backup.export' })).ok, true, `${tag}: backup.export allowed during migration review`);
  assert.equal((await ctrl.dispatch({ type: 'journal.migration.cancel', reviewId: randHex(rng, 32) })).code, 'REVIEW_EXPIRED', `${tag}: wrong migration cancel reviewId -> REVIEW_EXPIRED`);
  const cancelledMig = success(await ctrl.dispatch({ type: 'journal.migration.cancel', reviewId: mig1.id }));
  assert.equal(cancelledMig.snapshot.migrationReview, null, `${tag}: migration cancel cleared review`);

  // Wall-clock expiry at exact 30_000ms -> REVIEW_EXPIRED
  const migPrep2 = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  ctrlWall += 30_000;
  assert.equal(
    (await ctrl.dispatch({ type: 'journal.migration.confirm', reviewId: migPrep2.snapshot.migrationReview.id })).code,
    'REVIEW_EXPIRED',
    `${tag}: exact 30000ms expired migration review -> REVIEW_EXPIRED`,
  );

  // Uncertain CAS failure during journal.migration.confirm drops session (#drop())!
  const migPrepFail = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  f.data.conflict = true;
  try {
    const failedMig = await ctrl.dispatch({ type: 'journal.migration.confirm', reviewId: migPrepFail.snapshot.migrationReview.id });
    assert.equal(failedMig.ok, false, `${tag}: CAS conflict during migration confirm fails`);
    assert.equal(failedMig.snapshot.phase, 'locked', `${tag}: uncertain CAS during migration confirm drops session`);
    assertSnapshotInvariants(failedMig.snapshot, `${tag}:migration-cas-drop`);
  } finally {
    f.data.conflict = false;
  }

  // Reopen, prepare & confirm migration cleanly -> journalVersion=2 -> second prepare -> ALREADY_UPGRADED
  success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  const migPrep3 = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  const confirmedMig = success(await ctrl.dispatch({ type: 'journal.migration.confirm', reviewId: migPrep3.snapshot.migrationReview.id }));
  assert.equal(confirmedMig.snapshot.migrationReview, null, `${tag}: confirmed migration clears review`);
  assert.equal(confirmedMig.snapshot.trades[0].journalVersion, 2, `${tag}: journal upgraded to v2`);
  assert.equal((await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId })).code, 'ALREADY_UPGRADED', `${tag}: second migration prepare -> ALREADY_UPGRADED`);

  // 5. Buyer role on recovery trade refuses seller-only release/refund with UNAUTHORIZED
  const fBuyer = await fixture(t);
  fBuyer.env.cluster.setEscrow();
  success(await fBuyer.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(fBuyer.recovery), role: 'buyer' }));
  const buyerTradeId = fBuyer.recovery.termsHash;
  success(await fBuyer.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(buyerTradeId, 'buyer') }));
  success(await fBuyer.controller.dispatch({ type: 'wallet.connect', tradeId: buyerTradeId }));
  assert.equal(
    (await fBuyer.controller.dispatch({ type: 'review.prepare', tradeId: buyerTradeId, action: 'release', fiatReceiptConfirmed: true })).code,
    'UNAUTHORIZED',
    `${tag}: buyer cannot prepare release`,
  );
  assert.equal(
    (await fBuyer.controller.dispatch({ type: 'review.prepare', tradeId: buyerTradeId, action: 'refund' })).code,
    'UNAUTHORIZED',
    `${tag}: buyer cannot prepare refund`,
  );
});

test('PBT: SolanaRecoveryController seeded multi-step command state-machine fuzzer', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await f.importRecovery());
  for (const fuzzSeed of [0x97050001, 0x97050002]) {
    const fRng = mulberry32(fuzzSeed);
    const fTag = `seed=0x${fuzzSeed.toString(16)} tag=solana-ctrl-fuzz`;
    const stats = { status: 0, lock: 0, unlock: 0, refresh: 0, export: 0, exportLocked: 0, unknown: 0 };
    let isUnlocked = f.controller.snapshot().phase === 'ready';
    for (let step = 0; step < 36; step++) {
      const r = fRng();
      let res;
      if (r < 0.14) {
        stats.status++;
        res = await f.controller.dispatch({ type: 'status' });
        assert.equal(res.ok, true, `${fTag} step=${step}: status ok`);
      } else if (r < 0.25) {
        stats.lock++;
        res = await f.controller.dispatch({ type: 'profile.lock' });
        assert.equal(res.ok, true, `${fTag} step=${step}: lock ok`);
        isUnlocked = false;
      } else if (r < 0.34) {
        stats.unlock++;
        res = await f.controller.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS });
        assert.equal(res.ok, true, `${fTag} step=${step}: unlock ok`);
        isUnlocked = true;
      } else if (r < 0.51) {
        stats.refresh++;
        res = await f.controller.dispatch({ type: 'refresh' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: refresh matches lock state`);
        if (!isUnlocked) assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked refresh -> LOCKED`);
      } else if (r < 0.67) {
        stats.export++;
        res = await f.controller.dispatch({ type: 'backup.export' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: backup.export matches lock state`);
        if (isUnlocked) assert.ok(res.backupBytes instanceof Uint8Array && res.backupBytes.byteLength > 0, `${fTag} step=${step}: export non-empty`);
        else assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked export -> LOCKED`);
      } else if (r < 0.84) {
        stats.exportLocked++;
        res = await f.controller.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true });
        assert.equal(res.ok, !isUnlocked, `${fTag} step=${step}: exportLocked inverse of lock state`);
        if (isUnlocked) assert.equal(res.code, 'UNAUTHORIZED', `${fTag} step=${step}: unlocked exportLocked -> UNAUTHORIZED`);
        else assert.equal(res.backupAuthentication, 'not-checked', `${fTag} step=${step}: locked exportLocked not-checked`);
      } else {
        stats.unknown++;
        const unknownCmd = fRng() < 0.5
          ? { type: 'funding.wallet.connect', proposalId: randHex(fRng, 32) }
          : { type: 'recovery.export', tradeId: randHex(fRng, 64) };
        res = await f.controller.dispatch(unknownCmd);
        assert.equal(res.ok, false, `${fTag} step=${step}: unknown id refused`);
        assert.equal(
          res.code,
          isUnlocked ? (unknownCmd.type === 'recovery.export' ? 'TRADE_NOT_FOUND' : 'PROPOSAL_NOT_FOUND') : 'LOCKED',
          `${fTag} step=${step}: unknown id exact code`,
        );
      }
      assertSnapshotInvariants(res.snapshot, `${fTag} step=${step}`);
    }
    for (const [key, count] of Object.entries(stats)) {
      assert.ok(count >= 1, `${fTag}: action ${key} executed (${count})`);
    }
  }
});
