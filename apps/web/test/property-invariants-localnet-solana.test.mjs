import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2.js';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { EVENT_SIGNATURES, topicOf } from '../../../packages/wallet/localnet.ts';
import {
  LocalnetFailure,
  clearVerificationInput,
  parseManualRiskAcknowledgement,
  parseLocalnetCommand,
} from '../src/localnet/validation.ts';
import { nextErc20Approval, erc20FundingReady } from '../src/localnet/erc20-funding.ts';
import { settlementView } from '../src/localnet/settlement.ts';
import { LOCALNET_RELAY_ENDPOINT, createLocalnetRelayRoute } from '../src/localnet/relay-route.ts';
import {
  SolanaUiFailure,
  clearVerificationInput as clearSolanaVerificationInput,
  parseMigrationReview,
  parseRiskAcknowledgement,
  isLockedCommand,
  parseSolanaCommand,
} from '../src/solana-localnet/validation.ts';
import {
  SOLANA_LOCALNET_FORMAT,
  parseSolanaRpcUrl,
  solanaLocalnetConfigDocument,
  parseSolanaLocalnetConfig,
} from '../src/solana-localnet/config.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const utf8 = new TextEncoder();
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randNonZeroAddress(rng) {
  for (;;) {
    const a = `0x${randHex(rng, 40)}`;
    if (a !== ZERO_ADDRESS) return a;
  }
}

const wordFromBigInt = val => BigInt(val).toString(16).padStart(64, '0');
const wordFromAddr = addr => `000000000000000000000000${addr.slice(2)}`;

function assertLocalnetThrows(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof LocalnetFailure && err.code === code,
    `expected LocalnetFailure(${code}) (${ctx})`,
  );
}

function assertSolanaUiThrows(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof SolanaUiFailure && err.code === code,
    `expected SolanaUiFailure(${code}) (${ctx})`,
  );
}

test('PBT: EVM localnet command validation, ERC-20 approval state machine, settlementView integrity, and loopback relay-route brokerage', async () => {
  const rng = mulberry32(0x10ca0001);

  // 1) parseLocalnetCommand randomized round-trips + exact boundaries + hostile getters (0 hits).
  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x10ca0001 tag=web-localnet-cmd iter=${i}`;
    const tradeId = randHex(rng, 64);
    const reviewId = randHex(rng, 32);
    const profileId = randHex(rng, 32);
    const srcProfileId = randHex(rng, 32);
    const amount38 = i === 0 ? '9'.repeat(38) : String(randInt(rng, 1, 10_000_000));
    const currency = pick(rng, ['USD', 'EUR', 'CAD', 'GBP']);

    const adCmd = parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: amount38, currency });
    assert.deepEqual(adCmd, { type: 'ad.publish', assetId: 'eth', amountBaseUnits: amount38, currency }, `${ctx} ad.publish`);

    const offerCmd = parseLocalnetCommand({
      type: 'review.prepare',
      action: 'offer',
      sessionId: `sess-${i}`,
      fiatMinorUnits: amount38,
      fiatScale: randInt(rng, 0, 6),
      paymentInstructions: i === 0 ? 'p'.repeat(8192) : `pay-${i}`,
      acceptForSeconds: i === 0 ? 180 : i === 1 ? 1800 : randInt(rng, 180, 1800),
      escrowForSeconds: i === 0 ? 2100 : i === 1 ? 604800 : randInt(rng, 2100, 604800),
    });
    assert.equal(offerCmd.action, 'offer', `${ctx} offer prepare`);

    const riskAck = parseManualRiskAcknowledgement({
      termsHash: tradeId,
      role: i % 2 === 0 ? 'seller' : 'buyer',
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    });
    const confirmCmd = parseLocalnetCommand({ type: 'review.confirm', reviewId, manualRisk: riskAck });
    assert.deepEqual(confirmCmd.manualRisk, riskAck, `${ctx} review.confirm manualRisk`);

    if (profileId !== srcProfileId) {
      const adoptCmd = parseLocalnetCommand({
        type: 'profile.adoptRestored',
        profileId,
        sourceProfileId: srcProfileId,
        passphrase: 'valid local passphrase',
        confirmed: true,
      });
      assert.equal(adoptCmd.confirmed, true, `${ctx} profile.adoptRestored`);
    }
  }

  // Exact localnet validation negative edges, clearVerificationInput wiping, lying Uint8Array subclass, hostile getters.
  const ctxCmdE = 'seed=0x10ca00ff tag=web-localnet-cmd-edges';
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '9'.repeat(39), currency: 'USD' }), 'INVALID_INPUT', `${ctxCmdE} 39-digit amount refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '01', currency: 'USD' }), 'INVALID_INPUT', `${ctxCmdE} leading zero refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'ad.publish', assetId: 'eth', amountBaseUnits: '10', currency: 'usd' }), 'INVALID_INPUT', `${ctxCmdE} lowercase currency refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'chat.send', tradeId: 'a'.repeat(64), text: 'x'.repeat(4097) }), 'INVALID_INPUT', `${ctxCmdE} chat > 4096 refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 7, paymentInstructions: 'ok' }), 'INVALID_INPUT', `${ctxCmdE} fiatScale 7`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'x'.repeat(8193) }), 'INVALID_INPUT', `${ctxCmdE} paymentInstructions 8193`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'ok', acceptForSeconds: 179 }), 'INVALID_INPUT', `${ctxCmdE} acceptForSeconds 179`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'ok', acceptForSeconds: 1801 }), 'INVALID_INPUT', `${ctxCmdE} acceptForSeconds 1801`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'ok', escrowForSeconds: 2099 }), 'INVALID_INPUT', `${ctxCmdE} escrowForSeconds 2099`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'review.prepare', action: 'offer', sessionId: 's', fiatMinorUnits: '10', fiatScale: 2, paymentInstructions: 'ok', escrowForSeconds: 604801 }), 'INVALID_INPUT', `${ctxCmdE} escrowForSeconds 604801`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'profile.adoptRestored', profileId: 'a'.repeat(32), sourceProfileId: 'a'.repeat(32), passphrase: 'valid local passphrase', confirmed: true }), 'INVALID_INPUT', `${ctxCmdE} same profileId refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'profile.adoptRestored', profileId: 'a'.repeat(32), sourceProfileId: 'b'.repeat(32), passphrase: 'valid local passphrase', confirmed: false }), 'INVALID_INPUT', `${ctxCmdE} unconfirmed adopt refused`);
  assertLocalnetThrows(() => parseLocalnetCommand({ type: 'unknown.op' }), 'UNSUPPORTED_COMMAND', `${ctxCmdE} unknown command`);

  // backup.verify lying byteLength subclass & clearVerificationInput zeroing.
  class LyingBackup extends Uint8Array {
    get byteLength() { return 16; }
  }
  assertLocalnetThrows(
    () => parseLocalnetCommand({
      type: 'backup.verify',
      profileId: 'a'.repeat(32),
      passphrase: 'valid local passphrase',
      bytes: new LyingBackup(MAX_BACKUP_BYTES + 1),
    }),
    'INVALID_INPUT',
    `${ctxCmdE} lying backup.verify byteLength caught`,
  );
  const verifyBuf = new Uint8Array([1, 2, 3, 4]);
  clearVerificationInput({ type: 'backup.verify', bytes: verifyBuf });
  assert.equal(verifyBuf.every(b => b === 0), true, `${ctxCmdE} clearVerificationInput wiped`);
  const otherBuf = new Uint8Array([9, 8, 7]);
  clearVerificationInput({ type: 'backup.restore', bytes: otherBuf });
  assert.deepEqual(otherBuf, new Uint8Array([9, 8, 7]), `${ctxCmdE} non-backup.verify buffer untouched`);

  let getterHits = 0;
  const hostileCmd = { type: 'chat.send', tradeId: 'a'.repeat(64) };
  Object.defineProperty(hostileCmd, 'text', { enumerable: true, get() { getterHits++; return 'hi'; } });
  assertLocalnetThrows(() => parseLocalnetCommand(hostileCmd), 'INVALID_INPUT', `${ctxCmdE} getter command`);
  assert.equal(getterHits, 0, `${ctxCmdE} zero getter hits`);

  // 2) nextErc20Approval & erc20FundingReady algebraic oracle across 60 random BigInt tuples!
  for (let i = 0; i < 60; i++) {
    const ctx = `seed=0x10ca0001 tag=web-erc20-approval iter=${i}`;
    const amount = (BigInt(randInt(rng, 1, 1000)) * 10n ** 18n).toString();
    const allowance = pick(rng, ['0', amount, (BigInt(amount) + 1n).toString(), (BigInt(amount) - 1n).toString()]);
    const balance = pick(rng, ['0', (BigInt(amount) - 1n).toString(), amount, (BigInt(amount) + 100n).toString()]);
    const settled = rng() < 0.7;
    const state = { allowanceBaseUnits: allowance, balanceBaseUnits: balance, settled };

    const expectedReady = settled && allowance === amount && BigInt(balance) >= BigInt(amount);
    const expectedNext =
      !settled || BigInt(balance) < BigInt(amount) || allowance === amount
        ? null
        : allowance === '0' ? amount : '0';
    assert.equal(erc20FundingReady(amount, state), expectedReady, `${ctx} erc20FundingReady oracle`);
    assert.equal(nextErc20Approval(amount, state), expectedNext, `${ctx} nextErc20Approval oracle (reset-to-0 before non-exact)`);
  }

  // 3) settlementView across released/refunded with & without PayoutDeferred + previous-block consistency invariants!
  for (let i = 0; i < 16; i++) {
    const ctx = `seed=0x10ca0001 tag=web-settlement-view iter=${i}`;
    const isRelease = i % 2 === 0;
    const deferred = i % 4 < 2;
    const tradeId = randHex(rng, 64);
    const escrow = randNonZeroAddress(rng);
    const seller = randNonZeroAddress(rng);
    let buyer = randNonZeroAddress(rng);
    while (buyer === seller) buyer = randNonZeroAddress(rng);
    const token = i % 3 === 0 ? ZERO_ADDRESS : randNonZeroAddress(rng);
    const amount = String(randInt(rng, 100, 10_000_000));
    const recipient = isRelease ? buyer : seller;
    const payer = isRelease ? seller : randNonZeroAddress(rng);

    const trade = { id: tradeId, state: isRelease ? 'released' : 'refunded', escrow, seller, buyer, token, amount };
    const exitLog = isRelease
      ? {
          address: escrow,
          topics: [`0x${topicOf(EVENT_SIGNATURES.Released)}`, `0x${tradeId}`, `0x${wordFromAddr(buyer)}`],
          data: `0x${wordFromAddr(token)}${wordFromBigInt(amount)}`,
        }
      : {
          address: escrow,
          topics: [`0x${topicOf(EVENT_SIGNATURES.Refunded)}`, `0x${tradeId}`, `0x${wordFromAddr(seller)}`, `0x${wordFromAddr(payer)}`],
          data: `0x${wordFromAddr(token)}${wordFromBigInt(amount)}`,
        };
    const deferredLog = {
      address: escrow,
      topics: [`0x${topicOf(EVENT_SIGNATURES.PayoutDeferred)}`, `0x${tradeId}`, `0x${wordFromAddr(recipient)}`],
      data: `0x${wordFromAddr(token)}${wordFromBigInt(amount)}`,
    };
    const txHash = `0x${randHex(rng, 64)}`;
    const blkHash = `0x${randHex(rng, 64)}`;
    const obsHash1 = `0x${randHex(rng, 64)}`;
    const obsHash2 = `0x${randHex(rng, 64)}`;
    const evidence = {
      transactionHash: txHash,
      payer,
      blockHash: blkHash,
      height: '100',
      anchor: { height: '105', hash: obsHash1, timestampSeconds: '2000', codeKeccak256: 'a'.repeat(64) },
      feeWei: '21000',
      aggregateCredit: deferred ? amount : '0',
      logs: deferred ? [exitLog, deferredLog] : [exitLog],
    };

    const view1 = settlementView(trade, evidence);
    assert.equal(Object.isFrozen(view1), true, `${ctx} frozen`);
    assert.equal(view1.deferred, deferred, `${ctx} deferred flag`);
    assert.equal(view1.recipient, recipient, `${ctx} recipient`);

    // Same observedBlock with changed aggregateCredit MUST fail INTEGRITY_FAILURE!
    assertLocalnetThrows(
      () => settlementView(trade, { ...evidence, aggregateCredit: '99999999' }, view1),
      'INTEGRITY_FAILURE',
      `${ctx} credit change at identical observedBlock refused`,
    );
    // Later observedBlock with changed aggregateCredit MUST succeed!
    const view2 = settlementView(
      trade,
      { ...evidence, aggregateCredit: '0', anchor: { ...evidence.anchor, height: '106', hash: obsHash2 } },
      view1,
    );
    assert.equal(view2.aggregateCredit, '0', `${ctx} credit update at later observedBlock accepted`);
    // Wrong payer on release or wrong caller on refund MUST fail INTEGRITY_FAILURE!
    assertLocalnetThrows(
      () => settlementView(trade, { ...evidence, payer: randNonZeroAddress(rng) }),
      'INTEGRITY_FAILURE',
      `${ctx} mismatched payer refused`,
    );
  }

  // 4) createLocalnetRelayRoute: exact 8-slot permit+scope cap, single-use permit, single-use scope.run, URL isolation, dispose.
  {
    const ctx = 'seed=0x10ca0002 tag=web-relay-route';
    let live = true;
    const connectedUrls = [];
    const route = createLocalnetRelayRoute('ws://127.0.0.1:7777/', () => live, (url, signal) => {
      connectedUrls.push(url);
      return { url, signal };
    });
    assert.throws(() => createLocalnetRelayRoute('ws://127.0.0.1:7777', () => true, () => ({})), /LOCALNET_RELAY_URL/, `${ctx} non-canonical missing slash refused`);
    assert.throws(() => createLocalnetRelayRoute('ws://localhost:7777/', () => true, () => ({})), /LOCALNET_RELAY_URL/, `${ctx} localhost name refused`);
    assert.throws(() => createLocalnetRelayRoute('wss://127.0.0.1:7777/', () => true, () => ({})), /LOCALNET_RELAY_URL/, `${ctx} wss scheme refused`);
    try {
      assert.equal(route.broker.authorize({ channel: 'http', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong channel`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'other', method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong endpoint`);

      // Fill exact 8 permit+scope ceiling -> 9th returns LIMIT_EXCEEDED!
      const permits = Array.from({ length: 8 }, () =>
        route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }),
      );
      assert.equal(permits.every(p => typeof p === 'object' && Object.isFrozen(p)), true, `${ctx} 8 permits issued`);
      assert.equal(
        route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'publish' }),
        'LIMIT_EXCEEDED',
        `${ctx} 9th permit refused LIMIT_EXCEEDED`,
      );

      // Capture permit[0] with wrong expectedURL -> INVALID_ENDPOINT (and consumes permit[0]!).
      assert.equal(route.broker.capture(permits[0], { expectedURL: 'wss://evil.invalid/relay' }), 'INVALID_ENDPOINT', `${ctx} wrong expectedURL`);
      assert.equal(route.broker.capture(permits[0], { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} permit single-use`);

      // Capture permit[1] cleanly -> scope.run succeeds once, 2nd run returns CANCELLED!
      const scope = route.broker.capture(permits[1], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      assert.equal(typeof scope, 'object', `${ctx} valid scope captured`);
      assert.deepEqual(await scope.run(async () => 42), { ok: true, value: 42 }, `${ctx} first scope.run ok`);
      assert.deepEqual(await scope.run(async () => 43), { ok: false, error: 'CANCELLED' }, `${ctx} second scope.run refused`);

      // connect() maps ONLY LOCALNET_RELAY_ENDPOINT.url -> loopback destination, refusing foreign URLs!
      const ac = new AbortController();
      route.connect(LOCALNET_RELAY_ENDPOINT.url, ac.signal);
      assert.deepEqual(connectedUrls, ['ws://127.0.0.1:7777/'], `${ctx} mapped to loopback destination`);
      assert.throws(() => route.connect('wss://attacker.invalid/', ac.signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} foreign URL refused`);

      // dispose() aborts live scopes and cancels future authorize().
      route.dispose();
      assert.equal(scope.signal.aborted, true, `${ctx} dispose aborted scope`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' }), 'CANCELLED', `${ctx} post-dispose authorize CANCELLED`);
    } finally {
      route.dispose();
    }
  }
});

test('PBT: Solana localnet command/migration/risk validation and config/RPC parsing enforce D5 finality, ReleaseEnabled=0, loopback isolation, and zero-getter reflection', async () => {
  const rng = mulberry32(0x501e0001);

  // 1) isLockedCommand exact partition & randomized parseSolanaCommand / parseMigrationReview / parseRiskAcknowledgement.
  const lockedSet = new Set(['status', 'profile.lock', 'backup.exportLocked']);
  for (const cmdType of ['status', 'profile.lock', 'backup.exportLocked', 'refresh', 'review.cancel', 'backup.export', 'backup.verify', 'backup.restore', 'profile.create', 'profile.unlock', 'recovery.import', 'review.prepare', 'review.confirm']) {
    assert.equal(isLockedCommand(cmdType), lockedSet.has(cmdType), `seed=0x0 tag=web-sol-locked type=${cmdType}`);
  }

  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x501e0001 tag=web-sol-cmd iter=${i}`;
    const tradeId = randHex(rng, 64);
    const shortId = randHex(rng, 32);
    const binding = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId };
    const recCount = i === 0 ? 0 : i === 1 ? 32 : randInt(rng, 0, 32);
    const rev = parseMigrationReview({
      id: shortId,
      expiresAtMs: randInt(rng, 1, 1_000_000),
      binding,
      revision: recCount + randInt(rng, 0, 50),
      recordCount: recCount,
      fromVersion: 1,
      toVersion: 2,
      requiresUpgradedReader: true,
    });
    assert.equal(Object.isFrozen(rev), true, `${ctx} migration review frozen`);
    assert.equal(rev.recordCount, recCount, `${ctx} recordCount`);

    const ack = parseRiskAcknowledgement({
      termsHash: tradeId,
      role: i % 2 === 0 ? 'seller' : 'buyer',
      disclosureVersion: 'manual-v1',
      sellerWithholdingAcknowledged: true,
      railReversibilityAcknowledged: true,
      deadlineRiskAcknowledged: true,
    });
    assert.equal(Object.isFrozen(ack), true, `${ctx} risk ack frozen`);

    const maxRent = i === 0 ? '0' : i === 1 ? '9'.repeat(16) : String(randInt(rng, 1, 1_000_000));
    const intentBytes = new Uint8Array(32);
    for (let k = 0; k < 32; k++) intentBytes[k] = Math.floor(rng() * 256);
    const intentId = Buffer.from(intentBytes).toString('base64url');
    const prep = parseSolanaCommand({
      type: 'review.prepare',
      tradeId,
      action: pick(rng, ['release', 'refund', 'payout']),
      fiatReceiptConfirmed: i % 2 === 0,
      maxRentTopUpLamports: maxRent,
      rebuildOf: { binding, generation: randInt(rng, 1, 20), originProfileId: shortId, intentId },
    });
    assert.equal(prep.tradeId, tradeId, `${ctx} review.prepare tradeId`);
    assert.equal(prep.maxRentTopUpLamports, maxRent, `${ctx} maxRentTopUpLamports`);
  }

  // Exact Solana UI validation boundaries, lying Uint8Array subclass, clearVerificationInput, hostile getters.
  const ctxSolE = 'seed=0x501e00ff tag=web-sol-cmd-edges';
  const tid = 'a'.repeat(64);
  const sid = 'b'.repeat(32);
  const validIntentId = Buffer.alloc(32, 0x5a).toString('base64url');
  const solBind = { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId: tid };
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'release', maxRentTopUpLamports: '9'.repeat(17) }), 'INVALID_INPUT', `${ctxSolE} 17-digit rent refused`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'release', maxRentTopUpLamports: '01' }), 'INVALID_INPUT', `${ctxSolE} leading-zero rent refused`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'review.prepare', tradeId: tid, action: 'fund' }), 'UNSUPPORTED_COMMAND', `${ctxSolE} unsupported review.prepare action`);
  assertSolanaUiThrows(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId: tid,
      action: 'release',
      rebuildOf: { binding: { ...solBind, tradeId: 'c'.repeat(64) }, generation: 1, originProfileId: sid, intentId: validIntentId },
    }),
    'INVALID_INPUT',
    `${ctxSolE} rebuildOf mismatched tradeId refused`,
  );
  assertSolanaUiThrows(
    () => parseSolanaCommand({
      type: 'review.prepare',
      tradeId: tid,
      action: 'release',
      rebuildOf: { binding: solBind, generation: 1, originProfileId: sid, intentId: 'not-a-32-byte-base64url-id' },
    }),
    'INVALID_INPUT',
    `${ctxSolE} rebuildOf bad intentId refused`,
  );
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'funding.proposal.import', text: 'x'.repeat(4097) }), 'INVALID_INPUT', `${ctxSolE} proposal > 4096`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'recovery.import', text: 'x'.repeat(16385), role: 'buyer' }), 'INVALID_INPUT', `${ctxSolE} recovery > 16384`);
  assertSolanaUiThrows(() => parseMigrationReview({ id: sid, expiresAtMs: 1, binding: solBind, revision: 33, recordCount: 33, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true }), 'INVALID_INPUT', `${ctxSolE} recordCount 33 > 32`);
  assertSolanaUiThrows(() => parseMigrationReview({ id: sid, expiresAtMs: 1, binding: solBind, revision: 4, recordCount: 5, fromVersion: 1, toVersion: 2, requiresUpgradedReader: true }), 'INVALID_INPUT', `${ctxSolE} revision < recordCount`);
  assertSolanaUiThrows(() => parseSolanaCommand({ type: 'unknown.solana.op' }), 'UNSUPPORTED_COMMAND', `${ctxSolE} unknown command`);

  class LyingSolBackup extends Uint8Array {
    get byteLength() { return 8; }
  }
  assertSolanaUiThrows(
    () => parseSolanaCommand({ type: 'backup.restore', bytes: new LyingSolBackup(MAX_BACKUP_BYTES + 1), sourcePassphrase: 'p', destinationPassphrase: 'q' }),
    'INVALID_INPUT',
    `${ctxSolE} lying backup.restore byteLength caught`,
  );
  const solVerifyBuf = new Uint8Array([4, 5, 6]);
  clearSolanaVerificationInput({ type: 'backup.verify', bytes: solVerifyBuf });
  assert.equal(solVerifyBuf.every(b => b === 0), true, `${ctxSolE} solana clearVerificationInput wiped`);

  let solGetterHits = 0;
  const hostileSol = { type: 'recovery.export' };
  Object.defineProperty(hostileSol, 'tradeId', { enumerable: true, get() { solGetterHits++; return tid; } });
  assertSolanaUiThrows(() => parseSolanaCommand(hostileSol), 'INVALID_INPUT', `${ctxSolE} getter solana command`);
  assert.equal(solGetterHits, 0, `${ctxSolE} zero getter hits`);

  // 2) parseSolanaRpcUrl + solanaLocalnetConfigDocument + parseSolanaLocalnetConfig across randomized ports & margins!
  const GENESIS = 'EETubP5AKHgjPAhz8mQxh4knaXwvoSLb7o1FzR8NVDuU';
  const PROG = '7q2EChqznfQea58ZfUvBzRd97Bc28kwHaey1tYy7ADjq';
  for (let i = 0; i < 12; i++) {
    const ctx = `seed=0x501e0001 tag=web-sol-config iter=${i}`;
    const port = i === 0 ? 1 : i === 1 ? 65535 : randInt(rng, 1024, 65000);
    const rpcUrl = `http://127.0.0.1:${port}/`;
    const parsedUrl = parseSolanaRpcUrl(rpcUrl);
    assert.deepEqual(parsedUrl, { url: rpcUrl, origin: `http://127.0.0.1:${port}` }, `${ctx} rpcUrl exact`);
    assert.equal(Object.isFrozen(parsedUrl), true, `${ctx} rpcUrl frozen`);

    const subMargin = i === 0 ? '0' : i === 1 ? '3600' : String(randInt(rng, 1, 3600));
    const relMargin = i === 0 ? '0' : i === 1 ? '604800' : String(randInt(rng, 1, 604800));
    const registryJson = JSON.stringify({
      version: 1,
      releaseId: `sol-pbt-${i}`,
      networks: [{
        id: 'solana-localnet',
        chain: 'solana',
        chainIdentity: GENESIS,
        genesisHash: GENESIS,
        environment: 'local',
        endpoints: [{ id: 'local-rpc', url: rpcUrl }],
        finality: { kind: 'solana-commitment', commitment: 'finalized' },
        assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
        deployments: [{
          id: 'escrow-v1',
          address: PROG,
          protocolVersion: 1,
          artifactSha256: 'ab'.repeat(32),
          runtime: { kind: 'solana-program', programDataSha256: 'cd'.repeat(32), upgradeAuthority: null },
          supportedAssetIds: ['sol'],
        }],
      }],
    });
    const registrySha256 = Buffer.from(sha256(utf8.encode(registryJson))).toString('hex');
    const doc = solanaLocalnetConfigDocument({
      ...(i % 2 === 0 ? { registryJson } : { registryBytes: utf8.encode(registryJson) }),
      registrySha256,
      rpcUrl,
      margins: { submitMarginSeconds: subMargin, releaseMarginSeconds: relMargin },
    });
    assert.equal(doc.format, SOLANA_LOCALNET_FORMAT, `${ctx} format`);
    assert.equal(doc.ReleaseEnabled, 0, `${ctx} doc ReleaseEnabled=0`);
    const cfg = await parseSolanaLocalnetConfig(doc);
    assert.equal(cfg.ReleaseEnabled, 0, `${ctx} cfg ReleaseEnabled=0`);
    assert.equal(cfg.rpcOrigin, `http://127.0.0.1:${port}`, `${ctx} rpcOrigin`);
    assert.deepEqual(cfg.margins, { submitMarginSeconds: subMargin, releaseMarginSeconds: relMargin }, `${ctx} margins`);
    assert.equal(Object.isFrozen(cfg), true, `${ctx} cfg frozen`);

    // ReleaseEnabled !== 0, wrong digest, or margin overflow refused!
    await assert.rejects(
      () => parseSolanaLocalnetConfig({ ...doc, ReleaseEnabled: 1 }),
      /SOLANA_LOCALNET_CONFIG_INVALID/,
      `${ctx} ReleaseEnabled=1 refused`,
    );
    await assert.rejects(
      () => parseSolanaLocalnetConfig({ ...doc, registrySha256: '0'.repeat(64) }),
      /SOLANA_LOCALNET_CONFIG_INVALID/,
      `${ctx} wrong registrySha256 refused`,
    );
  }

  // Exact RPC URL and margin boundary refusals.
  for (const badUrl of [
    'http://127.0.0.1:0/',
    'http://127.0.0.1:100000/',
    'http://localhost:8899/',
    'https://127.0.0.1:8899/',
    'http://127.0.0.1:8899',
    'http://127.0.0.1:8899/rpc',
    'http://[::1]:8899/',
    'http://127.0.0.1:8899/?q=1',
  ]) {
    assert.throws(() => parseSolanaRpcUrl(badUrl), /SOLANA_LOCALNET_CONFIG_INVALID/, `${ctxSolE} badUrl=${badUrl}`);
  }
  // 5-digit port > 65535 (e.g. 65536..99999) passes the port-length regex and fails closed inside `new URL(input)` with TypeError.
  for (const overPortUrl of ['http://127.0.0.1:65536/', 'http://127.0.0.1:99999/']) {
    assert.throws(() => parseSolanaRpcUrl(overPortUrl), TypeError, `${ctxSolE} overPortUrl=${overPortUrl} fails closed`);
  }
  const baseOpt = {
    registryJson: '{}',
    registrySha256: 'a'.repeat(64),
    rpcUrl: 'http://127.0.0.1:8899/',
  };
  assert.throws(
    () => solanaLocalnetConfigDocument({ ...baseOpt, margins: { submitMarginSeconds: '3601', releaseMarginSeconds: '0' } }),
    /SOLANA_LOCALNET_CONFIG_INVALID/,
    `${ctxSolE} submitMargin 3601 refused`,
  );
  assert.throws(
    () => solanaLocalnetConfigDocument({ ...baseOpt, margins: { submitMarginSeconds: '0', releaseMarginSeconds: '604801' } }),
    /SOLANA_LOCALNET_CONFIG_INVALID/,
    `${ctxSolE} releaseMargin 604801 refused`,
  );
});
