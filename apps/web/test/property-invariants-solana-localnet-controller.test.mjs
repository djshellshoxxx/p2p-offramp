import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { canonicalEnvelopeBytes, encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedBackupService } from '../../../packages/storage/index.ts';
import { decodeBase64, encodeBase64, unsignedTransaction } from '../../../packages/chain-solana/localnet.ts';
import { account, RENT, RENT_MIN, rentBytes, SYSVAR } from '../../../packages/chain-solana/test/support.mjs';
import { readSolanaBrowserVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import {
  createSolanaFundingProposalRecord,
  SOLANA_FUNDING_PROPOSAL_FORMAT as FORMAT,
} from '../src/solana-localnet/funding-proposal.ts';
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

function assertSnapshotInvariants(snap, tag, { allowOverflow = false } = {}) {
  assert.equal(snap.version, 1, `${tag}: snapshot version=1`);
  assert.equal(snap.tradeCapacity.limit, 8, `${tag}: tradeCapacity.limit=8`);
  assert.ok(snap.tradeCapacity.used >= 0, `${tag}: tradeCapacity.used >= 0`);
  if (!allowOverflow) {
    assert.ok(snap.tradeCapacity.used <= snap.tradeCapacity.limit, `${tag}: tradeCapacity.used <= limit`);
  }
  assert.equal('backupVerification' in snap, false, `${tag}: snapshot never embeds backupVerification`);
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

function assertReviewWalletRequest(review, expectedAccount, tag) {
  const fieldMap = Object.fromEntries(review.fields.map(item => [item.label, item.value]));
  assert.equal(review.walletRequest.method, 'signTransaction', `${tag}: walletRequest.method=signTransaction`);
  assert.equal(review.walletRequest.chain, 'solana:localnet', `${tag}: walletRequest.chain=solana:localnet`);
  assert.equal(review.walletRequest.account, expectedAccount, `${tag}: walletRequest.account matches expected role account`);
  const expectedTx = encodeBase64(unsignedTransaction(decodeBase64(fieldMap['Message (base64)'], 1644)));
  assert.equal(review.walletRequest.transaction, expectedTx, `${tag}: walletRequest.transaction matches unsignedTransaction(Message)`);
  return fieldMap;
}

test('PBT: SolanaRecoveryController constructor guards, exportOnly lockdown, observer isolation, exportLocked races, BUSY serialization, and post-dispose LOCKED', async t => {
  const SEED = 0x97010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-ctor`;
  const f = await fixture(t);
  const expectedInitialBackup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;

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

  // 2. exportOnly mode denies EVERY non-locked command (including backup.restore & terminal review/migration commands)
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
      { type: 'backup.restore', bytes: new Uint8Array(expectedInitialBackup), sourcePassphrase: PASS, destinationPassphrase: DEST },
      { type: 'refresh' },
      { type: 'recovery.export', tradeId: randHex(rng, 64) },
      { type: 'recovery.import', text: JSON.stringify(f.recovery), role: 'seller' },
      { type: 'funding.proposal.import', text: JSON.stringify(f.proposal(99)) },
      { type: 'funding.wallet.connect', proposalId: randHex(rng, 32) },
      { type: 'funding.prepare', proposalId: randHex(rng, 32) },
      { type: 'funding.review.expire', reviewId: randHex(rng, 32) },
      { type: 'wallet.connect', tradeId: randHex(rng, 64) },
      { type: 'review.prepare', tradeId: randHex(rng, 64), action: 'release', fiatReceiptConfirmed: true },
      { type: 'review.confirm', reviewId: randHex(rng, 32) },
      { type: 'review.cancel' },
      { type: 'journal.migration.prepare', tradeId: randHex(rng, 64) },
      { type: 'journal.migration.confirm', reviewId: randHex(rng, 32) },
      { type: 'journal.migration.cancel', reviewId: randHex(rng, 32) },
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
    assert.equal('backupVerification' in vRes, false, `${tag}: exportOnly backup.verify omits backupVerification`);
    assert.equal(f.env.cluster.calls.length, rpcBefore, `${tag}: exportOnly makes 0 RPC calls`);
    assert.equal(f.data.writes, writesBefore, `${tag}: exportOnly makes 0 vault writes`);

    const badLockedExport = await exportOnly.dispatch({ type: 'backup.exportLocked', profileId: randHex(rng, 32), uncheckedAcknowledged: true });
    assert.equal(badLockedExport.code, 'UNAUTHORIZED', `${tag}: exportOnly unknown profile exportLocked -> UNAUTHORIZED`);

    const lockedExport = success(await exportOnly.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true }));
    assert.equal(lockedExport.backupAuthentication, 'not-checked', `${tag}: exportOnly locked backup authentication`);
    assert.deepEqual(lockedExport.backupBytes, expectedInitialBackup, `${tag}: exportOnly locked backup matches exact committed bytes`);
    assert.ok(observerCalls >= 2, `${tag}: throwing onSnapshot was invoked and isolated`);

    // 3. backup.exportLocked races interrupted by profile.lock and dispose():
    //    (a) held store.get -> BackupService observes abort and throws BackupError('CANCELLED') -> controller maps to UNAVAILABLE with no backupBytes
    //    (b) held post-exportWithStatus return -> hits controller.ts:731 directly -> LOCKED with no backupBytes
    for (const interrupt of ['lock', 'dispose']) {
      for (const stage of ['store-get', 'post-export']) {
        const raceCtrl = new SolanaRecoveryController(
          f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
          { store: f.data, exportOnly: true },
        );
        try {
          success(await raceCtrl.dispatch({ type: 'status' }));
          const enteredGate = Promise.withResolvers();
          const releaseGate = Promise.withResolvers();
          const origGet = f.data.get.bind(f.data);
          const origExport = EncryptedBackupService.prototype.exportWithStatus;
          let held = true;
          if (stage === 'store-get') {
            f.data.get = async id => {
              if (held) {
                held = false;
                enteredGate.resolve();
                await releaseGate.promise;
              }
              return origGet(id);
            };
          } else {
            EncryptedBackupService.prototype.exportWithStatus = async function(...args) {
              const out = await Reflect.apply(origExport, this, args);
              if (held) {
                held = false;
                enteredGate.resolve();
                await releaseGate.promise;
              }
              return out;
            };
          }
          const pendingExport = raceCtrl.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true });
          pendingExport.catch(() => {});
          try {
            await enteredGate.promise;
            if (interrupt === 'lock') {
              const lockDuring = await raceCtrl.dispatch({ type: 'profile.lock' });
              assert.equal(lockDuring.ok, true, `${tag} ${stage}: profile.lock bypasses busy during exportLocked`);
            } else {
              raceCtrl.dispose();
            }
          } finally {
            f.data.get = origGet;
            EncryptedBackupService.prototype.exportWithStatus = origExport;
            releaseGate.resolve();
          }
          const raceRes = await pendingExport;
          assert.equal(raceRes.ok, false, `${tag} ${stage}: exportLocked interrupted by ${interrupt} fails closed`);
          assert.equal(
            raceRes.code,
            stage === 'store-get' ? 'UNAVAILABLE' : 'LOCKED',
            `${tag} ${stage}: exportLocked interrupted by ${interrupt} exact code`,
          );
          assert.equal(raceRes.backupBytes, undefined, `${tag} ${stage}: exportLocked interrupted by ${interrupt} returns no backupBytes`);
        } finally {
          raceCtrl.dispose();
        }
      }
    }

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

  // 4. BUSY serialization & review.cancel interrupting busy operation via walletChanged()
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
    assert.equal('backupVerification' in busyVerify, false, `${tag}: BUSY backup.verify omits backupVerification`);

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

test('PBT: SolanaRecoveryController MAX_TRADES=8 capacity, manual-risk REVIEW_ACTIVE, escrowConflict, and full native funding + promotion lifecycle', async t => {
  const SEED = 0x97020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-capacity-funding`;
  let mono = 10_000;
  const f = await fixture(t);
  f.setMonotonic(() => mono);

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

  // Same sellerNonce (PDA seed collision) with randomized altered amount -> CONFLICT (0 writes, drops session)
  const delta = BigInt(1 + Math.floor(rng() * 50_000));
  const collidingAmount = (BigInt(f.env.terms.amountBaseUnits) + delta).toString();
  const collisionRes = await f.save(f.proposal(2, { amountBaseUnits: collidingAmount }));
  assert.equal(collisionRes.ok, false, `${tag}: same sellerNonce with different amount refused`);
  assert.equal(collisionRes.code, 'CONFLICT', `${tag}: reservation collision -> CONFLICT`);
  assert.equal(f.data.writes, writesAtFull, `${tag}: collision wrote 0 commits`);
  assert.equal(collisionRes.snapshot.phase, 'locked', `${tag}: CONFLICT drops session`);
  success(await f.reopen());

  // 9th distinct proposal -> LIMIT_EXCEEDED (keeps session open)
  const ninthRes = await f.save(f.proposal(9));
  assert.equal(ninthRes.ok, false, `${tag}: 9th proposal refused`);
  assert.equal(ninthRes.code, 'LIMIT_EXCEEDED', `${tag}: 9th proposal -> LIMIT_EXCEEDED`);
  assert.equal(ninthRes.snapshot.phase, 'ready', `${tag}: LIMIT_EXCEEDED keeps session open`);

  // recovery.import also enforces #capacity at 8 distinct bindings (using a fresh fixture with 8 non-matching proposals)
  const fCap = await fixture(t);
  for (let i = 1; i <= 8; i++) success(await fCap.save(fCap.proposal(i)));
  fCap.env.cluster.setEscrow();
  const capRecRes = await fCap.importRecovery();
  assert.equal(capRecRes.ok, false, `${tag}: recovery.import at capacity 8 refused`);
  assert.equal(capRecRes.code, 'LIMIT_EXCEEDED', `${tag}: recovery.import at capacity 8 -> LIMIT_EXCEEDED`);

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

  // 3. Full funding flow: connect -> prepare -> manualRisk REVIEW_ACTIVE -> funding.review.expire -> wall & monotonic expiry -> sign refusal -> PENDING_TRANSACTION -> finalized promotion!
  const connected = success(await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: primaryId }));
  assert.equal(connected.snapshot.proposals.find(p => p.id === primaryId).walletConnected, true, `${tag}: funding wallet connected`);

  // Prepare #1: verify independent walletRequest + core economic fields & manualRisk blocked by active signing review
  const prep1 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const rev1 = prep1.snapshot.review;
  assert.ok(rev1 && rev1.action === 'fund' && rev1.proposalId === primaryId, `${tag}: funding review prepared`);
  const fieldMap = assertReviewWalletRequest(rev1, f.env.terms.seller, `${tag}:fund-prep1`);
  assert.equal(fieldMap['Escrow'], f.env.trade.escrow.address, `${tag}: fund field Escrow`);
  assert.equal(fieldMap['Terms SHA-256'], f.recovery.termsHash, `${tag}: fund field Terms SHA-256`);
  assert.equal(fieldMap['Seller'], f.env.terms.seller, `${tag}: fund field Seller`);
  assert.equal(fieldMap['Buyer'], f.env.terms.buyer, `${tag}: fund field Buyer`);
  assert.equal(fieldMap['Principal (lamports)'], f.env.terms.amountBaseUnits, `${tag}: fund field Principal`);
  assert.equal(fieldMap['Peer acceptance'], 'Not established', `${tag}: fund field Peer acceptance`);
  assert.equal(fieldMap['Network fee (lamports)'], 'Unknown', `${tag}: fund field Network fee`);

  // Active signing review blocks manualRisk.acknowledge with REVIEW_ACTIVE and 0 writes!
  const p2 = f.controller.snapshot().proposals.find(p => p.id !== primaryId && p.id !== p1.id);
  const writesBeforeBlockedAck = f.data.writes;
  const blockedAck = await f.controller.dispatch({
    type: 'manualRisk.acknowledge',
    acknowledgement: makeManualRiskAck(p2.binding.tradeId, 'seller'),
  });
  assert.equal(blockedAck.code, 'REVIEW_ACTIVE', `${tag}: active funding review blocks manualRisk.acknowledge`);
  assert.equal(f.data.writes, writesBeforeBlockedAck, `${tag}: blocked manualRisk wrote 0 commits`);

  // funding.review.expire: wrong ID preserves live review; matching ID cancels intent & keeps wallet connected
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
  const expiredWall = await f.controller.dispatch({ type: 'review.confirm', reviewId: prep2.snapshot.review.id });
  assert.equal(expiredWall.code, 'REVIEW_EXPIRED', `${tag}: exact 30000ms wall-clock funding review -> REVIEW_EXPIRED`);
  assert.equal(expiredWall.snapshot.review, null, `${tag}: expired wall confirm clears review`);
  assert.equal(f.env.walletFake.calls.sign.length, 0, `${tag}: expired wall confirm triggers 0 signs`);
  assert.equal(f.env.cluster.sent.length, 0, `${tag}: expired wall confirm triggers 0 sends`);

  // Prepare #3: monotonic-only review expiry (advance mono += 30_000 while rolling wall clock BACK -10_000ms!) -> REVIEW_EXPIRED
  const prepMono = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  f.advanceNow(-10_000);
  mono += 30_000;
  const expiredMono = await f.controller.dispatch({ type: 'review.confirm', reviewId: prepMono.snapshot.review.id });
  assert.equal(expiredMono.code, 'REVIEW_EXPIRED', `${tag}: monotonic-only 30000ms funding review -> REVIEW_EXPIRED`);
  assert.equal(expiredMono.snapshot.review, null, `${tag}: monotonic-expired confirm clears review`);
  assert.equal(f.env.walletFake.calls.sign.length, 0, `${tag}: monotonic-expired confirm triggers 0 signs`);
  assert.equal(f.env.cluster.sent.length, 0, `${tag}: monotonic-expired confirm triggers 0 sends`);
  f.advanceNow(10_000);

  // Prepare #4: wallet sign rejection cancels intent locally without broadcasting
  const prep3 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const signFeature = f.env.walletFake.wallet.features['solana:signTransaction'];
  const origSign = signFeature.signTransaction;
  signFeature.signTransaction = async () => { throw new Error('User rejected signing'); };
  try {
    const refusedSign = await f.controller.dispatch({ type: 'review.confirm', reviewId: prep3.snapshot.review.id });
    assert.equal(refusedSign.ok, false, `${tag}: wallet sign rejection fails confirm`);
    assert.equal(refusedSign.snapshot.review, null, `${tag}: sign rejection clears review`);
    const intentsAfterReject = refusedSign.snapshot.proposals.find(p => p.id === primaryId).intents;
    assert.equal(intentsAfterReject.length, 4, `${tag}: 4 intents after sign rejection`);
    assert.equal(intentsAfterReject.every(i => i.state === 'cancelled'), true, `${tag}: sign rejection cancels intent locally`);
    assert.equal(f.env.cluster.sent.length, 0, `${tag}: sign rejection sends 0 txs`);
  } finally {
    signFeature.signTransaction = origSign;
  }

  // Prepare #5: valid confirm -> signs once, broadcasts once; while pending, second funding.prepare -> PENDING_TRANSACTION!
  const prep4 = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId }));
  const rev4 = prep4.snapshot.review;
  const confirmed = success(await f.controller.dispatch({ type: 'review.confirm', reviewId: rev4.id }));
  assert.equal(confirmed.snapshot.review, null, `${tag}: confirmed funding clears review`);
  assert.equal(f.env.walletFake.calls.sign.length, 1, `${tag}: confirmed funding signs once`);
  assert.equal(f.env.cluster.sent.length, 1, `${tag}: confirmed funding broadcasts once`);
  assert.equal(confirmed.snapshot.trades.length, 0, `${tag}: pre-finality funding does not promote recovery trade`);
  assert.equal((await f.controller.dispatch({ type: 'review.confirm', reviewId: rev4.id })).code, 'REVIEW_EXPIRED', `${tag}: one-shot funding review replay -> REVIEW_EXPIRED`);

  const dupPendingFund = await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId });
  assert.equal(dupPendingFund.ok, false, `${tag}: funding.prepare while funding intent pending refused`);
  assert.equal(dupPendingFund.code, 'PENDING_TRANSACTION', `${tag}: pending funding intent -> PENDING_TRANSACTION`);
  assert.equal(dupPendingFund.snapshot.review, null, `${tag}: PENDING_TRANSACTION leaves review=null`);
  assert.equal(f.env.walletFake.calls.sign.length, 1, `${tag}: PENDING_TRANSACTION adds 0 signs`);
  assert.equal(f.env.cluster.sent.length, 1, `${tag}: PENDING_TRANSACTION adds 0 sends`);

  // Finalize funding on cluster and refresh -> auto-promotes paired recovery trade & finalized intent mirrored!
  const sentSig = f.env.cluster.lastSentSignature();
  f.env.cluster.advance(1);
  f.env.cluster.setEscrow();
  f.env.cluster.land(sentSig);
  const promoted = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(promoted.snapshot.trades.length, 1, `${tag}: finalized funding auto-promotes paired trade`);
  assert.equal(promoted.snapshot.trades[0].id, f.recovery.termsHash, `${tag}: promoted trade id matches termsHash`);
  const promotedProposal = promoted.snapshot.proposals.find(p => p.id === primaryId);
  assert.equal(promotedProposal.recoveryRetained, true, `${tag}: paired proposal marked recoveryRetained=true`);
  assert.equal(promoted.snapshot.tradeCapacity.used, 8, `${tag}: paired trade + proposal share one binding capacity slot`);
  const finFundIntent = promotedProposal.intents.find(i => i.state === 'finalized');
  assert.ok(finFundIntent && finFundIntent.action === 'fund' && finFundIntent.signature === sentSig, `${tag}: finalized funding intent has action=fund & exact sent signature`);
  assert.ok(
    promoted.snapshot.trades[0].intents.some(i => i.id === finFundIntent.id && i.state === 'finalized' && i.signature === sentSig),
    `${tag}: finalized funding intent mirrored into promoted trade intents`,
  );
  assert.equal(
    (await f.controller.dispatch({ type: 'funding.prepare', proposalId: primaryId })).code,
    'RECOVERY_REQUIRED',
    `${tag}: funding.prepare on promoted proposal -> RECOVERY_REQUIRED`,
  );
  const exportedRec = success(await f.controller.dispatch({ type: 'recovery.export', tradeId: f.recovery.termsHash }));
  assert.deepEqual(JSON.parse(exportedRec.recoveryJson), f.recovery, `${tag}: promoted recovery.export matches canonical document`);

  // 4. escrowConflict projection & retained-recovery / competing-proposal observation safety
  const fConf = await fixture(t);
  const utf8 = new TextEncoder();
  const competingProposal = { format: FORMAT, terms: { ...fConf.env.terms, amountBaseUnits: '123' } };
  const trueProposal = { format: FORMAT, terms: fConf.env.terms };
  const recA = (await createSolanaFundingProposalRecord(utf8.encode(JSON.stringify(competingProposal)), fConf.config, fConf.id)).record;
  const recB = (await createSolanaFundingProposalRecord(utf8.encode(JSON.stringify(trueProposal)), fConf.config, fConf.id)).record;
  const openedConf = success(await fConf.seed([recA, recB]));
  assert.equal(openedConf.snapshot.proposals.length, 2, `${tag}: both competing proposals loaded`);
  assert.equal(openedConf.snapshot.proposals.every(p => p.escrowConflict === true), true, `${tag}: competing proposals flagged escrowConflict=true`);
  // Funding connect on colliding proposal refused with CONFLICT
  assert.equal(
    (await fConf.controller.dispatch({ type: 'funding.wallet.connect', proposalId: recA.id })).code,
    'CONFLICT',
    `${tag}: colliding proposal refuses funding.wallet.connect -> CONFLICT`,
  );
  success(await fConf.reopen());
  // Fund the true escrow on chain -> refresh probes colliding proposal safely and promotes the true escrow!
  fConf.env.cluster.setEscrow();
  const refreshedConf = success(await fConf.controller.dispatch({ type: 'refresh' }));
  assert.equal(refreshedConf.snapshot.trades.length, 1, `${tag}: true escrow promoted despite competing proposal`);
  const losingView = refreshedConf.snapshot.proposals.find(p => p.id === recA.id);
  const winningView = refreshedConf.snapshot.proposals.find(p => p.id === recB.id);
  assert.equal(losingView.escrowConflict, true, `${tag}: losing proposal stays escrowConflict=true`);
  assert.equal(losingView.recoveryRetained, false, `${tag}: losing proposal recoveryRetained=false`);
  assert.equal(losingView.state, 'unverified', `${tag}: losing proposal stays unverified when recovery retained`);
  assert.equal(winningView.recoveryRetained, true, `${tag}: winning proposal recoveryRetained=true`);
  // Connect seller to retained recovery trade and confirm exit remains reachable despite conflicting unfunded proposal
  success(await fConf.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(fConf.recovery.termsHash, 'seller') }));
  success(await fConf.controller.dispatch({ type: 'wallet.connect', tradeId: fConf.recovery.termsHash }));
  assert.equal(fConf.controller.snapshot().trades[0].canRelease, true, `${tag}: retained recovery exit stays available despite conflicting proposal`);
});

test('PBT: SolanaRecoveryController backup verify/restore zeroing, independent envelope oracle, mid-verify CONFLICT vs BACKUP_MISMATCH, and restored consent non-inheritance', async t => {
  const SEED = 0x97030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-backup`;
  const f = await fixture(t);

  const saved1 = success(await f.save(f.proposal(1)));
  const p1Id = saved1.snapshot.proposals[0].id;
  const p1TradeId = saved1.snapshot.proposals[0].binding.tradeId;
  // Acknowledge manualRisk BEFORE exporting so we can verify restored profile does NOT inherit consent!
  success(await f.controller.dispatch({
    type: 'manualRisk.acknowledge',
    acknowledgement: makeManualRiskAck(p1TradeId, 'seller'),
  }));
  assert.equal(f.controller.snapshot().proposals[0].manualRiskAcknowledged, true, `${tag}: source profile acknowledged manualRisk`);

  const exported = success(await f.controller.dispatch({ type: 'backup.export' }));
  const backupBytes = exported.backupBytes;
  const committedRow = structuredClone(f.data.rows.get(f.id));
  const parsedBackup = JSON.parse(new TextDecoder().decode(backupBytes));
  assert.deepEqual(parsedBackup.envelope, committedRow, `${tag}: backup.export embeds exact committed vault row`);
  const expectedBackupSha = createHash('sha256').update(backupBytes).digest('hex');
  const expectedEnvelopeSha = createHash('sha256').update(canonicalEnvelopeBytes(committedRow)).digest('hex');
  const expectedRevision = committedRow.revision;

  // 1. backup.exportLocked refused while unlocked -> UNAUTHORIZED
  assert.equal(
    (await f.controller.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true })).code,
    'UNAUTHORIZED',
    `${tag}: backup.exportLocked refused while unlocked`,
  );

  // 2. backup.verify exact receipt against independent canonicalEnvelopeBytes oracle + byte-zeroing across every error branch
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
  }, `${tag}: exact backupVerification receipt matches independent canonicalEnvelopeBytes SHA-256`);

  const sharedBytes = new Uint8Array(new SharedArrayBuffer(8)).fill(0x5a);
  const sharedRes = await f.controller.dispatch({ type: 'backup.verify', profileId: f.id, bytes: sharedBytes, passphrase: PASS });
  assert.equal(sharedRes.code, 'INVALID_INPUT', `${tag}: SharedArrayBuffer rejected -> INVALID_INPUT`);
  assert.equal(sharedBytes.every(b => b === 0x5a), true, `${tag}: SharedArrayBuffer bytes untouched`);
  assert.equal('backupVerification' in sharedRes, false, `${tag}: SharedArrayBuffer omits backupVerification`);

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
    assert.equal('backupVerification' in res, false, `${tag}: ${label} omits backupVerification`);
  }

  // 3. Stale backup on unchanged backing row -> BACKUP_MISMATCH (session stays ready & snapshot.error === null!)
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
  assert.equal('backupVerification' in staleRes, false, `${tag}: BACKUP_MISMATCH omits backupVerification`);

  // 4. Mid-verify backing-row bump (AFTER controller.ts:753 assertFresh, INSIDE #verifyBackup!) -> CONFLICT, drops session, snapshot.error === 'CONFLICT'!
  const latestBackup = success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes;
  for (const [label, candidateBytes] of [
    ['stale-file-mid-verify-bump', backupBytes],
    ['current-file-mid-verify-bump', latestBackup],
  ]) {
    const savedRow = structuredClone(f.data.rows.get(f.id));
    const origGet = f.data.get.bind(f.data);
    let getCount = 0;
    f.data.get = async id => {
      getCount++;
      // Read #1 is pre-command assertFresh (controller.ts:753) — returns clean row so #verifyBackup IS entered!
      // Read #2+ is inside #verifyBackup (verifyBackup / post-conflict assertFresh) — returns bumped row!
      if (getCount === 2 && id === f.id) {
        f.data.rows.get(f.id).revision += 1;
      }
      return origGet(id);
    };
    const conflictCopy = new Uint8Array(candidateBytes);
    try {
      const conflictRes = await f.controller.dispatch({
        type: 'backup.verify',
        profileId: f.id,
        bytes: conflictCopy,
        passphrase: PASS,
      });
      assert.ok(getCount >= 2, `${tag}: ${label} entered #verifyBackup (getCount=${getCount})`);
      assert.equal(conflictRes.code, 'CONFLICT', `${tag}: ${label} -> CONFLICT`);
      assert.equal(conflictCopy.every(b => b === 0), true, `${tag}: ${label} zeroes caller bytes`);
      assert.equal(conflictRes.snapshot.phase, 'locked', `${tag}: ${label} drops session`);
      assert.equal(conflictRes.snapshot.profileId, null, `${tag}: ${label} clears profileId`);
      assert.equal(conflictRes.snapshot.error, 'CONFLICT', `${tag}: ${label} records error='CONFLICT' when session dropped`);
      assert.equal('backupVerification' in conflictRes, false, `${tag}: ${label} omits backupVerification`);
    } finally {
      f.data.get = origGet;
      f.data.rows.set(f.id, savedRow);
    }
    success(await f.reopen());
  }

  // 5. backup.restore defensively copies caller buffer, opens new profile ID, marks restored=true, and NEVER inherits source manualRisk consent!
  const restoreInput = new Uint8Array(latestBackup);
  const restored = success(await f.controller.dispatch({
    type: 'backup.restore',
    bytes: restoreInput,
    sourcePassphrase: PASS,
    destinationPassphrase: DEST,
  }));
  assert.deepEqual(restoreInput, latestBackup, `${tag}: backup.restore leaves caller buffer intact`);
  assert.notEqual(restored.restoredProfileId, f.id, `${tag}: restore creates distinct profileId`);
  assert.equal(restored.snapshot.profileId, restored.restoredProfileId, `${tag}: restored profile active`);
  assert.equal(restored.snapshot.proposals.length, 2, `${tag}: restored both proposals`);
  assert.equal(restored.snapshot.proposals.every(p => p.restored === true), true, `${tag}: restored proposals marked restored=true`);
  assert.equal(
    restored.snapshot.proposals.every(p => p.manualRiskAcknowledged === false),
    true,
    `${tag}: restored profile does NOT inherit source profile manualRisk consent`,
  );
  assert.equal(
    (await f.controller.dispatch({ type: 'funding.wallet.connect', proposalId: p1Id })).code,
    'MANUAL_RISK_REQUIRED',
    `${tag}: restored proposal refuses funding.wallet.connect -> MANUAL_RISK_REQUIRED until re-acknowledged`,
  );
});

test('PBT: SolanaRecoveryController config-mismatch retention and monotonic idle/refresh/funding.review.expire clocks', async t => {
  const SEED = 0x97030002;
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-config-clock`;
  const f = await fixture(t);
  success(await f.save(f.proposal(1)));
  success(await f.save(f.proposal(2)));

  // 1. Retained proposals under mismatched configs (margins & rpcUrl) open read-only with configuration-mismatch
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

  // 2. Monotonic clock invariants: refresh & funding.review.expire do NOT extend idle deadline; backup.export DOES; rollback & NaN lock synchronously
  for (const mode of ['refresh-no-extend', 'expire-no-extend', 'export-extends', 'clock-rollback', 'clock-nan']) {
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
        mono += 1_000;
      } else if (mode === 'expire-no-extend') {
        mono += 299_000;
        const expRes = await ctrl.dispatch({ type: 'funding.review.expire', reviewId: 'aa'.repeat(16) });
        assert.equal(expRes.code, 'REVIEW_EXPIRED', `${tag}: funding.review.expire at 299_000ms -> REVIEW_EXPIRED`);
        assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: funding.review.expire keeps session open before deadline`);
        mono += 1_000;
      } else if (mode === 'export-extends') {
        mono += 299_000;
        success(await ctrl.dispatch({ type: 'backup.export' }));
        mono += 2_000;
        assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: backup.export extended idle deadline past original 300_000ms`);
        mono += 298_000;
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

test('PBT: SolanaRecoveryController recovery freshness cutoff, PENDING_TRANSACTION, v1/v2 REPLACEMENT_REQUIRED, migration barrier, and buyer isolation', async t => {
  const SEED = 0x97040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-recovery-migration`;
  const f = await fixture(t);
  let ctrlWall = Date.now();
  let ctrlMono = 20_000;
  const ctrl = new SolanaRecoveryController(
    f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
    { store: f.data, now: () => ctrlWall, monotonicNow: () => ctrlMono },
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
  success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));

  // recovery.export round-trips exact document with 0 RPC/wallet/vault writes
  const rpcBeforeExp = f.env.cluster.calls.length;
  const writesBeforeExp = f.data.writes;
  const exportedDoc = success(await ctrl.dispatch({ type: 'recovery.export', tradeId }));
  assert.deepEqual(JSON.parse(exportedDoc.recoveryJson), f.recovery, `${tag}: recovery.export exact round-trip`);
  assert.equal(f.env.cluster.calls.length, rpcBeforeExp, `${tag}: recovery.export 0 RPC calls`);
  assert.equal(f.data.writes, writesBeforeExp, `${tag}: recovery.export 0 vault writes`);
  assert.equal((await ctrl.dispatch({ type: 'recovery.export', tradeId: randHex(rng, 64) })).code, 'TRADE_NOT_FOUND', `${tag}: unknown recovery.export -> TRADE_NOT_FOUND`);

  // 2. wallet.connect requires manualRisk + exact 60_000ms freshness cutoff & wall-clock rollback
  assert.equal((await ctrl.dispatch({ type: 'wallet.connect', tradeId })).code, 'MANUAL_RISK_REQUIRED', `${tag}: wallet.connect requires manualRisk`);
  success(await ctrl.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, 'seller') }));
  success(await ctrl.dispatch({ type: 'wallet.connect', tradeId }));
  assert.equal(ctrl.snapshot().trades[0].state, 'funded', `${tag}: fresh state=funded`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: fresh canRelease=true`);

  ctrlWall += 59_999;
  assert.equal(ctrl.snapshot().trades[0].state, 'funded', `${tag}: at +59999ms still funded`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: at +59999ms still canRelease=true`);
  ctrlWall += 1;
  assert.equal(ctrl.snapshot().trades[0].state, 'unverified', `${tag}: at +60000ms state=unverified`);
  assert.equal(ctrl.snapshot().trades[0].chainTimeSeconds, null, `${tag}: at +60000ms chainTimeSeconds=null`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: at +60000ms canRelease=false`);
  success(await ctrl.dispatch({ type: 'refresh' }));
  assert.equal(ctrl.snapshot().trades[0].canRelease, true, `${tag}: refresh restores freshness`);
  ctrlWall -= 1;
  assert.equal(ctrl.snapshot().trades[0].state, 'unverified', `${tag}: wall-clock rollback -> unverified`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: wall-clock rollback -> canRelease=false`);
  ctrlWall += 2;
  success(await ctrl.dispatch({ type: 'refresh' }));

  // 3. fiatReceiptConfirmed gate, independent walletRequest oracle, monotonic review expiry, active review blocks backup.verify & migration, walletChanged clears review
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: false })).code,
    'FIAT_RECEIPT_REQUIRED',
    `${tag}: release requires fiatReceiptConfirmed=true`,
  );
  const prep = success(await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
  const rev = prep.snapshot.review;
  const relFields = assertReviewWalletRequest(rev, f.env.terms.seller, `${tag}:recovery-release`);
  assert.equal(relFields['Action'], 'release', `${tag}: recovery field Action=release`);
  assert.equal(relFields['Escrow'], f.env.trade.escrow.address, `${tag}: recovery field Escrow`);
  assert.equal(relFields['Terms SHA-256'], tradeId, `${tag}: recovery field Terms SHA-256`);
  assert.equal(relFields['Rent top-up (lamports)'], '0', `${tag}: release Rent top-up=0`);

  assert.equal((await ctrl.dispatch({ type: 'review.confirm', reviewId: randHex(rng, 32) })).code, 'REVIEW_EXPIRED', `${tag}: wrong reviewId -> REVIEW_EXPIRED`);
  const blockedVerifyBytes = new Uint8Array([9, 9, 9]);
  const blockedVerifyRes = await ctrl.dispatch({ type: 'backup.verify', profileId: f.id, bytes: blockedVerifyBytes, passphrase: PASS });
  assert.equal(blockedVerifyRes.code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
  assert.equal(blockedVerifyBytes.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes bytes`);
  assert.equal('backupVerification' in blockedVerifyRes, false, `${tag}: REVIEW_PENDING omits backupVerification`);
  assert.equal((await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId })).code, 'REVIEW_ACTIVE', `${tag}: active review blocks migration prepare`);

  // Monotonic-only expiry on recovery review.confirm (mono += 30_000 while wall rolls back -5_000!) -> REVIEW_EXPIRED
  ctrlWall -= 5_000;
  ctrlMono += 30_000;
  assert.equal((await ctrl.dispatch({ type: 'review.confirm', reviewId: rev.id })).code, 'REVIEW_EXPIRED', `${tag}: monotonic-only recovery review expiry -> REVIEW_EXPIRED`);
  assert.equal(f.env.walletFake.calls.sign.length, 0, `${tag}: monotonic-expired recovery confirm triggers 0 signs`);
  ctrlWall += 5_000;
  success(await ctrl.dispatch({ type: 'refresh' }));

  // Re-prepare and invoke walletChanged() -> clears review & wallet; unsent prepared intent recovers as cancelled
  const prepAbandoned = success(await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true }));
  ctrl.walletChanged();
  assert.equal(ctrl.snapshot().review, null, `${tag}: walletChanged clears review`);
  assert.equal(ctrl.snapshot().wallet, null, `${tag}: walletChanged clears wallet`);
  assert.equal((await ctrl.dispatch({ type: 'review.confirm', reviewId: prepAbandoned.snapshot.review.id })).code, 'REVIEW_EXPIRED', `${tag}: confirm after walletChanged -> REVIEW_EXPIRED`);
  success(await ctrl.dispatch({ type: 'wallet.connect', tradeId }));
  const intentsAfterReconnect = ctrl.snapshot().trades[0].intents;
  assert.equal(intentsAfterReconnect.every(i => i.state === 'cancelled'), true, `${tag}: unsent abandoned prepared intents recover as cancelled`);

  // 4. Uncertain transport send -> unknown -> PENDING_TRANSACTION on review.prepare -> advance 200 slots -> dropped -> v1 REPLACEMENT_REQUIRED!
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
  assert.ok(intentsAfterSend.some(i => i.state === 'unknown'), `${tag}: uncertain transport leaves intent unknown`);
  assert.equal(ctrl.snapshot().trades[0].canRelease, false, `${tag}: unknown pending intent blocks canRelease`);

  // Pending unknown intent blocks review.prepare with PENDING_TRANSACTION
  const pendingPrep = await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true });
  assert.equal(pendingPrep.ok, false, `${tag}: review.prepare while intent unknown refused`);
  assert.equal(pendingPrep.code, 'PENDING_TRANSACTION', `${tag}: unknown intent -> PENDING_TRANSACTION`);
  assert.equal(pendingPrep.snapshot.review, null, `${tag}: PENDING_TRANSACTION leaves review=null`);

  f.env.cluster.advance(200);
  success(await ctrl.dispatch({ type: 'refresh' }));
  const droppedIntent = ctrl.snapshot().trades[0].intents.find(i => i.state === 'dropped');
  assert.ok(droppedIntent && droppedIntent.action === 'release' && droppedIntent.signature !== null, `${tag}: uncertain-send intent dropped with action=release & non-null signature`);
  assert.equal(droppedIntent.canRebuild, true, `${tag}: dropped intent marked canRebuild=true`);

  // v1 journal REPLACEMENT_REQUIRED guards
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: v1 omitted rebuildOf -> REPLACEMENT_REQUIRED`,
  );
  assert.equal(
    (await ctrl.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true, rebuildOf: encodeBase64url(new Uint8Array(32).fill(1)) })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: v1 unknown rebuildOf string -> REPLACEMENT_REQUIRED`,
  );
  const expectedBinding = { chain: 'solana', networkId: f.config.network.id, deploymentId: f.config.network.deployments[0].id, tradeId };
  assert.equal(
    (await ctrl.dispatch({
      type: 'review.prepare',
      tradeId,
      action: 'release',
      fiatReceiptConfirmed: true,
      rebuildOf: { intentId: droppedIntent.id, originProfileId: f.id, generation: 1, binding: expectedBinding },
    })).code,
    'REPLACEMENT_REQUIRED',
    `${tag}: v2 object rebuildOf on v1 journal -> REPLACEMENT_REQUIRED`,
  );

  // 5. Journal migration v1 -> v2 barrier (incl. backup.verify -> REVIEW_PENDING, wall + monotonic expiry, uncertain CAS drop)
  const migPrep1 = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  const mig1 = migPrep1.snapshot.migrationReview;
  assert.ok(mig1 && mig1.fromVersion === 1 && mig1.toVersion === 2, `${tag}: migration review prepared v1->v2`);
  assert.equal((await ctrl.dispatch({ type: 'refresh' })).code, 'REVIEW_ACTIVE', `${tag}: migration review blocks refresh`);
  assert.equal((await ctrl.dispatch({ type: 'wallet.connect', tradeId })).code, 'REVIEW_ACTIVE', `${tag}: migration review blocks wallet.connect`);
  // M1: backup.verify during active migrationReview -> REVIEW_PENDING (not REVIEW_ACTIVE!) + zeroes caller bytes
  const migVerifyBytes = new Uint8Array([4, 5, 6]);
  const migVerifyRes = await ctrl.dispatch({ type: 'backup.verify', profileId: f.id, bytes: migVerifyBytes, passphrase: PASS });
  assert.equal(migVerifyRes.code, 'REVIEW_PENDING', `${tag}: active migrationReview blocks backup.verify -> REVIEW_PENDING`);
  assert.equal(migVerifyBytes.every(b => b === 0), true, `${tag}: migration REVIEW_PENDING zeroes caller bytes`);
  assert.equal('backupVerification' in migVerifyRes, false, `${tag}: migration REVIEW_PENDING omits backupVerification`);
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
    `${tag}: exact 30000ms wall-clock expired migration review -> REVIEW_EXPIRED`,
  );

  // Monotonic-only expiry at exact 30_000ms (wall rolled back -10_000ms!) -> REVIEW_EXPIRED
  const migPrepMono = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  ctrlWall -= 10_000;
  ctrlMono += 30_000;
  assert.equal(
    (await ctrl.dispatch({ type: 'journal.migration.confirm', reviewId: migPrepMono.snapshot.migrationReview.id })).code,
    'REVIEW_EXPIRED',
    `${tag}: monotonic-only 30000ms expired migration review -> REVIEW_EXPIRED`,
  );
  ctrlWall += 10_000;

  // Uncertain CAS failure during journal.migration.confirm drops session (#drop())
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

  // Reopen, upgrade journal to v2 -> verify ALREADY_UPGRADED + v2 #identity() & all 4 v2 REPLACEMENT_REQUIRED checks (including across backup.restore!)
  success(await ctrl.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS }));
  const migPrep3 = success(await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId }));
  const mig3Review = migPrep3.snapshot.migrationReview;
  const confirmedMig = success(await ctrl.dispatch({ type: 'journal.migration.confirm', reviewId: mig3Review.id }));
  assert.equal(confirmedMig.snapshot.migrationReview, null, `${tag}: confirmed migration clears review`);
  assert.equal(confirmedMig.snapshot.trades[0].journalVersion, 2, `${tag}: journal upgraded to v2`);
  assert.equal((await ctrl.dispatch({ type: 'journal.migration.prepare', tradeId })).code, 'ALREADY_UPGRADED', `${tag}: second migration prepare -> ALREADY_UPGRADED`);

  // Export & restore into fresh profile to prove v2 identity preserves original originProfileId !== restoredProfileId!
  const v2Backup = success(await ctrl.dispatch({ type: 'backup.export' })).backupBytes;
  const restoredV2 = success(await ctrl.dispatch({
    type: 'backup.restore',
    bytes: new Uint8Array(v2Backup),
    sourcePassphrase: PASS,
    destinationPassphrase: DEST,
  }));
  const restoredProfileId = restoredV2.restoredProfileId;
  assert.notEqual(restoredProfileId, f.id, `${tag}: v2 restore creates distinct profile`);
  success(await ctrl.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, 'seller') }));
  success(await ctrl.dispatch({ type: 'wallet.connect', tradeId }));

  const v2Dropped = ctrl.snapshot().trades[0].intents.find(i => i.state === 'dropped');
  assert.ok(v2Dropped && v2Dropped.identity, `${tag}: v2 dropped intent exposes captured identity`);
  assert.equal(v2Dropped.identity.intentId, droppedIntent.id, `${tag}: v2 identity.intentId matches`);
  assert.equal(v2Dropped.identity.originProfileId, f.id, `${tag}: v2 identity retains original originProfileId across restore`);
  assert.ok(
    Number.isSafeInteger(v2Dropped.identity.generation) &&
      v2Dropped.identity.generation > mig3Review.revision &&
      v2Dropped.identity.generation <= mig3Review.revision + mig3Review.recordCount,
    `${tag}: v2 identity.generation (${v2Dropped.identity.generation}) within migrated range (${mig3Review.revision}, ${mig3Review.revision + mig3Review.recordCount}]`,
  );
  assert.deepEqual(v2Dropped.identity.binding, expectedBinding, `${tag}: v2 identity.binding exact`);

  // All 4 v2 #checkSelection mutations must fail with REPLACEMENT_REQUIRED:
  for (const [label, badRebuild] of [
    ['v1-string-on-v2', v2Dropped.id],
    ['wrong-originProfileId', { ...v2Dropped.identity, originProfileId: restoredProfileId }],
    ['wrong-generation', { ...v2Dropped.identity, generation: v2Dropped.identity.generation + 1 }],
    ['wrong-binding-network', { ...v2Dropped.identity, binding: { ...v2Dropped.identity.binding, networkId: 'other-localnet' } }],
  ]) {
    const res = await ctrl.dispatch({
      type: 'review.prepare',
      tradeId,
      action: 'release',
      fiatReceiptConfirmed: true,
      rebuildOf: badRebuild,
    });
    assert.equal(res.code, 'REPLACEMENT_REQUIRED', `${tag}: v2 ${label} -> REPLACEMENT_REQUIRED`);
  }

  // Exact v2 identity object prepares replacement and writes replacementOf === droppedIntent.id in vault!
  const rebuiltV2 = success(await ctrl.dispatch({
    type: 'review.prepare',
    tradeId,
    action: 'release',
    fiatReceiptConfirmed: true,
    rebuildOf: v2Dropped.identity,
  }));
  assert.equal(rebuiltV2.snapshot.review.action, 'release', `${tag}: exact v2 identity prepares release replacement`);
  const storedAfterRebuild = await readSolanaBrowserVaultRecords(await f.read(restoredProfileId, DEST));
  const replacementRec = storedAfterRebuild.intents.find(r => r.state === 'prepared');
  assert.ok(replacementRec && replacementRec.replacementOf === droppedIntent.id, `${tag}: rebuilt intent persisted replacementOf === droppedIntent.id`);
  assert.equal(replacementRec.originProfileId, restoredProfileId, `${tag}: rebuilt intent originProfileId === restoredProfileId`);
  success(await ctrl.dispatch({ type: 'review.cancel' }));

  // 6. Buyer role on recovery trade refuses seller-only release/refund with UNAUTHORIZED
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

test('PBT: SolanaRecoveryController payout exit path, randomized rent-shortfall maxRentTopUpLamports caps, and rent-unknown refusal', async t => {
  const SEED = 0x97060001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=solana-ctrl-payout-rent`;

  // 1. Randomized rent-shortfall deltas across both seller (refunded state=2) and buyer (released state=1) roles
  for (const [role, escrowState, expectedAccountKey] of [
    ['buyer', 1, 'buyer'],
    ['seller', 2, 'seller'],
  ]) {
    const shortfall = 500 + Math.floor(rng() * 50_000);
    const f = await fixture(t);
    f.env.cluster.setEscrow({ state: escrowState }, Number(f.env.terms.amountBaseUnits) + RENT_MIN - shortfall);
    success(await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(f.recovery), role }));
    const tradeId = f.recovery.termsHash;
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, `${tag} role=${role}: disconnected wallet cannot payout`);
    success(await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, role) }));
    success(await f.controller.dispatch({ type: 'wallet.connect', tradeId }));

    const view = f.controller.snapshot().trades[0];
    assert.deepEqual(view.payoutBlockedBy, ['rent-shortfall'], `${tag} role=${role}: payoutBlockedBy=['rent-shortfall']`);
    assert.equal(view.rentTopUpLamports, String(shortfall), `${tag} role=${role}: exact rentTopUpLamports=${shortfall}`);
    assert.equal(view.canPayout, true, `${tag} role=${role}: known rent shortfall exposes bounded canPayout=true`);

    // Omitted cap & shortfall - 1 -> LIMIT_EXCEEDED with 0 reviews / 0 signs / 0 sends
    for (const [capLabel, extra] of [
      ['omitted-cap', {}],
      ['shortfall-minus-1', { maxRentTopUpLamports: String(shortfall - 1) }],
    ]) {
      const ref = await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'payout', ...extra });
      assert.equal(ref.ok, false, `${tag} role=${role} ${capLabel}: refused`);
      assert.equal(ref.code, 'LIMIT_EXCEEDED', `${tag} role=${role} ${capLabel}: -> LIMIT_EXCEEDED`);
      assert.equal(ref.snapshot.review, null, `${tag} role=${role} ${capLabel}: review=null`);
    }
    assert.equal(f.env.walletFake.calls.sign.length, 0, `${tag} role=${role}: refused caps trigger 0 signs`);
    assert.equal(f.env.cluster.sent.length, 0, `${tag} role=${role}: refused caps trigger 0 sends`);

    // Exact shortfall cap -> prepared payout review with exact Rent top-up field & walletRequest oracle!
    const prep = success(await f.controller.dispatch({
      type: 'review.prepare',
      tradeId,
      action: 'payout',
      maxRentTopUpLamports: String(shortfall),
    }));
    const fieldsMap = assertReviewWalletRequest(prep.snapshot.review, f.env.terms[expectedAccountKey], `${tag}:payout-${role}`);
    assert.equal(fieldsMap['Action'], 'payout', `${tag} role=${role}: Action=payout`);
    assert.equal(fieldsMap['Rent top-up (lamports)'], String(shortfall), `${tag} role=${role}: Rent top-up matches exact shortfall`);
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prep.snapshot.review.id }));
    assert.equal(f.env.walletFake.calls.sign.length, 1, `${tag} role=${role}: confirmed payout signed once`);
    assert.equal(f.env.cluster.sent.length, 1, `${tag} role=${role}: confirmed payout sent once`);
    assert.equal(f.controller.snapshot().trades[0].canPayout, false, `${tag} role=${role}: pending payout intent blocks repeat canPayout`);
  }

  // 2. rent-unknown refuses payout even with max caller cap -> canPayout=false, CONFLICT, 0 signs, 0 sends
  const fUnk = await fixture(t);
  fUnk.env.cluster.setEscrow({ state: 2 });
  fUnk.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
  success(await fUnk.importRecovery());
  const unkId = fUnk.recovery.termsHash;
  success(await fUnk.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(unkId, 'seller') }));
  success(await fUnk.controller.dispatch({ type: 'wallet.connect', tradeId: unkId }));
  const unkView = fUnk.controller.snapshot().trades[0];
  assert.deepEqual(unkView.payoutBlockedBy, ['rent-unknown'], `${tag}: rent-unknown blocker`);
  assert.equal(unkView.rentTopUpLamports, null, `${tag}: rent-unknown rentTopUpLamports=null`);
  assert.equal(unkView.canPayout, false, `${tag}: rent-unknown canPayout=false`);
  const refusedUnk = await fUnk.controller.dispatch({
    type: 'review.prepare',
    tradeId: unkId,
    action: 'payout',
    maxRentTopUpLamports: '9999999999999999',
  });
  assert.equal(refusedUnk.code, 'CONFLICT', `${tag}: rent-unknown prepare -> CONFLICT`);
  assert.equal(refusedUnk.snapshot.review, null, `${tag}: rent-unknown leaves review=null`);
  assert.equal(fUnk.env.walletFake.calls.sign.length, 0, `${tag}: rent-unknown 0 signs`);
  assert.equal(fUnk.env.cluster.sent.length, 0, `${tag}: rent-unknown 0 sends`);
});

test('PBT: SolanaRecoveryController expanded seeded multi-step command state-machine fuzzer', async t => {
  const f = await fixture(t);
  f.env.cluster.setEscrow();
  success(await f.importRecovery());
  const tradeId = f.recovery.termsHash;

  let lastBackup = {
    bytes: success(await f.controller.dispatch({ type: 'backup.export' })).backupBytes,
    revision: f.data.rows.get(f.id).revision,
  };
  for (const fuzzSeed of [0x97050001, 0x97050002]) {
    const fRng = mulberry32(fuzzSeed);
    const fTag = `seed=0x${fuzzSeed.toString(16)} tag=solana-ctrl-fuzz`;
    const stats = {
      status: 0, lock: 0, unlock: 0, refresh: 0, export: 0, exportLocked: 0,
      verify: 0, ackAndConnect: 0, reviewCycle: 0, walletChanged: 0, migrationCycle: 0, unknown: 0,
    };
    let isUnlocked = f.controller.snapshot().phase === 'ready';
    for (let step = 0; step < 52; step++) {
      const r = fRng();
      let res;
      if (r < 0.08) {
        stats.status++;
        res = await f.controller.dispatch({ type: 'status' });
        assert.equal(res.ok, true, `${fTag} step=${step}: status ok`);
      } else if (r < 0.15) {
        stats.lock++;
        res = await f.controller.dispatch({ type: 'profile.lock' });
        assert.equal(res.ok, true, `${fTag} step=${step}: lock ok`);
        isUnlocked = false;
      } else if (r < 0.22) {
        stats.unlock++;
        res = await f.controller.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: PASS });
        assert.equal(res.ok, true, `${fTag} step=${step}: unlock ok`);
        isUnlocked = true;
      } else if (r < 0.31) {
        stats.refresh++;
        res = await f.controller.dispatch({ type: 'refresh' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: refresh matches lock state`);
        if (!isUnlocked) assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked refresh -> LOCKED`);
      } else if (r < 0.40) {
        stats.export++;
        res = await f.controller.dispatch({ type: 'backup.export' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: backup.export matches lock state`);
        if (isUnlocked) {
          const row = f.data.rows.get(f.id);
          const parsed = JSON.parse(new TextDecoder().decode(res.backupBytes));
          assert.deepEqual(parsed.envelope, row, `${fTag} step=${step}: export matches committed row`);
          assert.equal(
            parsed.checksum,
            createHash('sha256').update(canonicalEnvelopeBytes(row)).digest('hex'),
            `${fTag} step=${step}: export checksum matches canonicalEnvelopeBytes SHA-256`,
          );
          lastBackup = { bytes: res.backupBytes, revision: row.revision };
        } else {
          assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked export -> LOCKED`);
        }
      } else if (r < 0.49) {
        stats.exportLocked++;
        res = await f.controller.dispatch({ type: 'backup.exportLocked', profileId: f.id, uncheckedAcknowledged: true });
        assert.equal(res.ok, !isUnlocked, `${fTag} step=${step}: exportLocked inverse of lock state`);
        if (isUnlocked) assert.equal(res.code, 'UNAUTHORIZED', `${fTag} step=${step}: unlocked exportLocked -> UNAUTHORIZED`);
        else {
          assert.equal(res.backupAuthentication, 'not-checked', `${fTag} step=${step}: locked exportLocked not-checked`);
          const row = f.data.rows.get(f.id);
          const parsed = JSON.parse(new TextDecoder().decode(res.backupBytes));
          assert.deepEqual(parsed.envelope, row, `${fTag} step=${step}: exportLocked matches committed row`);
          assert.equal(
            parsed.checksum,
            createHash('sha256').update(canonicalEnvelopeBytes(row)).digest('hex'),
            `${fTag} step=${step}: exportLocked checksum matches canonicalEnvelopeBytes SHA-256`,
          );
        }
      } else if (r < 0.58) {
        stats.verify++;
        const buf = new Uint8Array(lastBackup ? lastBackup.bytes : [1, 2, 3]);
        const currentRev = f.data.rows.get(f.id).revision;
        res = await f.controller.dispatch({ type: 'backup.verify', profileId: f.id, bytes: buf, passphrase: PASS });
        assert.equal(buf.every(b => b === 0), true, `${fTag} step=${step}: verify zeroes caller bytes`);
        if (!isUnlocked) {
          assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked verify -> LOCKED`);
        } else if (lastBackup && lastBackup.revision === currentRev) {
          assert.equal(res.ok, true, `${fTag} step=${step}: current backup verifies ok`);
          assert.equal(res.backupVerification.revision, currentRev, `${fTag} step=${step}: verified revision matches`);
        } else {
          assert.equal(res.code, 'BACKUP_MISMATCH', `${fTag} step=${step}: stale backup -> BACKUP_MISMATCH`);
        }
      } else if (r < 0.68) {
        stats.ackAndConnect++;
        const ackRes = await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, 'seller') });
        if (!isUnlocked) {
          assert.equal(ackRes.code, 'LOCKED', `${fTag} step=${step}: locked ack -> LOCKED`);
          res = ackRes;
        } else {
          assert.equal(ackRes.ok, true, `${fTag} step=${step}: unlocked ack ok`);
          res = await f.controller.dispatch({ type: 'wallet.connect', tradeId });
          assert.equal(res.ok, true, `${fTag} step=${step}: wallet.connect ok after ack`);
          assert.equal(res.snapshot.wallet?.tradeId, tradeId, `${fTag} step=${step}: wallet bound to tradeId`);
        }
      } else if (r < 0.78) {
        stats.reviewCycle++;
        if (isUnlocked && !f.controller.snapshot().wallet) {
          await f.controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: makeManualRiskAck(tradeId, 'seller') });
          await f.controller.dispatch({ type: 'wallet.connect', tradeId });
        }
        const prepRes = await f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'release', fiatReceiptConfirmed: true });
        if (!isUnlocked) {
          assert.equal(prepRes.code, 'LOCKED', `${fTag} step=${step}: locked prepare -> LOCKED`);
          res = prepRes;
        } else {
          assert.equal(prepRes.ok, true, `${fTag} step=${step}: unlocked prepare ok`);
          assert.equal(prepRes.snapshot.review?.action, 'release', `${fTag} step=${step}: release review active`);
          res = await f.controller.dispatch({ type: 'review.cancel' });
          assert.equal(res.ok, true, `${fTag} step=${step}: review.cancel ok`);
          assert.equal(res.snapshot.review, null, `${fTag} step=${step}: review cleared after cancel`);
        }
      } else if (r < 0.85) {
        stats.walletChanged++;
        f.controller.walletChanged();
        const snap = f.controller.snapshot();
        assert.equal(snap.wallet, null, `${fTag} step=${step}: walletChanged clears wallet`);
        assert.equal(snap.review, null, `${fTag} step=${step}: walletChanged clears review`);
        res = { snapshot: snap };
      } else if (r < 0.92) {
        stats.migrationCycle++;
        const migRes = await f.controller.dispatch({ type: 'journal.migration.prepare', tradeId });
        if (!isUnlocked) {
          assert.equal(migRes.code, 'LOCKED', `${fTag} step=${step}: locked migration prepare -> LOCKED`);
          res = migRes;
        } else {
          assert.equal(migRes.ok, true, `${fTag} step=${step}: unlocked migration prepare ok`);
          res = await f.controller.dispatch({ type: 'journal.migration.cancel', reviewId: migRes.snapshot.migrationReview.id });
          assert.equal(res.ok, true, `${fTag} step=${step}: migration cancel ok`);
          assert.equal(res.snapshot.migrationReview, null, `${fTag} step=${step}: migration review cleared`);
        }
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
      assert.equal(res.snapshot.phase, isUnlocked ? 'ready' : 'locked', `${fTag} step=${step}: phase matches model`);
      assert.equal(res.snapshot.trades.length, isUnlocked ? 1 : 0, `${fTag} step=${step}: trades.length matches model`);
      assert.equal(res.snapshot.tradeCapacity.used, isUnlocked ? 1 : 0, `${fTag} step=${step}: tradeCapacity.used matches model`);
    }
    for (const [key, count] of Object.entries(stats)) {
      assert.ok(count >= 1, `${fTag}: action ${key} executed (${count})`);
    }
  }
});
