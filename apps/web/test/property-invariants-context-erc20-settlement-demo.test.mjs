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
  AD_D_PREFIX,
  AD_KIND,
  DELETION_KIND,
  createAdEvent,
  createDeletionEvent,
} from '../../../packages/relay/index.ts';
import {
  createLocalNobleNostrProvider,
  createRelayEventCrypto,
} from '../../../packages/nostr-crypto/index.ts';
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
      genHeight = '0x0',
      genHash = genesisHash,
      reorgAnchor = false,
      reorgAnchorTs = false,
      reorgLatest = false,
      rawCallWord = null,
      onCall = null,
    } = {}) => async ({ method, params }) => {
      if (onCall) {
        const override = await onCall({ method, params });
        if (override !== undefined) return override;
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        if (tag === 'latest') return { number: `0x${BigInt(latestHeight).toString(16)}`, hash: latestBlockHash, timestamp: `0x${BigInt(latestTs).toString(16)}` };
        if (tag === '0xa') return { number: '0xa', hash: reorgAnchor ? `0x${'f'.repeat(64)}` : anchorHash, timestamp: reorgAnchorTs ? '0x6553f10b' : '0x6553f10a' };
        if (tag === `0x${BigInt(latestHeight).toString(16)}`) return { number: tag, hash: reorgLatest ? `0x${'e'.repeat(64)}` : latestBlockHash, timestamp: `0x${BigInt(latestTs).toString(16)}` };
        if (tag === '0x0') return { number: genHeight, hash: genHash, timestamp: '0x6553f100' };
      }
      if (method === 'eth_getCode') {
        assert.equal(params[0], token, `${ctx} eth_getCode targets token`);
        assert.equal(params[1].requireCanonical, true, `${ctx} eth_getCode requireCanonical`);
        assert.ok(
          params[1].blockHash === anchorHash || params[1].blockHash === latestBlockHash,
          `${ctx} eth_getCode bound to anchorHash or latestBlockHash`,
        );
        return params[1].blockHash === anchorHash ? finCode : curCode;
      }
      if (method === 'eth_call') {
        assert.equal(params[0].to, token, `${ctx} eth_call targets token`);
        assert.equal(params[1].requireCanonical, true, `${ctx} eth_call requireCanonical`);
        assert.ok(
          params[1].blockHash === anchorHash || params[1].blockHash === latestBlockHash,
          `${ctx} eth_call bound to anchorHash or latestBlockHash`,
        );
        const isAllowance = params[0].data === expectedAllowCalldata;
        const isBalance = params[0].data === expectedBalCalldata;
        assert.ok(isAllowance || isBalance, `${ctx} exact canonical ABI calldata`);
        if (rawCallWord !== null) return rawCallWord;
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

    // Exact 24,576-byte max code size accepted vs 24,577-byte oversized code refused!
    const exactMaxCode = `0x${'60'.repeat(24_576)}`;
    const resMaxCode = await readErc20FundingState({
      request: makeRpc({ finCode: exactMaxCode, curCode: exactMaxCode }),
      anchor, genesisHash, token, seller, spender, signal: new AbortController().signal, assertCurrent: () => {},
    });
    assert.equal(resMaxCode.settled, true, `${ctx} exact 24,576-byte code accepted`);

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

    // Early block-order & same-height fork rejections MUST abort at call #1 (0 eth_getCode / eth_call queries -> non-shadowed!)
    for (const [label, opts] of [
      ['latest height < anchor', { latestHeight: '9' }],
      ['latest ts < anchor', { latestTs: '1700000009' }],
      ['same height diff hash', { latestHeight: '10', latestTs: '1700000010', latestBlockHash: latestHash }],
    ]) {
      let earlyCalls = 0;
      await assertLocalnetRejects(
        () => readErc20FundingState({
          request: makeRpc({ ...opts, onCall: () => { earlyCalls++; } }),
          anchor, genesisHash, token, seller, spender,
          signal: new AbortController().signal, assertCurrent: () => {},
        }),
        'INTEGRITY_FAILURE',
        `${ctx} ${label} -> INTEGRITY_FAILURE`,
      );
      assert.equal(earlyCalls, 1, `${ctx} ${label} rejected immediately after latest header (0 state queries)`);
    }

    // Remaining integrity & wrong-chain refusals (oversized code, empty curCode, malformed word, anchor ts drift, genesis height/hash, chainId)
    for (const [label, opts, code] of [
      ['empty finCode', { finCode: '0x' }, 'INTEGRITY_FAILURE'],
      ['empty curCode', { curCode: '0x' }, 'INTEGRITY_FAILURE'],
      ['oversized 24577B code', { finCode: `0x${'60'.repeat(24_577)}` }, 'INTEGRITY_FAILURE'],
      ['malformed eth_call word', { rawCallWord: '0x1234' }, 'INTEGRITY_FAILURE'],
      ['anchor reorg hash', { reorgAnchor: true }, 'INTEGRITY_FAILURE'],
      ['anchor reorg ts', { reorgAnchorTs: true }, 'INTEGRITY_FAILURE'],
      ['latest reorg hash', { reorgLatest: true }, 'INTEGRITY_FAILURE'],
      ['wrong chainId', { chainId: '0x1' }, 'WRONG_CHAIN'],
      ['wrong genesis height', { genHeight: '0x1' }, 'WRONG_CHAIN'],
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

    // Pre-aborted & pre-call assertCurrent fail with 0 RPC calls; mid-flight assertCurrent revocation stops immediately!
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

    let stillCurrent = true;
    await assertLocalnetRejects(
      () => readErc20FundingState({
        request: makeRpc({
          onCall: ({ method }) => {
            if (method === 'eth_getCode') stillCurrent = false;
            return undefined;
          },
        }),
        anchor, genesisHash, token, seller, spender,
        signal: new AbortController().signal,
        assertCurrent: () => { if (!stillCurrent) throw new LocalnetFailure('LOCKED'); },
      }),
      'LOCKED',
      `${ctx} mid-flight assertCurrent revocation -> LOCKED`,
    );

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

  // 2) settlement.ts: exhaustive settlementView binding, log ordering, and previous-execution immutability checks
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

      // Continuity on later anchor block may update aggregateCredit
      const laterHash = `0x${distinctHex(rng, anchorHash.slice(2), 64)}`;
      const updated = settlementView(trade, {
        ...evidence,
        aggregateCredit: '0',
        anchor: { height: '56', hash: laterHash, timestampSeconds: '1700000112' },
      }, view);
      assert.equal(updated.observedBlock, '56', `${ctx} iter=${i} later anchor allowed`);

      const wrongAddr = `0x${distinctHex(rng, caller.slice(2), 40)}`;
      const wrongRecip = `0x${distinctHex(rng, recipient.slice(2), 40)}`;
      const wrongToken = `0x${distinctHex(rng, token.slice(2), 40)}`;
      const wrongTradeId = distinctHex(rng, tradeId, 64);
      const wrongTxHash = `0x${distinctHex(rng, txHash.slice(2), 64)}`;
      const wrongBlockHash = `0x${distinctHex(rng, blockHash.slice(2), 64)}`;
      const wrongExitPartyLog = isRelease
        ? { ...exitLog, topics: [releasedTopic, `0x${tradeId}`, padAddrTopic(wrongRecip)] }
        : { ...exitLog, topics: [refundedTopic, `0x${tradeId}`, padAddrTopic(wrongRecip), padAddrTopic(caller)] };

      for (const [label, tArg, eArg, pArg] of [
        // Primary exit log & ordering checks
        ['0 logs', trade, { ...evidence, logs: [] }, undefined],
        ['>2 logs', trade, { ...evidence, logs: [exitLog, deferredLog, deferredLog] }, undefined],
        ['non-terminal first log', trade, { ...evidence, logs: [deferredLog] }, undefined],
        ['swapped log order', trade, { ...evidence, logs: [deferredLog, exitLog] }, undefined],
        ['wrong exit tradeId', trade, { ...evidence, logs: [{ ...exitLog, topics: [exitLog.topics[0], `0x${wrongTradeId}`, ...exitLog.topics.slice(2)] }] }, undefined],
        ['wrong exit token', trade, { ...evidence, logs: [{ ...exitLog, data: `0x${padAddrWord(wrongToken)}${padUintWord(amount)}` }] }, undefined],
        ['wrong exit amount', trade, { ...evidence, logs: [{ ...exitLog, data: `0x${padAddrWord(token)}${padUintWord(BigInt(amount) + 1n)}` }] }, undefined],
        ['wrong exit buyer/seller (matching trade.state)', trade, { ...evidence, logs: [wrongExitPartyLog] }, undefined],
        ['mismatched trade state', { ...trade, state: isRelease ? 'refunded' : 'released' }, evidence, undefined],
        ['wrong payer', trade, { ...evidence, payer: wrongAddr }, undefined],
        // Secondary PayoutDeferred checks
        ['non-PayoutDeferred 2nd log', trade, { ...evidence, logs: [exitLog, exitLog] }, undefined],
        ['wrong deferred tradeId', trade, { ...evidence, logs: [exitLog, { ...deferredLog, topics: [deferredTopic, `0x${wrongTradeId}`, padAddrTopic(recipient)] }] }, undefined],
        ['wrong deferred recipient', trade, { ...evidence, logs: [exitLog, { ...deferredLog, topics: [deferredTopic, `0x${tradeId}`, padAddrTopic(wrongRecip)] }] }, undefined],
        ['wrong deferred token', trade, { ...evidence, logs: [exitLog, { ...deferredLog, data: `0x${padAddrWord(wrongToken)}${padUintWord(amount)}` }] }, undefined],
        ['wrong deferred amount', trade, { ...evidence, logs: [exitLog, { ...deferredLog, data: `0x${padAddrWord(token)}${padUintWord(BigInt(amount) + 1n)}` }] }, undefined],
        // Exhaustive previous-execution immutability checks (all 8 fields + same-block credit/hash)
        ['previous.state changed', trade, evidence, { ...view, state: isRelease ? 'refunded' : 'released' }],
        ['previous.hash changed', trade, evidence, { ...view, hash: wrongTxHash }],
        ['previous.block changed', trade, evidence, { ...view, block: '51' }],
        ['previous.blockHash changed', trade, evidence, { ...view, blockHash: wrongBlockHash }],
        ['previous.deferred changed', trade, { ...evidence, logs: isDeferred ? [exitLog] : [exitLog, deferredLog] }, view],
        ['previous.payer changed', trade, evidence, { ...view, payer: wrongAddr }],
        ['previous.feeWei changed', trade, { ...evidence, feeWei: '21001' }, view],
        ['previous.recipient changed', trade, evidence, { ...view, recipient: wrongRecip }],
        ['same observedBlock changed credit', trade, { ...evidence, aggregateCredit: isDeferred ? '0' : '1' }, view],
        ['same observedBlock changed anchor hash', trade, { ...evidence, anchor: { ...evidence.anchor, hash: laterHash } }, view],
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

  // 3) payment.ts: pinned constants, all 4 lifetime regimes, sub-second startedAtMs precision, monotonicity, and rollback refusal
  {
    const rng = mulberry32(0x5c010003);
    const ctx = 'seed=0x5c010003 tag=web-payment-clock';
    // Independent spec pins (G18 freshness 30s, buyer cutoff 30m = 1800s)
    assert.equal(BUYER_PAYMENT_CUTOFF_SECONDS, 1800, `${ctx} pinned BUYER_PAYMENT_CUTOFF_SECONDS === 1800`);
    assert.equal(NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs, 30_000, `${ctx} pinned freshnessMs === 30000`);
    const maxFresh = 30_000;
    const cutoff = 1800n;

    // Exact cutoff and sub-second startedAtMs boundaries!
    const expAnchor = 1_700_100_000n;
    const lastSafe = expAnchor - cutoff;
    const lastSafeMs = Number(lastSafe * 1000n);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), lastSafe.toString(), lastSafeMs), 1000, `${ctx} lastSafeSecond = 1000ms`);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), lastSafe.toString(), lastSafeMs + 250), 750, `${ctx} sub-second +250ms = 750ms`);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), lastSafe.toString(), lastSafeMs + 999), 1, `${ctx} sub-second +999ms = 1ms`);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), lastSafe.toString(), lastSafeMs + 1000), 0, `${ctx} sub-second +1000ms = 0ms`);
    assert.equal(paymentLifetimeMs(expAnchor.toString(), (lastSafe + 1n).toString(), lastSafeMs), 0, `${ctx} past lastSafeSecond = 0`);

    // Randomized trials narrowed around lastSafeSecond so all 4 regimes (zero, clamped, chainBound, startBound) are hit!
    let hitZero = 0, hitClamped = 0, hitChainBound = 0, hitStartBound = 0;
    for (let i = 0; i < 80; i++) {
      const expiry = 1_700_100_000n + BigInt(randInt(rng, 0, 100_000));
      const safeSec = expiry - cutoff;
      const chainSec = safeSec - BigInt(randInt(rng, -5, 45));
      const startSecOffset = BigInt(randInt(rng, -5, 45));
      const startedAtMs = Number((safeSec - startSecOffset) * 1000n) + randInt(rng, 0, 999);
      const life = paymentLifetimeMs(expiry.toString(), chainSec.toString(), startedAtMs);

      const cutoffEndMs = (safeSec + 1n) * 1000n;
      const chainRem = Number(cutoffEndMs - chainSec * 1000n);
      const startRem = Number(cutoffEndMs - BigInt(startedAtMs));
      assert.equal(life >= 0 && life <= maxFresh, true, `${ctx} iter=${i} bounded [0, 30000]`);
      assert.equal(life === 0, chainRem <= 0 || startRem <= 0, `${ctx} iter=${i} cutoff equivalence`);
      if (life === 0) hitZero++;
      else if (life === maxFresh && chainRem >= maxFresh && startRem >= maxFresh) hitClamped++;
      else if (chainRem < startRem) { assert.equal(life, chainRem, `${ctx} iter=${i} chainBound exact`); hitChainBound++; }
      else if (startRem < chainRem) { assert.equal(life, startRem, `${ctx} iter=${i} startBound exact`); hitStartBound++; }

      // Monotonicity: advancing chainSec or startedAtMs can never increase lifetime!
      assert.ok(paymentLifetimeMs(expiry.toString(), (chainSec + 1n).toString(), startedAtMs) <= life, `${ctx} iter=${i} chainSec monotonicity`);
      assert.ok(paymentLifetimeMs(expiry.toString(), chainSec.toString(), startedAtMs + 1) <= life, `${ctx} iter=${i} startedAtMs monotonicity`);

      if (life > 0) {
        const monoStart = 50_000;
        const payment = { lifetimeMs: life, startedAtMs, monotonicStartedAtMs: monoStart };
        const wallDelta = randInt(rng, 0, life + 5000);
        const monoDelta = randInt(rng, 0, life + 5000);
        const rem = paymentRemainingMs(payment, startedAtMs + wallDelta, monoStart + monoDelta);
        assert.ok(rem >= 0 && rem <= life, `${ctx} iter=${i} remaining bounded`);
        assert.equal(rem, Math.max(0, life - Math.max(wallDelta, monoDelta)), `${ctx} iter=${i} max(wallAge, monoAge)`);
        assert.ok(paymentRemainingMs(payment, startedAtMs + wallDelta + 1, monoStart + monoDelta) <= rem, `${ctx} iter=${i} wall monotonic`);
        assert.ok(paymentRemainingMs(payment, startedAtMs + wallDelta, monoStart + monoDelta + 1) <= rem, `${ctx} iter=${i} mono monotonic`);
        assert.equal(paymentRemainingMs(payment, startedAtMs - 1, monoStart + 10), 0, `${ctx} iter=${i} wall rollback -> 0`);
        assert.equal(paymentRemainingMs(payment, startedAtMs + 10, monoStart - 1), 0, `${ctx} iter=${i} monotonic rollback -> 0`);
      }
    }
    assert.ok(hitZero > 0 && hitClamped > 0 && hitChainBound > 0 && hitStartBound > 0, `${ctx} all 4 lifetime regimes hit (${hitZero}/${hitClamped}/${hitChainBound}/${hitStartBound})`);

    // Invalid input guards on paymentLifetimeMs & paymentRemainingMs
    assert.equal(paymentLifetimeMs('1700010000', '1700000000', -1), 0, `${ctx} negative startedAtMs -> 0`);
    assert.equal(paymentLifetimeMs('1700010000', '1700000000', 1.5), 0, `${ctx} float startedAtMs -> 0`);
    for (const [label, payment, nowMs, monoMs] of [
      ['lifetimeMs > freshnessMs', { lifetimeMs: maxFresh + 1, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000],
      ['lifetimeMs = 0', { lifetimeMs: 0, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000],
      ['lifetimeMs = -1', { lifetimeMs: -1, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000],
      ['lifetimeMs float', { lifetimeMs: 100.5, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, 1000],
      ['startedAtMs float', { lifetimeMs: 1000, startedAtMs: 1000.5, monotonicStartedAtMs: 1000 }, 1001, 1000],
      ['startedAtMs unsafe', { lifetimeMs: 1000, startedAtMs: Number.MAX_SAFE_INTEGER + 1, monotonicStartedAtMs: 1000 }, Number.MAX_SAFE_INTEGER + 1, 1000],
      ['nowMs float', { lifetimeMs: 1000, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000.5, 1000],
      ['monoStart NaN', { lifetimeMs: 1000, startedAtMs: 1000, monotonicStartedAtMs: NaN }, 1000, 1000],
      ['monoStart Infinity', { lifetimeMs: 1000, startedAtMs: 1000, monotonicStartedAtMs: Infinity }, 1000, 1000],
      ['monoNow NaN', { lifetimeMs: 1000, startedAtMs: 1000, monotonicStartedAtMs: 1000 }, 1000, NaN],
    ]) {
      assert.equal(paymentRemainingMs(payment, nowMs, monoMs), 0, `${ctx} invalid ${label} -> 0`);
    }
  }

  // 4) relay-route.ts: non-loopback rejection, permits+scopes 8-cap accounting, capture/run/connect abort & inactivity, dispose!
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

      // Mixed permits (4) + active scopes (4) = 8 capacity cap -> 9th authorize returns LIMIT_EXCEEDED!
      const permits = [];
      for (let i = 0; i < 8; i++) {
        const p = route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: i % 2 === 0 ? 'read' : 'publish' });
        assert.equal(typeof p, 'object', `${ctx} permit ${i} granted`);
        permits.push(p);
      }
      const extAc = new AbortController();
      const scopeA = route.broker.capture(permits[0], { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: extAc.signal });
      const scopeB = route.broker.capture(permits[1], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      const scopeC = route.broker.capture(permits[2], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      const scopeD = route.broker.capture(permits[3], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      assert.equal(typeof scopeA === 'object' && typeof scopeB === 'object' && typeof scopeC === 'object' && typeof scopeD === 'object', true, `${ctx} 4 scopes captured`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'LIMIT_EXCEEDED', `${ctx} 4 permits + 4 scopes = 8 cap`);

      // External AbortSignal aborts scopeA AND frees its slot so a new authorize succeeds!
      extAc.abort();
      assert.equal(scopeA.signal.aborted, true, `${ctx} external abort propagates to scopeA`);
      assert.equal(scopeA.current(), false, `${ctx} aborted scopeA not current`);
      let opCallsOnAborted = 0;
      assert.deepEqual(
        await scopeA.run(async () => { opCallsOnAborted++; return 'never'; }),
        { ok: false, error: 'CANCELLED' },
        `${ctx} scopeA.run on pre-aborted scope returns CANCELLED`,
      );
      assert.equal(opCallsOnAborted, 0, `${ctx} pre-aborted scope.run never invokes operation`);
      const replacementPermit = route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' });
      assert.equal(typeof replacementPermit, 'object', `${ctx} aborting scopeA freed a capacity slot`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'LIMIT_EXCEEDED', `${ctx} cap restored to 8`);

      // Invalid expectedURL consumes permit; single-use permit refuses second capture
      assert.equal(route.broker.capture(replacementPermit, { expectedURL: 'wss://evil.invalid/' }), 'INVALID_ENDPOINT', `${ctx} wrong expectedURL`);
      assert.equal(route.broker.capture(replacementPermit, { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} permit single-use`);

      // Pre-aborted options.signal on capture() returns CANCELLED
      const preAbortedSig = new AbortController();
      preAbortedSig.abort();
      assert.equal(route.broker.capture(permits[4], { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: preAbortedSig.signal }), 'CANCELLED', `${ctx} pre-aborted capture CANCELLED`);

      // Single-use run(), throwing op ROUTE_UNAVAILABLE, and mid-flight abort during run() -> CANCELLED!
      assert.deepEqual(await scopeB.run(async () => 'ok-1'), { ok: true, value: 'ok-1' }, `${ctx} first run ok`);
      assert.deepEqual(await scopeB.run(async () => 'ok-2'), { ok: false, error: 'CANCELLED' }, `${ctx} second run CANCELLED`);
      scopeB.dispose();

      assert.deepEqual(await scopeC.run(async () => { throw new Error('boom'); }), { ok: false, error: 'ROUTE_UNAVAILABLE' }, `${ctx} throwing op ROUTE_UNAVAILABLE`);
      scopeC.dispose();

      const midRunEntered = Promise.withResolvers();
      let releaseMidRun;
      const midRunPromise = scopeD.run(async () => new Promise(resolve => {
        releaseMidRun = () => resolve('late-value');
        midRunEntered.resolve();
      }));
      await midRunEntered.promise;
      scopeD.dispose();
      try {
        releaseMidRun();
        assert.deepEqual(await midRunPromise, { ok: false, error: 'CANCELLED' }, `${ctx} mid-flight disposed scope.run returns CANCELLED`);
      } finally {
        releaseMidRun();
      }

      // connect() maps logical endpoint URL, refuses raw destination and pre-aborted signal
      assert.deepEqual(route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), { url: 'ws://127.0.0.1:7777/', aborted: false }, `${ctx} connect maps to loopback`);
      assert.throws(() => route.connect('ws://127.0.0.1:7777/', new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} raw destination refused directly`);
      assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, preAbortedSig.signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} aborted signal connect refused`);

      // current() === false blocks authorize, capture, AND connect without permanently disposing
      isCurrent = false;
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'CANCELLED', `${ctx} inactive authorize CANCELLED`);
      assert.equal(route.broker.capture(permits[5], { expectedURL: LOCALNET_RELAY_ENDPOINT.url }), 'CANCELLED', `${ctx} inactive capture CANCELLED`);
      assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} inactive connect refused`);
      isCurrent = true;

      const scopeLive = route.broker.capture(permits[6], { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
      route.dispose();
      assert.equal(scopeLive.signal.aborted, true, `${ctx} dispose aborts live scope`);
      assert.equal(route.broker.authorize({ channel: 'relay', endpointId: 'localnet-relay', method: 'read' }), 'CANCELLED', `${ctx} post-dispose authorize CANCELLED`);
      assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, new AbortController().signal), /LOCALNET_ROUTE_REFUSED/, `${ctx} post-dispose connect refused`);
    } finally {
      route.dispose();
    }
  }

  // 5) wallet-bridge.ts: reads, grant exclusivity, wall-tightened monotonic expiry, concurrent request prompt lock, provider error cleanup, dispose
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

      const signReq1 = { method: 'eth_signTypedData_v4', params: ['0x1', '{}'] };
      const signReq2 = { method: 'eth_signTypedData_v4', params: ['0x1', '{"a":1}'] };
      const txReq = { method: 'eth_sendTransaction', params: [{ to: ZERO_ADDR }] };

      // beginConnect exclusivity: blocks second beginConnect AND beginReview while connect grant is open
      const endConnect = bridge.beginConnect();
      assert.throws(() => bridge.beginConnect(), err => err.code === 4100, `${ctx} double beginConnect refused`);
      assert.throws(
        () => bridge.beginReview({ action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }),
        err => err.code === 4100,
        `${ctx} beginReview refused while connect grant active`,
      );
      await assert.rejects(() => bridge.request({ method: 'eth_requestAccounts', params: ['extra'] }), err => err.code === 4100, `${ctx} non-empty connect params refused`);
      assert.equal(await bridge.request({ method: 'eth_requestAccounts' }), 'ok:eth_requestAccounts', `${ctx} connect succeeds once`);
      await assert.rejects(() => bridge.request({ method: 'eth_requestAccounts' }), err => err.code === 4100, `${ctx} second connect refused`);
      endConnect();

      for (const [label, badReview] of [
        ['offer empty', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [] }],
        ['accept empty', { action: 'accept', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [] }],
        ['offer tx', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['offer mixed', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, txReq] }],
        ['offer >2 reqs', { action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2, signReq1] }],
        ['fund sign', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1] }],
        ['fund 2 txs', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq, txReq] }],
        ['unknown action', { action: 'withdraw', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['expired wall', { action: 'fund', expiresAtMs: wallMs, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['expired mono', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs, walletRequests: [txReq] }],
        ['NaN wall', { action: 'fund', expiresAtMs: NaN, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }],
        ['Infinity mono', { action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: Infinity, walletRequests: [txReq] }],
      ]) {
        assert.throws(() => bridge.beginReview(badReview), err => err.code === 4100, `${ctx} bad beginReview ${label}`);
      }

      // Single-request offer, approve, and refund actions accepted; beginReview blocks concurrent beginConnect/beginReview
      const endSingleOffer = bridge.beginReview({ action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1] });
      assert.throws(() => bridge.beginConnect(), err => err.code === 4100, `${ctx} beginConnect refused while approval active`);
      assert.throws(
        () => bridge.beginReview({ action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }),
        err => err.code === 4100,
        `${ctx} nested beginReview refused`,
      );
      assert.equal(await bridge.request(signReq1), 'ok:eth_signTypedData_v4', `${ctx} single-request offer ok`);
      endSingleOffer();

      for (const action of ['approve', 'refund']) {
        const end = bridge.beginReview({ action, expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] });
        assert.equal(await bridge.request(txReq), 'ok:eth_sendTransaction', `${ctx} ${action} tx ok`);
        end();
      }

      // Two-step offer + provider rejection clears remaining approval budget!
      const endOfferErr = bridge.beginReview({ action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2] });
      nextReply = async () => { throw new Error('USER_REJECTED'); };
      await assert.rejects(() => bridge.request(signReq1), /USER_REJECTED/, `${ctx} provider error propagates`);
      nextReply = async (req) => `ok:${req.method}`;
      await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} provider error cleared remaining approval`);
      endOfferErr();

      const endOffer = bridge.beginReview({ action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2] });
      await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} out-of-order request refused`);
      assert.equal(await bridge.request(signReq1), 'ok:eth_signTypedData_v4', `${ctx} step 1 ok`);
      assert.equal(await bridge.request(signReq2), 'ok:eth_signTypedData_v4', `${ctx} step 2 ok`);
      await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} budget exhausted`);
      endOffer();

      // Wall-tightened monotonic budget: expiresAtMs = wallMs + 500 (< monoMs + 5000), wall stays stalled, monoMs += 500 -> MUST reject!
      const endTight = bridge.beginReview({ action: 'accept', expiresAtMs: wallMs + 500, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1] });
      monoMs += 500;
      await assert.rejects(() => bridge.request(signReq1), err => err.code === 4100, `${ctx} wall-tightened monotonicDeadline enforced when wall stalled`);
      endTight();

      // Wall-clock rollback CANNOT extend original monotonicExpiresAtMs!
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

      // Physical prompt slot blocks concurrent bridge.request() for the next approved request (wallet-bridge.ts:70)
      // AND survives revoke() until settled; after settling, beginConnect succeeds!
      let settlePrompt;
      let promptProviderCalls = 0;
      const promptEntered = Promise.withResolvers();
      nextReply = () => {
        promptProviderCalls++;
        return new Promise(resolve => { settlePrompt = () => resolve('0xlate'); promptEntered.resolve(); });
      };
      const endConcurrentOffer = bridge.beginReview({ action: 'offer', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [signReq1, signReq2] });
      const inFlight = bridge.request(signReq1);
      await promptEntered.promise;
      try {
        // current.next is now 1, so signReq2 matches current.requests[1]; only physicalPrompt blocks it!
        await assert.rejects(() => bridge.request(signReq2), err => err.code === 4100, `${ctx} concurrent second approved request blocked by physicalPrompt`);
        assert.equal(promptProviderCalls, 1, `${ctx} concurrent request must not invoke provider a second time`);
        bridge.revoke();
        assert.throws(() => bridge.beginConnect(), err => err.code === 4100, `${ctx} physicalPrompt still blocks beginConnect after revoke`);
        assert.throws(
          () => bridge.beginReview({ action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }),
          err => err.code === 4100,
          `${ctx} physicalPrompt still blocks beginReview after revoke`,
        );
      } finally {
        settlePrompt();
      }
      await assert.rejects(() => inFlight, err => err.code === 4100, `${ctx} revoked in-flight rejects`);
      endConcurrentOffer();
      const endAfterSettle = bridge.beginConnect();
      endAfterSettle();

      bridge.dispose();
      assert.throws(() => bridge.beginConnect(), err => err.code === 4100, `${ctx} disposed bridge refuses beginConnect`);
      assert.throws(
        () => bridge.beginReview({ action: 'fund', expiresAtMs: wallMs + 5000, monotonicExpiresAtMs: monoMs + 5000, walletRequests: [txReq] }),
        err => err.code === 4100,
        `${ctx} disposed bridge refuses beginReview`,
      );
      await assert.rejects(() => bridge.request({ method: 'eth_chainId' }), err => err.code === 4100, `${ctx} disposed bridge refuses reads`);
    } finally {
      bridge.dispose();
    }
  }
});

test('PBT: syntheticDemoSource integrity & native context-adapter observations (relay onEvent, UTF-16 sort, fail-closed hints, and retirement) invariants', async () => {
  // 1) synthetic-local.ts: digest-first local-only registry + all 3 samples pass real reviewTermsBytes + randomized freshCoreNativeDocument reviews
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
    assert.equal(SYNTHETIC_SAMPLES.every(Object.isFrozen), true, `${ctx} every sample entry frozen`);
    assert.deepEqual(SYNTHETIC_SAMPLES.map(s => s.id), ['fresh-native', 'frozen-native', 'frozen-erc20'], `${ctx} exact 3 sample IDs`);

    for (const sample of loaded.samples) {
      const bytes = await sample.load(BigInt(FIXED_NOW));
      const reviewed = await reviewTermsBytes(loaded.registry, bytes);
      assert.equal(reviewed.ok, true, `${ctx} sample ${sample.id} passes real reviewTermsBytes`);
      if (sample.id === 'fresh-native') {
        assert.equal(reviewed.value.unsupportedCapabilities.length, 0, `${ctx} fresh-native has 0 unsupportedCapabilities`);
      }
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
      const reviewed = await reviewTermsBytes(loaded.registry, docBytes);
      assert.equal(reviewed.ok, true, `${ctx} iter=${i} randomized freshCoreNativeDocument passes reviewTermsBytes`);
      assert.equal(reviewed.value.unsupportedCapabilities.length, 0, `${ctx} iter=${i} 0 unsupportedCapabilities`);
    }
  }

  // 2) context-adapters/observations.ts: relay onEvent, filter shape, UTF-16 code-unit sort, fail-closed publishHint(unknown), mid-flight abort, and all retirement triggers!
  {
    const rng = mulberry32(0x5c020002);
    const ctx = 'seed=0x5c020002 tag=web-context-observations';
    const provider = createLocalNobleNostrProvider();
    const sk = Uint8Array.from({ length: 32 }, (_, k) => (k === 31 ? 7 : 1));
    const eventCrypto = await createRelayEventCrypto(provider, sk);
    const maker = eventCrypto.pubkey;
    const orderId = randHex(rng, 64);
    const otherOrderId = distinctHex(rng, orderId, 64);
    const tradeId = randHex(rng, 64);
    const account = randNonZeroAddr(rng);
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId };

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

    const signedAd = (overrides = {}) => createAdEvent(eventCrypto, {
      app: 'p2p-offramp',
      v: 1,
      orderId,
      revision: 1,
      networkId: 'local-evm',
      assetId: 'native',
      amountMin: '1000',
      amountMax: '2000',
      currency: 'USD',
      railClass: 'bank-transfer',
      expiresAtSeconds: String(FIXED_NOW + 600),
      maker,
      ...overrides,
    }, FIXED_NOW);

    function createHarness({
      captureOk = true,
      subscribeOk = true,
    } = {}) {
      const session = { sessionId: randHex(rng, 32), profileId: randHex(rng, 32), revision: 5 };
      const state = {
        authorityGen: 1,
        brokerGen: 2,
        journalRev: 5,
        liveSession: { ...session },
        leaseDisposed: 0,
        subClosed: 0,
        brokerUnsub: 0,
        capturedFilters: null,
        capturedHandlers: null,
        vaultRetire: null,
        brokerRetire: null,
        nextUnresolved: async () => ({ ok: true, value: [] }),
      };
      const obs = createNativeContextObservers({
        binding,
        relayNetworkId: 'local-evm',
        orderId,
        maker,
        account,
        pool: {
          subscribe(filters, handlers) {
            state.capturedFilters = filters;
            state.capturedHandlers = handlers;
            if (!subscribeOk) return { ok: false, error: 'LIMIT_EXCEEDED' };
            return { ok: true, value: { close() { state.subClosed++; } } };
          },
        },
        verifier: eventCrypto,
        journal: {
          currentRevision: () => state.journalRev,
          unresolved: (...args) => state.nextUnresolved(...args),
        },
        vault: {
          captureSession(_sess, onRetire) {
            state.vaultRetire = onRetire;
            if (!captureOk) return { ok: false, error: { code: 'LOCKED' } };
            return {
              ok: true,
              value: {
                current: () => state.liveSession,
                dispose() { state.leaseDisposed++; },
              },
            };
          },
        },
        session,
        authority: { get currentGeneration() { return state.authorityGen; } },
        broker: {
          get generation() { return state.brokerGen; },
          subscribeInvalidation(fn) {
            state.brokerRetire = fn;
            return () => { state.brokerUnsub++; };
          },
        },
        now: () => FIXED_NOW * 1000,
      });
      return { obs, state, session };
    }

    try {
      // A) Relay subscription filters, onEvent ad observation, wrong-network suppression, deletion filtering, conflict, and throwing verifier!
      {
        const { obs, state } = createHarness();
        try {
          assert.equal(state.capturedFilters.length, 2, `${ctx} 2 relay filters subscribed`);
          assert.deepEqual(state.capturedFilters[0], {
            kinds: [AD_KIND],
            authors: [maker],
            '#d': [AD_D_PREFIX + orderId],
            since: FIXED_NOW - 3600,
            limit: 32,
          }, `${ctx} exact AD_KIND filter`);
          assert.deepEqual(state.capturedFilters[1], {
            kinds: [DELETION_KIND],
            authors: [maker],
            since: FIXED_NOW - 3600,
            limit: 32,
          }, `${ctx} exact DELETION_KIND filter`);

          // Valid signed ad -> relay hint observed
          const ad1 = await signedAd({ revision: 1 });
          state.capturedHandlers.onEvent(ad1);
          assert.equal(obs.inspect().relay?.value.reason, 'observed', `${ctx} valid ad observed`);
          assert.equal(obs.inspect().relay?.value.advertisement?.eventId, ad1.id, `${ctx} observed eventId matches`);

          // Unrelated deletion (different orderId) is ignored while book holds valid local-evm ad1 (unshadows observations.ts:83)
          const seqAfterAd1 = obs.inspect().relay.sequence;
          const unrelatedDel = await createDeletionEvent(eventCrypto, maker, otherOrderId, FIXED_NOW + 1);
          state.capturedHandlers.onEvent(unrelatedDel);
          assert.equal(obs.inspect().relay.sequence, seqAfterAd1, `${ctx} unrelated deletion ignored`);
          assert.equal(obs.inspect().relay?.value.advertisement?.eventId, ad1.id, `${ctx} unrelated deletion preserves observed ad`);

          // Wrong relayNetworkId ad at revision 2 is suppressed (never replaces observed hint with wrong-network ad)
          const wrongNetAd = await signedAd({ revision: 2, networkId: 'other-evm' });
          state.capturedHandlers.onEvent(wrongNetAd);
          assert.equal(obs.inspect().relay.sequence, seqAfterAd1, `${ctx} wrong-network ad suppressed`);

          // Conflicting ad at revision 2 with different amount -> conflict (advertisement: null)
          const conflictAd = await signedAd({ revision: 2, networkId: 'local-evm', amountMin: '1500' });
          state.capturedHandlers.onEvent(conflictAd);
          assert.equal(obs.inspect().relay?.value.reason, 'conflict', `${ctx} conflicting ad publishes conflict`);
          assert.equal(obs.inspect().relay?.value.advertisement, null, `${ctx} conflict clears advertisement`);

          // Matching deletion removes entry from order book -> publishes unknown / advertisement: null
          const matchingDel = await createDeletionEvent(eventCrypto, maker, orderId, FIXED_NOW + 2);
          state.capturedHandlers.onEvent(matchingDel);
          assert.equal(obs.inspect().relay?.value.reason, 'unknown', `${ctx} matching deletion clears entry to unknown`);
          assert.equal(obs.inspect().relay?.value.advertisement, null, `${ctx} deletion clears advertisement`);
        } finally {
          obs.dispose();
        }
      }

      // Throwing event.kind getter inside onEvent hits observations.ts:86 catch { retire(); } immediately!
      {
        const { obs, state } = createHarness();
        try {
          const hostileEvent = {};
          Object.defineProperty(hostileEvent, 'kind', { enumerable: true, get() { throw new Error('EVENT_BOOM'); } });
          state.capturedHandlers.onEvent(hostileEvent);
          assert.equal(obs.inspect().retired, true, `${ctx} throwing event inside onEvent retires observer`);
          assert.equal(state.leaseDisposed, 1, `${ctx} throwing event disposes lease`);
        } finally {
          obs.dispose();
        }
      }

      // B) Journal UTF-16 code-unit sort (distinguished from localeCompare), 256/257 bounds, fail-closed inspect().journal, and mid-flight abort!
      {
        const { obs, state } = createHarness();
        try {
          // 5 base64url IDs whose first characters are '-', '0', 'B', '_', 'a' -> UTF-16 order strictly differs from en-US localeCompare!
          const idDash = Buffer.alloc(32, 0xf8).toString('base64url');  // '-' (0x2d)
          const idZero = Buffer.alloc(32, 0xd0).toString('base64url');  // '0' (0x30)
          const idB = Buffer.alloc(32, 0x04).toString('base64url');     // 'B' (0x42)
          const idUnder = Buffer.alloc(32, 0xfc).toString('base64url'); // '_' (0x5f)
          const idA = Buffer.alloc(32, 0x68).toString('base64url');     // 'a' (0x61)
          const expectedUtf16Order = [idDash, idZero, idB, idUnder, idA];
          assert.deepEqual(expectedUtf16Order.map(s => s[0]), ['-', '0', 'B', '_', 'a'], `${ctx} base64url leading chars confirmed`);
          state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA), makeIntent(idUnder), makeIntent(idDash), makeIntent(idB), makeIntent(idZero)] });
          const r1 = await obs.refreshJournal();
          assert.equal(r1.ok, true, `${ctx} refreshJournal ok`);
          assert.deepEqual(r1.value.pendingIntentIds, expectedUtf16Order, `${ctx} exact UTF-16 code-unit order (not localeCompare)`);
          assert.deepEqual(obs.inspect().journal?.value, { pendingIntentIds: expectedUtf16Order, revision: 5 }, `${ctx} inspect().journal reflects verified hints`);
          assert.equal(Object.isFrozen(r1.value) && Object.isFrozen(r1.value.pendingIntentIds), true, `${ctx} frozen hint`);

          // Exact 256 unique intents accepted vs 257 unique intents -> LIMIT_EXCEEDED (clearing inspect().journal to unknown!)
          const uniqueIntentId = k => {
            const b = new Uint8Array(32);
            b[0] = (k >> 8) & 0xff;
            b[1] = k & 0xff;
            return Buffer.from(b).toString('base64url');
          };
          state.nextUnresolved = async () => ({ ok: true, value: Array.from({ length: 256 }, (_, k) => makeIntent(uniqueIntentId(k))) });
          const r256 = await obs.refreshJournal();
          assert.equal(r256.ok && r256.value.pendingIntentIds.length === 256, true, `${ctx} exact 256 intents accepted`);
          state.nextUnresolved = async () => ({ ok: true, value: Array.from({ length: 257 }, (_, k) => makeIntent(uniqueIntentId(k))) });
          assert.equal((await obs.refreshJournal()).error.code, 'LIMIT_EXCEEDED', `${ctx} 257 unique intents -> LIMIT_EXCEEDED`);
          assert.deepEqual(obs.inspect().journal?.value, { pendingIntentIds: null, revision: null }, `${ctx} LIMIT_EXCEEDED publishes unknown hint`);

          // Unknown journal revision (null) returns unknown hint cleanly
          state.journalRev = null;
          const rUnknown = await obs.refreshJournal();
          assert.equal(rUnknown.ok, true, `${ctx} null revision returns ok unknown hint`);
          assert.deepEqual(rUnknown.value, { pendingIntentIds: null, revision: null }, `${ctx} unknown hint shape`);
          state.journalRev = 5;

          // Fail-closed error cases MUST all publish unknown hint (clearing any prior pendingIntentIds)!
          const otherAcct = `0x${distinctHex(rng, account.slice(2), 40)}`;
          const otherTrade = distinctHex(rng, tradeId, 64);
          for (const [label, setupErr, expectedCode] of [
            ['journal.unresolved !ok', () => { state.nextUnresolved = async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }); }, 'UNAVAILABLE'],
            ['duplicate intentId', () => { state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA), makeIntent(idA)] }); }, 'UNAVAILABLE'],
            ['mismatched account', () => { state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA, { account: otherAcct })] }); }, 'UNAVAILABLE'],
            ['mismatched binding.tradeId', () => { state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA, { binding: { ...binding, tradeId: otherTrade } })] }); }, 'UNAVAILABLE'],
            ['mismatched binding.deploymentId', () => { state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA, { binding: { ...binding, deploymentId: 'other-escrow' } })] }); }, 'UNAVAILABLE'],
            ['journal revision drift', () => { state.nextUnresolved = async () => { state.journalRev = 6; return { ok: true, value: [] }; }; }, 'CONFLICT'],
            ['vault lease revision drift', () => { state.nextUnresolved = async () => { state.liveSession = { ...state.liveSession, revision: 6 }; return { ok: true, value: [] }; }; }, 'CONFLICT'],
          ]) {
            state.journalRev = 5;
            state.liveSession = { ...state.liveSession, revision: 5 };
            state.nextUnresolved = async () => ({ ok: true, value: [makeIntent(idA)] });
            assert.equal((await obs.refreshJournal()).ok, true, `${ctx} seed known hint before ${label}`);
            setupErr();
            assert.equal((await obs.refreshJournal()).error.code, expectedCode, `${ctx} ${label} -> ${expectedCode}`);
            assert.deepEqual(obs.inspect().journal?.value, { pendingIntentIds: null, revision: null }, `${ctx} ${label} resets inspect().journal to unknown`);
          }
          state.journalRev = 5;
          state.liveSession = { ...state.liveSession, revision: 5 };

          // Synchronized concurrent refreshJournal -> LIMIT_EXCEEDED AND mid-flight external AbortSignal abort -> CANCELLED!
          let releaseJ;
          const enteredJ = Promise.withResolvers();
          const extAbort = new AbortController();
          state.nextUnresolved = () => new Promise(resolve => { releaseJ = () => resolve({ ok: true, value: [makeIntent(idA)] }); enteredJ.resolve(); });
          const inflightJ = obs.refreshJournal(extAbort.signal);
          await enteredJ.promise;
          try {
            assert.equal((await obs.refreshJournal()).error.code, 'LIMIT_EXCEEDED', `${ctx} concurrent refreshJournal LIMIT_EXCEEDED`);
            extAbort.abort();
          } finally {
            releaseJ();
          }
          assert.equal((await inflightJ).error.code, 'CANCELLED', `${ctx} mid-flight external abort -> CANCELLED`);

          const abortedAc = new AbortController();
          abortedAc.abort();
          assert.equal((await obs.refreshJournal(abortedAc.signal)).error.code, 'CANCELLED', `${ctx} pre-aborted -> CANCELLED`);
          assert.equal((await obs.refreshJournal({})).error.code, 'INVALID_INPUT', `${ctx} forged signal -> INVALID_INPUT`);

          // Authority generation bump retires observers and cleans up subscription, broker listener, and vault lease!
          state.authorityGen = 2;
          assert.equal((await obs.refreshJournal()).error.code, 'CANCELLED', `${ctx} bumped authority generation retires observer`);
          assert.equal(obs.inspect().retired, true, `${ctx} inspect().retired true`);
          assert.equal(obs.inspect().journal, null, `${ctx} inspect().journal null after retirement`);
          assert.equal(state.leaseDisposed, 1, `${ctx} vault lease disposed once`);
          assert.equal(state.subClosed, 1, `${ctx} relay subscription closed once`);
          assert.equal(state.brokerUnsub, 1, `${ctx} broker unsubscribed once`);
        } finally {
          obs.dispose();
        }
      }

      // C) Every independent retirement path: broker callback, broker.generation bump, vault retire callback, null/mismatched session, capture failure, subscribe failure!
      for (const [label, opts, trigger] of [
        ['broker invalidation callback', {}, h => h.state.brokerRetire()],
        ['broker.generation bump', {}, h => { h.state.brokerGen = 3; }],
        ['vault retire callback', {}, h => h.state.vaultRetire()],
        ['vault lease current() null', {}, h => { h.state.liveSession = null; }],
        ['vault lease sessionId mismatch', {}, h => { h.state.liveSession = { ...h.state.liveSession, sessionId: distinctHex(rng, h.session.sessionId, 32) }; }],
        ['vault lease profileId mismatch', {}, h => { h.state.liveSession = { ...h.state.liveSession, profileId: distinctHex(rng, h.session.profileId, 32) }; }],
        ['captureSession fails on init', { captureOk: false }, () => {}],
        ['pool.subscribe fails on init', { subscribeOk: false }, () => {}],
      ]) {
        const h = createHarness(opts);
        try {
          trigger(h);
          assert.equal((await h.obs.refreshJournal()).error.code, 'CANCELLED', `${ctx} ${label} -> CANCELLED`);
          assert.equal(h.obs.inspect().retired, true, `${ctx} ${label} -> retired`);
          assert.equal(h.obs.inspect().journal, null, `${ctx} ${label} -> journal cleared`);
        } finally {
          h.obs.dispose();
        }
      }

      // D) Constructor validation guards
      assert.throws(
        () => createNativeContextObservers({
          binding, relayNetworkId: 'bad network!', orderId, maker, account,
          pool: { subscribe: () => ({ ok: false }) }, verifier: eventCrypto,
          journal: { currentRevision: () => null, unresolved: async () => ({ ok: true, value: [] }) },
          vault: { captureSession: () => ({ ok: false }) },
          session: { sessionId: randHex(rng, 32), profileId: randHex(rng, 32), revision: 1 },
          authority: { currentGeneration: 0 }, broker: { generation: 0, subscribeInvalidation: () => () => {} },
        }),
        /Invalid compiled relay mapping/,
        `${ctx} invalid relayNetworkId refused`,
      );
      assert.throws(
        () => createNativeContextObservers({
          binding, relayNetworkId: 'local-evm', orderId, maker, account,
          pool: { subscribe: () => ({ ok: false }) }, verifier: eventCrypto,
          journal: { currentRevision: () => null, unresolved: async () => ({ ok: true, value: [] }) },
          vault: { captureSession: () => ({ ok: false }) },
          session: { sessionId: randHex(rng, 32), profileId: randHex(rng, 32), revision: 1 },
          authority: { currentGeneration: -1 }, broker: { generation: 0, subscribeInvalidation: () => () => {} },
        }),
        /Invalid native source generation/,
        `${ctx} negative sourceGeneration refused`,
      );
    } finally {
      eventCrypto.dispose();
    }
  }
});
