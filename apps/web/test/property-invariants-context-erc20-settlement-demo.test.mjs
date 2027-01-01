import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  BUYER_PAYMENT_CUTOFF_SECONDS,
  encodeCapabilities,
  encodePrivateAgreement,
  reviewTermsBytes,
} from '../../../packages/domain/index.ts';
import {
  EVENT_SIGNATURES,
  EvmEscrowError,
  NATIVE_PAYMENT_PREFLIGHT_LIMITS,
  topicOf,
} from '../../../packages/wallet/localnet.ts';
import { parseRegistryBytes } from '../../../packages/schemas/index.ts';
import {
  erc20FundingReady,
  nextErc20Approval,
  readErc20FundingState,
} from '../src/localnet/erc20-funding.ts';
import { settlementView } from '../src/localnet/settlement.ts';
import { paymentLifetimeMs, paymentRemainingMs } from '../src/localnet/payment.ts';
import { LOCALNET_RELAY_ENDPOINT, createLocalnetRelayRoute } from '../src/localnet/relay-route.ts';
import { createLocalnetWalletBridge } from '../src/localnet/wallet-bridge.ts';
import { LocalnetFailure } from '../src/localnet/validation.ts';
import {
  SYNTHETIC_SAMPLES,
  freshCoreNativeDocument,
  syntheticDemoSource,
} from '../src/demo/synthetic-local.ts';
import {
  SYNTHETIC_REGISTRY_JSON,
  SYNTHETIC_REGISTRY_SHA256,
} from '../src/demo/synthetic-data.ts';
import { createNativeContextObservers } from '../src/context-adapters/observations.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const utf8 = new TextEncoder();
const HEX = '0123456789abcdef';
const ZERO_ADDR = `0x${'0'.repeat(40)}`;
const FIXED_NOW = 1_700_000_000;
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function distinctHex(rng, notEqual, length) {
  for (;;) {
    const candidate = randHex(rng, length);
    if (candidate !== notEqual) return candidate;
  }
}

function randNonZeroAddr(rng) {
  for (;;) {
    const addr = `0x${randHex(rng, 40)}`;
    if (addr !== ZERO_ADDR) return addr;
  }
}

function padAddrTopic(addr) {
  return `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
}

function padUintWord(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function padAddrWord(addr) {
  return addr.slice(2).toLowerCase().padStart(64, '0');
}

const sha256Hex = bytes => Buffer.from(sha256(bytes)).toString('hex');

async function assertLocalnetRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof LocalnetFailure && err.code === code, ctx);
}

test('PBT: localnet ERC-20 funding, settlementView, payment deadlines, relay-route, and wallet-bridge invariants', async () => {
  // 1) erc20-funding.ts: nextErc20Approval / erc20FundingReady / readErc20FundingState
  {
    const rng = mulberry32(0x5c010001);
    const ctx = 'seed=0x5c010001 tag=web-erc20-funding';
    for (let i = 0; i < 40; i++) {
      const amount = BigInt(randInt(rng, 1, 1_000_000_000));
      const balance = i % 4 === 0 ? amount - 1n : i % 4 === 1 ? amount : amount + BigInt(randInt(rng, 1, 10_000));
      const allowance = i % 5 === 0 ? 0n : i % 5 === 1 ? amount : i % 5 === 2 ? amount + 1n : amount > 1n ? amount - 1n : 2n;
      const settled = i % 3 !== 0;
      const state = { allowanceBaseUnits: allowance.toString(), balanceBaseUnits: balance.toString(), settled };

      const ready = erc20FundingReady(amount.toString(), state);
      assert.equal(ready, settled && allowance === amount && balance >= amount, `${ctx} iter=${i} erc20FundingReady exact spec`);

      const next = nextErc20Approval(amount.toString(), state);
      const expectedNext = !settled || balance < amount || allowance === amount
        ? null
        : allowance === 0n ? amount.toString() : '0';
      assert.equal(next, expectedNext, `${ctx} iter=${i} nextErc20Approval exact spec`);
      assert.ok(next === null || next === '0' || next === amount.toString(), `${ctx} iter=${i} only 0 or exact principal proposed`);
    }

    const genesisHash = `0x${randHex(rng, 64)}`;
    const anchorHash = `0x${randHex(rng, 64)}`;
    const latestHash = `0x${distinctHex(rng, anchorHash.slice(2), 64)}`;
    const token = randNonZeroAddr(rng);
    const seller = randNonZeroAddr(rng);
    const spender = randNonZeroAddr(rng);
    const anchor = { height: '10', hash: anchorHash, timestampSeconds: '1700000010' };
    const expectedAllowCalldata = `0xdd62ed3e${padAddrWord(seller)}${padAddrWord(spender)}`;
    const expectedBalCalldata = `0x70a08231${padAddrWord(seller)}`;

    const makeRpc = ({
      latestHeight = '12',
      latestTs = '1700000014',
      latestBlockHash = latestHash,
      finAllow = 500n,
      curAllow = 500n,
      finBal = 1000n,
      curBal = 800n,
      finCode = '0x60016000',
      curCode = '0x60016000',
      chainId = '0x7a69',
      genHash = genesisHash,
      reorgAnchor = false,
      reorgLatest = false,
      onCall = null,
    } = {}) => async ({ method, params }) => {
      if (onCall) {
        const override = await onCall({ method, params });
        if (override !== undefined) return override;
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        if (tag === 'latest') return { number: `0x${BigInt(latestHeight).toString(16)}`, hash: latestBlockHash, timestamp: `0x${BigInt(latestTs).toString(16)}` };
        if (tag === '0xa') return { number: '0xa', hash: reorgAnchor ? `0x${'f'.repeat(64)}` : anchorHash, timestamp: '0x6553f10a' };
        if (tag === `0x${BigInt(latestHeight).toString(16)}`) return { number: tag, hash: reorgLatest ? `0x${'e'.repeat(64)}` : latestBlockHash, timestamp: `0x${BigInt(latestTs).toString(16)}` };
        if (tag === '0x0') return { number: '0x0', hash: genHash, timestamp: '0x6553f100' };
      }
      if (method === 'eth_getCode') {
        assert.equal(params[0], token, `${ctx} eth_getCode targets token`);
        assert.equal(params[1].requireCanonical, true, `${ctx} eth_getCode requireCanonical`);
        return params[1].blockHash === anchorHash ? finCode : curCode;
      }
      if (method === 'eth_call') {
        assert.equal(params[0].to, token, `${ctx} eth_call targets token`);
        assert.equal(params[1].requireCanonical, true, `${ctx} eth_call requireCanonical`);
        const isAllowance = params[0].data === expectedAllowCalldata;
        const isBalance = params[0].data === expectedBalCalldata;
        assert.ok(isAllowance || isBalance, `${ctx} exact canonical ABI calldata`);
        const isFin = params[1].blockHash === anchorHash;
        const val = isAllowance ? (isFin ? finAllow : curAllow) : (isFin ? finBal : curBal);
        return `0x${padUintWord(val)}`;
      }
      if (method === 'eth_chainId') return chainId;
      throw new Error(`unexpected ${method}`);
    };

    // Happy path: conservative balance min(1000, 800)=800, settled=true when allowance & code match
    const recorded1 = [];
    const res1 = await readErc20FundingState({
      request: makeRpc({ finBal: 1000n, curBal: 800n, onCall: c => { recorded1.push(c.method); } }),
      anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
    });
    assert.deepEqual(res1, { allowanceBaseUnits: '500', balanceBaseUnits: '800', settled: true }, `${ctx} conservative min balance & settled`);
    assert.equal(recorded1.filter(m => m === 'eth_getCode').length, 2, `${ctx} distinct latest queries both blocks`);

    // Same-block fast path (latest === anchor): queries eth_getCode & eth_call only once!
    const recordedSame = [];
    const resSame = await readErc20FundingState({
      request: makeRpc({ latestHeight: '10', latestTs: '1700000010', latestBlockHash: anchorHash, finBal: 900n, onCall: c => { recordedSame.push(c.method); } }),
      anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
    });
    assert.deepEqual(resSame, { allowanceBaseUnits: '500', balanceBaseUnits: '900', settled: true }, `${ctx} same-block fast path`);
    assert.equal(recordedSame.filter(m => m === 'eth_getCode').length, 1, `${ctx} same-block queries eth_getCode once`);

    // Latest allowance drift & code drift both veto settled=false
    const resAllowDrift = await readErc20FundingState({
      request: makeRpc({ finAllow: 500n, curAllow: 0n, finBal: 700n, curBal: 900n }),
      anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
    });
    assert.deepEqual(resAllowDrift, { allowanceBaseUnits: '500', balanceBaseUnits: '700', settled: false }, `${ctx} allowance drift vetoes settled`);

    const resCodeDrift = await readErc20FundingState({
      request: makeRpc({ finCode: '0x6001', curCode: '0x6002' }),
      anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
    });
    assert.equal(resCodeDrift.settled, false, `${ctx} code drift vetoes settled`);

    // Integrity / wrong-chain / hostile-getter / cancel / assertCurrent refusals
    for (const [label, opts, code] of [
      ['latest height < anchor', { latestHeight: '9' }, 'INTEGRITY_FAILURE'],
      ['latest ts < anchor', { latestTs: '1700000009' }, 'INTEGRITY_FAILURE'],
      ['same height diff hash', { latestHeight: '10', latestTs: '1700000010', latestBlockHash: latestHash }, 'INTEGRITY_FAILURE'],
      ['empty token code', { finCode: '0x' }, 'INTEGRITY_FAILURE'],
      ['anchor reorg', { reorgAnchor: true }, 'INTEGRITY_FAILURE'],
      ['latest reorg', { reorgLatest: true }, 'INTEGRITY_FAILURE'],
      ['wrong chainId', { chainId: '0x1' }, 'WRONG_CHAIN'],
      ['wrong genesisHash', { genHash: `0x${'9'.repeat(64)}` }, 'WRONG_CHAIN'],
    ]) {
      await assertLocalnetRejects(
        () => readErc20FundingState({
          request: makeRpc(opts), anchor, genesisHash, token, seller, spender,
          signal: new AbortController().signal, assertCurrent: () => {},
        }),
        code,
        `${ctx} ${label} -> ${code}`,
      );
    }
    // Hostile getter on RPC header never executes
    let headerGetterHits = 0;
    await assertLocalnetRejects(
      () => readErc20FundingState({
        request: makeRpc({
          onCall: ({ method }) => {
            if (method !== 'eth_getBlockByNumber') return undefined;
            const badHeader = { number: '0xc', timestamp: '0x6553f10e' };
            Object.defineProperty(badHeader, 'hash', { enumerable: true, get() { headerGetterHits++; return latestHash; } });
            return badHeader;
          },
        }),
        anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
      }),
      'INTEGRITY_FAILURE',
      `${ctx} hostile header getter -> INTEGRITY_FAILURE`,
    );
    assert.equal(headerGetterHits, 0, `${ctx} hostile header getter never invoked`);

    // Pre-aborted & pre-call assertCurrent fail with 0 RPC calls
    let preCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    await assertLocalnetRejects(
      () => readErc20FundingState({
        request: async () => { preCalls++; return null; }, anchor, genesisHash, token, seller, spender,
        signal: preAborted.signal, assertCurrent: () => {},
      }),
      'CANCELLED',
      `${ctx} pre-aborted -> CANCELLED`,
    );
    await assertLocalnetRejects(
      () => readErc20FundingState({
        request: async () => { preCalls++; return null; }, anchor, genesisHash, token, seller, spender,
        signal: new AbortController().signal, assertCurrent: () => { throw new LocalnetFailure('LOCKED'); },
      }),
      'LOCKED',
      `${ctx} pre-call assertCurrent -> LOCKED`,
    );
    assert.equal(preCalls, 0, `${ctx} 0 RPC calls on pre-call refusals`);

    // Synchronized mid-flight abort during pending eth_call -> CANCELLED!
    const midAc = new AbortController();
    const callStarted = Promise.withResolvers();
    let releaseCall;
    const midRead = readErc20FundingState({
      request: makeRpc({
        onCall: ({ method }) => {
          if (method !== 'eth_call') return undefined;
          return new Promise(resolve => { releaseCall = () => resolve(`0x${padUintWord(0n)}`); callStarted.resolve(); });
        },
      }),
      anchor, genesisHash, token, seller, spender, signal: midAc.signal, assertCurrent: () => {},
    });
    await callStarted.promise;
    midAc.abort();
    try {
      await assertLocalnetRejects(() => midRead, 'CANCELLED', `${ctx} mid-flight abort -> CANCELLED`);
    } finally {
      releaseCall();
    }
  }

  // 2) settlement.ts: settlementView Released/Refunded + optional PayoutDeferred + monotonic continuity + tampering checks
  {
    const rng = mulberry32(0x5c010002);
    const ctx = 'seed=0x5c010002 tag=web-settlement';
    const releasedTopic = `0x${topicOf(EVENT_SIGNATURES.Released)}`;
    const refundedTopic = `0x${topicOf(EVENT_SIGNATURES.Refunded)}`;
    const deferredTopic = `0x${topicOf(EVENT_SIGNATURES.PayoutDeferred)}`;

    for (let i = 0; i < 16; i++) {
      const isRelease = i % 2 === 0;
      const isDeferred = i % 4 >= 2;
      const escrow = randNonZeroAddr(rng);
      const seller = randNonZeroAddr(rng);
      const buyer = randNonZeroAddr(rng);
      const token = i % 3 === 0 ? ZERO_ADDR : randNonZeroAddr(rng);
      const amount = String(randInt(rng, 1, 1_000_000_000));
      const tradeId = randHex(rng, 64);
      const recipient = isRelease ? buyer : seller;
      const caller = isRelease ? seller : (i % 8 === 1 ? buyer : seller);
      const trade = { id: tradeId, state: isRelease ? 'released' : 'refunded', escrow, seller, buyer, token, amount };
      const exitLog = isRelease
        ? { address: escrow, topics: [releasedTopic, `0x${tradeId}`, padAddrTopic(buyer)], data: `0x${padAddrWord(token)}${padUintWord(amount)}` }
        : { address: escrow, topics: [refundedTopic, `0x${tradeId}`, padAddrTopic(seller), padAddrTopic(caller)], data: `0x${padAddrWord(token)}${padUintWord(amount)}` };
      const deferredLog = { address: escrow, topics: [deferredTopic, `0x${tradeId}`, padAddrTopic(recipient)], data: `0x${padAddrWord(token)}${padUintWord(amount)}` };
      const txHash = `0x${randHex(rng, 64)}`;
      const blockHash = `0x${randHex(rng, 64)}`;
      const anchorHash = `0x${randHex(rng, 64)}`;
      const evidence = {
        logs: isDeferred ? [exitLog, deferredLog] : [exitLog],
        transactionHash: txHash,
        payer: caller,
        feeWei: '21000',
        height: '50',
        blockHash,
        aggregateCredit: isDeferred ? amount : '0',
        anchor: { height: '55', hash: anchorHash, timestampSeconds: '1700000100' },
      };

      const view = settlementView(trade, evidence);
      assert.equal(Object.isFrozen(view), true, `${ctx} iter=${i} frozen`);
      assert.deepEqual(view, {
        state: trade.state,
        recipient,
        deferred: isDeferred,
        hash: txHash,
        payer: caller,
        feeWei: '21000',
        block: '50',
        blockHash,
        aggregateCredit: isDeferred ? amount : '0',
        observedBlock: '55',
        observedHash: anchorHash,
      }, `${ctx} iter=${i} exact settlementView`);

      // Continuity on later anchor block may update aggregateCredit; same observedBlock with changed credit/hash refuses!
      const laterHash = `0x${distinctHex(rng, anchorHash.slice(2), 64)}`;
      const updated = settlementView(trade, {
        ...evidence,
        aggregateCredit: '0',
        anchor: { height: '56', hash: laterHash, timestampSeconds: '1700000112' },
      }, view);
      assert.equal(updated.observedBlock, '56', `${ctx} iter=${i} later anchor allowed`);

      const wrongAddr = `0x${distinctHex(rng, caller.slice(2), 40)}`;
      for (const [label, tArg, eArg, pArg] of [
        ['same observedBlock changed credit', trade, { ...evidence, aggregateCredit: isDeferred ? '0' : '1' }, view],
        ['same observedBlock changed anchor hash', trade, { ...evidence, anchor: { ...evidence.anchor, hash: laterHash } }, view],
        ['changed feeWei vs previous', trade, { ...evidence, feeWei: '21001' }, view],
        ['>2 logs', trade, { ...evidence, logs: [exitLog, deferredLog, deferredLog] }, undefined],
        ['0 logs', trade, { ...evidence, logs: [] }, undefined],
        ['mismatched trade state', { ...trade, state: isRelease ? 'refunded' : 'released' }, evidence, undefined],
        ['wrong payer', trade, { ...evidence, payer: wrongAddr }, undefined],
        ['wrong deferred recipient', trade, { ...evidence, logs: [exitLog, { ...deferredLog, topics: [deferredTopic, `0x${tradeId}`, padAddrTopic(wrongAddr)] }] }, undefined],
        ['wrong deferred amount', trade, { ...evidence, logs: [exitLog, { ...deferredLog, data: `0x${padAddrWord(token)}${padUintWord(BigInt(amount) + 1n)}` }] }, undefined],
      ]) {
        assert.throws(
          () => settlementView(tArg, eArg, pArg),
          err => err instanceof LocalnetFailure && err.code === 'INTEGRITY_FAILURE',
          `${ctx} iter=${i} ${label} -> INTEGRITY_FAILURE`,
        );
      }
      // Wrong contract address on log throws EvmEscrowError('INTEGRITY_FAILURE')
      const spoofEscrow = `0x${distinctHex(rng, escrow.slice(2), 40)}`;
      assert.throws(
        () => settlementView(trade, { ...evidence, logs: [{ ...exitLog, address: spoofEscrow }] }),
        err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE',
        `${ctx} iter=${i} spoofed log contract address refused`,
      );
    }
  }

  // 3) payment.ts: paymentLifetimeMs & paymentRemainingMs (exact cutoff boundary & clock rollback refusal)
  {
    const rng = mulberry32(0x5c010003);
    const ctx = 'seed=0x5c010003 tag=web-payment-clock';
    const maxFresh = NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs;
    const cutoff = BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);

    // Exact cutoff boundaries: lastSafeSecond still yields 1000ms; lastSafeSecond + 1 yields 0
    const expAnchor = 1_700_100_000n;
    const lastSafe = expAnchor - cutoff;
    assert.equal(paymentLifetimeMs(expAnchor.toString(), lastSafe.toString(), Number(lastSafe * 1000n)), 1000, `${ctx} lastSafeSecond = 1000ms`);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), (lastSafe + 1n).toString(), Number(lastSafe * 1000n)), 0, `${ctx} past lastSafeSecond = 0`);

    for (let i = 0; i < 40; i++) {
      const expiry = 1_700_100_000n + BigInt(randInt(rng, 0, 100_000));
      const chainSec = expiry - cutoff - BigInt(randInt(rng, -120, 600));
      const startedAtMs = Number((expiry - cutoff - BigInt(randInt(rng, -120, 600))) * 1000n) + randInt(rng, 0, 999);
      const life = paymentLifetimeMs(expiry.toString(), chainSec.toString(), startedAtMs);
      const untilCutoff = (expiry - cutoff + 1n) * 1000n;
      const expected = Math.max(0, Math.min(maxFresh, Number(untilCutoff - chainSec * 1000n), Number(untilCutoff - BigInt(startedAtMs))));
      assert.equal(life, expected, `${ctx} iter=${i} paymentLifetimeMs exact`);
      assert.ok(life >= 0 && life <= maxFresh, `${ctx} iter=${i} bounded [0, freshnessMs]`);

      if (life > 0) {
        const monoStart = 50_000;
        const payment = { lifetimeMs: life, startedAtMs, monotonicStartedAtMs: monoStart };
        const wallDelta = randInt(rng, 0, life + 5000);
        const monoDelta = randInt(rng, 0, life + 5000);
        assert.equal(
          paymentRemainingMs(payment, startedAtMs + wallDelta, monoStart + monoDelta),
          Math.max(0, life - Math.max(wallDelta, monoDelta)),
          `${ctx} iter=${i} max(wallAge, monotonicAge) bounds remaining`,
        );
        assert.equal(paymentRemainingMs(payment, startedAtMs - 1, monoStart + 10), 0, `${ctx} iter=${i} wall rollback -> 0`);
        assert.equal(paymentRemainingMs(payment, startedAtMs + 10, monoStart - 1), 0, `${ctx} iter=${i} monotonic rollback -> 0`);
      }
    }
    assert.equal(paymentLifetimeMs('1700010000', '1700000000', -1), 0, `${ctx} negative startedAtMs -> 0`);
    assert.equal(paymentLifetimeMs('1700010000', '1700000000', 1.5), 0, `${ctx} float startedAtMs -> 0`);
    assert.equal(paymentRemainingMs({ lifetimeMs: maxFresh + 1, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000), 0, `${ctx} lifetimeMs > freshnessMs -> 0`);
    assert.equal(paymentRemainingMs({ lifetimeMs: 0, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000), 0, `${ctx} lifetimeMs=0 -> 0`);
    assert.equal(paymentRemainingMs({ lifetimeMs: 1000, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, NaN), 0, `${ctx} NaN monotonic -> 0`);
  }

  // 4) relay-route.ts: non-loopback rejection, permit cap (8), one-shot capture, signal abort, current() revocation, dispose!
  {
    const ctx = 'seed=0x0 tag=web-relay-route';
    assert.deepEqual(LOCALNET_RELAY_ENDPOINT, { endpointId: 'localnet-relay', url: 'wss://localnet.invalid/relay' }, `${ctx} endpoint`);
    assert.throws(() => createLocalnetRelayRoute('wss://example.com/', () => true), `${ctx} remote relay URL refused`);

    let isCurrent = true;
    const route = createLocalnetRelayRoute('ws://127.0.0.1:7777/', () => isCurrent, (url, signal) => ({ url, aborted: signal.aborted }));
    try {
      assert.equal(route.broker.authorize({ channel: 'chain', endpointId: 'localnet-relay', method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong channel`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'other', method: 'read' }), 'POLICY_BLOCKED', `${ctx} wrong endpoint`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'delete' }), 'POLICY_BLOCKED', `${ctx} wrong method`);

      const permits = [];
      for (let i = 0; i < 8; i++) {
        const p = route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: i % 2 === 0 ? 'read' : 'publish' });
        assert.equal(typeof p, 'object', `${ctx} permit ${i} granted`);
        permits.push(p);
      }
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'LIMIT_EXCEEDED', `${ctx} 9th permit LIMIT_EXCEEDED`);

      assert.equal(route.broker.capture(permits[0], { expectedURL: 'wss://evil.invalid/' }), 'INVALID_ENDPOINT', `${ctx} wrong expectedURL`);
      assert.equal(route.broker.capture(permits[0], { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} permit single-use`);

      const scope1 = route.broker.capture(permits[1], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      assert.equal(typeof scope1, 'object', `${ctx} scope1 captured`);
      assert.deepEqual(await scope1.run(async () => 'ok-1'), { ok: true, value: 'ok-1' }, `${ctx} first run ok`);
      assert.deepEqual(await scope1.run(async () => 'ok-2'), { ok: false, error: 'CANCELLED' }, `${ctx} second run CANCELLED`);
      scope1.dispose();

      // External AbortSignal aborts scope and frees capacity!
      const extAc = new AbortController();
      const scopeSig = route.broker.capture(permits[2], { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: extAc.signal });
      assert.equal(scopeSig.current(), true, `${ctx} scopeSig active`);
      extAc.abort();
      assert.equal(scopeSig.signal.aborted, true, `${ctx} external abort propagates to scope`);
      assert.equal(scopeSig.current(), false, `${ctx} aborted scope not current`);

      const scope2 = route.broker.capture(permits[3], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      assert.deepEqual(await scope2.run(async () => { throw new Error('boom'); }), { ok: false, error: 'ROUTE_UNAVAILABLE' }, `${ctx} throwing op ROUTE_UNAVAILABLE`);
      scope2.dispose();

      assert.deepEqual(route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), { url: 'ws://127.0.0.1:7777/', aborted: false }, `${ctx} connect maps to loopback`);
      assert.throws(() => route.connect('ws://127.0.0.1:7777/', new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} raw destination refused directly`);

      // current() === false blocks authorize, capture, and connect without permanently disposing
      isCurrent = false;
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'CANCELLED', `${ctx} inactive authorize CANCELLED`);
      assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} inactive connect refused`);
      isCurrent = true;

      const scope3 = route.broker.capture(permits[4], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      route.dispose();
      assert.equal(scope3.signal.aborted, true, `${ctx} dispose aborts live scope`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'CANCELLED', `${ctx} post-dispose authorize CANCELLED`);
      assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} post-dispose connect refused`);
    } finally {
      route.dispose();
    }
  }

  // 5) wallet-bridge.ts: read passthrough, exact ordered review requests, wall+monotonic clock rollback defense, physicalPrompt lock, payload cap, revoke/dispose
  {
    const ctx = 'seed=0x0 tag=web-wallet-bridge';
    let wallMs = FIXED_NOW * 1000;
    let monoMs = 10_000;
    let nextReply = async (req) => `ok:${req.method}`;
    const bridge = createLocalnetWalletBridge(
      { request: (req) => nextReply(req) },
      () => wallMs,
      () => monoMs,
    );
    try {
      assert.equal(await bridge.request({ method: 'eth_chainId' }), 'ok:eth_chainId', `${ctx} read passthrough`);
      await assert.rejects(() => bridge.request({ method: 'eth_sendTransaction', params: [{}] }), err => err.code === 4100, `${ctx} unapproved send refused`);
      await assert.rejects(() => bridge.request({ method: 'eth_requestAccounts' }), err => err.code === 4100, `${ctx} unapproved connect refused`);
      await assert.rejects(() => bridge.request({ method: 'wallet_switchEthereumChain' }), err => err.code === 4100, `${ctx} disallowed method refused`);
      await assert.rejects(() => bridge.request({ method: 'eth_call', params: ['x'.repeat(80_001)] }), err => err.code === 4100, `${ctx} >80KB payload refused`);

      const endConnect = bridge.beginConnect();
      await assert.rejects(() => bridge.request({ method: 'eth_requestAccounts', params: ['extra'] }), err => err.code === 4100, `${ctx} non-empty connect params refused`);
      assert.equal(await bridge.request({ method: 'eth_requestAccounts' }), 'ok:eth_requestAccounts', `${ctx} connect succeeds once`);
      await assert.rejects(() => bridge.request({ method: 'eth_requestAccounts' }), err => err.code === 4100, `${ctx} second connect refused`);
      endConnect();

      const signReq1 = { method: 'eth_signTypedData_v4', params: ['0x1', '{}'] };
      const signReq2 = { method: 'eth_signTypedData_v4', params: ['0x1', '{"a":1}'] };
      const txReq = { method: 'eth_sendTransaction', params: [{ to: ZERO_ADDR }] };
      for (const [label, badReview] of [
        ['offer tx', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['fund sign', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1] }],
        ['offer >2 reqs', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2, signReq1] }],
        ['unknown action', { action: 'withdraw', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['expired wall', { action: 'fund', expiresAtMs: wallMs, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['expired mono', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs, walletRequests: [txReq] }],
      ]) {
        assert.throws(() => bridge.beginReview(badReview), err => err.code === 4100, `${ctx} bad beginReview ${label}`);
      }

      // Single-request offer + approve/refund actions accepted
      for (const action of ['approve', 'refund']) {
        const end = bridge.beginReview({ action, expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] });
        assert.equal(await bridge.request(txReq), 'ok:eth_sendTransaction', `${ctx} ${action} tx ok`);
        end();
      }
      const endOffer = bridge.beginReview({ action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2] });
      await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} out-of-order request refused`);
      assert.equal(await bridge.request(signReq1), 'ok:eth_signTypedData_v4', `${ctx} step 1 ok`);
      assert.equal(await bridge.request(signReq2), 'ok:eth_signTypedData_v4', `${ctx} step 2 ok`);
      await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} budget exhausted`);
      endOffer();

      // Wall-clock rollback CANNOT extend monotonicExpiresAtMs!
      const endRollback = bridge.beginReview({ action: 'accept', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 1000, walletRequests: [signReq1] });
      wallMs -= 60_000;
      monoMs += 1000;
      await assert.rejects(() => bridge.request(signReq1), err => err.code === 4100, `${ctx} wall rollback cannot extend monotonic deadline`);
      endRollback();
      wallMs += 60_000;

      // Expiry during async sign rejects, while expiry during async send preserves broadcast hash
      const endSignExpire = bridge.beginReview({ action: 'accept', expiresAtMs: wallMs + 1000, monotonicExpiresAtMs: monoMs + 1000, walletRequests: [signReq1] });
      nextReply = async () => { monoMs += 2000; return '0xsig'; };
      await assert.rejects(() => bridge.request(signReq1), err => err.code === 4100, `${ctx} expired sign reply rejected`);
      endSignExpire();

      const endTxExpire = bridge.beginReview({ action: 'release', expiresAtMs: wallMs + 1000, monotonicExpiresAtMs: monoMs + 1000, walletRequests: [txReq] });
      nextReply = async () => { monoMs += 2000; return '0xtxhash'; };
      assert.equal(await bridge.request(txReq), '0xtxhash', `${ctx} expired broadcast send preserves tx hash`);
      endTxExpire();

      // Physical prompt slot survives revoke() until provider settles
      let settlePrompt;
      const promptEntered = Promise.withResolvers();
      nextReply = () => new Promise(resolve => { settlePrompt = () => resolve('0xlate'); promptEntered.resolve(); });
      const endFund = bridge.beginReview({ action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] });
      const inFlight = bridge.request(txReq);
      await promptEntered.promise;
      bridge.revoke();
      assert.throws(() => bridge.beginConnect(), err => err.code === 4100, `${ctx} physicalPrompt still blocks beginConnect after revoke`);
      settlePrompt();
      await assert.rejects(() => inFlight, err => err.code === 4100, `${ctx} revoked in-flight rejects`);
      endFund();

      bridge.dispose();
      await assert.rejects(() => bridge.request({ method: 'eth_chainId' }), err => err.code === 4100, `${ctx} disposed bridge refuses reads`);
    } finally {
      bridge.dispose();
    }
  }
});

test('PBT: syntheticDemoSource integrity & native context-adapter observations lifecycle invariants', async () => {
  // 1) synthetic-local.ts: digest-first local-only registry + all 3 samples pass real reviewTermsBytes
  {
    const rng = mulberry32(0x5c020001);
    const ctx = 'seed=0x5c020001 tag=web-synthetic-demo';
    assert.equal(sha256Hex(utf8.encode(SYNTHETIC_REGISTRY_JSON)), SYNTHETIC_REGISTRY_SHA256, `${ctx} synthetic registry digest matches`);
    const parsedReg = parseRegistryBytes(utf8.encode(SYNTHETIC_REGISTRY_JSON));
    assert.equal(parsedReg.networks.every(n => n.environment === 'local'), true, `${ctx} synthetic registry strictly local`);

    const loaded = await syntheticDemoSource();
    assert.equal(loaded.kind, 'ready', `${ctx} syntheticDemoSource ready`);
    assert.equal(loaded.label, 'synthetic-demo', `${ctx} synthetic-demo label`);
    assert.equal(loaded.samples, SYNTHETIC_SAMPLES, `${ctx} exact SYNTHETIC_SAMPLES`);
    assert.equal(Object.isFrozen(SYNTHETIC_SAMPLES), true, `${ctx} samples frozen`);
    assert.deepEqual(SYNTHETIC_SAMPLES.map(s => s.id), ['fresh-native', 'frozen-native', 'frozen-erc20'], `${ctx} exact 3 sample IDs`);

    for (const sample of loaded.samples) {
      const bytes = await sample.load(BigInt(FIXED_NOW));
      const reviewed = await reviewTermsBytes(loaded.registry, bytes);
      assert.equal(reviewed.ok, true, `${ctx} sample ${sample.id} passes real reviewTermsBytes`);
    }

    for (let i = 0; i < 10; i++) {
      const nowSec = BigInt(FIXED_NOW) + BigInt(randInt(rng, 0, 10_000_000));
      const docBytes = await freshCoreNativeDocument(nowSec);
      const doc = JSON.parse(new TextDecoder().decode(docBytes));
      assert.equal(doc.format, 'p2p-offramp/local-terms-review/v1', `${ctx} iter=${i} format`);
      assert.deepEqual(doc.privateAgreement.capabilities, [], `${ctx} iter=${i} D4 count-zero capabilities`);
      assert.equal(doc.terms.acceptBeforeSeconds, (nowSec + 3600n).toString(), `${ctx} iter=${i} acceptBefore = now + 3600`);
      assert.equal(doc.terms.escrowExpirySeconds, (nowSec + 3600n + 86_400n).toString(), `${ctx} iter=${i} expiry = acceptBefore + 86400`);
      assert.equal(doc.terms.privateAgreementHash, sha256Hex(encodePrivateAgreement(doc.privateAgreement)), `${ctx} iter=${i} privateAgreementHash exact`);
      assert.equal(doc.terms.capabilitiesHash, sha256Hex(encodeCapabilities([])), `${ctx} iter=${i} count-zero capabilitiesHash exact`);
    }
  }

  // 2) context-adapters/observations.ts: createNativeContextObservers journal sorting, conflict, dedupe, cap, unknown revision, abort, generation/broker invalidation
  {
    const rng = mulberry32(0x5c020002);
    const ctx = 'seed=0x5c020002 tag=web-context-observations';
    const maker = randHex(rng, 64);
    const orderId = randHex(rng, 64);
    const tradeId = randHex(rng, 64);
    const account = randNonZeroAddr(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId };
    const session = { sessionId: randHex(rng, 32), profileId: randHex(rng, 32), revision: 5 };

    let authorityGen = 1;
    let brokerGen = 2;
    let journalRev = 5;
    let liveSession = { ...session };
    let leaseDisposed = 0;
    let subClosed = 0;
    let brokerUnsub = 0;
    let nextUnresolved = async () => ({ ok: true, value: [] });
    const makeIntent = (intentId, override = {}) => ({
      version: 1,
      intentId,
      binding,
      account,
      action: 'fund',
      state: 'prepared',
      walletGeneration: 0,
      expectedEscrowState: 'absent',
      preparedRequest: '{"to":"escrow","value":"1"}',
      submission: { chain: 'evm', hash: null, nonce: null },
      replacementOf: null,
      createdAt: 0,
      updatedAt: 0,
      ...override,
    });

    const brokerInvalidators = new Set();
    const obs = createNativeContextObservers({
      binding,
      relayNetworkId: 'local-evm',
      orderId,
      maker,
      account,
      pool: {
        subscribe() {
          return { ok: true, value: { close() { subClosed++; } } };
        },
      },
      verifier: { verifyEvent: () => false },
      journal: {
        currentRevision: () => journalRev,
        unresolved: (...args) => nextUnresolved(...args),
      },
      vault: {
        captureSession() {
          return {
            ok: true,
            value: {
              current: () => liveSession,
              dispose() { leaseDisposed++; },
            },
          };
        },
      },
      session,
      authority: { get currentGeneration() { return authorityGen; } },
      broker: {
        get generation() { return brokerGen; },
        subscribeInvalidation(fn) {
          brokerInvalidators.add(fn);
          return () => { brokerUnsub++; brokerInvalidators.delete(fn); };
        },
      },
      now: () => FIXED_NOW * 1000,
    });

    try {
      // Valid unsorted intents are sorted in canonical UTF-16 code-unit order and frozen
      const idA = Buffer.alloc(32, 0x11).toString('base64url');
      const idB = Buffer.alloc(32, 0x22).toString('base64url');
      const idC = Buffer.alloc(32, 0x33).toString('base64url');
      nextUnresolved = async () => ({ ok: true, value: [makeIntent(idC), makeIntent(idA), makeIntent(idB)] });
      const r1 = await obs.refreshJournal();
      assert.equal(r1.ok, true, `${ctx} refreshJournal ok`);
      assert.deepEqual(r1.value.pendingIntentIds, [idA, idB, idC].sort(), `${ctx} sorted code-unit order`);
      assert.equal(r1.value.revision, 5, `${ctx} revision 5`);
      assert.equal(Object.isFrozen(r1.value) && Object.isFrozen(r1.value.pendingIntentIds), true, `${ctx} frozen hint`);

      // Unknown journal revision (null) returns unknown hint cleanly
      journalRev = null;
      const rUnknown = await obs.refreshJournal();
      assert.equal(rUnknown.ok, true, `${ctx} null revision returns ok unknown hint`);
      assert.deepEqual(rUnknown.value, { pendingIntentIds: null, revision: null }, `${ctx} unknown hint shape`);
      journalRev = 5;

      // Duplicate intentId, mismatched account, or >256 intents fail closed!
      nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA), makeIntent(idA)] });
      assert.equal((await obs.refreshJournal()).error.code, 'UNAVAILABLE', `${ctx} duplicate intentId -> UNAVAILABLE`);
      const otherAcct = `0x${distinctHex(rng, account.slice(2), 40)}`;
      nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA, { account: otherAcct })] });
      assert.equal((await obs.refreshJournal()).error.code, 'UNAVAILABLE', `${ctx} mismatched account -> UNAVAILABLE`);
      nextUnresolved = async () => ({ ok: true, value: Array.from({ length: 257 }, (_, k) => makeIntent(Buffer.alloc(32, k % 256).toString('base64url'))) });
      assert.equal((await obs.refreshJournal()).error.code, 'LIMIT_EXCEEDED', `${ctx} >256 intents -> LIMIT_EXCEEDED`);

      // Revision drift mid-refresh -> CONFLICT
      nextUnresolved = async () => { journalRev = 6; return { ok: true, value: [] }; };
      assert.equal((await obs.refreshJournal()).error.code, 'CONFLICT', `${ctx} revision drift -> CONFLICT`);
      journalRev = 5;

      // Synchronized concurrent refreshJournal -> LIMIT_EXCEEDED; pre-aborted AbortSignal -> CANCELLED; forged signal -> INVALID_INPUT
      let releaseJ;
      const enteredJ = Promise.withResolvers();
      nextUnresolved = () => new Promise(resolve => { releaseJ = () => resolve({ ok: true, value: [] }); enteredJ.resolve(); });
      const inflightJ = obs.refreshJournal();
      await enteredJ.promise;
      assert.equal((await obs.refreshJournal()).error.code, 'LIMIT_EXCEEDED', `${ctx} concurrent refreshJournal LIMIT_EXCEEDED`);
      releaseJ();
      assert.equal((await inflightJ).ok, true, `${ctx} first refreshJournal completes`);

      const abortedAc = new AbortController();
      abortedAc.abort();
      assert.equal((await obs.refreshJournal(abortedAc.signal)).error.code, 'CANCELLED', `${ctx} pre-aborted -> CANCELLED`);
      assert.equal((await obs.refreshJournal({})).error.code, 'INVALID_INPUT', `${ctx} forged signal -> INVALID_INPUT`);

      // Authority generation bump retires observers and cleans up subscription, broker listener, and vault lease!
      authorityGen = 2;
      assert.equal((await obs.refreshJournal()).error.code, 'CANCELLED', `${ctx} bumped authority generation retires observer`);
      assert.equal(leaseDisposed, 1, `${ctx} vault lease disposed once`);
      assert.equal(subClosed, 1, `${ctx} relay subscription closed once`);
      assert.equal(brokerUnsub, 1, `${ctx} broker unsubscribed once`);
    } finally {
      obs.dispose();
    }

    // Constructor validation guards
    assert.throws(
      () => createNativeContextObservers({
        binding, relayNetworkId: 'bad network!', orderId, maker, account,
        pool: { subscribe: () => ({ ok: false }) }, verifier: { verifyEvent: () => false },
        journal: { currentRevision: () => null, unresolved: async () => ({ ok: true, value: [] }) },
        vault: { captureSession: () => ({ ok: false }) }, session,
        authority: { currentGeneration: 0 }, broker: { generation: 0, subscribeInvalidation: () => () => {} },
      }),
      /Invalid compiled relay mapping/,
      `${ctx} invalid relayNetworkId refused`,
    );
    assert.throws(
      () => createNativeContextObservers({
        binding, relayNetworkId: 'local-evm', orderId, maker, account,
        pool: { subscribe: () => ({ ok: false }) }, verifier: { verifyEvent: () => false },
        journal: { currentRevision: () => null, unresolved: async () => ({ ok: true, value: [] }) },
        vault: { captureSession: () => ({ ok: false }) }, session,
        authority: { currentGeneration: -1 }, broker: { generation: 0, subscribeInvalidation: () => () => {} },
      }),
      /Invalid native source generation/,
      `${ctx} negative sourceGeneration refused`,
    );
  }
});
