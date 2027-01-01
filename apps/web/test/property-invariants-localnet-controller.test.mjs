import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { canonicalEnvelopeBytes } from '../../../packages/schemas/index.ts';
import { EncryptedBackupService } from '../../../packages/storage/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { LocalnetController } from '../src/localnet/controller.ts';
import { LocalnetFailure } from '../src/localnet/validation.ts';
import { world, negotiate, until, PASS, RESTORED_PASS } from './support/localnet-resumption-fixture.mjs';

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

function assertSnapshotInvariants(snap, tag) {
  assert.equal(snap.version, 1, `${tag}: snapshot version=1`);
  assert.equal('backupVerification' in snap, false, `${tag}: snapshot never embeds backupVerification`);
  if (snap.phase === 'locked') {
    assert.equal(snap.profileId, null, `${tag}: locked profileId=null`);
    assert.equal(snap.publicKey, null, `${tag}: locked publicKey=null`);
    assert.equal(snap.wallet, null, `${tag}: locked wallet=null`);
    assert.equal(snap.review, null, `${tag}: locked review=null`);
    assert.deepEqual(snap.ads, [], `${tag}: locked strips ads`);
    assert.deepEqual(snap.sessions, [], `${tag}: locked strips sessions`);
    assert.deepEqual(snap.trades, [], `${tag}: locked strips trades`);
  } else {
    assert.ok(typeof snap.profileId === 'string' && /^[0-9a-f]{32}$/.test(snap.profileId), `${tag}: open profileId format`);
    assert.ok(typeof snap.publicKey === 'string' && /^[0-9a-f]{64}$/.test(snap.publicKey), `${tag}: open publicKey format`);
  }
}

test('PBT: LocalnetController constructor guards, locked command gating, backup.exportLocked races, observer isolation, BUSY cancel, and post-dispose LOCKED', async t => {
  const SEED = 0x98010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-ctor-locked`;
  const w = await world(t);
  const { seller } = w;

  // 1. Constructor refuses non-zero ReleaseEnabled, non-31337 chainIdentity, and non-single deployment
  for (const [label, cfg] of [
    ['ReleaseEnabled=1', { ...w.config, ReleaseEnabled: 1 }],
    ['ReleaseEnabled=-1', { ...w.config, ReleaseEnabled: -1 }],
    ['ReleaseEnabled=NaN', { ...w.config, ReleaseEnabled: Number.NaN }],
    ['chain-1', { ...w.config, network: { ...w.config.network, chainIdentity: '1' } }],
    ['zero-deployments', { ...w.config, network: { ...w.config.network, deployments: [] } }],
    ['two-deployments', { ...w.config, network: { ...w.config.network, deployments: [...w.config.network.deployments, ...w.config.network.deployments] } }],
  ]) {
    assert.throws(
      () => new LocalnetController(cfg, seller.external),
      err => err instanceof LocalnetFailure && err.code === 'LOCALNET_CONFIG_INVALID',
      `${tag}: ctor refuses ${label}`,
    );
  }

  // 2. backup.exportLocked refused while unlocked; when locked returns exact committed ciphertext with zero wallet/relay activity
  const profileId = seller.snapshot.profileId;
  const expectedExport = (await seller.command({ type: 'backup.export' })).backupBytes;
  const unlockedLockedExport = await seller.command({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true }, false);
  assert.equal(unlockedLockedExport.code, 'UNAUTHORIZED', `${tag}: backup.exportLocked refused while unlocked`);

  await seller.command({ type: 'profile.lock' });
  assert.equal(seller.snapshot.phase, 'locked', `${tag}: profile locked`);
  assertSnapshotInvariants(seller.snapshot, `${tag}:locked`);

  for (const cmd of [
    { type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' },
    { type: 'ad.take', adKey: `${randHex(rng, 64)}:p2p-offramp:v1:${randHex(rng, 64)}` },
    { type: 'wallet.connect' },
    { type: 'refresh' },
    { type: 'backup.export' },
    { type: 'chat.send', tradeId: randHex(rng, 64), text: 'hi' },
    { type: 'payment.check', tradeId: randHex(rng, 64) },
    { type: 'trade.resume', tradeId: randHex(rng, 64) },
    { type: 'receipt.check', tradeId: randHex(rng, 64), hash: `0x${randHex(rng, 64)}` },
  ]) {
    const res = await seller.controller.dispatch(cmd);
    assert.equal(res.ok, false, `${tag}: locked refuses ${cmd.type}`);
    assert.equal(res.code, 'LOCKED', `${tag}: locked ${cmd.type} -> LOCKED`);
    assertSnapshotInvariants(res.snapshot, `${tag}:locked-${cmd.type}`);
  }

  const callsBefore = seller.external.calls.length;
  const relayBefore = w.hub.events.length;
  assert.equal(
    (await seller.controller.dispatch({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: false })).code,
    'INVALID_INPUT',
    `${tag}: uncheckedAcknowledged=false -> INVALID_INPUT`,
  );
  assert.equal(
    (await seller.controller.dispatch({ type: 'backup.exportLocked', profileId: randHex(rng, 32), uncheckedAcknowledged: true })).code,
    'UNAUTHORIZED',
    `${tag}: unknown profile exportLocked -> UNAUTHORIZED`,
  );
  const lockedExp = await seller.command({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
  assert.equal(lockedExp.backupAuthentication, 'not-checked', `${tag}: exportLocked authentication=not-checked`);
  assert.deepEqual(lockedExp.backupBytes, expectedExport, `${tag}: exportLocked returns exact committed ciphertext`);
  assert.equal(seller.external.calls.length, callsBefore, `${tag}: exportLocked makes zero wallet calls`);
  assert.equal(w.hub.events.length, relayBefore, `${tag}: exportLocked emits zero relay events`);

  // 3. backup.exportLocked races interrupted by profile.lock & dispose() at store-get and post-export
  for (const interrupt of ['lock', 'dispose']) {
    for (const stage of ['store-get', 'post-export']) {
      const raceCtrl = new LocalnetController(w.config, seller.external, {
        store: seller.store,
        now: () => w.chain.now * 1000,
        connectRelay: w.hub.connect,
      });
      try {
        assert.equal((await raceCtrl.dispatch({ type: 'status' })).ok, true, `${tag} ${stage}: status discovers profile`);
        const enteredGate = Promise.withResolvers();
        const releaseGate = Promise.withResolvers();
        const origGet = seller.store.get.bind(seller.store);
        const origExport = EncryptedBackupService.prototype.exportWithStatus;
        let held = true;
        if (stage === 'store-get') {
          seller.store.get = async id => {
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
        const pendingExp = raceCtrl.dispatch({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
        pendingExp.catch(() => {});
        try {
          await enteredGate.promise;
          if (interrupt === 'lock') {
            assert.equal((await raceCtrl.dispatch({ type: 'profile.lock' })).ok, true, `${tag} ${stage}: profile.lock bypasses busy`);
          } else {
            raceCtrl.dispose();
          }
        } finally {
          seller.store.get = origGet;
          EncryptedBackupService.prototype.exportWithStatus = origExport;
          releaseGate.resolve();
        }
        const raceRes = await pendingExp;
        assert.equal(raceRes.ok, false, `${tag} ${stage}: exportLocked interrupted by ${interrupt} fails closed`);
        assert.equal(
          raceRes.code,
          stage === 'store-get' && interrupt === 'lock' ? 'CANCELLED' : 'LOCKED',
          `${tag} ${stage}: exportLocked interrupted by ${interrupt} exact code`,
        );
        assert.equal(raceRes.backupBytes, undefined, `${tag} ${stage}: interrupted exportLocked returns no bytes`);
      } finally {
        raceCtrl.dispose();
      }
    }
  }

  // 4. Throwing onSnapshot observer is isolated and post-dispose commands return LOCKED (zeroing backup.verify bytes)
  let observerCalls = 0;
  const noisy = new LocalnetController(w.config, seller.external, {
    store: seller.store,
    now: () => w.chain.now * 1000,
    connectRelay: w.hub.connect,
    onSnapshot: () => {
      observerCalls++;
      throw new Error('display-observer-boom');
    },
  });
  try {
    assert.equal((await noisy.dispatch({ type: 'status' })).ok, true, `${tag}: throwing onSnapshot does not fail status`);
    assert.ok(observerCalls >= 1, `${tag}: throwing onSnapshot invoked and isolated`);
  } finally {
    noisy.dispose();
  }
  assert.equal((await noisy.dispatch({ type: 'status' })).code, 'LOCKED', `${tag}: post-dispose status -> LOCKED`);
  assert.equal((await noisy.dispatch({ type: 'profile.lock' })).code, 'LOCKED', `${tag}: post-dispose profile.lock -> LOCKED`);
  const postDisposeBytes = new Uint8Array([1, 2, 3, 4]);
  assert.equal(
    (await noisy.dispatch({ type: 'backup.verify', profileId, bytes: postDisposeBytes, passphrase: PASS })).code,
    'LOCKED',
    `${tag}: post-dispose backup.verify -> LOCKED`,
  );
  assert.equal(postDisposeBytes.every(b => b === 0), true, `${tag}: post-dispose backup.verify zeroes caller bytes`);
});

test('PBT: LocalnetController ad withdraw/expiry AD_UNAVAILABLE veto, UNSAFE_PAYMENT_TEXT, REVIEW_PENDING, and session.cancel endId guards', async t => {
  const SEED = 0x98020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-ads-sessions`;
  const w = await world(t);
  const { seller, buyer } = w;

  // 1. Ad publish & explicit withdraw (with withdrawEventId) propagation; non-own withdraw -> UNAUTHORIZED
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees published ad');
  const firstAd = seller.snapshot.ads[0];
  assert.ok(firstAd.own && typeof firstAd.withdrawEventId === 'string', `${tag}: seller ad has own=true & withdrawEventId`);
  assert.equal(buyer.snapshot.ads[0].own, false, `${tag}: buyer sees own=false`);
  assert.equal(buyer.snapshot.ads[0].withdrawEventId, null, `${tag}: buyer sees withdrawEventId=null`);
  const buyerWithdrawRes = await buyer.command({ type: 'ad.withdraw', adKey: firstAd.key, eventId: firstAd.withdrawEventId }, false);
  assert.equal(buyerWithdrawRes.code, 'UNAUTHORIZED', `${tag}: non-owner ad.withdraw -> UNAUTHORIZED`);

  await seller.command({ type: 'ad.withdraw', adKey: firstAd.key, eventId: firstAd.withdrawEventId });
  await until(() => buyer.snapshot.ads.length === 0, 'buyer sees ad withdrawn');

  // 2. session.cancel on taken session (endId guards, seller cannot reject -> UNAUTHORIZED, valid cancel succeeds)
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '3000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees second ad');
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1, 'seller sees taken session');
  const takenSessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId: takenSessionId });
  const endId = seller.snapshot.sessions.find(s => s.id === takenSessionId).endId;
  assert.ok(typeof endId === 'string' && /^[0-9a-f]{32}$/.test(endId), `${tag}: selected taken session exposes endId`);

  // Wrong endId -> SESSION_CHANGED; seller session.reject -> UNAUTHORIZED
  assert.equal(
    (await seller.command({ type: 'session.cancel', sessionId: takenSessionId, endId: randHex(rng, 32), tradeId: null }, false)).code,
    'SESSION_CHANGED',
    `${tag}: wrong endId session.cancel -> SESSION_CHANGED`,
  );
  assert.equal(
    (await seller.command({ type: 'session.reject', sessionId: takenSessionId, endId, tradeId: randHex(rng, 64) }, false)).code,
    'SESSION_CHANGED',
    `${tag}: mismatched tradeId session.reject -> SESSION_CHANGED`,
  );
  await seller.command({ type: 'session.cancel', sessionId: takenSessionId, endId, tradeId: null });
  const secondAd = seller.snapshot.ads[0];
  await seller.command({ type: 'ad.withdraw', adKey: secondAd.key, eventId: secondAd.withdrawEventId });
  await until(() => buyer.snapshot.ads.length === 0, 'second ad withdrawn');

  // 3. Offer review: UNSAFE_PAYMENT_TEXT guard, REVIEW_PENDING blocking ad.withdraw & session.cancel, manualRisk UNAUTHORIZED guards, and AD_UNAVAILABLE on expired ad!
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '4000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees ad for offer veto');
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.some(s => s.state === 'taken'), 'seller sees new taken session');
  const vetoSession = seller.snapshot.sessions.find(s => s.state === 'taken');
  await seller.command({ type: 'session.select', sessionId: vetoSession.id });

  // Bidi control char in paymentInstructions -> UNSAFE_PAYMENT_TEXT
  const unsafeRes = await seller.command({
    type: 'review.prepare',
    action: 'offer',
    sessionId: vetoSession.id,
    fiatMinorUnits: '4000',
    fiatScale: 2,
    paymentInstructions: 'Bank ref \u202e evil',
  }, false);
  assert.equal(unsafeRes.code, 'UNSAFE_PAYMENT_TEXT', `${tag}: bidi override in paymentInstructions -> UNSAFE_PAYMENT_TEXT`);

  // Advance chain clock to 10s before ad expiry (ad expires at +3600s) so review stays fresh (30s) while ad expires at +11s!
  w.chain.now += 3590;
  await seller.command({
    type: 'review.prepare',
    action: 'offer',
    sessionId: vetoSession.id,
    fiatMinorUnits: '4000',
    fiatScale: 2,
    paymentInstructions: 'Synthetic veto bank transfer 9802',
  });
  const vetoReview = seller.snapshot.review;
  assert.ok(vetoReview && vetoReview.action === 'offer' && vetoReview.manualRisk, `${tag}: offer review prepared with manualRisk`);

  // Active review blocks ad.withdraw & session.cancel with REVIEW_PENDING!
  const vetoAd = seller.snapshot.ads[0];
  assert.equal(
    (await seller.command({ type: 'ad.withdraw', adKey: vetoAd.key, eventId: vetoAd.withdrawEventId }, false)).code,
    'REVIEW_PENDING',
    `${tag}: active review blocks ad.withdraw -> REVIEW_PENDING`,
  );
  const vetoEndId = seller.snapshot.sessions.find(s => s.id === vetoSession.id).endId;
  assert.equal(
    (await seller.command({ type: 'session.cancel', sessionId: vetoSession.id, endId: vetoEndId, tradeId: null }, false)).code,
    'REVIEW_PENDING',
    `${tag}: active review blocks session.cancel -> REVIEW_PENDING`,
  );

  // Missing manualRisk, wrong reviewId, mismatched termsHash, wrong role
  assert.equal(
    (await seller.command({ type: 'review.confirm', reviewId: vetoReview.id }, false)).code,
    'UNAUTHORIZED',
    `${tag}: offer confirm without manualRisk -> UNAUTHORIZED`,
  );
  assert.equal(
    (await seller.controller.dispatch({ ...confirmManualRisk(vetoReview, 'seller'), reviewId: randHex(rng, 32) })).code,
    'REVIEW_EXPIRED',
    `${tag}: wrong reviewId -> REVIEW_EXPIRED`,
  );
  assert.equal(
    (await seller.command({
      type: 'review.confirm',
      reviewId: vetoReview.id,
      manualRisk: {
        termsHash: randHex(rng, 64),
        role: 'seller',
        disclosureVersion: 'manual-v1',
        sellerWithholdingAcknowledged: true,
        railReversibilityAcknowledged: true,
        deadlineRiskAcknowledged: true,
      },
    }, false)).code,
    'UNAUTHORIZED',
    `${tag}: mismatched manualRisk termsHash -> UNAUTHORIZED`,
  );
  assert.equal(
    (await seller.command({
      type: 'review.confirm',
      reviewId: vetoReview.id,
      manualRisk: {
        termsHash: vetoReview.manualRisk.termsHash,
        role: 'buyer',
        disclosureVersion: 'manual-v1',
        sellerWithholdingAcknowledged: true,
        railReversibilityAcknowledged: true,
        deadlineRiskAcknowledged: true,
      },
    }, false)).code,
    'UNAUTHORIZED',
    `${tag}: wrong manualRisk role -> UNAUTHORIZED`,
  );

  // Advance +11s: ad is now expired (> 3600s) while review is still fresh (11s < 30s) -> AD_UNAVAILABLE!
  w.chain.now += 11;
  const adUnavailable = await seller.command(confirmManualRisk(vetoReview, 'seller'), false);
  assert.equal(adUnavailable.code, 'AD_UNAVAILABLE', `${tag}: expired listing vetoes offer confirm -> AD_UNAVAILABLE`);
  assert.equal(seller.snapshot.review, null, `${tag}: one-shot review consumed on AD_UNAVAILABLE`);
});

test('PBT: LocalnetController negotiation, buyer session.reject, fund/release/approve/payment/receipt gates, BUSY review.prepare abort, and encrypted NIP-17 chat', async t => {
  const SEED = 0x98020002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-trade-chat`;
  const w = await world(t);
  const { seller, buyer } = w;

  // 1. Offer -> buyer session.reject marks trade acceptance='withdrawn' on both sides
  const wReject = await world(t);
  const rejectTradeId = await negotiate(wReject, {
    complete: false,
    offer: { fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic reject offer 9802' },
  });
  const rejectSessionId = wReject.buyer.snapshot.trades.find(tr => tr.id === rejectTradeId).sessionId;
  await wReject.buyer.command({ type: 'session.select', sessionId: rejectSessionId });
  const buyerEndId = wReject.buyer.snapshot.sessions.find(s => s.id === rejectSessionId).endId;
  assert.ok(typeof buyerEndId === 'string', `${tag}: buyer offered session exposes endId`);
  await wReject.buyer.command({ type: 'session.reject', sessionId: rejectSessionId, endId: buyerEndId, tradeId: rejectTradeId });
  assert.equal(wReject.buyer.snapshot.trades.find(tr => tr.id === rejectTradeId).peerAcceptance, 'withdrawn', `${tag}: buyer trade marked withdrawn`);
  await until(() => wReject.seller.snapshot.trades.find(tr => tr.id === rejectTradeId)?.peerAcceptance === 'withdrawn', 'seller sees withdrawn');

  // 2. Complete clean negotiation -> both-verified -> verify review.prepare role/asset/fiat/redundant-manualRisk/payment/receipt gates
  const tradeId = await negotiate(w, {
    complete: true,
    offer: { fiatMinorUnits: '5000', fiatScale: 2, paymentInstructions: 'Synthetic bank transfer ref 9802' },
  });
  const sellerTrade = () => seller.snapshot.trades.find(tr => tr.id === tradeId);
  const buyerTrade = () => buyer.snapshot.trades.find(tr => tr.id === tradeId);
  assert.equal(sellerTrade().peerAcceptance, 'both-verified', `${tag}: seller both-verified`);
  assert.equal(buyerTrade().peerAcceptance, 'both-verified', `${tag}: buyer both-verified`);
  assert.equal(sellerTrade().manualRiskAcknowledged, true, `${tag}: seller manualRisk persisted`);
  assert.equal(sellerTrade().canFund, true, `${tag}: seller canFund=true`);

  // Buyer cannot prepare fund; seller cannot prepare approve on native asset; seller release requires fiatReceiptConfirmed=true
  assert.equal((await buyer.command({ type: 'review.prepare', action: 'fund', tradeId }, false)).code, 'UNAUTHORIZED', `${tag}: buyer fund -> UNAUTHORIZED`);
  assert.equal((await seller.command({ type: 'review.prepare', action: 'approve', tradeId }, false)).code, 'UNSUPPORTED_ASSET', `${tag}: native approve -> UNSUPPORTED_ASSET`);
  assert.equal(
    (await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: false }, false)).code,
    'FIAT_RECEIPT_CONFIRMATION_REQUIRED',
    `${tag}: release without fiatReceiptConfirmed -> FIAT_RECEIPT_CONFIRMATION_REQUIRED`,
  );
  // payment.check refused for seller & for buyer while escrow absent; receipt.check refused while escrow absent
  assert.equal((await seller.command({ type: 'payment.check', tradeId }, false)).code, 'UNAUTHORIZED', `${tag}: seller payment.check -> UNAUTHORIZED`);
  assert.equal((await buyer.command({ type: 'payment.check', tradeId }, false)).code, 'UNAUTHORIZED', `${tag}: absent escrow buyer payment.check -> UNAUTHORIZED`);
  assert.equal(
    (await seller.command({ type: 'receipt.check', tradeId, hash: `0x${randHex(rng, 64)}` }, false)).code,
    'INVALID_INPUT',
    `${tag}: absent escrow receipt.check -> INVALID_INPUT`,
  );
  // trade.resume refused on non-restored trade
  assert.equal((await seller.command({ type: 'trade.resume', tradeId }, false)).code, 'RESUMPTION_UNAVAILABLE', `${tag}: non-restored trade.resume -> RESUMPTION_UNAVAILABLE`);

  // Redundant manualRisk on already-consented fund review -> INVALID_INPUT; wall-clock 30s review expiry -> REVIEW_EXPIRED
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId });
  const fundReview = seller.snapshot.review;
  assert.ok(fundReview && fundReview.action === 'fund' && fundReview.manualRisk === null, `${tag}: consented fund review has manualRisk=null`);
  const redundantRisk = await seller.command({
    type: 'review.confirm',
    reviewId: fundReview.id,
    manualRisk: {
      termsHash: tradeId,
      role: 'seller',
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    },
  }, false);
  assert.equal(redundantRisk.code, 'INVALID_INPUT', `${tag}: redundant manualRisk on consented fund review -> INVALID_INPUT`);
  // Review still live after INVALID_INPUT pre-check -> advance wall clock 30s -> dispatch directly to test controller's own REVIEW_EXPIRED guard!
  w.chain.now += 30;
  const wallExpired = await seller.controller.dispatch({ type: 'review.confirm', reviewId: fundReview.id });
  assert.equal(wallExpired.code, 'REVIEW_EXPIRED', `${tag}: 30s wall-clock expired fund review -> REVIEW_EXPIRED`);
  assert.equal(w.chain.counts.sends, 0, `${tag}: expired fund review triggers 0 sends`);
  await seller.command({ type: 'review.cancel' });

  // 3. BUSY serialization & review.cancel aborting in-flight review.prepare!
  const prepEntered = Promise.withResolvers();
  const prepRelease = Promise.withResolvers();
  let holdEst = true;
  w.chain.hold = async req => {
    if (holdEst && req.method === 'eth_estimateGas') {
      holdEst = false;
      prepEntered.resolve();
      await prepRelease.promise;
    }
  };
  const pendingPrep = seller.controller.dispatch({ type: 'review.prepare', action: 'fund', tradeId });
  pendingPrep.catch(() => {});
  try {
    await prepEntered.promise;
    assert.equal(seller.snapshot.phase, 'working', `${tag}: phase=working during held review.prepare`);
    assert.equal((await seller.controller.dispatch({ type: 'refresh' })).code, 'BUSY', `${tag}: concurrent refresh -> BUSY`);
    const busyVerifyBytes = new Uint8Array([9, 8, 7]);
    assert.equal(
      (await seller.controller.dispatch({ type: 'backup.verify', profileId: seller.snapshot.profileId, bytes: busyVerifyBytes, passphrase: PASS })).code,
      'BUSY',
      `${tag}: concurrent backup.verify -> BUSY`,
    );
    assert.equal(busyVerifyBytes.every(b => b === 0), true, `${tag}: BUSY backup.verify zeroes caller bytes`);
    // review.cancel while #preparing aborts in-flight prepare cleanly!
    const cancelRes = await seller.controller.dispatch({ type: 'review.cancel' });
    assert.equal(cancelRes.ok, true, `${tag}: review.cancel aborts held review.prepare`);
  } finally {
    w.chain.hold = null;
    prepRelease.resolve();
  }
  const prepRes = await pendingPrep;
  assert.equal(prepRes.ok, false, `${tag}: cancelled review.prepare fails closed`);
  assert.equal(prepRes.code, 'CANCELLED', `${tag}: cancelled review.prepare -> CANCELLED`);
  assert.equal(seller.snapshot.review, null, `${tag}: cancelled review.prepare leaves review=null`);

  // 4. Encrypted NIP-17 trade chat round-trip + relay ciphertext invariant + unknown trade refusal
  const sellerMsg = `hello-buyer-${randHex(rng, 12)}`;
  const buyerMsg = `hello-seller-${randHex(rng, 12)}`;
  await seller.command({ type: 'chat.send', tradeId, text: sellerMsg });
  await until(() => buyerTrade().chat?.some(m => m.text === sellerMsg), 'buyer receives seller chat');
  await buyer.command({ type: 'chat.send', tradeId, text: buyerMsg });
  await until(() => sellerTrade().chat?.some(m => m.text === buyerMsg), 'seller receives buyer chat');

  const relayDump = JSON.stringify(w.hub.events);
  assert.equal(relayDump.includes(sellerMsg), false, `${tag}: seller chat encrypted on relay`);
  assert.equal(relayDump.includes(buyerMsg), false, `${tag}: buyer chat encrypted on relay`);
  assert.equal(relayDump.includes('Synthetic bank transfer ref 9802'), false, `${tag}: payment instructions encrypted on relay`);

  const badChat = await seller.command({ type: 'chat.send', tradeId: randHex(rng, 64), text: 'nope' }, false);
  assert.equal(badChat.code, 'TRADE_NOT_FOUND', `${tag}: unknown trade chat -> TRADE_NOT_FOUND`);
});

test('PBT: LocalnetController backup verify/restore zeroing, independent envelope oracle, mid-verify CONFLICT vs BACKUP_MISMATCH, and restored trade.resume gate', async t => {
  const SEED = 0x98030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-backup-resume`;
  const w = await world(t);
  const { seller, buyer } = w;

  const profileId = seller.snapshot.profileId;
  const staleExport = (await seller.command({ type: 'backup.export' })).backupBytes;

  const tradeId = await negotiate(w, { complete: true });
  const exported = (await seller.command({ type: 'backup.export' })).backupBytes;
  const committedRow = structuredClone(seller.store.rows.get(profileId));
  const parsedExport = JSON.parse(new TextDecoder().decode(exported));
  assert.deepEqual(parsedExport.envelope, committedRow, `${tag}: backup.export embeds exact committed vault row`);
  const expectedBackupSha = createHash('sha256').update(exported).digest('hex');
  const expectedEnvelopeSha = createHash('sha256').update(canonicalEnvelopeBytes(committedRow)).digest('hex');
  const expectedRevision = committedRow.revision;

  // 1. backup.verify exact receipt against independent canonicalEnvelopeBytes oracle + caller-buffer zeroing
  const validBuf = new Uint8Array(exported);
  await until(() => seller.snapshot.phase !== 'working', 'seller ready before valid backup.verify');
  const verified = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: validBuf, passphrase: PASS });
  assert.equal(verified.ok, true, `${tag}: valid backup.verify succeeds`);
  assert.equal(validBuf.every(b => b === 0), true, `${tag}: valid backup.verify zeroes caller buffer`);
  assert.deepEqual(verified.backupVerification, {
    profileId,
    revision: expectedRevision,
    scope: 'complete-profile-v1',
    envelopeSha256: expectedEnvelopeSha,
    backupSha256: expectedBackupSha,
  }, `${tag}: exact backupVerification receipt matches independent canonicalEnvelopeBytes SHA-256`);

  const shared = new Uint8Array(new SharedArrayBuffer(4)).fill(0x77);
  const sharedRes = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: shared, passphrase: PASS });
  assert.equal(sharedRes.code, 'INVALID_INPUT', `${tag}: SharedArrayBuffer rejected`);
  assert.equal(shared.every(b => b === 0x77), true, `${tag}: SharedArrayBuffer bytes untouched`);
  assert.equal('backupVerification' in sharedRes, false, `${tag}: SharedArrayBuffer omits backupVerification`);

  for (const [label, cmd, expectedCode] of [
    ['wrong-profile', { type: 'backup.verify', profileId: randHex(rng, 32), bytes: new Uint8Array(exported), passphrase: PASS }, 'UNAUTHORIZED'],
    ['wrong-pass', { type: 'backup.verify', profileId, bytes: new Uint8Array(exported), passphrase: RESTORED_PASS }, 'AUTHENTICATION_FAILED'],
    ['corrupt', { type: 'backup.verify', profileId, bytes: new Uint8Array([1, 2, 3]), passphrase: PASS }, 'INVALID_INPUT'],
  ]) {
    const res = await seller.controller.dispatch(cmd);
    assert.equal(res.code, expectedCode, `${tag}: ${label} -> ${expectedCode}`);
    assert.equal(cmd.bytes.every(b => b === 0), true, `${tag}: ${label} zeroes caller buffer`);
    assert.equal(res.snapshot.error, null, `${tag}: ${label} does not poison snapshot.error`);
    assert.equal('backupVerification' in res, false, `${tag}: ${label} omits backupVerification`);
  }

  // Stale backup on unchanged backing row -> BACKUP_MISMATCH (keeps session open & snapshot.error === null!)
  const staleBuf = new Uint8Array(staleExport);
  const mismatchRes = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: staleBuf, passphrase: PASS });
  assert.equal(mismatchRes.code, 'BACKUP_MISMATCH', `${tag}: stale backup -> BACKUP_MISMATCH`);
  assert.equal(staleBuf.every(b => b === 0), true, `${tag}: BACKUP_MISMATCH zeroes caller buffer`);
  assert.equal(mismatchRes.snapshot.phase, 'ready', `${tag}: BACKUP_MISMATCH keeps session open`);
  assert.equal(mismatchRes.snapshot.error, null, `${tag}: BACKUP_MISMATCH does not poison snapshot.error`);
  assert.equal('backupVerification' in mismatchRes, false, `${tag}: BACKUP_MISMATCH omits backupVerification`);

  // Mid-verify backing-row bump (AFTER controller.ts:373 initial assertFresh, INSIDE #verifyBackup!) -> CONFLICT, drops session, snapshot.error === 'CONFLICT'!
  for (const [label, candidateBytes] of [
    ['stale-file-mid-verify-bump', staleExport],
    ['current-file-mid-verify-bump', exported],
  ]) {
    const savedRow = structuredClone(seller.store.rows.get(profileId));
    const origGet = seller.store.get.bind(seller.store);
    let getCount = 0;
    seller.store.get = async id => {
      getCount++;
      if (getCount === 2 && id === profileId) {
        seller.store.rows.get(profileId).revision += 1;
      }
      return origGet(id);
    };
    const conflictBuf = new Uint8Array(candidateBytes);
    try {
      const conflictRes = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: conflictBuf, passphrase: PASS });
      assert.ok(getCount >= 2, `${tag}: ${label} entered #verifyBackup (getCount=${getCount})`);
      assert.equal(conflictRes.code, 'CONFLICT', `${tag}: ${label} -> CONFLICT`);
      assert.equal(conflictBuf.every(b => b === 0), true, `${tag}: ${label} zeroes caller buffer`);
      assert.equal(conflictRes.snapshot.phase, 'locked', `${tag}: ${label} drops session`);
      assert.equal(conflictRes.snapshot.profileId, null, `${tag}: ${label} clears profileId`);
      assert.equal(conflictRes.snapshot.error, 'CONFLICT', `${tag}: ${label} sets snapshot.error='CONFLICT' on dropped session`);
      assert.equal('backupVerification' in conflictRes, false, `${tag}: ${label} omits backupVerification`);
    } finally {
      seller.store.get = origGet;
      seller.store.rows.set(profileId, savedRow);
    }
    await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
    await seller.command({ type: 'wallet.connect' });
  }

  // Active review blocks backup.verify with REVIEW_PENDING; accountsChanged clears active review & wallet synchronously
  await seller.command({ type: 'trade.resume', tradeId });
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId });
  assert.ok(seller.snapshot.review, `${tag}: seller review active`);
  const pendingBuf = new Uint8Array(exported);
  const revPending = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: pendingBuf, passphrase: PASS });
  assert.equal(revPending.code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
  assert.equal(pendingBuf.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes caller buffer`);
  assert.equal('backupVerification' in revPending, false, `${tag}: REVIEW_PENDING omits backupVerification`);

  seller.external.emit('accountsChanged', ['0x9999999999999999999999999999999999999999']);
  assert.equal(seller.snapshot.review, null, `${tag}: accountsChanged clears active review`);
  assert.equal(seller.snapshot.wallet, null, `${tag}: accountsChanged clears wallet`);

  // 2. backup.restore defensively copies bytes, blocks fund with PEER_REACCEPTANCE_REQUIRED until explicit trade.resume!
  const restoreBytes = new Uint8Array(exported);
  const restored = await seller.command({
    type: 'backup.restore',
    bytes: restoreBytes,
    sourcePassphrase: PASS,
    destinationPassphrase: RESTORED_PASS,
  });
  assert.deepEqual(restoreBytes, exported, `${tag}: backup.restore leaves caller buffer intact`);
  assert.ok(restored.restoredProfileId && restored.restoredProfileId !== profileId, `${tag}: restore yields distinct profileId`);
  assert.equal(restored.snapshot.trades[0].restored, true, `${tag}: restored trade marked restored=true`);
  assert.equal(restored.snapshot.trades[0].resumption, 'required', `${tag}: restored trade requires resumption`);
  assert.equal(restored.snapshot.trades[0].peerAcceptance, 'recheck-required', `${tag}: restored trade requires acceptance recheck`);
  assert.equal(restored.snapshot.trades[0].canFund, false, `${tag}: restored trade blocks canFund before resume`);

  // trade.resume without wallet -> UNAUTHORIZED; connect wallet -> review.prepare(fund) before resume -> PEER_REACCEPTANCE_REQUIRED!
  assert.equal((await seller.command({ type: 'trade.resume', tradeId }, false)).code, 'UNAUTHORIZED', `${tag}: trade.resume without wallet -> UNAUTHORIZED`);
  await seller.command({ type: 'wallet.connect' });
  assert.equal(
    (await seller.command({ type: 'review.prepare', action: 'fund', tradeId }, false)).code,
    'PEER_REACCEPTANCE_REQUIRED',
    `${tag}: fund before trade.resume -> PEER_REACCEPTANCE_REQUIRED`,
  );
  await seller.command({ type: 'trade.resume', tradeId });
  assert.equal(seller.snapshot.trades[0].resumption, 'ready', `${tag}: trade.resume transitions resumption=ready`);
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'both-verified', `${tag}: trade.resume restores both-verified`);
  assert.equal(seller.snapshot.trades[0].canFund, true, `${tag}: trade.resume unlocks canFund=true`);
  assert.ok(buyer.snapshot.trades.length === 1, `${tag}: buyer retains counterparty trade`);
});

test('PBT: LocalnetController chainFresh 60s cutoff, monotonic-only review expiry, and monotonic idle/refresh clocks', async t => {
  const SEED = 0x98030002;
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-clocks`;
  const w = await world(t);
  const { seller } = w;
  const profileId = seller.snapshot.profileId;
  const tradeId = await negotiate(w, { complete: true });

  // 1. Exact 60_000ms chainFresh cutoff & wall-clock rollback
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: immediately after refresh chainFresh=true`);
  w.chain.now += 59;
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: at +59s chainFresh=true`);
  w.chain.now += 1;
  assert.equal(seller.snapshot.trades[0].chainFresh, false, `${tag}: at exact +60s chainFresh=false`);
  assert.equal(seller.snapshot.trades[0].canFund, false, `${tag}: stale chainFresh blocks canFund`);
  w.chain.now -= 60;
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: refresh restores chainFresh=true`);
  w.chain.now -= 1;
  assert.equal(seller.snapshot.trades[0].chainFresh, false, `${tag}: wall-clock rollback sets chainFresh=false`);
  w.chain.now += 1;

  // 2. Monotonic-only 30_000ms review expiry (advancing mono += 30_000 while rolling wall clock backward!)
  let reviewMono = 50_000;
  let reviewWall = w.chain.now * 1000;
  const monoCtrl = new LocalnetController(w.config, seller.external, {
    store: seller.store,
    now: () => reviewWall,
    monotonicNow: () => reviewMono,
    connectRelay: w.hub.connect,
  });
  try {
    assert.equal((await monoCtrl.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS })).ok, true, `${tag}: monoCtrl unlock ok`);
    await until(() => monoCtrl.snapshot().phase !== 'working', 'monoCtrl idle after unlock');
    const conn = await monoCtrl.dispatch({ type: 'wallet.connect' });
    assert.equal(conn.ok, true, `${tag}: monoCtrl connect ok (${conn.code})`);
    await until(() => monoCtrl.snapshot().phase !== 'working', 'monoCtrl idle after connect');
    const resm = await monoCtrl.dispatch({ type: 'trade.resume', tradeId });
    assert.equal(resm.ok, true, `${tag}: monoCtrl resume ok (${resm.code})`);
    await until(() => monoCtrl.snapshot().phase !== 'working', 'monoCtrl idle after resume');
    const prep = await monoCtrl.dispatch({ type: 'review.prepare', action: 'fund', tradeId });
    assert.equal(prep.ok, true, `${tag}: monoCtrl fund prepare ok (${prep.code})`);
    reviewWall -= 10_000; // wall clock rolls backward; ONLY monotonic expiry can trigger!
    reviewMono += 30_000;
    const monoExp = await monoCtrl.dispatch({ type: 'review.confirm', reviewId: prep.snapshot.review.id });
    assert.equal(monoExp.code, 'REVIEW_EXPIRED', `${tag}: monotonic-only 30000ms review -> REVIEW_EXPIRED`);
    assert.equal(w.chain.counts.sends, 0, `${tag}: monotonic-expired confirm sends 0 txs`);
  } finally {
    monoCtrl.dispose();
  }

  // 3. Monotonic idle clock invariants: refresh does NOT extend idle deadline; backup.export DOES; rollback & NaN lock synchronously
  for (const mode of ['refresh-no-extend', 'export-extends', 'clock-rollback', 'clock-nan']) {
    let mono = 20_000;
    const ctrl = new LocalnetController(w.config, seller.external, {
      store: seller.store,
      now: () => w.chain.now * 1000,
      monotonicNow: () => mono,
      connectRelay: w.hub.connect,
    });
    try {
      const unlocked = await ctrl.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS });
      assert.equal(unlocked.ok, true, `${tag}: ${mode} unlock ok`);
      await until(() => ctrl.snapshot().phase !== 'working', `${mode} idle after unlock`);
      assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: ${mode} ready`);
      if (mode === 'refresh-no-extend') {
        mono += 299_000;
        const refreshed = await ctrl.dispatch({ type: 'refresh' });
        assert.equal(refreshed.ok, true, `${tag}: refresh at 299_000ms ok`);
        assert.equal(ctrl.snapshot().phase, 'ready', `${tag}: refresh at 299_000ms still ready`);
        mono += 1_000;
      } else if (mode === 'export-extends') {
        mono += 299_000;
        const exp = await ctrl.dispatch({ type: 'backup.export' });
        assert.equal(exp.ok, true, `${tag}: backup.export at 299_000ms ok`);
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
      assert.equal((await ctrl.dispatch({ type: 'backup.export' })).code, 'LOCKED', `${tag}: ${mode} subsequent export -> LOCKED`);
    } finally {
      ctrl.dispose();
    }
  }
});

test('PBT: LocalnetController expanded seeded multi-step command state-machine fuzzer', async t => {
  const w = await world(t);
  const { seller } = w;
  const profileId = seller.snapshot.profileId;
  let lastBackup = {
    bytes: (await seller.command({ type: 'backup.export' })).backupBytes,
    revision: seller.store.rows.get(profileId).revision,
  };

  for (const fuzzSeed of [0x98040001, 0x98040002]) {
    const rng = mulberry32(fuzzSeed);
    const fTag = `seed=0x${fuzzSeed.toString(16)} tag=localnet-ctrl-fuzz`;
    const stats = {
      status: 0, lock: 0, unlock: 0, refresh: 0, export: 0, exportLocked: 0,
      verify: 0, connect: 0, walletEvent: 0, unknown: 0,
    };
    let isUnlocked = seller.snapshot.phase === 'ready';
    for (let step = 0; step < 48; step++) {
      await until(() => seller.snapshot.phase !== 'working', 'not working before fuzz step');
      const r = rng();
      let res;
      if (r < 0.09) {
        stats.status++;
        res = await seller.controller.dispatch({ type: 'status' });
        assert.equal(res.ok, true, `${fTag} step=${step}: status ok`);
      } else if (r < 0.17) {
        stats.lock++;
        res = await seller.controller.dispatch({ type: 'profile.lock' });
        assert.equal(res.ok, true, `${fTag} step=${step}: lock ok`);
        isUnlocked = false;
      } else if (r < 0.24) {
        stats.unlock++;
        res = await seller.controller.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS });
        assert.equal(res.ok, true, `${fTag} step=${step}: unlock ok`);
        isUnlocked = true;
      } else if (r < 0.35) {
        stats.refresh++;
        res = await seller.controller.dispatch({ type: 'refresh' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: refresh matches lock state`);
        if (!isUnlocked) assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked refresh -> LOCKED`);
      } else if (r < 0.46) {
        stats.export++;
        res = await seller.controller.dispatch({ type: 'backup.export' });
        assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: backup.export matches lock state`);
        if (isUnlocked) {
          const row = seller.store.rows.get(profileId);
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
      } else if (r < 0.57) {
        stats.exportLocked++;
        res = await seller.controller.dispatch({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
        assert.equal(res.ok, !isUnlocked, `${fTag} step=${step}: exportLocked inverse of lock state`);
        if (isUnlocked) {
          assert.equal(res.code, 'UNAUTHORIZED', `${fTag} step=${step}: unlocked exportLocked -> UNAUTHORIZED`);
        } else {
          assert.equal(res.backupAuthentication, 'not-checked', `${fTag} step=${step}: locked exportLocked not-checked`);
          const row = seller.store.rows.get(profileId);
          const parsed = JSON.parse(new TextDecoder().decode(res.backupBytes));
          assert.deepEqual(parsed.envelope, row, `${fTag} step=${step}: exportLocked matches committed row`);
          assert.equal(
            parsed.checksum,
            createHash('sha256').update(canonicalEnvelopeBytes(row)).digest('hex'),
            `${fTag} step=${step}: exportLocked checksum matches canonicalEnvelopeBytes SHA-256`,
          );
        }
      } else if (r < 0.67) {
        stats.verify++;
        const buf = new Uint8Array(lastBackup.bytes);
        const currentRev = seller.store.rows.get(profileId).revision;
        res = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: buf, passphrase: PASS });
        assert.equal(buf.every(b => b === 0), true, `${fTag} step=${step}: verify zeroes caller bytes`);
        if (!isUnlocked) {
          assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked verify -> LOCKED`);
        } else if (lastBackup.revision === currentRev) {
          assert.equal(res.ok, true, `${fTag} step=${step}: current backup verifies ok`);
          assert.equal(res.backupVerification.revision, currentRev, `${fTag} step=${step}: verified revision matches`);
        } else {
          assert.equal(res.code, 'BACKUP_MISMATCH', `${fTag} step=${step}: stale backup -> BACKUP_MISMATCH`);
        }
      } else if (r < 0.78) {
        stats.connect++;
        if (isUnlocked) {
          res = await seller.command({ type: 'wallet.connect' });
          assert.equal(res.snapshot.wallet?.account, w.addresses[0], `${fTag} step=${step}: wallet connected to seller`);
        } else {
          res = await seller.controller.dispatch({ type: 'wallet.connect' });
          assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked wallet.connect -> LOCKED`);
        }
      } else if (r < 0.88) {
        stats.walletEvent++;
        seller.external.emit('accountsChanged', ['0x8888888888888888888888888888888888888888']);
        const snap = seller.snapshot;
        assert.equal(snap.wallet, null, `${fTag} step=${step}: accountsChanged clears wallet`);
        assert.equal(snap.review, null, `${fTag} step=${step}: accountsChanged clears review`);
        res = { snapshot: snap };
      } else {
        stats.unknown++;
        const unknownCmd = rng() < 0.5
          ? { type: 'chat.send', tradeId: randHex(rng, 64), text: 'nope' }
          : { type: 'receipt.check', tradeId: randHex(rng, 64), hash: `0x${randHex(rng, 64)}` };
        res = await seller.controller.dispatch(unknownCmd);
        assert.equal(res.ok, false, `${fTag} step=${step}: unknown trade refused`);
        assert.equal(res.code, isUnlocked ? 'TRADE_NOT_FOUND' : 'LOCKED', `${fTag} step=${step}: unknown trade exact code`);
      }
      assertSnapshotInvariants(res.snapshot, `${fTag} step=${step}`);
      assert.equal(res.snapshot.phase, isUnlocked ? 'ready' : 'locked', `${fTag} step=${step}: phase matches model`);
    }
    for (const [key, count] of Object.entries(stats)) {
      assert.ok(count >= 1, `${fTag}: action ${key} executed (${count})`);
    }
  }
});
