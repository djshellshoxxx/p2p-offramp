import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { canonicalEnvelopeBytes, encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedBackupService, EncryptedVaultService } from '../../../packages/storage/index.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import {
  escrowCallFor,
  FUNCTION_SIGNATURES,
  selectorOf,
} from '../../../packages/wallet/localnet.ts';
import { sha256Hex } from '../../../packages/domain/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { LocalnetController } from '../src/localnet/controller.ts';
import {
  clearVerificationInput,
  LocalnetFailure,
  parseLocalnetCommand,
  parseManualRiskAcknowledgement,
} from '../src/localnet/validation.ts';
import { world, negotiate, until, PASS, RESTORED_PASS } from './support/localnet-resumption-fixture.mjs';

const ESCROW_ADDR = '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e';
const TEST_USD_ADDR = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';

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

function encodeEscrowTuple(trade, state = 1, asset = 0n, amount = trade.amountBaseUnits) {
  return '0x' + [trade.seller, trade.escrowExpirySeconds, state, trade.buyer, asset, amount]
    .map(value => BigInt(value).toString(16).padStart(64, '0'))
    .join('');
}

async function runOk(party, cmd, tag, label = cmd.type) {
  const res = await party.command(cmd, null);
  assert.equal(res.ok, true, `${tag}: ${label} expected ok (got ${res.code ?? 'error'})`);
  return res;
}

async function runErr(party, cmd, expectedCode, tag, label = cmd.type) {
  const res = await party.command(cmd, null);
  assert.equal(res.ok, false, `${tag}: ${label} expected failure`);
  assert.equal(res.code, expectedCode, `${tag}: ${label} -> ${expectedCode}`);
  return res;
}

function assertBackupMatchesRow(backupBytes, row, tag) {
  const parsed = JSON.parse(new TextDecoder().decode(backupBytes));
  assert.deepEqual(parsed.envelope, row, `${tag}: backup embeds exact committed vault row`);
  const expectedEnvelopeSha = createHash('sha256').update(canonicalEnvelopeBytes(row)).digest('hex');
  assert.equal(parsed.checksum, expectedEnvelopeSha, `${tag}: backup checksum matches canonicalEnvelopeBytes SHA-256`);
  return {
    envelopeSha256: expectedEnvelopeSha,
    backupSha256: createHash('sha256').update(backupBytes).digest('hex'),
  };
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

function assertPreparedTxReview(review, { action, account, canonical, tradeId, expectBankReceipt = false, expectApprovalAmount = null, tag }) {
  assert.ok(review && review.action === action, `${tag}: review.action=${action}`);
  assert.ok(Number.isSafeInteger(review.expiresAtMs) && review.expiresAtMs > 0, `${tag}: expiresAtMs safe int`);
  assert.ok(Number.isFinite(review.monotonicExpiresAtMs), `${tag}: monotonicExpiresAtMs finite`);
  assert.equal(review.walletRequests.length, 1, `${tag}: prepared tx review has 1 walletRequest`);
  const req = review.walletRequests[0];
  assert.equal(req.method, 'eth_sendTransaction', `${tag}: method=eth_sendTransaction`);
  assert.equal(req.params.length, 1, `${tag}: 1 tx param object`);
  const tx = req.params[0];
  assert.equal(tx.from, account, `${tag}: tx.from matches wallet account`);
  assert.equal(tx.to, canonical.call.to, `${tag}: tx.to matches escrowCallFor`);
  assert.equal(tx.data, canonical.call.data, `${tag}: tx.data matches escrowCallFor`);
  assert.equal(tx.value, `0x${BigInt(canonical.call.value).toString(16)}`, `${tag}: tx.value matches hex escrowCallFor`);

  const fieldMap = Object.fromEntries(review.fields.map(f => [f.label, f.value]));
  assert.equal(fieldMap['Action'], action, `${tag}: field Action=${action}`);
  assert.equal(fieldMap['Wallet account'], account, `${tag}: field Wallet account`);
  assert.equal(fieldMap['Chain'], '31337', `${tag}: field Chain=31337`);
  assert.equal(fieldMap['Trade ID'], tradeId, `${tag}: field Trade ID`);
  assert.equal('Payment instructions' in fieldMap, false, `${tag}: prepared tx review omits Payment instructions`);
  assert.equal('Estimated network fee (wei)' in fieldMap || 'Gas estimate (units)' in fieldMap || 'Fee preview' in fieldMap, true, `${tag}: includes transactionFeeFields`);
  assert.equal('Bank receipt' in fieldMap, expectBankReceipt, `${tag}: Bank receipt field matches action=release`);
  if (expectApprovalAmount !== null) {
    assert.equal(fieldMap['Token contract'], TEST_USD_ADDR, `${tag}: Token contract field`);
    assert.equal(fieldMap['Allowance spender'], ESCROW_ADDR, `${tag}: Allowance spender field`);
    assert.equal(fieldMap['New allowance in base units'], expectApprovalAmount, `${tag}: New allowance field`);
    assert.equal(
      fieldMap['Allowance change'],
      expectApprovalAmount === '0' ? 'Reset existing allowance to zero.' : 'Approve only this trade\'s exact principal.',
      `${tag}: Allowance change copy`,
    );
  }
  return fieldMap;
}

test('PBT: LocalnetController constructor guards, validation.ts adversarial parser, locked gating, exportLocked races, observer isolation, and post-dispose LOCKED', async t => {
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

  // 2. Adversarial validation.ts parser & clearVerificationInput invariants
  let getterHits = 0;
  class CustomProto { constructor() { this.type = 'status'; } }
  for (const [label, badCmd, expectedCode] of [
    ['null-cmd', null, 'INVALID_INPUT'],
    ['array-cmd', ['status'], 'INVALID_INPUT'],
    ['custom-proto', new CustomProto(), 'INVALID_INPUT'],
    ['extra-key-status', { type: 'status', extra: 1 }, 'INVALID_INPUT'],
    ['getter-key', { type: 'ad.take', get adKey() { getterHits++; return 'k'; } }, 'INVALID_INPUT'],
    ['unsupported-type', { type: 'funds.steal' }, 'UNSUPPORTED_COMMAND'],
    ['adopt-same-id', { type: 'profile.adoptRestored', profileId: 'ab'.repeat(16), sourceProfileId: 'ab'.repeat(16), passphrase: PASS, confirmed: true }, 'INVALID_INPUT'],
    ['adopt-unconfirmed', { type: 'profile.adoptRestored', profileId: 'ab'.repeat(16), sourceProfileId: 'cd'.repeat(16), passphrase: PASS, confirmed: false }, 'INVALID_INPUT'],
    ['approval-bad-intentId', { type: 'approval.recover', tradeId: 'ab'.repeat(32), intentId: 'not-valid-intent', hash: `0x${'cd'.repeat(32)}` }, 'INVALID_INPUT'],
    ['approval-bad-hash', { type: 'approval.recover', tradeId: 'ab'.repeat(32), intentId: encodeBase64url(new Uint8Array(32).fill(1)), hash: '0x1234' }, 'INVALID_INPUT'],
    ['offer-acceptFor-low', { type: 'review.prepare', action: 'offer', sessionId: 's1', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: 'ok', acceptForSeconds: 179 }, 'INVALID_INPUT'],
    ['offer-acceptFor-high', { type: 'review.prepare', action: 'offer', sessionId: 's1', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: 'ok', acceptForSeconds: 1801 }, 'INVALID_INPUT'],
    ['offer-escrowFor-low', { type: 'review.prepare', action: 'offer', sessionId: 's1', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: 'ok', escrowForSeconds: 2099 }, 'INVALID_INPUT'],
    ['offer-escrowFor-high', { type: 'review.prepare', action: 'offer', sessionId: 's1', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: 'ok', escrowForSeconds: 604801 }, 'INVALID_INPUT'],
  ]) {
    assert.throws(
      () => parseLocalnetCommand(badCmd),
      err => err instanceof LocalnetFailure && err.code === expectedCode,
      `${tag}: parseLocalnetCommand rejects ${label} -> ${expectedCode}`,
    );
  }
  assert.equal(getterHits, 0, `${tag}: accessor property rejected without invoking getter`);

  for (const [label, badAck] of [
    ['wrong-role', { termsHash: 'ab'.repeat(32), role: 'arbiter', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true }],
    ['wrong-version', { termsHash: 'ab'.repeat(32), role: 'seller', disclosureVersion: 'manual-v2', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true }],
    ['false-flag', { termsHash: 'ab'.repeat(32), role: 'seller', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: false, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true }],
    ['bad-hash', { termsHash: 'not-hex', role: 'buyer', disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true }],
  ]) {
    assert.throws(
      () => parseManualRiskAcknowledgement(badAck),
      err => err instanceof LocalnetFailure && err.code === 'INVALID_INPUT',
      `${tag}: parseManualRiskAcknowledgement rejects ${label}`,
    );
  }

  // clearVerificationInput zeroes caller bytes even on malformed backup.verify input (and leaves SharedArrayBuffer untouched)
  const malformedBuf = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
  const malformedRes = await seller.controller.dispatch({ type: 'backup.verify', profileId: 'bad-id', bytes: malformedBuf, passphrase: PASS, extra: 1 });
  assert.equal(malformedRes.code, 'INVALID_INPUT', `${tag}: malformed backup.verify -> INVALID_INPUT`);
  assert.equal(malformedBuf.every(b => b === 0), true, `${tag}: malformed backup.verify still zeroes caller bytes`);
  const sabCheck = new Uint8Array(new SharedArrayBuffer(4)).fill(0x33);
  clearVerificationInput({ type: 'backup.verify', bytes: sabCheck });
  assert.equal(sabCheck.every(b => b === 0x33), true, `${tag}: clearVerificationInput never zeroes SharedArrayBuffer`);

  // 3. backup.exportLocked refused while unlocked; when locked matches committed store row directly with zero wallet/relay activity
  const profileId = seller.snapshot.profileId;
  await runErr(seller, { type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true }, 'UNAUTHORIZED', tag, 'unlocked exportLocked');

  await runOk(seller, { type: 'profile.lock' }, tag, 'profile.lock');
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
  const lockedExp = await runOk(seller, { type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true }, tag, 'locked exportLocked');
  assert.equal(lockedExp.backupAuthentication, 'not-checked', `${tag}: exportLocked authentication=not-checked`);
  assertBackupMatchesRow(lockedExp.backupBytes, seller.store.rows.get(profileId), `${tag}:locked-export-oracle`);
  assert.equal(seller.external.calls.length, callsBefore, `${tag}: exportLocked makes zero wallet calls`);
  assert.equal(w.hub.events.length, relayBefore, `${tag}: exportLocked emits zero relay events`);

  // 4. backup.exportLocked races interrupted by profile.lock & dispose() at store-get and post-export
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

  // 5. Throwing onSnapshot observer isolated; post-dispose commands return LOCKED (zeroing backup.verify bytes)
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

test('PBT: LocalnetController ad/session admission, offer walletRequests oracle, pre-sign AD_UNAVAILABLE veto, and MAX_TRADES=8 cap', async t => {
  const SEED = 0x98020001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-ads-sessions`;
  const w = await world(t);
  const { seller, buyer } = w;

  // 1. Fail-closed admission guards: UNSUPPORTED_ASSET, WALLET_REQUIRED on ad.publish / ad.take / review.prepare, SESSION_NOT_FOUND, TRADE_NOT_FOUND
  await runErr(seller, { type: 'ad.publish', assetId: 'unknown-token', amountBaseUnits: '1000', currency: 'USD' }, 'UNSUPPORTED_ASSET', tag, 'ad.publish unknown asset');
  await runErr(seller, { type: 'session.select', sessionId: 'no-such-session' }, 'SESSION_NOT_FOUND', tag, 'session.select unknown');
  await runErr(seller, { type: 'review.prepare', action: 'offer', sessionId: 'no-such-session', fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'ok' }, 'SESSION_NOT_FOUND', tag, 'offer unknown session');
  await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId: randHex(rng, 64) }, 'TRADE_NOT_FOUND', tag, 'fund unknown trade');

  // Disconnect wallet cleanly via accountsChanged -> ad.publish, ad.take, review.prepare all fail WALLET_REQUIRED
  seller.external.emit('accountsChanged', []);
  assert.equal(seller.snapshot.wallet, null, `${tag}: accountsChanged clears seller wallet`);
  await runErr(seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' }, 'WALLET_REQUIRED', tag, 'ad.publish without wallet');
  await runErr(seller, { type: 'ad.take', adKey: `${randHex(rng, 64)}:p2p-offramp:v1:${randHex(rng, 64)}` }, 'WALLET_REQUIRED', tag, 'ad.take without wallet');
  await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId: randHex(rng, 64) }, 'WALLET_REQUIRED', tag, 'review.prepare without wallet');
  await runOk(seller, { type: 'wallet.connect' }, tag, 'seller reconnect wallet');

  // 2. Ad publish & explicit withdraw propagation; non-owner withdraw -> UNAUTHORIZED
  await runOk(seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'USD' }, tag, 'ad.publish 1');
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees published ad');
  const firstAd = seller.snapshot.ads[0];
  assert.ok(firstAd.own && typeof firstAd.withdrawEventId === 'string', `${tag}: seller ad own=true & withdrawEventId`);
  assert.equal(buyer.snapshot.ads[0].own, false, `${tag}: buyer sees own=false`);
  assert.equal(buyer.snapshot.ads[0].withdrawEventId, null, `${tag}: buyer sees withdrawEventId=null`);
  await runErr(buyer, { type: 'ad.withdraw', adKey: firstAd.key, eventId: firstAd.withdrawEventId }, 'UNAUTHORIZED', tag, 'non-owner ad.withdraw');
  await runOk(seller, { type: 'ad.withdraw', adKey: firstAd.key, eventId: firstAd.withdrawEventId }, tag, 'owner ad.withdraw 1');
  await until(() => buyer.snapshot.ads.length === 0, 'buyer sees ad withdrawn');

  // 3. session.cancel on taken session (endId & tradeId mismatch -> SESSION_CHANGED; valid cancel succeeds)
  await runOk(seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: '3000', currency: 'USD' }, tag, 'ad.publish 2');
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees second ad');
  await runOk(buyer, { type: 'ad.take', adKey: buyer.snapshot.ads[0].key }, tag, 'buyer ad.take 2');
  await until(() => seller.snapshot.sessions.length === 1, 'seller sees taken session');
  const takenSessionId = seller.snapshot.sessions[0].id;
  await runOk(seller, { type: 'session.select', sessionId: takenSessionId }, tag, 'seller select taken');
  const endId = seller.snapshot.sessions.find(s => s.id === takenSessionId).endId;
  assert.ok(typeof endId === 'string' && /^[0-9a-f]{32}$/.test(endId), `${tag}: selected taken session exposes endId`);

  await runErr(seller, { type: 'session.cancel', sessionId: takenSessionId, endId: randHex(rng, 32), tradeId: null }, 'SESSION_CHANGED', tag, 'wrong endId session.cancel');
  await runErr(seller, { type: 'session.reject', sessionId: takenSessionId, endId, tradeId: randHex(rng, 64) }, 'SESSION_CHANGED', tag, 'mismatched tradeId on taken session.reject');
  await runOk(seller, { type: 'session.cancel', sessionId: takenSessionId, endId, tradeId: null }, tag, 'valid session.cancel');
  const secondAd = seller.snapshot.ads[0];
  await runOk(seller, { type: 'ad.withdraw', adKey: secondAd.key, eventId: secondAd.withdrawEventId }, tag, 'withdraw ad 2');
  await until(() => buyer.snapshot.ads.length === 0, 'second ad withdrawn');

  // 4. Offer review: UNSAFE_PAYMENT_TEXT, independent offer walletRequests/fields oracle, REVIEW_PENDING, manualRisk checks, pre-sign/pre-write AD_UNAVAILABLE veto!
  await runOk(seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: '4000', currency: 'USD' }, tag, 'ad.publish veto');
  await until(() => buyer.snapshot.ads.length === 1, 'buyer sees ad for offer veto');
  await runOk(buyer, { type: 'ad.take', adKey: buyer.snapshot.ads[0].key }, tag, 'buyer take veto');
  await until(() => seller.snapshot.sessions.some(s => s.state === 'taken'), 'seller sees new taken session');
  const vetoSession = seller.snapshot.sessions.find(s => s.state === 'taken');
  await runOk(seller, { type: 'session.select', sessionId: vetoSession.id }, tag, 'seller select veto');

  await runErr(seller, {
    type: 'review.prepare',
    action: 'offer',
    sessionId: vetoSession.id,
    fiatMinorUnits: '4000',
    fiatScale: 2,
    paymentInstructions: 'Bank ref \u202e evil',
  }, 'UNSAFE_PAYMENT_TEXT', tag, 'bidi paymentInstructions');

  // Advance chain clock to 10s before ad expiry (3600s) so review stays fresh (30s) while ad expires at +11s
  w.chain.now += 3590;
  const offerInstructions = 'Synthetic veto bank transfer 9802';
  await runOk(seller, {
    type: 'review.prepare',
    action: 'offer',
    sessionId: vetoSession.id,
    fiatMinorUnits: '4000',
    fiatScale: 2,
    paymentInstructions: offerInstructions,
  }, tag, 'prepare offer veto');
  const vetoReview = seller.snapshot.review;
  assert.ok(vetoReview && vetoReview.action === 'offer' && vetoReview.manualRisk, `${tag}: offer review prepared with manualRisk`);
  assert.equal(vetoReview.expiresAtMs, w.chain.now * 1000 + 30_000, `${tag}: offer review expiresAtMs=now+30000`);
  assert.ok(Number.isFinite(vetoReview.monotonicExpiresAtMs), `${tag}: offer review monotonicExpiresAtMs finite`);
  // Independent oracle on offer walletRequests & fields
  assert.equal(vetoReview.walletRequests.length, 2, `${tag}: offer has 2 EIP-712 walletRequests`);
  assert.equal(vetoReview.walletRequests[0].method, 'eth_signTypedData_v4', `${tag}: request[0] is eth_signTypedData_v4`);
  assert.equal(vetoReview.walletRequests[1].method, 'eth_signTypedData_v4', `${tag}: request[1] is eth_signTypedData_v4`);
  assert.equal(vetoReview.walletRequests[0].params[0], w.addresses[0], `${tag}: request[0] signer is seller`);
  assert.equal(vetoReview.walletRequests[1].params[0], w.addresses[0], `${tag}: request[1] signer is seller`);
  const offerTyped0 = JSON.parse(vetoReview.walletRequests[0].params[1]);
  const offerTyped1 = JSON.parse(vetoReview.walletRequests[1].params[1]);
  assert.equal(offerTyped0.primaryType, 'TradeTerms', `${tag}: request[0] primaryType=TradeTerms`);
  assert.equal(offerTyped1.primaryType, 'PeerAcceptance', `${tag}: request[1] primaryType=PeerAcceptance`);
  assert.equal(offerTyped0.domain.verifyingContract, ESCROW_ADDR, `${tag}: TradeTerms domain escrow`);
  assert.equal(offerTyped1.message.role, 0, `${tag}: PeerAcceptance role enum=0 (seller)`);
  const offerFields = Object.fromEntries(vetoReview.fields.map(f => [f.label, f.value]));
  assert.equal(offerFields['Action'], 'offer', `${tag}: offer field Action`);
  assert.equal(offerFields['Payment instructions'], offerInstructions, `${tag}: offer includes Payment instructions`);
  assert.equal(offerFields['Crypto base units'], '4000', `${tag}: offer Crypto base units`);
  assert.equal(offerFields['Fiat currency'], 'USD', `${tag}: offer Fiat currency`);
  assert.equal(offerFields['Fiat minor units'], '4000', `${tag}: offer Fiat minor units`);
  assert.equal(offerFields['Trade ID'], vetoReview.manualRisk.termsHash, `${tag}: offer Trade ID matches manualRisk.termsHash`);

  // Active review blocks ad.withdraw & session.cancel with REVIEW_PENDING
  const vetoAd = seller.snapshot.ads[0];
  await runErr(seller, { type: 'ad.withdraw', adKey: vetoAd.key, eventId: vetoAd.withdrawEventId }, 'REVIEW_PENDING', tag, 'review blocks ad.withdraw');
  const vetoEndId = seller.snapshot.sessions.find(s => s.id === vetoSession.id).endId;
  await runErr(seller, { type: 'session.cancel', sessionId: vetoSession.id, endId: vetoEndId, tradeId: null }, 'REVIEW_PENDING', tag, 'review blocks session.cancel');

  // manualRisk UNAUTHORIZED & REVIEW_EXPIRED guards
  await runErr(seller, { type: 'review.confirm', reviewId: vetoReview.id }, 'UNAUTHORIZED', tag, 'offer confirm missing manualRisk');
  assert.equal(
    (await seller.controller.dispatch({ ...confirmManualRisk(vetoReview, 'seller'), reviewId: randHex(rng, 32) })).code,
    'REVIEW_EXPIRED',
    `${tag}: wrong reviewId -> REVIEW_EXPIRED`,
  );
  await runErr(seller, {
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
  }, 'UNAUTHORIZED', tag, 'mismatched manualRisk termsHash');
  await runErr(seller, {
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
  }, 'UNAUTHORIZED', tag, 'wrong manualRisk role');

  // Advance +11s: ad expired while review fresh -> AD_UNAVAILABLE BEFORE saving consent or signing (0 signatures & unchanged vault revision!)
  const revBeforeVeto = seller.store.rows.get(seller.snapshot.profileId).revision;
  const sigsBeforeVeto = w.chain.counts.signatures;
  w.chain.now += 11;
  await runErr(seller, confirmManualRisk(vetoReview, 'seller'), 'AD_UNAVAILABLE', tag, 'expired ad vetoes offer confirm');
  assert.equal(seller.snapshot.review, null, `${tag}: one-shot review consumed on AD_UNAVAILABLE`);
  assert.equal(w.chain.counts.signatures, sigsBeforeVeto, `${tag}: AD_UNAVAILABLE triggers 0 wallet signatures`);
  assert.equal(seller.store.rows.get(seller.snapshot.profileId).revision, revBeforeVeto, `${tag}: AD_UNAVAILABLE commits 0 vault writes`);

  // 5. MAX_TRADES = 8 enforcement: 9th live trade refused with LIMIT_EXCEEDED
  const wCap = await world(t);
  for (let i = 1; i <= 8; i++) {
    await runOk(wCap.seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: String(1000 + i), currency: 'USD' }, tag, `cap ad ${i}`);
    await until(() => wCap.buyer.snapshot.ads.length === 1, `buyer sees cap ad ${i}`);
    const adKey = wCap.buyer.snapshot.ads[0].key;
    await runOk(wCap.buyer, { type: 'ad.take', adKey }, tag, `cap take ${i}`);
    await until(() => wCap.seller.snapshot.sessions.some(s => s.state === 'taken'), `seller sees cap session ${i}`);
    const sess = wCap.seller.snapshot.sessions.find(s => s.state === 'taken');
    await runOk(wCap.seller, { type: 'session.select', sessionId: sess.id }, tag, `cap select ${i}`);
    await runOk(wCap.seller, {
      type: 'review.prepare',
      action: 'offer',
      sessionId: sess.id,
      fiatMinorUnits: '1000',
      fiatScale: 2,
      paymentInstructions: `Cap trade ${i}`,
    }, tag, `cap prepare ${i}`);
    await runOk(wCap.seller, confirmManualRisk(wCap.seller.snapshot.review, 'seller'), tag, `cap offer ${i}`);
    const pubAd = wCap.seller.snapshot.ads[0];
    await runOk(wCap.seller, { type: 'ad.withdraw', adKey: pubAd.key, eventId: pubAd.withdrawEventId }, tag, `cap withdraw ${i}`);
    await until(() => wCap.buyer.snapshot.ads.length === 0, `cap ad ${i} withdrawn`);
  }
  assert.equal(wCap.seller.snapshot.trades.length, 8, `${tag}: 8 trades stored at capacity`);
  // 9th offer confirm hits MAX_TRADES -> LIMIT_EXCEEDED
  await runOk(wCap.seller, { type: 'ad.publish', assetId: 'native', amountBaseUnits: '9999', currency: 'USD' }, tag, 'cap ad 9');
  await until(() => wCap.buyer.snapshot.ads.length === 1, 'buyer sees cap ad 9');
  await runOk(wCap.buyer, { type: 'ad.take', adKey: wCap.buyer.snapshot.ads[0].key }, tag, 'cap take 9');
  await until(() => wCap.seller.snapshot.sessions.some(s => s.state === 'taken'), 'seller sees cap session 9');
  const sess9 = wCap.seller.snapshot.sessions.find(s => s.state === 'taken');
  await runOk(wCap.seller, { type: 'session.select', sessionId: sess9.id }, tag, 'cap select 9');
  await runOk(wCap.seller, {
    type: 'review.prepare',
    action: 'offer',
    sessionId: sess9.id,
    fiatMinorUnits: '1000',
    fiatScale: 2,
    paymentInstructions: 'Cap trade 9',
  }, tag, 'cap prepare 9');
  await runErr(wCap.seller, confirmManualRisk(wCap.seller.snapshot.review, 'seller'), 'LIMIT_EXCEEDED', tag, '9th trade -> LIMIT_EXCEEDED');
  assert.equal(wCap.seller.snapshot.trades.length, 8, `${tag}: capacity stays capped at 8`);
});

test('PBT: LocalnetController seller/buyer session.reject, fund tx oracle, BUSY review.prepare journal cleanup, and encrypted NIP-17 chat', async t => {
  const SEED = 0x98020002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-trade-chat`;
  const w = await world(t);
  const { seller, buyer } = w;

  // 1. Unshadowed seller session.reject on offered session -> UNAUTHORIZED (controller.ts:713!), then valid buyer session.reject -> withdrawn
  const wReject = await world(t);
  const rejectTradeId = await negotiate(wReject, {
    complete: false,
    offer: { fiatMinorUnits: '2000', fiatScale: 2, paymentInstructions: 'Synthetic reject offer 9802' },
  });
  const sellerRejectSessionId = wReject.seller.snapshot.trades.find(tr => tr.id === rejectTradeId).sessionId;
  await runOk(wReject.seller, { type: 'session.select', sessionId: sellerRejectSessionId }, tag, 'seller select offered session');
  const sellerEndId = wReject.seller.snapshot.sessions.find(s => s.id === sellerRejectSessionId).endId;
  assert.ok(typeof sellerEndId === 'string', `${tag}: seller offered session exposes valid endId`);
  // Pass exact matching endId AND tradeId so controller.ts:712 passes and controller.ts:713 (seller cannot reject) is uniquely hit!
  await runErr(
    wReject.seller,
    { type: 'session.reject', sessionId: sellerRejectSessionId, endId: sellerEndId, tradeId: rejectTradeId },
    'UNAUTHORIZED',
    tag,
    'seller session.reject on offered session',
  );

  const rejectSessionId = wReject.buyer.snapshot.trades.find(tr => tr.id === rejectTradeId).sessionId;
  await runOk(wReject.buyer, { type: 'session.select', sessionId: rejectSessionId }, tag, 'buyer select offered session');
  const buyerEndId = wReject.buyer.snapshot.sessions.find(s => s.id === rejectSessionId).endId;
  assert.ok(typeof buyerEndId === 'string', `${tag}: buyer offered session exposes endId`);
  await runOk(wReject.buyer, { type: 'session.reject', sessionId: rejectSessionId, endId: buyerEndId, tradeId: rejectTradeId }, tag, 'buyer session.reject');
  assert.equal(wReject.buyer.snapshot.trades.find(tr => tr.id === rejectTradeId).peerAcceptance, 'withdrawn', `${tag}: buyer trade marked withdrawn`);
  await until(() => wReject.seller.snapshot.trades.find(tr => tr.id === rejectTradeId)?.peerAcceptance === 'withdrawn', 'seller sees withdrawn');

  // 2. Complete negotiation -> role/asset/fiat/redundant-manualRisk/fund-tx oracle/wall-expiry gates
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

  await runErr(buyer, { type: 'review.prepare', action: 'fund', tradeId }, 'UNAUTHORIZED', tag, 'buyer fund');
  await runErr(seller, { type: 'review.prepare', action: 'approve', tradeId }, 'UNSUPPORTED_ASSET', tag, 'native approve');
  await runErr(seller, { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: false }, 'FIAT_RECEIPT_CONFIRMATION_REQUIRED', tag, 'release missing fiatReceiptConfirmed');
  await runErr(buyer, { type: 'payment.check', tradeId }, 'UNAUTHORIZED', tag, 'absent escrow buyer payment.check');
  await runErr(seller, { type: 'receipt.check', tradeId, hash: `0x${randHex(rng, 64)}` }, 'INVALID_INPUT', tag, 'absent escrow receipt.check');
  await runErr(seller, { type: 'trade.resume', tradeId }, 'RESUMPTION_UNAVAILABLE', tag, 'non-restored trade.resume');

  // Prepare fund -> verify exact walletRequests & fields oracle (omitting Payment instructions, including fee fields)
  await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId }, tag, 'prepare native fund');
  const fundReview = seller.snapshot.review;
  assert.ok(fundReview && fundReview.manualRisk === null, `${tag}: consented fund review has manualRisk=null`);
  assert.equal(fundReview.walletRequests.length, 1, `${tag}: fund has 1 tx request`);
  const fundTx = fundReview.walletRequests[0].params[0];
  assert.equal(fundReview.walletRequests[0].method, 'eth_sendTransaction', `${tag}: fund method=eth_sendTransaction`);
  assert.equal(fundTx.from, w.addresses[0], `${tag}: fund tx.from=seller`);
  assert.equal(fundTx.to, ESCROW_ADDR, `${tag}: fund tx.to=escrow`);
  assert.equal(fundTx.value, `0x${BigInt(sellerTrade().amountBaseUnits).toString(16)}`, `${tag}: native fund tx.value matches principal`);
  const fundFields = Object.fromEntries(fundReview.fields.map(f => [f.label, f.value]));
  assert.equal('Payment instructions' in fundFields, false, `${tag}: fund review omits Payment instructions`);
  assert.equal('Bank receipt' in fundFields, false, `${tag}: fund review omits Bank receipt`);
  assert.equal('Estimated network fee (wei)' in fundFields || 'Gas estimate (units)' in fundFields || 'Fee preview' in fundFields, true, `${tag}: fund review includes fee preview fields`);

  await runErr(seller, {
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
  }, 'INVALID_INPUT', tag, 'redundant manualRisk on consented fund');

  // Wall-clock 30s expiry -> REVIEW_EXPIRED, 0 sends
  w.chain.now += 30;
  const wallExpired = await seller.controller.dispatch({ type: 'review.confirm', reviewId: fundReview.id });
  assert.equal(wallExpired.code, 'REVIEW_EXPIRED', `${tag}: 30s wall-clock expired fund review -> REVIEW_EXPIRED`);
  assert.equal(w.chain.counts.sends, 0, `${tag}: expired fund review triggers 0 sends`);
  await runOk(seller, { type: 'review.cancel' }, tag, 'cancel expired fund review');

  // 3. BUSY serialization & review.cancel aborting in-flight review.prepare -> retires prepared intent (M2!) & restores canFund=true!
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
  assert.equal(sellerTrade().intents.some(i => i.state === 'prepared'), false, `${tag}: cancelled review.prepare retired prepared intent in journal`);
  assert.equal(sellerTrade().canFund, true, `${tag}: canFund restored after cancelled prepare cleanup`);

  // 4. Encrypted NIP-17 trade chat round-trip + relay ciphertext invariant + unknown trade refusal
  const sellerMsg = `hello-buyer-${randHex(rng, 12)}`;
  const buyerMsg = `hello-seller-${randHex(rng, 12)}`;
  await runOk(seller, { type: 'chat.send', tradeId, text: sellerMsg }, tag, 'seller chat.send');
  await until(() => buyerTrade().chat?.some(m => m.text === sellerMsg), 'buyer receives seller chat');
  await runOk(buyer, { type: 'chat.send', tradeId, text: buyerMsg }, tag, 'buyer chat.send');
  await until(() => sellerTrade().chat?.some(m => m.text === buyerMsg), 'seller receives buyer chat');

  const relayDump = JSON.stringify(w.hub.events);
  assert.equal(relayDump.includes(sellerMsg), false, `${tag}: seller chat encrypted on relay`);
  assert.equal(relayDump.includes(buyerMsg), false, `${tag}: buyer chat encrypted on relay`);
  assert.equal(relayDump.includes('Synthetic bank transfer ref 9802'), false, `${tag}: payment instructions encrypted on relay`);
  await runErr(seller, { type: 'chat.send', tradeId: randHex(rng, 64), text: 'nope' }, 'TRADE_NOT_FOUND', tag, 'unknown trade chat');
});

test('PBT: LocalnetController backup verify/restore zeroing, mid-verify CONFLICT vs BACKUP_MISMATCH, and trade.resume failure/success gates', async t => {
  const SEED = 0x98030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-backup-resume`;
  const w = await world(t);
  const { seller, buyer } = w;

  const profileId = seller.snapshot.profileId;
  const staleExport = (await runOk(seller, { type: 'backup.export' }, tag, 'stale backup.export')).backupBytes;

  const tradeId = await negotiate(w, { complete: true });
  const exported = (await runOk(seller, { type: 'backup.export' }, tag, 'current backup.export')).backupBytes;
  const committedRow = structuredClone(seller.store.rows.get(profileId));
  const { envelopeSha256: expectedEnvelopeSha, backupSha256: expectedBackupSha } = assertBackupMatchesRow(exported, committedRow, `${tag}:export-oracle`);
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
  }, `${tag}: exact backupVerification receipt`);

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

  // Stale backup on unchanged backing row -> BACKUP_MISMATCH (keeps session open & snapshot.error === null)
  const staleBuf = new Uint8Array(staleExport);
  const mismatchRes = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: staleBuf, passphrase: PASS });
  assert.equal(mismatchRes.code, 'BACKUP_MISMATCH', `${tag}: stale backup -> BACKUP_MISMATCH`);
  assert.equal(staleBuf.every(b => b === 0), true, `${tag}: BACKUP_MISMATCH zeroes caller buffer`);
  assert.equal(mismatchRes.snapshot.phase, 'ready', `${tag}: BACKUP_MISMATCH keeps session open`);
  assert.equal(mismatchRes.snapshot.error, null, `${tag}: BACKUP_MISMATCH does not poison snapshot.error`);
  assert.equal('backupVerification' in mismatchRes, false, `${tag}: BACKUP_MISMATCH omits backupVerification`);

  // Mid-verify backing-row bump (AFTER controller.ts:373 initial assertFresh, INSIDE #verifyBackup) -> CONFLICT, drops session, snapshot.error === 'CONFLICT'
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
      assert.equal(conflictRes.snapshot.error, 'CONFLICT', `${tag}: ${label} sets snapshot.error='CONFLICT'`);
      assert.equal('backupVerification' in conflictRes, false, `${tag}: ${label} omits backupVerification`);
    } finally {
      seller.store.get = origGet;
      seller.store.rows.set(profileId, savedRow);
    }
    await runOk(seller, { type: 'profile.unlock', profileId, passphrase: PASS }, tag, `reopen after ${label}`);
    await runOk(seller, { type: 'wallet.connect' }, tag, `reconnect after ${label}`);
  }

  // Active review blocks backup.verify AND trade.resume with REVIEW_PENDING; accountsChanged clears active review & wallet synchronously
  await runOk(seller, { type: 'trade.resume', tradeId }, tag, 'resume before review');
  await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId }, tag, 'prepare fund for REVIEW_PENDING');
  assert.ok(seller.snapshot.review, `${tag}: seller review active`);
  const pendingBuf = new Uint8Array(exported);
  const revPending = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: pendingBuf, passphrase: PASS });
  assert.equal(revPending.code, 'REVIEW_PENDING', `${tag}: active review blocks backup.verify`);
  assert.equal(pendingBuf.every(b => b === 0), true, `${tag}: REVIEW_PENDING zeroes caller buffer`);
  assert.equal('backupVerification' in revPending, false, `${tag}: REVIEW_PENDING omits backupVerification`);
  await runErr(seller, { type: 'trade.resume', tradeId }, 'REVIEW_PENDING', tag, 'active review blocks trade.resume');

  seller.external.emit('accountsChanged', ['0x9999999999999999999999999999999999999999']);
  assert.equal(seller.snapshot.review, null, `${tag}: accountsChanged clears active review`);
  assert.equal(seller.snapshot.wallet, null, `${tag}: accountsChanged clears wallet`);

  // 2. backup.restore + trade.resume failure gates (UNAUTHORIZED, PEER_REACCEPTANCE_REQUIRED, RESUMPTION_NOT_UNFUNDED, RESUMPTION_HISTORY_UNAVAILABLE) + success
  const restoreBytes = new Uint8Array(exported);
  const restored = await runOk(seller, {
    type: 'backup.restore',
    bytes: restoreBytes,
    sourcePassphrase: PASS,
    destinationPassphrase: RESTORED_PASS,
  }, tag, 'backup.restore');
  assert.deepEqual(restoreBytes, exported, `${tag}: backup.restore leaves caller buffer intact`);
  const restoredId = restored.restoredProfileId;
  assert.ok(restoredId && restoredId !== profileId, `${tag}: restore yields distinct profileId`);
  assert.equal(restored.snapshot.trades[0].restored, true, `${tag}: restored trade marked restored=true`);
  assert.equal(restored.snapshot.trades[0].resumption, 'required', `${tag}: restored trade requires resumption`);
  assert.equal(restored.snapshot.trades[0].peerAcceptance, 'recheck-required', `${tag}: restored trade requires acceptance recheck`);
  assert.equal(restored.snapshot.trades[0].canFund, false, `${tag}: restored trade blocks canFund before resume`);

  await runErr(seller, { type: 'trade.resume', tradeId }, 'UNAUTHORIZED', tag, 'trade.resume without wallet');
  await runOk(seller, { type: 'wallet.connect' }, tag, 'connect restored wallet');
  await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId }, 'PEER_REACCEPTANCE_REQUIRED', tag, 'fund before trade.resume');

  // If escrow is already funded on chain, trade.resume refuses with RESUMPTION_NOT_UNFUNDED!
  w.chain.escrows.set(tradeId, encodeEscrowTuple(seller.snapshot.trades[0], 1));
  try {
    await runErr(seller, { type: 'trade.resume', tradeId }, 'RESUMPTION_NOT_UNFUNDED', tag, 'funded escrow trade.resume');
  } finally {
    w.chain.escrows.delete(tradeId);
  }
  await runOk(seller, { type: 'refresh' }, tag, 'refresh back to absent');
  await runOk(seller, { type: 'trade.resume', tradeId }, tag, 'valid trade.resume');
  assert.equal(seller.snapshot.trades[0].resumption, 'ready', `${tag}: trade.resume transitions resumption=ready`);
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'both-verified', `${tag}: trade.resume restores both-verified`);
  assert.equal(seller.snapshot.trades[0].canFund, true, `${tag}: trade.resume unlocks canFund=true`);

  // Missing exchange history checkpoint -> RESUMPTION_HISTORY_UNAVAILABLE!
  const histRecId = (await sha256Hex(new TextEncoder().encode(`p2p-offramp/localnet-exchange-history/v1:${tradeId}`))).slice(0, 32);
  await runOk(seller, { type: 'profile.lock' }, tag, 'lock before deleting history checkpoint');
  const vault = new EncryptedVaultService(seller.store, crypto, { lifecycle: false });
  try {
    const sess = await vault.unlock(restoredId, RESTORED_PASS);
    assert.equal(sess.ok, true, `${tag}: direct vault unlock ok`);
    const del = await vault.commit(sess.value.sessionId, sess.value.revision, [{ op: 'delete', id: histRecId }]);
    assert.equal(del.ok, true, `${tag}: deleted history checkpoint`);
  } finally {
    vault.dispose();
  }
  await runOk(seller, { type: 'profile.unlock', profileId: restoredId, passphrase: RESTORED_PASS }, tag, 'unlock without history');
  await runOk(seller, { type: 'wallet.connect' }, tag, 'connect without history');
  await runErr(seller, { type: 'trade.resume', tradeId }, 'RESUMPTION_HISTORY_UNAVAILABLE', tag, 'missing checkpoint trade.resume');
  assert.equal(seller.snapshot.trades[0].resumption, 'unavailable', `${tag}: missing checkpoint sets resumption=unavailable`);
  assert.ok(buyer.snapshot.trades.length === 1, `${tag}: buyer retains counterparty trade`);
});

test('PBT: LocalnetController G03 restoreUncertain, post-add savedId survival, profile.adoptRestored, and INVALID_IDENTITY guards', async t => {
  const SEED = 0x98050001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-g03-adopt`;
  const w = await world(t);
  const { seller } = w;
  const sourceId = seller.snapshot.profileId;
  const exported = (await runOk(seller, { type: 'backup.export' }, tag, 'export source')).backupBytes;

  // 1. Uncertain store.add failure sets restoreUncertain=true, blocks repeat restore with RESTORE_INVENTORY_REQUIRED, survives truncated status, clears on non-truncated status
  const origAdd = seller.store.add.bind(seller.store);
  const origList = seller.store.listProfileIds.bind(seller.store);
  seller.store.add = async () => { throw new VaultStorageError('STORAGE_UNAVAILABLE'); };
  try {
    const failedRestore = await seller.controller.dispatch({
      type: 'backup.restore',
      bytes: new Uint8Array(exported),
      sourcePassphrase: PASS,
      destinationPassphrase: RESTORED_PASS,
    });
    assert.equal(failedRestore.ok, false, `${tag}: failing store.add fails backup.restore`);
    assert.equal(failedRestore.code, 'STORAGE_UNAVAILABLE', `${tag}: failing store.add -> STORAGE_UNAVAILABLE`);
    assert.equal(failedRestore.snapshot.restoreUncertain, true, `${tag}: sets restoreUncertain=true`);
  } finally {
    seller.store.add = origAdd;
  }

  // Re-running backup.restore while restoreUncertain=true -> RESTORE_INVENTORY_REQUIRED
  const blockedRestore = await seller.controller.dispatch({
    type: 'backup.restore',
    bytes: new Uint8Array(exported),
    sourcePassphrase: PASS,
    destinationPassphrase: RESTORED_PASS,
  });
  assert.equal(blockedRestore.code, 'RESTORE_INVENTORY_REQUIRED', `${tag}: restoreUncertain blocks repeat restore`);

  // Truncated status listProfileIds CANNOT clear restoreUncertain!
  seller.store.listProfileIds = async () => ({ profileIds: [sourceId], truncated: true });
  try {
    const truncStatus = await seller.controller.dispatch({ type: 'status' });
    assert.equal(truncStatus.ok, true, `${tag}: truncated status succeeds`);
    assert.equal(truncStatus.snapshot.restoreUncertain, true, `${tag}: truncated status preserves restoreUncertain=true`);
  } finally {
    seller.store.listProfileIds = origList;
  }

  // Non-truncated status resolves restoreUncertain cleanly
  const cleanStatus = await seller.controller.dispatch({ type: 'status' });
  assert.equal(cleanStatus.ok, true, `${tag}: non-truncated status succeeds`);
  assert.equal(cleanStatus.snapshot.restoreUncertain, undefined, `${tag}: non-truncated status clears restoreUncertain`);

  // 2. Post-add failure returns { ok: true, restoredProfileId: savedId } with locked snapshot, leaving unadopted row at revision 0!
  const origUnlock = EncryptedVaultService.prototype.unlock;
  let failOnce = true;
  EncryptedVaultService.prototype.unlock = async function(...args) {
    if (failOnce) {
      failOnce = false;
      throw new LocalnetFailure('STORAGE_UNAVAILABLE');
    }
    return Reflect.apply(origUnlock, this, args);
  };
  let savedId;
  try {
    const partialRestore = await seller.controller.dispatch({
      type: 'backup.restore',
      bytes: new Uint8Array(exported),
      sourcePassphrase: PASS,
      destinationPassphrase: RESTORED_PASS,
    });
    assert.equal(partialRestore.ok, true, `${tag}: post-add failure still returns ok=true with savedId`);
    savedId = partialRestore.restoredProfileId;
    assert.ok(typeof savedId === 'string' && savedId !== sourceId, `${tag}: savedId distinct from sourceId`);
    assert.equal(partialRestore.snapshot.phase, 'locked', `${tag}: post-add failure keeps snapshot locked`);
    assert.equal(partialRestore.snapshot.restoredProfileId, savedId, `${tag}: snapshot exposes restoredProfileId`);
    assert.equal(seller.store.rows.get(savedId).revision, 0, `${tag}: unadopted row still at revision 0`);
  } finally {
    EncryptedVaultService.prototype.unlock = origUnlock;
  }

  // 3. Unadopted profile refuses ordinary profile.unlock (INVALID_IDENTITY), refuses wrong sourceProfileId, accepts exact profile.adoptRestored (rev 0 -> 1), then refuses re-adoption at rev > 0!
  assert.equal(
    (await seller.controller.dispatch({ type: 'profile.unlock', profileId: savedId, passphrase: RESTORED_PASS })).code,
    'INVALID_IDENTITY',
    `${tag}: unadopted profile refuses ordinary profile.unlock -> INVALID_IDENTITY`,
  );
  assert.equal(
    (await seller.controller.dispatch({
      type: 'profile.adoptRestored',
      profileId: savedId,
      sourceProfileId: randHex(rng, 32),
      passphrase: RESTORED_PASS,
      confirmed: true,
    })).code,
    'INVALID_IDENTITY',
    `${tag}: wrong sourceProfileId refuses adoptRestored -> INVALID_IDENTITY`,
  );
  const adopted = await seller.controller.dispatch({
    type: 'profile.adoptRestored',
    profileId: savedId,
    sourceProfileId: sourceId,
    passphrase: RESTORED_PASS,
    confirmed: true,
  });
  assert.equal(adopted.ok, true, `${tag}: valid profile.adoptRestored succeeds`);
  assert.equal(adopted.snapshot.profileId, savedId, `${tag}: adopted profile active`);
  assert.equal(seller.store.rows.get(savedId).revision, 1, `${tag}: adoption committed revision 0 -> 1`);

  // Re-running adoptRestored at revision > 0 refuses INVALID_IDENTITY!
  assert.equal(
    (await seller.controller.dispatch({
      type: 'profile.adoptRestored',
      profileId: savedId,
      sourceProfileId: sourceId,
      passphrase: RESTORED_PASS,
      confirmed: true,
    })).code,
    'INVALID_IDENTITY',
    `${tag}: adoptRestored at revision > 0 -> INVALID_IDENTITY`,
  );

  // 4. Corrupted non-zero-revision profile with deleted identity refuses to mint a fresh identity -> INVALID_IDENTITY
  const vault = new EncryptedVaultService(seller.store, crypto, { lifecycle: false });
  try {
    const sess = await vault.unlock(savedId, RESTORED_PASS);
    assert.equal(sess.ok, true, `${tag}: vault unlock for identity delete`);
    const ids = await vault.list(sess.value.sessionId, 'identity');
    assert.equal(ids.ok && ids.value.length === 1, true, `${tag}: 1 active identity record`);
    const del = await vault.commit(sess.value.sessionId, sess.value.revision, [{ op: 'delete', id: ids.value[0].id }]);
    assert.equal(del.ok, true, `${tag}: deleted identity record at revision > 0`);
  } finally {
    vault.dispose();
  }
  assert.equal(
    (await seller.controller.dispatch({ type: 'profile.unlock', profileId: savedId, passphrase: RESTORED_PASS })).code,
    'INVALID_IDENTITY',
    `${tag}: missing identity at revision > 0 refuses minting fresh identity -> INVALID_IDENTITY`,
  );
});

test('PBT: LocalnetController ERC-20 approve/fund lifecycle, tokenReadError isolation, funded read-skip, and approval.recover gate', async t => {
  const SEED = 0x98060001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-erc20`;
  const w = await world(t);
  const { seller } = w;

  // 1. First negotiate & fund a native trade so we can verify tokenReadError isolation on a second ERC-20 trade!
  const nativeId = await negotiate(w, { complete: true, ad: { assetId: 'native', amountBaseUnits: '1000' } });
  const nativeView = seller.snapshot.trades.find(tr => tr.id === nativeId);
  w.chain.escrows.set(nativeId, encodeEscrowTuple(nativeView, 1));
  const oldNativeAd = seller.snapshot.ads[0];
  await runOk(seller, { type: 'ad.withdraw', adKey: oldNativeAd.key, eventId: oldNativeAd.withdrawEventId }, tag, 'withdraw native ad');
  await until(() => w.buyer.snapshot.ads.length === 0, 'native ad withdrawn');

  // 2. Negotiate ERC-20 (test-usd) trade manually on same world
  const erc20Amount = String(5_000_000 + Math.floor(rng() * 1_000_000));
  await runOk(seller, { type: 'ad.publish', assetId: 'test-usd', amountBaseUnits: erc20Amount, currency: 'USD' }, tag, 'publish test-usd ad');
  await until(() => w.buyer.snapshot.ads.length === 1, 'buyer sees test-usd ad');
  await runOk(w.buyer, { type: 'ad.take', adKey: w.buyer.snapshot.ads[0].key }, tag, 'buyer takes test-usd');
  await until(() => seller.snapshot.sessions.some(s => s.state === 'taken'), 'seller sees test-usd session');
  const sess = seller.snapshot.sessions.find(s => s.state === 'taken');
  await runOk(seller, { type: 'session.select', sessionId: sess.id }, tag, 'seller selects test-usd session');
  await runOk(seller, {
    type: 'review.prepare',
    action: 'offer',
    sessionId: sess.id,
    fiatMinorUnits: '1000',
    fiatScale: 2,
    paymentInstructions: 'Synthetic ERC-20 payment 9806',
  }, tag, 'offer test-usd');
  await runOk(seller, confirmManualRisk(seller.snapshot.review, 'seller'), tag, 'confirm test-usd offer');
  const erc20Id = seller.snapshot.trades.find(tr => tr.id !== nativeId).id;
  await until(() => w.buyer.snapshot.trades.some(tr => tr.id === erc20Id && tr.peerAcceptance === 'seller-verified'), 'buyer sees test-usd offer');
  await runOk(w.buyer, { type: 'review.prepare', action: 'accept', sessionId: sess.id }, tag, 'buyer prepare test-usd accept');
  await runOk(w.buyer, confirmManualRisk(w.buyer.snapshot.review, 'buyer'), tag, 'buyer confirm test-usd accept');
  await until(() => seller.snapshot.trades.find(tr => tr.id === erc20Id)?.peerAcceptance === 'both-verified', 'seller sees test-usd both-verified');

  const getErc20 = () => seller.snapshot.trades.find(tr => tr.id === erc20Id);
  const getNative = () => seller.snapshot.trades.find(tr => tr.id === nativeId);

  // 3. Missing token bytecode (codes does not have TEST_USD_ADDR) -> tokenReadError=true on unfunded ERC-20, native funded trade stays canRelease=true!
  await runOk(seller, { type: 'refresh' }, tag, 'refresh with missing token code');
  assert.equal(getErc20().tokenReadError, true, `${tag}: missing token code sets tokenReadError=true`);
  assert.equal(getErc20().approval, null, `${tag}: tokenReadError leaves approval=null`);
  assert.equal(getErc20().canApprove, false, `${tag}: tokenReadError blocks canApprove`);
  assert.equal(getErc20().canFund, false, `${tag}: tokenReadError blocks canFund`);
  assert.equal(getNative().chainState, 'funded', `${tag}: native funded trade unaffected by ERC-20 tokenReadError`);
  assert.equal(getNative().canRelease, true, `${tag}: native funded trade keeps canRelease=true`);
  await runErr(seller, { type: 'review.prepare', action: 'approve', tradeId: erc20Id }, 'TOKEN_READ_UNAVAILABLE', tag, 'approve with tokenReadError');
  await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId: erc20Id }, 'TOKEN_ALLOWANCE_REQUIRED', tag, 'fund with tokenReadError');

  // 4. Token bytecode present + allowance = 0 -> nextAmountBaseUnits === erc20Amount, approve review matches escrowCallFor!
  w.chain.codes.set(TEST_USD_ADDR, '0x6000');
  w.chain.tokens.set(TEST_USD_ADDR, { allowance: '0', balance: erc20Amount });
  await runOk(seller, { type: 'refresh' }, tag, 'refresh allowance=0');
  assert.equal(getErc20().tokenReadError, false, `${tag}: valid token clears tokenReadError`);
  assert.equal(getErc20().approval.nextAmountBaseUnits, erc20Amount, `${tag}: allowance=0 proposes exact principal`);
  assert.equal(getErc20().canApprove, true, `${tag}: allowance=0 enables canApprove`);
  assert.equal(getErc20().canFund, false, `${tag}: allowance=0 blocks canFund`);
  await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId: erc20Id }, 'TOKEN_ALLOWANCE_REQUIRED', tag, 'fund with allowance=0');
  await runOk(seller, { type: 'review.prepare', action: 'approve', tradeId: erc20Id }, tag, 'prepare approve exact principal');
  assertPreparedTxReview(seller.snapshot.review, {
    action: 'approve',
    account: w.addresses[0],
    canonical: escrowCallFor({ action: 'approve', token: TEST_USD_ADDR, spender: ESCROW_ADDR, amountBaseUnits: erc20Amount }),
    tradeId: erc20Id,
    expectApprovalAmount: erc20Amount,
    tag: `${tag}:approve-exact`,
  });
  await runOk(seller, { type: 'review.cancel' }, tag, 'cancel approve exact');

  // 5. Non-exact allowance (e.g. principal - 1) -> nextAmountBaseUnits === '0' (reset to zero)!
  w.chain.tokens.set(TEST_USD_ADDR, { allowance: String(BigInt(erc20Amount) - 1n), balance: erc20Amount });
  await runOk(seller, { type: 'refresh' }, tag, 'refresh non-exact allowance');
  assert.equal(getErc20().approval.nextAmountBaseUnits, '0', `${tag}: non-exact allowance proposes reset to 0`);
  assert.equal(getErc20().canApprove, true, `${tag}: non-exact allowance enables reset approve`);
  assert.equal(getErc20().canFund, false, `${tag}: non-exact allowance blocks canFund`);
  await runOk(seller, { type: 'review.prepare', action: 'approve', tradeId: erc20Id }, tag, 'prepare approve reset 0');
  assertPreparedTxReview(seller.snapshot.review, {
    action: 'approve',
    account: w.addresses[0],
    canonical: escrowCallFor({ action: 'approve', token: TEST_USD_ADDR, spender: ESCROW_ADDR, amountBaseUnits: '0' }),
    tradeId: erc20Id,
    expectApprovalAmount: '0',
    tag: `${tag}:approve-reset`,
  });
  await runOk(seller, { type: 'review.cancel' }, tag, 'cancel approve reset');

  // 6. Exact allowance === principal & sufficient balance -> canFund=true, canApprove=false, approve -> TOKEN_APPROVAL_UNAVAILABLE!
  w.chain.tokens.set(TEST_USD_ADDR, { allowance: erc20Amount, balance: erc20Amount });
  await runOk(seller, { type: 'refresh' }, tag, 'refresh exact allowance');
  assert.equal(getErc20().approval.nextAmountBaseUnits, null, `${tag}: exact allowance needs no further approval`);
  assert.equal(getErc20().canApprove, false, `${tag}: exact allowance disables canApprove`);
  assert.equal(getErc20().canFund, true, `${tag}: exact allowance enables canFund`);
  await runErr(seller, { type: 'review.prepare', action: 'approve', tradeId: erc20Id }, 'TOKEN_APPROVAL_UNAVAILABLE', tag, 'approve when exact allowance ready');
  await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId: erc20Id }, tag, 'prepare ERC-20 fund');
  assert.equal(seller.snapshot.review.walletRequests[0].params[0].value, '0x0', `${tag}: ERC-20 fund tx.value is 0x0`);
  await runOk(seller, { type: 'review.cancel' }, tag, 'cancel ERC-20 fund');

  // 7. Once ERC-20 escrow is funded, token reads are skipped even if token bytecode disappears!
  w.chain.codes.delete(TEST_USD_ADDR);
  w.chain.escrows.set(erc20Id, encodeEscrowTuple(getErc20(), 1, BigInt(TEST_USD_ADDR)));
  await runOk(seller, { type: 'refresh' }, tag, 'refresh funded ERC-20 with absent token code');
  assert.equal(getErc20().chainState, 'funded', `${tag}: ERC-20 trade funded`);
  assert.equal(getErc20().tokenReadError, false, `${tag}: funded ERC-20 skips token read (tokenReadError=false)`);
  assert.equal(getErc20().approval, null, `${tag}: funded ERC-20 omits approval guidance`);
  assert.equal(getErc20().canRelease, true, `${tag}: funded ERC-20 canRelease=true without token read`);

  // 8. approval.recover on non-eligible / unknown intent refuses UNAUTHORIZED
  await runErr(seller, {
    type: 'approval.recover',
    tradeId: erc20Id,
    intentId: encodeBase64url(new Uint8Array(32).fill(7)),
    hash: `0x${randHex(rng, 64)}`,
  }, 'UNAUTHORIZED', tag, 'approval.recover non-eligible intent');
});

test('PBT: LocalnetController funded release/refund boundary, unshadowed seller/buyer payment.check, PAYMENT_WINDOW_CLOSED, paymentConflict, and receipt.check', async t => {
  const SEED = 0x98070001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-exits-payment`;
  const w = await world(t);
  const { seller, buyer } = w;
  const paymentSecret = `Synthetic funded instructions ${randHex(rng, 8)}`;
  const tradeId = await negotiate(w, {
    complete: true,
    offer: { fiatMinorUnits: '7500', fiatScale: 2, paymentInstructions: paymentSecret },
  });
  const tradeView = seller.snapshot.trades[0];
  const expirySeconds = Number(tradeView.escrowExpirySeconds);

  // Set escrow funded on chain (advancing block height from 0x10 -> 0x11) and add tradeIdOf response for buyer's EvmPaymentPreflight
  let blockHeight = 0x11;
  let latestTimestampOverride = null;
  w.chain.escrows.set(tradeId, encodeEscrowTuple(tradeView, 1));
  const origSellerReq = seller.external.request.bind(seller.external);
  const origBuyerReq = buyer.external.request.bind(buyer.external);
  const tradeIdOfSel = `0x${selectorOf(FUNCTION_SIGNATURES.tradeIdOf)}`;
  const wrapHeight = orig => async req => {
    if (req.method === 'eth_call' && req.params?.[0]?.data?.startsWith(tradeIdOfSel)) {
      return `0x${tradeId}`;
    }
    if (req.method === 'eth_blockNumber') {
      const head = latestTimestampOverride !== null ? blockHeight + 1 : blockHeight;
      return `0x${head.toString(16)}`;
    }
    if (req.method === 'eth_getBlockByNumber' && req.params?.[0] !== '0x0') {
      const latestNum = `0x${(blockHeight + 1).toString(16)}`;
      const isLatest = latestTimestampOverride !== null && (req.params?.[0] === 'latest' || req.params?.[0] === latestNum);
      const h = isLatest ? blockHeight + 1 : blockHeight;
      const ts = isLatest ? latestTimestampOverride : w.chain.now;
      return {
        number: `0x${h.toString(16)}`,
        hash: `0x${h.toString(16).padStart(64, '0')}`,
        timestamp: `0x${ts.toString(16)}`,
        transactions: [],
      };
    }
    return orig(req);
  };
  seller.external.request = wrapHeight(origSellerReq);
  buyer.external.request = wrapHeight(origBuyerReq);
  try {
    // 1. Funded state: seller canRelease=true / canRefund=false; prepare release verified against escrowCallFor + Bank receipt field!
    await runOk(seller, { type: 'refresh' }, tag, 'seller refresh funded');
    await runOk(buyer, { type: 'refresh' }, tag, 'buyer refresh funded');
    assert.equal(seller.snapshot.trades[0].chainState, 'funded', `${tag}: seller sees funded`);
    assert.equal(seller.snapshot.trades[0].canRelease, true, `${tag}: funded before expiry canRelease=true`);
    assert.equal(seller.snapshot.trades[0].canRefund, false, `${tag}: funded before expiry canRefund=false`);

    await runOk(seller, { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true }, tag, 'prepare release');
    assertPreparedTxReview(seller.snapshot.review, {
      action: 'release',
      account: w.addresses[0],
      canonical: escrowCallFor({ action: 'release', escrow: ESCROW_ADDR, tradeId }),
      tradeId,
      expectBankReceipt: true,
      tag: `${tag}:release-oracle`,
    });
    await runOk(seller, { type: 'review.cancel' }, tag, 'cancel release review');

    // 2. Unshadowed seller payment.check on FUNDED escrow -> UNAUTHORIZED (H2!), while buyer payment.check returns one-shot LocalnetPayment!
    assert.equal(seller.snapshot.trades[0].canCheckPayment, false, `${tag}: funded seller canCheckPayment=false`);
    const sellerPayDenied = await runErr(seller, { type: 'payment.check', tradeId }, 'UNAUTHORIZED', tag, 'funded seller payment.check');
    assert.equal(JSON.stringify(sellerPayDenied).includes(paymentSecret), false, `${tag}: seller denied payment never leaks secret`);

    assert.equal(buyer.snapshot.trades[0].canCheckPayment, true, `${tag}: funded buyer canCheckPayment=true`);
    assert.equal(buyer.snapshot.trades[0].payment, null, `${tag}: payment absent before explicit payment.check`);
    const buyerPayOk = await runOk(buyer, { type: 'payment.check', tradeId }, tag, 'funded buyer payment.check');
    assert.ok(buyerPayOk.snapshot.trades[0].payment, `${tag}: explicit payment.check returns LocalnetPayment`);
    assert.equal(buyerPayOk.snapshot.trades[0].payment.instructions, paymentSecret, `${tag}: LocalnetPayment carries exact instructions`);
    assert.equal(buyerPayOk.snapshot.trades[0].payment.termsHash, tradeId, `${tag}: LocalnetPayment termsHash matches`);
    // Subsequent snapshot() strips one-shot payment guidance!
    assert.equal(buyer.snapshot.trades[0].payment, null, `${tag}: subsequent snapshot() strips one-shot payment`);

    // 2b. Exact 1800s payment safety-margin cutoff: at expiry-1800 succeeds with 1000ms lifetime; at expiry-1799 -> PAYMENT_WINDOW_CLOSED!
    latestTimestampOverride = expirySeconds - 1800;
    const edgePayOk = await runOk(buyer, { type: 'payment.check', tradeId }, tag, 'payment.check at exact expiry-1800');
    assert.equal(edgePayOk.snapshot.trades[0].payment?.lifetimeMs, 1000, `${tag}: exact 1800s cutoff gives 1000ms lifetime`);
    latestTimestampOverride = expirySeconds - 1799;
    const nearExpPay = await runErr(buyer, { type: 'payment.check', tradeId }, 'PAYMENT_WINDOW_CLOSED', tag, 'near-expiry payment.check');
    assert.equal(JSON.stringify(nearExpPay).includes(paymentSecret), false, `${tag}: PAYMENT_WINDOW_CLOSED never leaks secret`);
    latestTimestampOverride = null;

    // 3. Exact escrowExpirySeconds boundary: -1s -> canRelease=true / canRefund=false; at expiry -> canRelease=false / canRefund=true + prepare refund oracle!
    blockHeight = 0x12;
    w.chain.now = expirySeconds - 1;
    await runOk(seller, { type: 'refresh' }, tag, 'refresh at expiry-1');
    assert.equal(seller.snapshot.trades[0].canRelease, true, `${tag}: at expiry-1 canRelease=true`);
    assert.equal(seller.snapshot.trades[0].canRefund, false, `${tag}: at expiry-1 canRefund=false`);

    blockHeight = 0x13;
    w.chain.now = expirySeconds;
    await runOk(seller, { type: 'refresh' }, tag, 'refresh at exact expiry');
    assert.equal(seller.snapshot.trades[0].canRelease, false, `${tag}: at exact expiry canRelease=false`);
    assert.equal(seller.snapshot.trades[0].canRefund, true, `${tag}: at exact expiry canRefund=true`);
    await runOk(seller, { type: 'review.prepare', action: 'refund', tradeId }, tag, 'prepare refund at expiry');
    assertPreparedTxReview(seller.snapshot.review, {
      action: 'refund',
      account: w.addresses[0],
      canonical: escrowCallFor({ action: 'refund', escrow: ESCROW_ADDR, tradeId }),
      tradeId,
      expectBankReceipt: false,
      tag: `${tag}:refund-oracle`,
    });
    await runOk(seller, { type: 'review.cancel' }, tag, 'cancel refund review');

    // 4. Terminal observation ('released') locks buyer paymentConflict permanently & tests receipt.check RECEIPT_UNVERIFIED (both unverified proof & stale >= 60s)!
    // Reopen buyer cleanly after acceptance expiry so canCheckPayment is demonstrably true right before terminal 'released' flips paymentConflict!
    const buyerProfileId = buyer.snapshot.profileId;
    await runOk(buyer, { type: 'profile.lock' }, tag, 'buyer lock before reopen');
    await runOk(buyer, { type: 'profile.unlock', profileId: buyerProfileId, passphrase: PASS }, tag, 'buyer unlock before reopen');
    await runOk(buyer, { type: 'wallet.connect' }, tag, 'buyer reconnect before reopen');
    await runOk(buyer, { type: 'refresh' }, tag, 'buyer refresh funded after reopen');
    assert.equal(buyer.snapshot.trades[0].canCheckPayment, true, `${tag}: reopened funded buyer has unshadowed canCheckPayment=true before terminal state`);

    blockHeight = 0x14;
    w.chain.escrows.set(tradeId, encodeEscrowTuple(tradeView, 2));
    await runOk(buyer, { type: 'refresh' }, tag, 'buyer refresh released');
    await runOk(seller, { type: 'refresh' }, tag, 'seller refresh released');
    assert.equal(buyer.snapshot.trades[0].chainState, 'released', `${tag}: buyer sees released`);
    assert.equal(buyer.snapshot.trades[0].canCheckPayment, false, `${tag}: terminal released locks buyer canCheckPayment=false`);
    // Even if an RPC lies and reverts to funded at a newer block height, buyer paymentConflict stays sticky!
    blockHeight = 0x15;
    w.chain.escrows.set(tradeId, encodeEscrowTuple(tradeView, 1));
    await runOk(buyer, { type: 'refresh' }, tag, 'buyer refresh after rogue revert');
    assert.equal(buyer.snapshot.trades[0].chainState, 'funded', `${tag}: rogue RPC reverted state to funded`);
    assert.equal(buyer.snapshot.trades[0].canCheckPayment, false, `${tag}: sticky paymentConflict blocks payment after rogue revert`);
    await runErr(buyer, { type: 'payment.check', tradeId }, 'UNAUTHORIZED', tag, 'paymentConflict blocks payment.check');

    // receipt.check on fresh released trade with nonexistent tx hash -> RECEIPT_UNVERIFIED (controller.ts:1004)
    blockHeight = 0x16;
    w.chain.escrows.set(tradeId, encodeEscrowTuple(tradeView, 2));
    await runOk(seller, { type: 'refresh' }, tag, 'seller refresh released for receipt');
    await runErr(seller, { type: 'receipt.check', tradeId, hash: `0x${randHex(rng, 64)}` }, 'RECEIPT_UNVERIFIED', tag, 'unknown tx hash receipt.check');

    // receipt.check when observation is stale (>= 60s) -> RECEIPT_UNVERIFIED (controller.ts:995)
    w.chain.now += 60;
    await runErr(seller, { type: 'receipt.check', tradeId, hash: `0x${randHex(rng, 64)}` }, 'RECEIPT_UNVERIFIED', tag, 'stale observation receipt.check');
  } finally {
    seller.external.request = origSellerReq;
    buyer.external.request = origBuyerReq;
  }
});

test('PBT: LocalnetController chainFresh 60s cutoff, monotonic-only review expiry, and monotonic idle/refresh clocks', async t => {
  const SEED = 0x98030002;
  const tag = `seed=0x${SEED.toString(16)} tag=localnet-ctrl-clocks`;
  const w = await world(t);
  const { seller } = w;
  const profileId = seller.snapshot.profileId;
  const tradeId = await negotiate(w, { complete: true });

  // 1. Exact 60_000ms chainFresh cutoff & wall-clock rollback
  await runOk(seller, { type: 'refresh' }, tag, 'refresh fresh');
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: immediately after refresh chainFresh=true`);
  w.chain.now += 59;
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: at +59s chainFresh=true`);
  w.chain.now += 1;
  assert.equal(seller.snapshot.trades[0].chainFresh, false, `${tag}: at exact +60s chainFresh=false`);
  assert.equal(seller.snapshot.trades[0].canFund, false, `${tag}: stale chainFresh blocks canFund`);
  w.chain.now -= 60;
  await runOk(seller, { type: 'refresh' }, tag, 'refresh restores freshness');
  assert.equal(seller.snapshot.trades[0].chainFresh, true, `${tag}: refresh restores chainFresh=true`);
  w.chain.now -= 1;
  assert.equal(seller.snapshot.trades[0].chainFresh, false, `${tag}: wall-clock rollback sets chainFresh=false`);
  w.chain.now += 1;

  // 2. Monotonic-only 30_000ms review expiry (advancing mono += 30_000 while rolling wall clock backward)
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
    reviewWall -= 10_000;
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

test('PBT: LocalnetController 12-block canonical lease recovery and successor Supersedes reconciled intent', async t => {
  // Abandoned prepared intent blocks trade.resume with RECOVERY_SELECTION_REQUIRED until 12-block lease expires ->
  // refresh transitions prepared -> expired -> trade.resume succeeds -> successor review carries 'Supersedes reconciled intent'.
  const recTag = 'seed=0x98040000 tag=localnet-ctrl-lease-recovery';
  const wr = await world(t);
  const { seller } = wr;
  const profileId = seller.snapshot.profileId;
  const tradeId = await negotiate(wr, { complete: true });
  let blockHeight = 0x10;
  const origReq = seller.external.request.bind(seller.external);
  seller.external.request = async req => {
    if (req.method === 'eth_blockNumber') return `0x${blockHeight.toString(16)}`;
    if (req.method === 'eth_getBlockByNumber' && req.params?.[0] !== '0x0') {
      const hex = `0x${blockHeight.toString(16)}`;
      return { number: hex, hash: `0x${blockHeight.toString(16).padStart(64, '0')}`, timestamp: `0x${wr.chain.now.toString(16)}`, transactions: [] };
    }
    return origReq(req);
  };
  try {
    await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId }, recTag, 'seed abandoned prepared intent');
    const abandonedId = seller.snapshot.trades[0].intents.find(i => i.state === 'prepared')?.id;
    assert.ok(abandonedId, `${recTag}: prepared intent recorded before lock`);
    await runOk(seller, { type: 'profile.lock' }, recTag, 'lock with abandoned prepared intent');
    await runOk(seller, { type: 'profile.unlock', profileId, passphrase: PASS }, recTag, 'unlock with abandoned prepared intent');
    await runOk(seller, { type: 'wallet.connect' }, recTag, 'connect after abandoned unlock');
    await runErr(seller, { type: 'trade.resume', tradeId }, 'RECOVERY_SELECTION_REQUIRED', recTag, 'abandoned prepared intent blocks trade.resume');
    blockHeight += 15;
    await runOk(seller, { type: 'refresh' }, recTag, 'reconcile abandoned intent past 12-block lease');
    const expiredRec = seller.snapshot.trades[0].intents.find(i => i.id === abandonedId);
    assert.equal(expiredRec?.state, 'expired', `${recTag}: 12-block lease expiry transitions abandoned intent to expired`);
    await runOk(seller, { type: 'trade.resume', tradeId }, recTag, 'trade.resume succeeds once abandoned intent expires');
    await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId }, recTag, 'successor review.prepare succeeds');
    assert.ok(
      seller.snapshot.review?.fields.some(f => f.label === 'Supersedes reconciled intent' && f.value === abandonedId),
      `${recTag}: successor review carries exact Supersedes reconciled intent field`,
    );
    await runOk(seller, { type: 'review.cancel' }, recTag, 'cancel successor review');
  } finally {
    seller.external.request = origReq;
  }
});

async function runStatefulControllerFuzzer(t, fuzzSeed) {
  const rng = mulberry32(fuzzSeed);
  const fTag = `seed=0x${fuzzSeed.toString(16)} tag=localnet-ctrl-fuzz`;
  const w = await world(t);
  const { seller } = w;
  const profileId = seller.snapshot.profileId;
  const tradeId = await negotiate(w, { complete: true });

  let lastBackup = {
    bytes: (await runOk(seller, { type: 'backup.export' }, fTag, 'initial fuzz export')).backupBytes,
    revision: seller.store.rows.get(profileId).revision,
  };
  const stats = {
    status: 0, lock: 0, unlock: 0, refresh: 0, export: 0, exportLocked: 0,
    verifyOk: 0, verifyMismatch: 0, verifyLocked: 0, verifyPending: 0,
    connect: 0, chatSend: 0, reviewPrepare: 0, reviewCancel: 0, walletEventClearedReview: 0, unknown: 0,
  };
  let isUnlocked = seller.snapshot.phase === 'ready';
  let walletConnected = seller.snapshot.wallet !== null;
  let hasReview = seller.snapshot.review !== null;
  let tradeNeedsResume = false;
  let everPreparedFund = false;

  for (let step = 0; step < 64; step++) {
    await until(() => seller.snapshot.phase !== 'working', 'not working before fuzz step');
    const r = rng();
    let res;
    if (r < 0.07) {
      stats.status++;
      res = await seller.controller.dispatch({ type: 'status' });
      assert.equal(res.ok, true, `${fTag} step=${step}: status ok`);
    } else if (r < 0.14) {
      stats.lock++;
      if (isUnlocked && hasReview) {
        await runOk(seller, { type: 'review.cancel' }, `${fTag} step=${step}`, 'cancel live review before lock');
        hasReview = false;
      }
      res = await seller.controller.dispatch({ type: 'profile.lock' });
      assert.equal(res.ok, true, `${fTag} step=${step}: lock ok`);
      isUnlocked = false;
      walletConnected = false;
      hasReview = false;
      tradeNeedsResume = true;
    } else if (r < 0.21) {
      stats.unlock++;
      if (isUnlocked && hasReview) {
        await runOk(seller, { type: 'review.cancel' }, `${fTag} step=${step}`, 'cancel live review before re-unlock');
        hasReview = false;
      }
      res = await seller.controller.dispatch({ type: 'profile.unlock', profileId, passphrase: PASS });
      assert.equal(res.ok, true, `${fTag} step=${step}: unlock ok`);
      isUnlocked = true;
      walletConnected = false;
      hasReview = false;
      tradeNeedsResume = true;
    } else if (r < 0.28) {
      stats.refresh++;
      res = await seller.controller.dispatch({ type: 'refresh' });
      assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: refresh matches lock state`);
      if (!isUnlocked) assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked refresh -> LOCKED`);
    } else if (r < 0.36) {
      stats.export++;
      res = await seller.controller.dispatch({ type: 'backup.export' });
      assert.equal(res.ok, isUnlocked, `${fTag} step=${step}: backup.export matches lock state`);
      if (isUnlocked) {
        const row = seller.store.rows.get(profileId);
        assertBackupMatchesRow(res.backupBytes, row, `${fTag} step=${step}`);
        lastBackup = { bytes: res.backupBytes, revision: row.revision };
      } else {
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked export -> LOCKED`);
      }
    } else if (r < 0.43) {
      stats.exportLocked++;
      res = await seller.controller.dispatch({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
      assert.equal(res.ok, !isUnlocked, `${fTag} step=${step}: exportLocked inverse of lock state`);
      if (isUnlocked) {
        assert.equal(res.code, 'UNAUTHORIZED', `${fTag} step=${step}: unlocked exportLocked -> UNAUTHORIZED`);
      } else {
        assert.equal(res.backupAuthentication, 'not-checked', `${fTag} step=${step}: locked exportLocked not-checked`);
        assertBackupMatchesRow(res.backupBytes, seller.store.rows.get(profileId), `${fTag} step=${step}`);
      }
    } else if (r < 0.56) {
      const buf = new Uint8Array(lastBackup.bytes);
      const rowBefore = seller.store.rows.get(profileId);
      res = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: buf, passphrase: PASS });
      assert.equal(buf.every(b => b === 0), true, `${fTag} step=${step}: verify zeroes caller bytes`);
      assert.equal(seller.store.rows.get(profileId).revision, rowBefore.revision, `${fTag} step=${step}: verify writes 0 vault commits`);
      if (!isUnlocked) {
        stats.verifyLocked++;
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked verify -> LOCKED`);
      } else if (hasReview) {
        stats.verifyPending++;
        assert.equal(res.code, 'REVIEW_PENDING', `${fTag} step=${step}: active review verify -> REVIEW_PENDING`);
      } else if (lastBackup.revision === rowBefore.revision) {
        stats.verifyOk++;
        assert.equal(res.ok, true, `${fTag} step=${step}: current backup verifies ok`);
        const { envelopeSha256, backupSha256 } = assertBackupMatchesRow(lastBackup.bytes, rowBefore, `${fTag} step=${step}:verify`);
        assert.deepEqual(res.backupVerification, {
          profileId,
          revision: rowBefore.revision,
          scope: 'complete-profile-v1',
          envelopeSha256,
          backupSha256,
        }, `${fTag} step=${step}: exact 5-field backupVerification receipt`);
      } else {
        stats.verifyMismatch++;
        assert.equal(res.code, 'BACKUP_MISMATCH', `${fTag} step=${step}: stale backup -> BACKUP_MISMATCH`);
        assert.equal(res.snapshot.phase, 'ready', `${fTag} step=${step}: BACKUP_MISMATCH keeps session ready`);
      }
    } else if (r < 0.64) {
      stats.connect++;
      if (isUnlocked) {
        res = await runOk(seller, { type: 'wallet.connect' }, `${fTag} step=${step}`, 'wallet.connect');
        walletConnected = true;
      } else {
        res = await seller.controller.dispatch({ type: 'wallet.connect' });
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked wallet.connect -> LOCKED`);
      }
    } else if (r < 0.73) {
      // Real vault-mutating action across any lock/unlock cycle: encrypted NIP-17 chat bumps vault revision -> triggers BACKUP_MISMATCH!
      stats.chatSend++;
      const suffix = randHex(rng, 4);
      if (isUnlocked) {
        const revBefore = seller.store.rows.get(profileId).revision;
        res = await runOk(seller, { type: 'chat.send', tradeId, text: `fuzz-${step}-${suffix}` }, `${fTag} step=${step}`, 'chat.send');
        assert.ok(seller.store.rows.get(profileId).revision > revBefore, `${fTag} step=${step}: chat.send bumps vault revision`);
      } else {
        res = await seller.controller.dispatch({ type: 'chat.send', tradeId, text: `locked-${suffix}` });
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked chat.send -> LOCKED`);
      }
    } else if (r < 0.81) {
      // Real vault-mutating action: prepare fund review (or verify PEER_REACCEPTANCE_REQUIRED when restored after a prior cancelled fund intent)
      stats.reviewPrepare++;
      if (!isUnlocked) {
        res = await seller.controller.dispatch({ type: 'review.prepare', action: 'fund', tradeId });
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked review.prepare -> LOCKED`);
      } else {
        if (!walletConnected) {
          await runOk(seller, { type: 'wallet.connect' }, `${fTag} step=${step}`, 'connect before prepare');
          walletConnected = true;
        }
        if (tradeNeedsResume && !everPreparedFund) {
          await runOk(seller, { type: 'trade.resume', tradeId }, `${fTag} step=${step}`, 'resume before first fund prepare');
          tradeNeedsResume = false;
        }
        if (tradeNeedsResume && everPreparedFund) {
          res = await runErr(seller, { type: 'review.prepare', action: 'fund', tradeId }, 'PEER_REACCEPTANCE_REQUIRED', `${fTag} step=${step}`, 'unresumed restored trade blocks fund prepare');
          hasReview = false;
        } else {
          res = await runOk(seller, { type: 'review.prepare', action: 'fund', tradeId }, `${fTag} step=${step}`, 'review.prepare fund');
          hasReview = true;
          everPreparedFund = true;
        }
      }
    } else if (r < 0.88) {
      stats.reviewCancel++;
      if (!isUnlocked) {
        res = await seller.controller.dispatch({ type: 'review.cancel' });
        assert.equal(res.code, 'LOCKED', `${fTag} step=${step}: locked review.cancel -> LOCKED`);
      } else {
        res = await runOk(seller, { type: 'review.cancel' }, `${fTag} step=${step}`, 'review.cancel');
        hasReview = false;
      }
    } else if (r < 0.94) {
      const hadLiveReview = isUnlocked && hasReview;
      const revBefore = hadLiveReview ? seller.store.rows.get(profileId).revision : 0;
      seller.external.emit('accountsChanged', ['0x8888888888888888888888888888888888888888']);
      walletConnected = false;
      hasReview = false;
      if (hadLiveReview) stats.walletEventClearedReview++;
      const snap = seller.snapshot;
      assert.equal(snap.wallet, null, `${fTag} step=${step}: accountsChanged clears wallet`);
      assert.equal(snap.review, null, `${fTag} step=${step}: accountsChanged clears review`);
      if (hadLiveReview) {
        // Wait for background #life.walletChanged(null) durable prepared-intent cancel commit before subsequent commands
        await until(() => seller.store.rows.get(profileId).revision > revBefore, 'walletChanged prepared cancel commit');
      }
      res = { snapshot: seller.snapshot };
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
    assert.equal(
      res.snapshot.wallet?.account ?? null,
      isUnlocked && walletConnected ? w.addresses[0] : null,
      `${fTag} step=${step}: wallet matches model`,
    );
    assert.equal(res.snapshot.review !== null, isUnlocked && hasReview, `${fTag} step=${step}: review presence matches model`);
  }

  // Guarantee ZERO dead composite branches across seeds (verifyOk, verifyMismatch, verifyPending, walletEventClearedReview)
  if (stats.verifyOk === 0) {
    if (!isUnlocked) {
      await runOk(seller, { type: 'profile.unlock', profileId, passphrase: PASS }, fTag, 'ensure unlock for verifyOk');
      isUnlocked = true; walletConnected = false; hasReview = false; tradeNeedsResume = true;
    }
    if (hasReview) {
      await runOk(seller, { type: 'review.cancel' }, fTag, 'ensure cancel review for verifyOk');
      hasReview = false;
    }
    const exp = await runOk(seller, { type: 'backup.export' }, fTag, 'ensure fresh export for verifyOk');
    const row = seller.store.rows.get(profileId);
    lastBackup = { bytes: exp.backupBytes, revision: row.revision };
    const buf = new Uint8Array(lastBackup.bytes);
    const ver = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: buf, passphrase: PASS });
    assert.equal(buf.every(b => b === 0), true, `${fTag}: ensure verifyOk zeroes bytes`);
    assert.equal(ver.ok, true, `${fTag}: ensure verifyOk succeeds`);
    stats.verifyOk++;
  }
  if (stats.verifyMismatch === 0) {
    if (!isUnlocked) {
      await runOk(seller, { type: 'profile.unlock', profileId, passphrase: PASS }, fTag, 'ensure unlock for verifyMismatch');
      isUnlocked = true; walletConnected = false; hasReview = false; tradeNeedsResume = true;
    }
    if (hasReview) {
      await runOk(seller, { type: 'review.cancel' }, fTag, 'ensure cancel review for verifyMismatch');
      hasReview = false;
    }
    await runOk(seller, { type: 'chat.send', tradeId, text: 'ensure-stale-revision' }, fTag, 'bump revision via chat.send');
    const buf = new Uint8Array(lastBackup.bytes);
    const mis = await seller.controller.dispatch({ type: 'backup.verify', profileId, bytes: buf, passphrase: PASS });
    assert.equal(buf.every(b => b === 0), true, `${fTag}: ensure verifyMismatch zeroes bytes`);
    assert.equal(mis.code, 'BACKUP_MISMATCH', `${fTag}: ensure verifyMismatch -> BACKUP_MISMATCH`);
    stats.verifyMismatch++;
  }
  if (stats.verifyPending === 0 || stats.walletEventClearedReview === 0) {
    // If trade was locked after an earlier prepared fund intent, prepare a live review on a fresh trade or current non-restored trade
    const targetWorld = tradeNeedsResume && everPreparedFund ? await world(t) : w;
    const targetSeller = targetWorld.seller;
    const targetProfileId = targetSeller.snapshot.profileId;
    const targetTradeId = targetWorld === w ? tradeId : await negotiate(targetWorld, { complete: true });
    const targetBackup = targetWorld === w
      ? lastBackup.bytes
      : (await runOk(targetSeller, { type: 'backup.export' }, fTag, 'ensure target export')).backupBytes;
    if (targetWorld === w) {
      if (!isUnlocked) {
        await runOk(targetSeller, { type: 'profile.unlock', profileId: targetProfileId, passphrase: PASS }, fTag, 'ensure unlock');
        isUnlocked = true; walletConnected = false; hasReview = false; tradeNeedsResume = true;
      }
      if (!walletConnected) {
        await runOk(targetSeller, { type: 'wallet.connect' }, fTag, 'ensure connect');
        walletConnected = true;
      }
      if (tradeNeedsResume && !hasReview) {
        await runOk(targetSeller, { type: 'trade.resume', tradeId: targetTradeId }, fTag, 'ensure resume');
        tradeNeedsResume = false;
      }
    }
    if (!targetSeller.snapshot.review) {
      await runOk(targetSeller, { type: 'review.prepare', action: 'fund', tradeId: targetTradeId }, fTag, 'ensure live review');
    }
    if (stats.verifyPending === 0) {
      const buf = new Uint8Array(targetBackup);
      const pend = await targetSeller.controller.dispatch({ type: 'backup.verify', profileId: targetProfileId, bytes: buf, passphrase: PASS });
      assert.equal(buf.every(b => b === 0), true, `${fTag}: ensure verifyPending zeroes bytes`);
      assert.equal(pend.code, 'REVIEW_PENDING', `${fTag}: ensure verifyPending -> REVIEW_PENDING`);
      stats.verifyPending++;
    }
    if (stats.walletEventClearedReview === 0) {
      const revBefore = targetSeller.store.rows.get(targetProfileId).revision;
      targetSeller.external.emit('accountsChanged', ['0x7777777777777777777777777777777777777777']);
      assert.equal(targetSeller.snapshot.review, null, `${fTag}: guaranteed accountsChanged cleared live review`);
      await until(() => targetSeller.store.rows.get(targetProfileId).revision > revBefore, 'ensure walletChanged prepared cancel commit');
      stats.walletEventClearedReview++;
    }
  }
  for (const [key, count] of Object.entries(stats)) {
    assert.ok(count >= 1, `${fTag}: action ${key} executed (${count})`);
  }
}

test('PBT: LocalnetController stateful seeded multi-step command fuzzer (seed 0x98040001)', async t => {
  await runStatefulControllerFuzzer(t, 0x98040001);
});

test('PBT: LocalnetController stateful seeded multi-step command fuzzer (seed 0x98040002)', async t => {
  await runStatefulControllerFuzzer(t, 0x98040002);
});
