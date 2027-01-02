import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  RELEASE_ENABLED,
  DISPLAY_MAX_AGE_MS,
  MAX_PENDING_RECONCILIATIONS,
  createTradeAuthority,
} from '../../../packages/domain/src/authority.ts';
import { RegistryService } from '../../../packages/domain/index.ts';
import {
  NATIVE_PAYMENT_PREFLIGHT_LIMITS,
  createEvmPaymentPreflight,
} from '../../../packages/wallet/src/evm-payment-preflight.ts';
import {
  parsePreparedEvmRequest,
  createEvmExecution,
} from '../../../packages/wallet/src/evm-execution.ts';
import {
  buildGetTrade,
  buildTradeIdOf,
} from '../../../packages/wallet/src/evm-escrow.ts';
import { evmTermsHash, keccak256 } from '../../../packages/wallet/src/evm-terms.ts';
import {
  MAX_RPC_READS,
  MAX_RUNTIME_CODE_BYTES,
  EvmChainReader,
} from '../../../packages/chain-evm/src/reader.ts';

const ENC = new TextEncoder();
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const templateRegistry = JSON.parse(
  await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url), 'utf8'),
);
const scenarioFixture = JSON.parse(
  await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url), 'utf8'),
);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function toHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randHex(rng, bytes) {
  return toHex(randBytes(rng, bytes));
}

function randAddress(rng) {
  const b = randBytes(rng, 20);
  if (b.every(x => x === 0)) b[19] = 1;
  return `0x${toHex(b)}`;
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function hexQty(value) {
  return `0x${BigInt(value).toString(16)}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function encodeBase64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function selectorOf(signature) {
  return toHex(keccak_256(ENC.encode(signature))).slice(0, 8);
}

// ============================================================================
// TEST 1: packages/domain/src/authority.ts (G08 TradeAuthority reducer)
// ============================================================================
test('PBT: TradeAuthority G08 source separation, contradiction matrix, freshness boundary, slot caps & wallet dispatch', async () => {
  const seed = 0x51a7c001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=trade-authority`;

  // 1. Pinned constants and constructor validation.
  assert.equal(RELEASE_ENABLED, 0, `${tag}: RELEASE_ENABLED === 0`);
  assert.equal(DISPLAY_MAX_AGE_MS, 30_000, `${tag}: DISPLAY_MAX_AGE_MS === 30_000`);
  assert.equal(MAX_PENDING_RECONCILIATIONS, 4, `${tag}: MAX_PENDING_RECONCILIATIONS === 4`);

  const binding = {
    chain: 'evm',
    networkId: 'eip155:11155111',
    deploymentId: 'escrow-v1',
    tradeId: randHex(rng, 32),
  };
  const otherBinding = { ...binding, tradeId: randHex(rng, 32) };

  const mkObs = (overrides = {}) => ({
    binding: { ...binding },
    generation: 0,
    requestSequence: 1,
    anchor: { height: '100', hash: `0x${'11'.repeat(32)}` },
    state: 'funded',
    finality: 'finalized',
    observedAt: 10_000,
    ...overrides,
  });

  const mkEnv = (source, kind, data, overrides = {}) => ({
    version: 1,
    eventId: encodeBase64url(randBytes(rng, 32)),
    binding: { ...binding },
    source,
    kind,
    generation: 0,
    sequence: 1,
    observedAt: 10_000,
    data,
    ...overrides,
  });

  assert.throws(
    () => createTradeAuthority({ binding, generation: 0, walletGeneration: 0, readValidated: null }),
    err => err?.name === 'CoreSchemaError',
    `${tag}: non-function readValidated throws CoreSchemaError`,
  );
  assert.throws(
    () => createTradeAuthority({ binding: { ...binding, chain: 'btc' }, generation: 0, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) }),
    err => err?.name === 'CoreSchemaError',
    `${tag}: invalid binding throws CoreSchemaError`,
  );
  assert.throws(
    () => createTradeAuthority({ binding, generation: -1, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) }),
    err => err?.name === 'CoreSchemaError',
    `${tag}: negative generation throws CoreSchemaError`,
  );
  assert.throws(
    () => createTradeAuthority({ binding, generation: 1.5, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) }),
    err => err?.name === 'CoreSchemaError',
    `${tag}: fractional generation throws CoreSchemaError`,
  );
  assert.throws(
    () => createTradeAuthority({ binding, generation: Number.MAX_SAFE_INTEGER, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) }),
    err => err?.name === 'CoreSchemaError' && err.code === 'LIMIT_EXCEEDED',
    `${tag}: MAX_SAFE_INTEGER generation throws LIMIT_EXCEEDED`,
  );
  assert.throws(
    () => createTradeAuthority({ binding, generation: 0, walletGeneration: Number.MAX_SAFE_INTEGER, readValidated: async () => ({ ok: true, value: mkObs() }) }),
    err => err?.name === 'CoreSchemaError' && err.code === 'LIMIT_EXCEEDED',
    `${tag}: MAX_SAFE_INTEGER walletGeneration throws LIMIT_EXCEEDED`,
  );

  // 2. Source separation, fiat claims, frozen views, and exact 30_000ms freshness boundary.
  {
    const a = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async (_b, req) => ({ ok: true, value: mkObs({ generation: req.generation, requestSequence: req.requestSequence }) }),
    });
    try {
      assert.equal(a.economicPreparationAllowed(), false, `${tag}: economicPreparationAllowed() === false`);
      assert.equal(a.currentGeneration, 0, `${tag}: initial currentGeneration === 0`);
      assert.equal(a.readConflict(), null, `${tag}: initial readConflict() === null`);
      const v0 = a.readView(10_000);
      assert.equal(v0.chain, null, `${tag}: initial view.chain === null`);
      assert.equal(v0.chainHealth, 'loading', `${tag}: initial view.chainHealth === 'loading'`);
      assert.equal(v0.fiatClaim, 'none', `${tag}: initial view.fiatClaim === 'none'`);
      assert.equal(Object.isFrozen(v0), true, `${tag}: initial view is frozen`);

      for (const source of ['relay', 'journal', 'chain', 'wallet']) {
        assert.equal(a.dispatchLocal(mkEnv(source, 'chain-snapshot', mkObs())), 'invalid', `${tag}: dispatchLocal(${source}, chain-snapshot) is invalid`);
      }
      assert.equal(a.dispatchLocal(null), 'invalid', `${tag}: dispatchLocal(null) is invalid`);

      a.setFiatClaim('buyer-claims-paid');
      assert.equal(a.readView(10_000).fiatClaim, 'buyer-claims-paid', `${tag}: setFiatClaim(buyer-claims-paid) updates view`);
      assert.equal(a.readView(10_000).chain, null, `${tag}: fiatClaim never creates chain state`);
      a.setFiatClaim('seller-attests-received');
      assert.equal(a.readView(10_000).fiatClaim, 'seller-attests-received', `${tag}: setFiatClaim(seller-attests-received) updates view`);
      a.setFiatClaim('none');
      assert.equal(a.readView(10_000).fiatClaim, 'none', `${tag}: setFiatClaim(none) clears claim`);
      assert.throws(() => a.setFiatClaim('forged-claim'), err => err?.name === 'CoreSchemaError', `${tag}: invalid fiatClaim throws CoreSchemaError`);

      const r1 = await a.refresh(binding);
      assert.equal(r1.ok, true, `${tag}: valid refresh succeeds`);
      assert.equal(a.readView(10_000).chainHealth, 'fresh', `${tag}: age 0ms is fresh`);
      assert.equal(a.readView(10_000 + DISPLAY_MAX_AGE_MS - 1).chainHealth, 'fresh', `${tag}: age 29_999ms is fresh`);
      assert.equal(a.readView(10_000 + DISPLAY_MAX_AGE_MS).chainHealth, 'stale', `${tag}: age 30_000ms is stale`);
      assert.equal(a.readView(9_999).chainHealth, 'stale', `${tag}: negative age (-1ms) is stale`);
      assert.equal(a.readView(Number.NaN).chainHealth, 'stale', `${tag}: NaN nowMs is stale`);
      assert.equal(a.readView(10_000.5).chainHealth, 'stale', `${tag}: non-integer nowMs is stale`);

      // Input guards on refresh & invalidate.
      const badRef = await a.refresh({ ...binding, chain: 'unknown' });
      assert.equal(badRef.ok === false && badRef.error.code === 'INVALID_INPUT', true, `${tag}: invalid binding on refresh -> INVALID_INPUT`);
      const wrongRef = await a.refresh(otherBinding);
      assert.equal(wrongRef.ok === false && wrongRef.error.code === 'WRONG_CHAIN', true, `${tag}: different binding on refresh -> WRONG_CHAIN`);
      const preAc = new AbortController();
      preAc.abort();
      const preAborted = await a.refresh(binding, preAc.signal);
      assert.equal(preAborted.ok === false && preAborted.error.code === 'CANCELLED', true, `${tag}: pre-aborted refresh -> CANCELLED`);

      const badInv = a.invalidate({ ...binding, chain: 'unknown' });
      assert.equal(badInv.ok === false && badInv.error.code === 'INVALID_INPUT', true, `${tag}: invalid binding on invalidate -> INVALID_INPUT`);
      const wrongInv = a.invalidate(otherBinding);
      assert.equal(wrongInv.ok === false && wrongInv.error.code === 'WRONG_CHAIN', true, `${tag}: different binding on invalidate -> WRONG_CHAIN`);
      const okInv = a.invalidate(binding);
      assert.equal(okInv.ok, true, `${tag}: invalidate(binding) succeeds`);
      assert.equal(a.currentGeneration, 1, `${tag}: invalidate bumps generation to 1`);
      assert.equal(a.readView(10_000).chainHealth, 'stale', `${tag}: invalidate marks populated chain stale`);
    } finally {
      a.dispose();
    }
    a.setFiatClaim('buyer-claims-paid');
    assert.equal(a.readView(10_000).fiatClaim, 'none', `${tag}: setFiatClaim after dispose is no-op`);
    assert.equal(a.invalidate(binding).error.code, 'CANCELLED', `${tag}: invalidate after dispose -> CANCELLED`);
    assert.equal((await a.refresh(binding)).error.code, 'CANCELLED', `${tag}: refresh after dispose -> CANCELLED`);
    assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 })), 'stale', `${tag}: dispatchLocal after dispose -> stale`);
  }

  // 3. Complete contradiction matrix (all 7 contradiction branches + chained conflict + forward recovery).
  const h1 = `0x${randHex(rng, 32)}`;
  const h2 = `0x${randHex(rng, 32)}`;
  const h3 = `0x${randHex(rng, 32)}`;
  const contradictionCases = [
    ['height-regression', mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '99', hash: h2 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '100', hash: h3 }, state: 'funded', finality: 'confirmed' })],
    ['same-height-diff-hash', mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '100', hash: h2 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '101', hash: h3 }, state: 'funded', finality: 'confirmed' })],
    ['same-height-same-hash-diff-state', mkObs({ anchor: { height: '100', hash: h1 }, state: 'absent', finality: 'confirmed' }), mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'funded', finality: 'confirmed' })],
    ['finality-finalized-to-confirmed', mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'finalized' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '102', hash: h3 }, state: 'funded', finality: 'confirmed' })],
    ['finality-confirmed-to-pending', mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'confirmed' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'funded', finality: 'pending' }), mkObs({ anchor: { height: '102', hash: h3 }, state: 'funded', finality: 'pending' })],
    ['released-regression', mkObs({ anchor: { height: '100', hash: h1 }, state: 'released', finality: 'finalized' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'refunded', finality: 'finalized' }), mkObs({ anchor: { height: '102', hash: h3 }, state: 'refunded', finality: 'finalized' })],
    ['refunded-regression', mkObs({ anchor: { height: '100', hash: h1 }, state: 'refunded', finality: 'finalized' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'funded', finality: 'finalized' }), mkObs({ anchor: { height: '102', hash: h3 }, state: 'funded', finality: 'finalized' })],
    ['funded-to-absent', mkObs({ anchor: { height: '100', hash: h1 }, state: 'funded', finality: 'pending' }), mkObs({ anchor: { height: '101', hash: h2 }, state: 'absent', finality: 'pending' }), mkObs({ anchor: { height: '102', hash: h3 }, state: 'absent', finality: 'pending' })],
  ];

  for (const [label, initial, conflicting, recovery] of contradictionCases) {
    let step = 0;
    const seq = [initial, conflicting, recovery];
    const a = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async (_b, req) => ({ ok: true, value: { ...seq[step++], generation: req.generation, requestSequence: req.requestSequence } }),
    });
    try {
      const r1 = await a.refresh(binding);
      assert.equal(r1.ok, true, `${tag} ${label}: initial observation accepted`);
      const r2 = await a.refresh(binding);
      assert.equal(r2.ok === false && r2.error.code === 'INTEGRITY_FAILURE', true, `${tag} ${label}: contradiction yields INTEGRITY_FAILURE`);
      assert.equal(a.readView(10_000).chainHealth, 'reorged', `${tag} ${label}: chainHealth latched to reorged`);
      assert.equal(a.readView(10_000).chain.state, initial.state, `${tag} ${label}: contradicted view preserves prior chain state`);
      const c = a.readConflict();
      assert.equal(c !== null && c.previous.anchor.hash === initial.anchor.hash && c.current.anchor.hash === conflicting.anchor.hash, true, `${tag} ${label}: readConflict captures previous and current`);
      // invalidate while conflicted must keep chainHealth === 'reorged'!
      assert.equal(a.invalidate(binding).ok, true, `${tag} ${label}: invalidate during conflict succeeds`);
      assert.equal(a.readView(10_000).chainHealth, 'reorged', `${tag} ${label}: invalidate during conflict preserves reorged health`);
      // Forward consistent observation resolves conflict!
      const r3 = await a.refresh(binding);
      assert.equal(r3.ok, true, `${tag} ${label}: consistent forward read clears conflict`);
      assert.equal(a.readConflict(), null, `${tag} ${label}: readConflict cleared after consistent recovery`);
      assert.equal(a.readView(10_000).chainHealth, 'fresh', `${tag} ${label}: chainHealth restored to fresh`);
      assert.equal(a.readView(10_000).chain.anchor.hash, recovery.anchor.hash, `${tag} ${label}: view updated to recovery observation`);
    } finally {
      a.dispose();
    }
  }

  // Chained contradiction (conflict.current contradicted again -> keeps original conflict.previous, updates conflict.current) + error during conflict keeps 'reorged'!
  {
    let step = 0;
    const obsA = mkObs({ anchor: { height: '100', hash: h1 }, state: 'released', finality: 'finalized' });
    const obsB = mkObs({ anchor: { height: '101', hash: h2 }, state: 'refunded', finality: 'finalized' });
    const obsC = mkObs({ anchor: { height: '98', hash: h3 }, state: 'funded', finality: 'pending' });
    const a = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async (_b, req) => {
        step++;
        if (step === 1) return { ok: true, value: { ...obsA, generation: req.generation, requestSequence: req.requestSequence } };
        if (step === 2) return { ok: true, value: { ...obsB, generation: req.generation, requestSequence: req.requestSequence } };
        if (step === 3) return { ok: true, value: { ...obsC, generation: req.generation, requestSequence: req.requestSequence } };
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'SECRET_TOKEN_XYZ' } };
      },
    });
    try {
      assert.equal((await a.refresh(binding)).ok, true, `${tag}: chained conflict step 1 ok`);
      assert.equal((await a.refresh(binding)).error.code, 'INTEGRITY_FAILURE', `${tag}: chained conflict step 2 INTEGRITY_FAILURE`);
      assert.equal((await a.refresh(binding)).error.code, 'INTEGRITY_FAILURE', `${tag}: chained conflict step 3 still INTEGRITY_FAILURE`);
      assert.equal(a.readConflict().previous.anchor.hash, h1, `${tag}: chained conflict retains original previous`);
      assert.equal(a.readConflict().current.anchor.hash, h3, `${tag}: chained conflict advances current to obsC`);
      const errDuringConflict = await a.refresh(binding);
      assert.equal(errDuringConflict.ok === false && errDuringConflict.error.code === 'UNAVAILABLE', true, `${tag}: error during conflict returns UNAVAILABLE`);
      assert.equal(JSON.stringify(errDuringConflict).includes('SECRET_TOKEN_XYZ'), false, `${tag}: error omits provider message`);
      assert.equal(a.readView(10_000).chainHealth, 'reorged', `${tag}: error during conflict keeps chainHealth=reorged`);
    } finally {
      a.dispose();
    }
  }

  // 4. Hostile adapter results (sync throw, rejection, non-boolean ok, getter ok/value/error, mismatched binding/gen/seq, error health).
  {
    const hostileOk = {};
    let getterHits = 0;
    Object.defineProperty(hostileOk, 'ok', { get() { getterHits++; return true; } });
    const hostileVal = { ok: true };
    Object.defineProperty(hostileVal, 'value', { get() { getterHits++; return mkObs(); } });
    const hostileErr = { ok: false };
    Object.defineProperty(hostileErr, 'error', { get() { getterHits++; return { code: 'UNAVAILABLE' }; } });

    const badReturns = [
      ['non-boolean-ok', () => ({ ok: 'yes', value: mkObs() }), 'INTEGRITY_FAILURE', 'reorged'],
      ['accessor-ok', () => hostileOk, 'INTEGRITY_FAILURE', 'reorged'],
      ['accessor-value', () => hostileVal, 'INTEGRITY_FAILURE', 'reorged'],
      ['accessor-error', () => hostileErr, 'INTEGRITY_FAILURE', 'reorged'],
      ['missing-value', () => ({ ok: true }), 'INTEGRITY_FAILURE', 'reorged'],
      ['missing-error', () => ({ ok: false }), 'INTEGRITY_FAILURE', 'reorged'],
      ['wrong-binding', (_b, req) => ({ ok: true, value: mkObs({ binding: otherBinding, generation: req.generation, requestSequence: req.requestSequence }) }), 'INTEGRITY_FAILURE', 'reorged'],
      ['wrong-gen', (_b, req) => ({ ok: true, value: mkObs({ generation: req.generation + 1, requestSequence: req.requestSequence }) }), 'INTEGRITY_FAILURE', 'reorged'],
      ['wrong-seq', (_b, req) => ({ ok: true, value: mkObs({ generation: req.generation, requestSequence: req.requestSequence + 1 }) }), 'INTEGRITY_FAILURE', 'reorged'],
      ['sync-throw', () => { throw new Error('SECRET_TOKEN_XYZ'); }, 'UNAVAILABLE', 'unavailable'],
      ['async-reject', async () => { throw new Error('SECRET_TOKEN_XYZ'); }, 'UNAVAILABLE', 'unavailable'],
      ['integrity-err', async () => ({ ok: false, error: { code: 'INTEGRITY_FAILURE' } }), 'INTEGRITY_FAILURE', 'reorged'],
    ];
    for (const [label, readerFn, code, health] of badReturns) {
      const a = createTradeAuthority({ binding, generation: 0, walletGeneration: 0, readValidated: readerFn });
      try {
        const res = await a.refresh(binding);
        assert.equal(res.ok === false && res.error.code === code, true, `${tag} ${label}: returns ${code}`);
        assert.equal(a.readView(10_000).chainHealth, health, `${tag} ${label}: sets chainHealth=${health}`);
        assert.equal(a.readView(10_000).chain, null, `${tag} ${label}: never populates chain`);
      } finally {
        a.dispose();
      }
    }
    assert.equal(getterHits, 0, `${tag}: hostile ok/value/error accessors are never evaluated`);
  }

  // 5. MAX_PENDING_RECONCILIATIONS = 4 slot exhaustion, supersession, and deterministic slot release!
  {
    const gates = [];
    const signals = [];
    const a = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: (_b, req) => {
        const g = deferred();
        gates.push(g);
        signals.push(req.signal);
        return g.promise;
      },
    });
    try {
      const t0 = a.refresh(binding);
      const t1 = a.refresh(binding);
      const t2 = a.refresh(binding);
      const t3 = a.refresh(binding);
      assert.equal(gates.length, 4, `${tag}: 4 concurrent refreshes start 4 physical readers`);
      assert.equal(signals[0].aborted && signals[1].aborted && signals[2].aborted, true, `${tag}: older 3 requests aborted by supersession`);
      assert.equal(signals[3].aborted, false, `${tag}: latest 4th request stays active`);
      assert.equal((await t0).error.code, 'CANCELLED', `${tag}: t0 settles CANCELLED`);
      assert.equal((await t1).error.code, 'CANCELLED', `${tag}: t1 settles CANCELLED`);
      assert.equal((await t2).error.code, 'CANCELLED', `${tag}: t2 settles CANCELLED`);
      assert.equal(a.readView(10_000).chainHealth, 'loading', `${tag}: superseded cancellations never clobber loading to unavailable`);

      // 5th refresh refused LIMIT_EXCEEDED while all 4 underlying promises remain unsettled!
      const t4 = await a.refresh(binding);
      assert.equal(t4.ok === false && t4.error.code === 'LIMIT_EXCEEDED', true, `${tag}: 5th refresh refused LIMIT_EXCEEDED`);
      assert.equal(gates.length, 4, `${tag}: refused 5th refresh never starts reader`);

      // Resolve live 4th reader -> awaits completion AFTER pending.delete(controller3)!
      gates[3].resolve({ ok: true, value: mkObs({ requestSequence: 4, state: 'funded' }) });
      const r3 = await t3;
      assert.equal(r3.ok && r3.value.state === 'funded', true, `${tag}: live 4th refresh succeeds`);

      // Now 1 slot is free, so 5th reader starts and shows 'stale' while in flight!
      const t5 = a.refresh(binding);
      assert.equal(gates.length, 5, `${tag}: after slot freed, next refresh starts 5th reader`);
      assert.equal(a.readView(10_000).chainHealth, 'stale', `${tag}: populated authority reports stale while refresh is in flight`);
      // Resolve aborted older gate 0 with 'released' -> MUST NOT overwrite view!
      gates[0].resolve({ ok: true, value: mkObs({ requestSequence: 1, state: 'released' }) });
      gates[1].resolve({ ok: true, value: mkObs({ requestSequence: 2, state: 'released' }) });
      gates[2].resolve({ ok: true, value: mkObs({ requestSequence: 3, state: 'released' }) });
      gates[4].resolve({ ok: true, value: mkObs({ requestSequence: 5, state: 'funded', anchor: { height: '101', hash: h2 } }) });
      const r5 = await t5;
      assert.equal(r5.ok && r5.value.anchor.height === '101', true, `${tag}: 5th refresh updates view to height 101`);
      assert.equal(a.readView(10_000).chain.state, 'funded', `${tag}: late aborted readers never mutate chain state`);
    } finally {
      a.dispose();
    }
  }

  // 5b. Unshadowed post-await isCurrent() race (A36), external mid-flight abort (A31), dispose mid-flight (A16),
  //     rejection slot release (A35), reorged age & in-flight preservation (A64, A33), and direct invalidate resets (A21, A22, A23, A26)!
  {
    // A36: settled wins Promise.race in the SAME turn before invalidate() aborts controller!
    const gRace = deferred();
    const aRace = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: () => gRace.promise,
    });
    try {
      const pRace = aRace.refresh(binding);
      gRace.resolve({ ok: true, value: mkObs({ requestSequence: 1, state: 'released' }) });
      assert.equal(aRace.invalidate(binding).ok, true, `${tag}: same-turn invalidate succeeds`);
      const resRace = await pRace;
      assert.equal(resRace.ok === false && resRace.error.code === 'CANCELLED', true, `${tag}: same-turn settled+invalidate fails CANCELLED via isCurrent()`);
      assert.equal(aRace.readView(10_000).chain, null, `${tag}: stale same-turn observation never mutates view`);
      assert.equal(aRace.readView(10_000).chainHealth, 'loading', `${tag}: direct invalidate with null chain preserves loading`);
    } finally {
      aRace.dispose();
    }

    // A31: external AbortController aborts mid-flight refresh!
    const gExt = deferred();
    let extSig = null;
    const aExt = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: (_b, req) => { extSig = req.signal; return gExt.promise; },
    });
    try {
      const ac = new AbortController();
      const pExt = aExt.refresh(binding, ac.signal);
      ac.abort();
      assert.equal(extSig.aborted, true, `${tag}: external abort propagates to readValidated signal`);
      assert.equal((await pExt).error.code, 'CANCELLED', `${tag}: mid-flight external abort settles CANCELLED`);
      gExt.resolve({ ok: true, value: mkObs({ requestSequence: 1 }) });
    } finally {
      aExt.dispose();
    }

    // A16: dispose() mid-flight aborts pending readValidated signal!
    const gDisp = deferred();
    let dispSig = null;
    const aDisp = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: (_b, req) => { dispSig = req.signal; return gDisp.promise; },
    });
    const pDisp = aDisp.refresh(binding);
    aDisp.dispose();
    assert.equal(dispSig.aborted, true, `${tag}: dispose aborts in-flight readValidated signal`);
    assert.equal((await pDisp).error.code, 'CANCELLED', `${tag}: dispose mid-flight settles CANCELLED`);
    gDisp.resolve({ ok: true, value: mkObs({ requestSequence: 1 }) });

    // A35: rejected readValidated releases pending slot every time (exceeding MAX_PENDING_RECONCILIATIONS)!
    let rejectCalls = 0;
    const aRej = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async () => { rejectCalls++; throw new Error('SECRET_TOKEN_XYZ'); },
    });
    try {
      for (let i = 0; i < MAX_PENDING_RECONCILIATIONS + 2; i++) {
        const r = await aRej.refresh(binding);
        assert.equal(r.ok === false && r.error.code === 'UNAVAILABLE', true, `${tag} rej[${i}]: returns UNAVAILABLE`);
      }
      assert.equal(rejectCalls, MAX_PENDING_RECONCILIATIONS + 2, `${tag}: rejected promises free pending slots`);
    } finally {
      aRej.dispose();
    }

    // A64 & A33: conflicted authority preserves 'reorged' past DISPLAY_MAX_AGE_MS and while a refresh is in flight!
    let cStep = 0;
    const gInflightConflict = deferred();
    const aConf = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async (_b, req) => {
        cStep++;
        if (cStep === 1) return { ok: true, value: mkObs({ requestSequence: req.requestSequence, state: 'released', anchor: { height: '100', hash: h1 } }) };
        if (cStep === 2) return { ok: true, value: mkObs({ requestSequence: req.requestSequence, state: 'refunded', anchor: { height: '101', hash: h2 } }) };
        return gInflightConflict.promise;
      },
    });
    try {
      assert.equal((await aConf.refresh(binding)).ok, true, `${tag}: conflict setup step 1 ok`);
      assert.equal((await aConf.refresh(binding)).error.code, 'INTEGRITY_FAILURE', `${tag}: conflict setup step 2 reorged`);
      assert.equal(aConf.readView(10_000 + DISPLAY_MAX_AGE_MS + 5_000).chainHealth, 'reorged', `${tag}: reorged health never downgrades to stale past DISPLAY_MAX_AGE_MS`);
      const pConfInflight = aConf.refresh(binding);
      assert.equal(aConf.readView(10_000).chainHealth, 'reorged', `${tag}: in-flight refresh during conflict keeps chainHealth=reorged`);
      gInflightConflict.resolve({ ok: true, value: mkObs({ requestSequence: 3, state: 'refunded', anchor: { height: '102', hash: h3 } }) });
      assert.equal((await pConfInflight).ok, true, `${tag}: consistent forward read resolves in-flight conflict`);
    } finally {
      aConf.dispose();
    }

    // A21, A22, A23: explicit invalidate resets walletSequence=-1, clears seen, and resets latestIssued=0!
    const observedSeqs = [];
    const aReset = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: async (_b, req) => {
        observedSeqs.push(req.requestSequence);
        return { ok: true, value: mkObs({ generation: req.generation, requestSequence: req.requestSequence }) };
      },
    });
    try {
      const reusedId = encodeBase64url(randBytes(rng, 32));
      const freshId = encodeBase64url(randBytes(rng, 32));
      assert.equal((await aReset.refresh(binding)).ok, true, `${tag}: reset test refresh 1 ok`);
      assert.equal((await aReset.refresh(binding)).ok, true, `${tag}: reset test refresh 2 ok`);
      assert.deepEqual(observedSeqs, [1, 2], `${tag}: requestSequence increments 1 -> 2`);
      assert.equal(
        aReset.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { eventId: reusedId, generation: 0, sequence: 5 })),
        'accepted',
        `${tag}: initial wallet event at sequence 5 accepted`,
      );
      assert.equal(aReset.invalidate(binding).ok, true, `${tag}: explicit invalidate resets sequence, seen & latestIssued`);
      assert.equal((await aReset.refresh(binding)).ok, true, `${tag}: post-invalidate refresh ok`);
      assert.equal(observedSeqs.at(-1), 1, `${tag}: explicit invalidate resets requestSequence to 1`);
      assert.equal(
        aReset.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 2 }, { eventId: freshId, generation: aReset.currentGeneration, sequence: 0 })),
        'accepted',
        `${tag}: explicit invalidate resets walletSequence to -1 (accepts sequence=0)`,
      );
      assert.equal(aReset.invalidate(binding).ok, true, `${tag}: second explicit invalidate clears freshId from seen`);
      assert.equal(
        aReset.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 3 }, { eventId: freshId, generation: aReset.currentGeneration, sequence: 6 })),
        'accepted',
        `${tag}: explicit invalidate clears seen (reused freshId accepted in new generation)`,
      );
    } finally {
      aReset.dispose();
    }
  }

  // 6. dispatchLocal: wallet invalidation, exact duplicate detection, stale guards & MAX_SAFE_INTEGER auto-dispose!
  {
    const gate = deferred();
    let capturedSig = null;
    const a = createTradeAuthority({
      binding,
      generation: 0,
      walletGeneration: 0,
      readValidated: (_b, req) => {
        capturedSig = req.signal;
        return gate.promise;
      },
    });
    try {
      const inflight = a.refresh(binding);
      const id1 = encodeBase64url(randBytes(rng, 32));
      const id2 = encodeBase64url(randBytes(rng, 32));

      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { binding: otherBinding })), 'stale', `${tag}: wrong binding wallet event -> stale`);
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { generation: 9 })), 'stale', `${tag}: wrong generation wallet event -> stale`);
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 0 }, { sequence: 1 })), 'stale', `${tag}: non-advancing walletGeneration -> stale`);

      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { eventId: id1, generation: 0, sequence: 1 })), 'accepted', `${tag}: valid wallet event accepted`);
      assert.equal(capturedSig.aborted, true, `${tag}: wallet event aborts in-flight refresh`);
      assert.equal(a.currentGeneration, 1, `${tag}: wallet event bumps generation to 1`);
      assert.equal(a.readView(10_000).walletGeneration, 1, `${tag}: wallet event updates walletGeneration to 1`);
      gate.resolve({ ok: true, value: mkObs({ requestSequence: 1 }) });
      assert.equal((await inflight).error.code, 'CANCELLED', `${tag}: aborted refresh settles CANCELLED`);
      assert.equal(a.readView(10_000).chainHealth, 'loading', `${tag}: aborted refresh never clobbers health to unavailable`);

      // Duplicate eventId at current generation -> 'duplicate'!
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 2 }, { eventId: id1, generation: 1, sequence: 2 })), 'duplicate', `${tag}: repeated eventId at current generation -> duplicate`);
      // Non-advancing sequence -> 'stale'!
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 2 }, { eventId: id2, generation: 1, sequence: 1 })), 'stale', `${tag}: sequence <= walletSequence -> stale`);
      // Non-advancing walletGeneration -> 'stale'!
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { eventId: id2, generation: 1, sequence: 2 })), 'stale', `${tag}: walletGeneration <= current -> stale`);
      // MAX_SAFE_INTEGER sequence -> disposes & returns 'invalid'!
      assert.equal(a.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 2 }, { eventId: id2, generation: 1, sequence: Number.MAX_SAFE_INTEGER })), 'invalid', `${tag}: MAX_SAFE_INTEGER sequence -> invalid & disposes`);
      assert.equal((await a.refresh(binding)).error.code, 'CANCELLED', `${tag}: authority disposed after MAX_SAFE_INTEGER sequence`);
    } finally {
      a.dispose();
    }
  }

  // MAX_SAFE_INTEGER walletGeneration on dispatchLocal and generation cap on invalidate -> auto-dispose!
  {
    const a1 = createTradeAuthority({ binding, generation: 0, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) });
    try {
      assert.equal(
        a1.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: Number.MAX_SAFE_INTEGER }, { generation: 0, sequence: 1 })),
        'invalid',
        `${tag}: MAX_SAFE_INTEGER walletGeneration -> invalid & disposes`,
      );
      assert.equal((await a1.refresh(binding)).error.code, 'CANCELLED', `${tag}: authority disposed after MAX_SAFE_INTEGER walletGeneration`);
    } finally {
      a1.dispose();
    }

    const a2 = createTradeAuthority({ binding, generation: Number.MAX_SAFE_INTEGER - 1, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) });
    try {
      const invCap = a2.invalidate(binding);
      assert.equal(invCap.ok === false && invCap.error.code === 'LIMIT_EXCEEDED', true, `${tag}: invalidate at MAX_SAFE_INTEGER-1 -> LIMIT_EXCEEDED`);
      assert.equal((await a2.refresh(binding)).error.code, 'CANCELLED', `${tag}: generation cap disposes authority`);
    } finally {
      a2.dispose();
    }

    // A66: dispatchLocal at generation cap returns 'invalid' without updating walletGeneration!
    const a3 = createTradeAuthority({ binding, generation: Number.MAX_SAFE_INTEGER - 1, walletGeneration: 0, readValidated: async () => ({ ok: true, value: mkObs() }) });
    try {
      assert.equal(
        a3.dispatchLocal(mkEnv('wallet', 'wallet-invalidated', { walletGeneration: 1 }, { generation: Number.MAX_SAFE_INTEGER - 1, sequence: 1 })),
        'invalid',
        `${tag}: dispatchLocal at generation cap returns invalid`,
      );
      assert.equal(a3.readView(10_000).walletGeneration, 0, `${tag}: failed invalidate in dispatchLocal leaves walletGeneration unchanged`);
    } finally {
      a3.dispose();
    }

    // A67: Proxy trap on L108 synchronously invalidates and throws into catch (L129) -> ONLY L130 returns CANCELLED without setting reorged!
    const gCatchRace = deferred();
    const aCatchRace = createTradeAuthority({ binding, generation: 0, walletGeneration: 0, readValidated: () => gCatchRace.promise });
    try {
      const pCatch = aCatchRace.refresh(binding);
      const hostileProxy = new Proxy({}, {
        getOwnPropertyDescriptor() {
          aCatchRace.invalidate(binding);
          throw new Error('hostile');
        },
      });
      gCatchRace.resolve(hostileProxy);
      const rCatch = await pCatch;
      assert.equal(rCatch.ok === false && rCatch.error.code === 'CANCELLED', true, `${tag}: trap invalidate+throw into catch settles CANCELLED`);
      assert.equal(aCatchRace.readView(10_000).chainHealth, 'loading', `${tag}: catch-path !isCurrent() never sets reorged`);
    } finally {
      aCatchRace.dispose();
    }
  }
});

// ============================================================================
// TEST 2: packages/wallet/src/evm-payment-preflight.ts (G18 native preflight)
// ============================================================================
test('PBT: createEvmPaymentPreflight finalized/latest veto split, 900s buffer, 30s monotonic latch & RPC integrity', async () => {
  const seed = 0x51a7c002;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=evm-payment-preflight`;

  assert.deepEqual(
    NATIVE_PAYMENT_PREFLIGHT_LIMITS,
    { freshnessMs: 30_000, paymentBufferSeconds: 900, maxRuntimeBytes: 24_576, defaultReadTimeoutMs: 10_000 },
    `${tag}: NATIVE_PAYMENT_PREFLIGHT_LIMITS exact`,
  );

  const CODE = '0x6080604052600080fd';
  const CODE_HASH = toHex(keccak256(Buffer.from(CODE.slice(2), 'hex')));
  const FIN_HASH = `0x${randHex(rng, 32)}`;
  const LATEST_HASH = `0x${randHex(rng, 32)}`;
  const BAD_HASH = `0x${randHex(rng, 32)}`;

  async function buildPreflightFixture(overrides = {}) {
    const raw = structuredClone(templateRegistry);
    const network = raw.networks[0];
    network.deployments[0].runtime.keccak256 = CODE_HASH;
    if (overrides.mutateRaw) overrides.mutateRaw(raw, network);
    const registry = new RegistryService();
    const encoded = ENC.encode(JSON.stringify(raw));
    const digest = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)));
    const loaded = await registry.load(encoded, digest);
    assert.equal(loaded.ok, true, `${tag}: fixture registry loads`);

    const baseTerms = overrides.useErc20 ? scenarioFixture.sets.erc20.terms : scenarioFixture.sets.native.terms;
    const terms = {
      ...baseTerms,
      acceptBeforeSeconds: '2000',
      escrowExpirySeconds: '2401',
      ...(overrides.terms ?? {}),
    };
    const domain = { chainId: network.chainIdentity, verifyingContract: network.deployments[0].address };
    const termsHash = evmTermsHash(domain, terms);
    const binding = {
      chain: 'evm',
      networkId: terms.networkId,
      deploymentId: terms.deploymentId,
      tradeId: termsHash,
      ...(overrides.binding ?? {}),
    };

    const idCall = buildTradeIdOf(domain, terms);
    const tradeCall = buildGetTrade(domain.verifyingContract, termsHash);
    const encodeTrade = (phase, stored) =>
      phase === 'absent'
        ? `0x${word(0).repeat(6)}`
        : `0x${[
            stored.seller,
            stored.escrowExpirySeconds,
            ['absent', 'funded', 'released', 'refunded'].indexOf(phase),
            stored.buyer,
            stored.asset,
            stored.amountBaseUnits,
          ]
            .map(word)
            .join('')}`;

    const state = {
      clock: 100,
      clockDeltaOnChainId: 0,
      chainId1: '0x7a69',
      chainId2: '0x7a69',
      genesis1: { number: '0x0', hash: network.genesisHash, timestamp: '0x0' },
      genesis2: { number: '0x0', hash: network.genesisHash, timestamp: '0x0' },
      finNumber: 16,
      finHash: FIN_HASH,
      finTimestamp: 1500,
      finRecheck1: null,
      finRecheck2: null,
      latestNumber: 17,
      latestHash: LATEST_HASH,
      latestTimestamp: 1500,
      latestRecheck: null,
      code: CODE,
      tradeIdResp: `0x${termsHash}`,
      finPhase: 'funded',
      latestPhase: 'funded',
      finStored: { ...terms },
      latestStored: { ...terms },
      finTradeRaw: null,
      latestTradeRaw: null,
      chainIdCalls: 0,
      genesisCalls: 0,
      finTagCalls: 0,
      intercept: null,
      ...overrides.state,
    };

    const calls = [];
    const request = async args => {
      calls.push(structuredClone(args));
      if (state.intercept) {
        const res = await state.intercept(args, state);
        if (res !== undefined) return res;
      }
      switch (args.method) {
        case 'eth_chainId':
          state.chainIdCalls++;
          if (state.chainIdCalls === 1 && state.clockDeltaOnChainId !== 0) state.clock += state.clockDeltaOnChainId;
          return state.chainIdCalls === 1 ? state.chainId1 : state.chainId2;
        case 'eth_getBlockByNumber': {
          const bTag = args.params[0];
          if (bTag === '0x0') {
            state.genesisCalls++;
            return state.genesisCalls === 1 ? state.genesis1 : state.genesis2;
          }
          if (bTag === 'finalized') {
            return { number: hexQty(state.finNumber), hash: state.finHash, timestamp: hexQty(state.finTimestamp) };
          }
          if (bTag === 'latest') {
            return { number: hexQty(state.latestNumber), hash: state.latestHash, timestamp: hexQty(state.latestTimestamp) };
          }
          if (bTag === hexQty(state.finNumber)) {
            state.finTagCalls++;
            if (state.finNumber === state.latestNumber && state.finTagCalls >= 3) {
              if (state.latestRecheck !== null) return state.latestRecheck;
              return { number: hexQty(state.latestNumber), hash: state.latestHash, timestamp: hexQty(state.latestTimestamp) };
            }
            if (state.finTagCalls === 1 && state.finRecheck1 !== null) return state.finRecheck1;
            if (state.finTagCalls === 2 && state.finRecheck2 !== null) return state.finRecheck2;
            return { number: hexQty(state.finNumber), hash: state.finHash, timestamp: hexQty(state.finTimestamp) };
          }
          if (bTag === hexQty(state.latestNumber)) {
            if (state.latestRecheck !== null) return state.latestRecheck;
            return { number: hexQty(state.latestNumber), hash: state.latestHash, timestamp: hexQty(state.latestTimestamp) };
          }
          throw new Error(`unexpected block tag ${bTag}`);
        }
        case 'eth_getCode':
          return state.code;
        case 'eth_call': {
          const callData = args.params[0].data;
          if (callData === idCall.data) return state.tradeIdResp;
          if (callData === tradeCall.data) {
            const bh = args.params[1]?.blockHash;
            if (bh === state.latestHash && state.latestHash !== state.finHash) {
              return state.latestTradeRaw ?? encodeTrade(state.latestPhase, state.latestStored);
            }
            return state.finTradeRaw ?? encodeTrade(state.finPhase, state.finStored);
          }
          throw new Error(`unexpected eth_call ${callData}`);
        }
        default:
          throw new Error(`unexpected rpc method ${args.method}`);
      }
    };

    const options = {
      registry: overrides.registry ?? registry,
      binding,
      terms,
      request: overrides.request ?? request,
      monotonicNow: overrides.monotonicNow ?? (() => state.clock),
      ...(overrides.readTimeoutMs !== undefined ? { readTimeoutMs: overrides.readTimeoutMs } : {}),
    };
    const created = createEvmPaymentPreflight(options);
    return { created, state, calls, idCall, tradeCall, terms, binding, registry };
  }

  // 1. Construction validation matrix (all fail-closed).
  {
    const base = await buildPreflightFixture();
    assert.equal(base.created.ok, true, `${tag}: base native fixture constructs`);
    base.created.value.dispose();

    const badConstructs = [
      ['non-evm-chain', { binding: { chain: 'solana', networkId: 'solana:localnet', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) } }, 'UNSUPPORTED_PROVIDER'],
      ['networkId-mismatch', { binding: { networkId: 'other-net' } }, 'INVALID_INPUT'],
      ['deploymentId-mismatch', { binding: { deploymentId: 'other-dep' } }, 'INVALID_INPUT'],
      ['tradeId-mismatch', { binding: { tradeId: randHex(rng, 32) } }, 'INVALID_INPUT'],
      ['unknown-network', { registry: { network: () => null, deployment: () => null } }, 'UNSUPPORTED_PROVIDER'],
      ['unknown-deployment', { registry: { network: id => base.registry.network(id), deployment: () => null } }, 'UNSUPPORTED_PROVIDER'],
      ['network-id-mismatch', {
        registry: {
          network: id => { const n = base.registry.network(id); return n ? { ...n, id: 'wrong-id' } : null; },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['deployment-id-mismatch', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => { const d = base.registry.deployment(nid, did); return d ? { ...d, id: 'wrong-dep' } : null; },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['network-chain-solana', {
        registry: {
          network: id => { const n = base.registry.network(id); return n ? { ...n, chain: 'solana' } : null; },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['network-finality-kind', {
        registry: {
          network: id => { const n = base.registry.network(id); return n ? { ...n, finality: { kind: 'block-confirmations' } } : null; },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['deployment-protocol-v2', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => { const d = base.registry.deployment(nid, did); return d ? { ...d, protocolVersion: 2 } : null; },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['chain-id-u256-overflow', {
        registry: {
          network: id => { const n = base.registry.network(id); return n ? { ...n, chainIdentity: (1n << 256n).toString() } : null; },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['runtime-kind-solana', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => { const d = base.registry.deployment(nid, did); return d ? { ...d, runtime: { ...d.runtime, kind: 'solana-bpf' } } : null; },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['upgradeable-runtime', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => {
            const d = base.registry.deployment(nid, did);
            return d ? { ...d, runtime: { ...d.runtime, upgradeable: true } } : null;
          },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['zero-escrow', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => {
            const d = base.registry.deployment(nid, did);
            return d ? { ...d, address: ZERO_ADDRESS } : null;
          },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['non-exact-transfer', {
        registry: {
          network: id => {
            const n = base.registry.network(id);
            return n ? { ...n, assets: n.assets.map(a => ({ ...a, transferPolicy: 'fee-on-transfer' })) } : null;
          },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['unadmitted-erc20-asset', { useErc20: true, terms: { asset: randAddress(rng) } }, 'UNSUPPORTED_PROVIDER'],
      ['asset-kind-mismatch-null-addr', {
        registry: {
          network: id => {
            const n = base.registry.network(id);
            return n ? { ...n, assets: [{ id: 'native', kind: 'erc20', address: null, transferPolicy: 'exact-transfer' }] } : null;
          },
          deployment: (nid, did) => base.registry.deployment(nid, did),
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['unsupported-asset-id', {
        registry: {
          network: id => base.registry.network(id),
          deployment: (nid, did) => {
            const d = base.registry.deployment(nid, did);
            return d ? { ...d, supportedAssetIds: [] } : null;
          },
        },
      }, 'UNSUPPORTED_PROVIDER'],
      ['bad-timeout-0', { readTimeoutMs: 0 }, 'INVALID_INPUT'],
      ['bad-timeout-30001', { readTimeoutMs: 30_001 }, 'INVALID_INPUT'],
      ['bad-timeout-float', { readTimeoutMs: 10.5 }, 'INVALID_INPUT'],
      ['non-fn-request', { request: 'not-a-fn' }, 'INVALID_INPUT'],
      ['non-fn-clock', { monotonicNow: 123 }, 'INVALID_INPUT'],
    ];
    for (const [label, ov, code] of badConstructs) {
      const f = await buildPreflightFixture(ov);
      assert.equal(f.created.ok === false && f.created.error.code === code, true, `${tag} construct:${label} -> ${code}`);
    }
  }

  // 2. Native & ERC-20 happy paths, EIP-1898 pin verification, exact 900s buffer, and 30_000ms monotonic latch!
  for (const useErc20 of [false, true]) {
    const f = await buildPreflightFixture({ useErc20 });
    assert.equal(f.created.ok, true, `${tag} erc20=${useErc20}: fixture constructs`);
    const p = f.created.value;
    try {
      assert.equal(p.view().ok === false && p.view().error.code === 'UNAVAILABLE', true, `${tag} erc20=${useErc20}: view before read -> UNAVAILABLE`);
      const res = await p.read();
      assert.equal(res.ok, true, `${tag} erc20=${useErc20}: happy read succeeds`);
      assert.equal(res.value.evidence, 'native-rpc', `${tag} erc20=${useErc20}: evidence === native-rpc`);
      assert.equal(res.value.economicPreparationAllowed, false, `${tag} erc20=${useErc20}: economicPreparationAllowed === false`);
      assert.equal(res.value.decision, 'allow-guidance', `${tag} erc20=${useErc20}: decision === allow-guidance`);
      assert.equal(res.value.reason, 'ok', `${tag} erc20=${useErc20}: reason === ok`);
      assert.equal(res.value.remainingSeconds, '901', `${tag} erc20=${useErc20}: remainingSeconds === 901`);
      assert.equal(res.value.finalizedAnchor, FIN_HASH, `${tag} erc20=${useErc20}: finalizedAnchor pinned`);
      assert.equal(res.value.chainTimeAnchor, LATEST_HASH, `${tag} erc20=${useErc20}: chainTimeAnchor pinned`);
      assert.equal(Object.isFrozen(res.value) && Object.isFrozen(res.value.binding), true, `${tag} erc20=${useErc20}: result and binding frozen`);

      const getCodeCalls = f.calls.filter(c => c.method === 'eth_getCode');
      assert.equal(getCodeCalls.length, 1, `${tag} erc20=${useErc20}: 1 eth_getCode call`);
      assert.deepEqual(getCodeCalls[0].params[1], { blockHash: FIN_HASH, requireCanonical: true }, `${tag} erc20=${useErc20}: eth_getCode pins EIP-1898 finalized hash`);
      const ethCalls = f.calls.filter(c => c.method === 'eth_call');
      assert.equal(ethCalls.length, 3, `${tag} erc20=${useErc20}: 3 eth_call (tradeIdOf + fin getTrade + latest getTrade)`);
      assert.deepEqual(ethCalls[0].params[1], { blockHash: FIN_HASH, requireCanonical: true }, `${tag} erc20=${useErc20}: tradeIdOf pinned to finalized`);
      assert.deepEqual(ethCalls[1].params[1], { blockHash: FIN_HASH, requireCanonical: true }, `${tag} erc20=${useErc20}: finalized getTrade pinned`);
      assert.deepEqual(ethCalls[2].params[1], { blockHash: LATEST_HASH, requireCanonical: true }, `${tag} erc20=${useErc20}: latest getTrade pinned`);

      // Monotonic freshness boundary: 29_999 fresh -> 30_000 stale -> backward clock STILL stale!
      f.state.clock = 100 + NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs - 1;
      const freshView = p.view();
      assert.equal(freshView.ok && freshView.value.decision === 'allow-guidance' && freshView.value.reason === 'ok', true, `${tag} erc20=${useErc20}: 29_999ms stays fresh`);
      f.state.clock = 100 + NATIVE_PAYMENT_PREFLIGHT_LIMITS.freshnessMs;
      const staleView = p.view();
      assert.equal(staleView.ok && staleView.value.decision === 'block' && staleView.value.reason === 'stale', true, `${tag} erc20=${useErc20}: 30_000ms latches stale`);
      f.state.clock = 100;
      const stillStale = p.view();
      assert.equal(stillStale.ok && stillStale.value.decision === 'block' && stillStale.value.reason === 'stale', true, `${tag} erc20=${useErc20}: moving clock backward never un-stales`);
    } finally {
      p.dispose();
    }
  }

  // Backward clock while fresh -> stale; invalid clock on fresh view -> clears last & UNAVAILABLE!
  {
    const f = await buildPreflightFixture();
    const p = f.created.value;
    try {
      assert.equal((await p.read()).ok, true, `${tag}: fresh read succeeds`);
      f.state.clock = 99;
      const back = p.view();
      assert.equal(back.ok && back.value.reason === 'stale' && back.value.decision === 'block', true, `${tag}: backward clock while fresh latches stale`);

      // Fresh read then NaN clock -> view() calls clock(), throws, clears last & returns UNAVAILABLE!
      f.state.clock = 100;
      f.state.chainIdCalls = 0;
      f.state.genesisCalls = 0;
      f.state.finTagCalls = 0;
      assert.equal((await p.read()).ok, true, `${tag}: second fresh read succeeds before NaN clock test`);
      f.state.clock = Number.NaN;
      const badClk = p.view();
      assert.equal(badClk.ok === false && badClk.error.code === 'UNAVAILABLE', true, `${tag}: NaN clock in view -> UNAVAILABLE & clears last`);
      f.state.clock = 100;
      assert.equal(p.view().error.code, 'UNAVAILABLE', `${tag}: view stays UNAVAILABLE after clock error cleared last`);
    } finally {
      p.dispose();
    }
  }

  // 3. Finalized vs Latest veto split, immutable field mismatch on BOTH anchors, and exact 900s buffer!
  {
    // Latest funded CANNOT substitute for finalized absent!
    const fUnfin = await buildPreflightFixture({ state: { finPhase: 'absent', latestPhase: 'funded' } });
    try {
      const r = await fUnfin.created.value.read();
      assert.equal(r.ok && r.value.decision === 'block' && r.value.reason === 'unfunded', true, `${tag}: latest funded cannot replace finalized absent`);
    } finally {
      fUnfin.created.value.dispose();
    }
    // Latest released/refunded/absent MUST veto finalized funded!
    for (const latestPhase of ['released', 'refunded', 'absent']) {
      const f = await buildPreflightFixture({ state: { finPhase: 'funded', latestPhase } });
      try {
        const r = await f.created.value.read();
        assert.equal(r.ok && r.value.decision === 'block' && r.value.reason === 'unfunded', true, `${tag} latest=${latestPhase}: vetoes finalized funded`);
      } finally {
        f.created.value.dispose();
      }
    }
    // Immutable mismatch on finalized OR latest across all 5 fields -> 'mismatch'!
    const mismatchPatches = [
      ['seller', { seller: randAddress(rng) }],
      ['buyer', { buyer: randAddress(rng) }],
      ['asset', { asset: randAddress(rng) }],
      ['amount', { amountBaseUnits: '1' }],
      ['expiry', { escrowExpirySeconds: '2402' }],
    ];
    for (const [fieldName, patch] of mismatchPatches) {
      for (const side of ['finStored', 'latestStored']) {
        const f = await buildPreflightFixture();
        try {
          f.state[side] = { ...f.terms, ...patch };
          const r = await f.created.value.read();
          assert.equal(r.ok && r.value.decision === 'block' && r.value.reason === 'mismatch', true, `${tag} ${side}.${fieldName}: mismatch blocks guidance`);
        } finally {
          f.created.value.dispose();
        }
      }
    }
    // Exact 900s buffer tightened by latestTimestamp even when finalized lags!
    const fBuf = await buildPreflightFixture({ state: { finTimestamp: 100, latestTimestamp: 1501 } });
    try {
      const near = await fBuf.created.value.read();
      assert.equal(near.ok && near.value.decision === 'block' && near.value.reason === 'near-expiry' && near.value.remainingSeconds === '900', true, `${tag}: remaining===900 blocks near-expiry`);
      fBuf.state.latestTimestamp = 1500;
      fBuf.state.chainIdCalls = 0;
      fBuf.state.genesisCalls = 0;
      fBuf.state.finTagCalls = 0;
      const okBuf = await fBuf.created.value.read();
      assert.equal(okBuf.ok && okBuf.value.decision === 'allow-guidance' && okBuf.value.reason === 'ok' && okBuf.value.remainingSeconds === '901', true, `${tag}: remaining===901 allows guidance`);
    } finally {
      fBuf.created.value.dispose();
    }
    // Same-block finalized === latest positive control!
    const fSame = await buildPreflightFixture({ state: { latestNumber: 16, latestHash: FIN_HASH, latestTimestamp: 1500 } });
    try {
      const r = await fSame.created.value.read();
      assert.equal(r.ok && r.value.decision === 'allow-guidance', true, `${tag}: latest === finalized allowed`);
    } finally {
      fSame.created.value.dispose();
    }
  }

  // 4. Split RPC drift, clock faults, integrity checks, concurrency, invalidate & dispose!
  {
    let getterHits = 0;
    const hostileBlock = { number: '0x10', timestamp: '0x5dc' };
    Object.defineProperty(hostileBlock, 'hash', { enumerable: true, get() { getterHits++; return FIN_HASH; } });
    const customProtoBlock = Object.assign(Object.create({}), { number: '0x10', hash: FIN_HASH, timestamp: '0x5dc' });
    const nonEnumBlock = { number: '0x10', timestamp: '0x5dc' };
    Object.defineProperty(nonEnumBlock, 'hash', { enumerable: false, value: FIN_HASH });

    const rpcFaults = [
      ['chainId-1st', { chainId1: '0x1', chainId2: '0x7a69' }, 'WRONG_CHAIN'],
      ['chainId-2nd', { chainId1: '0x7a69', chainId2: '0x1' }, 'WRONG_CHAIN'],
      ['genesis-1st-hash', { genesis1: { number: '0x0', hash: BAD_HASH, timestamp: '0x0' }, genesis2: { number: '0x0', hash: BAD_HASH, timestamp: '0x0' } }, 'WRONG_CHAIN'],
      ['genesis-1st-num', { genesis1: { number: '0x1', hash: templateRegistry.networks[0].genesisHash, timestamp: '0x0' }, genesis2: { number: '0x1', hash: templateRegistry.networks[0].genesisHash, timestamp: '0x0' } }, 'WRONG_CHAIN'],
      ['genesis-2nd-drift', { genesis2: { number: '0x0', hash: BAD_HASH, timestamp: '0x0' } }, 'WRONG_CHAIN'],
      ['fin-null', { intercept: a => (a.method === 'eth_getBlockByNumber' && a.params[0] === 'finalized' ? null : undefined) }, 'UNAVAILABLE'],
      ['fin-hostile-getter', { intercept: a => (a.method === 'eth_getBlockByNumber' && a.params[0] === 'finalized' ? hostileBlock : undefined) }, 'INTEGRITY_FAILURE'],
      ['fin-custom-proto', { intercept: a => (a.method === 'eth_getBlockByNumber' && a.params[0] === 'finalized' ? customProtoBlock : undefined) }, 'INTEGRITY_FAILURE'],
      ['fin-non-enum-field', { intercept: a => (a.method === 'eth_getBlockByNumber' && a.params[0] === 'finalized' ? nonEnumBlock : undefined) }, 'INTEGRITY_FAILURE'],
      ['fin-recheck-1', { finRecheck1: { number: '0x10', hash: BAD_HASH, timestamp: hexQty(1500) } }, 'INTEGRITY_FAILURE'],
      ['fin-recheck-2', { finRecheck2: { number: '0x10', hash: BAD_HASH, timestamp: hexQty(1500) } }, 'INTEGRITY_FAILURE'],
      ['bad-code-hash', { code: '0x6000' }, 'INTEGRITY_FAILURE'],
      ['empty-code', { code: '0x' }, 'INTEGRITY_FAILURE'],
      ['bad-tradeIdOf', { tradeIdResp: BAD_HASH }, 'INTEGRITY_FAILURE'],
      ['bad-fin-trade-len', { finTradeRaw: '0x1234' }, 'INTEGRITY_FAILURE'],
      ['bad-latest-trade-len', { latestTradeRaw: '0x1234' }, 'INTEGRITY_FAILURE'],
      ['latest-height-lt-fin', { latestNumber: 15 }, 'INTEGRITY_FAILURE'],
      ['latest-time-lt-fin', { latestTimestamp: 1499 }, 'INTEGRITY_FAILURE'],
      ['latest-same-num-diff-hash', { latestNumber: 16, latestHash: BAD_HASH, latestTimestamp: 1500 }, 'INTEGRITY_FAILURE'],
      ['latest-same-num-diff-time', { latestNumber: 16, latestHash: FIN_HASH, latestTimestamp: 1501 }, 'INTEGRITY_FAILURE'],
      ['latest-recheck-drift', { latestRecheck: { number: '0x11', hash: BAD_HASH, timestamp: hexQty(1500) } }, 'INTEGRITY_FAILURE'],
      ['clock-negative-initial', { clock: -1 }, 'UNAVAILABLE'],
      ['clock-backward-in-read', { clockDeltaOnChainId: -1 }, 'UNAVAILABLE'],
      ['clock-timeout-in-read', { clockDeltaOnChainId: 10_000 }, 'TIMEOUT'],
      ['timestamp-overflow-u64-both', { finTimestamp: 1n << 64n, latestTimestamp: 1n << 64n }, 'INTEGRITY_FAILURE'],
      ['timestamp-overflow-u64-latest', { latestTimestamp: 1n << 64n }, 'INTEGRITY_FAILURE'],
    ];

    for (const [label, st, code] of rpcFaults) {
      const f = await buildPreflightFixture({ state: st });
      try {
        const res = await f.created.value.read();
        assert.equal(res.ok === false && res.error.code === code, true, `${tag} rpcFault:${label} -> ${code} (got ${res.ok ? 'ok' : res.error.code})`);
        assert.equal(f.created.value.view().ok === false && f.created.value.view().error.code === 'UNAVAILABLE', true, `${tag} rpcFault:${label}: view stays UNAVAILABLE`);
      } finally {
        f.created.value.dispose();
      }
    }
    assert.equal(getterHits, 0, `${tag}: hostile block getter never evaluated`);

    // P12: unshadowed maxRuntimeBytes boundary (digest pinned to exact payload!)
    const maxBytes = new Uint8Array(NATIVE_PAYMENT_PREFLIGHT_LIMITS.maxRuntimeBytes);
    maxBytes.fill(0x60);
    const overBytes = new Uint8Array(NATIVE_PAYMENT_PREFLIGHT_LIMITS.maxRuntimeBytes + 1);
    overBytes.fill(0x60);
    const maxHex = `0x${toHex(maxBytes)}`;
    const overHex = `0x${toHex(overBytes)}`;
    const maxDigest = toHex(keccak256(maxBytes));
    const overDigest = toHex(keccak256(overBytes));

    const fMaxOk = await buildPreflightFixture({
      mutateRaw: (_r, net) => { net.deployments[0].runtime.keccak256 = maxDigest; },
      state: { code: maxHex },
    });
    try {
      const rOk = await fMaxOk.created.value.read();
      assert.equal(rOk.ok && rOk.value.decision === 'allow-guidance', true, `${tag}: exact 24576B runtime code accepted when digest matches`);
    } finally {
      fMaxOk.created.value.dispose();
    }

    const fOverFail = await buildPreflightFixture({
      mutateRaw: (_r, net) => { net.deployments[0].runtime.keccak256 = overDigest; },
      state: { code: overHex },
    });
    try {
      const rOver = await fOverFail.created.value.read();
      assert.equal(rOver.ok === false && rOver.error.code === 'INTEGRITY_FAILURE', true, `${tag}: 24577B runtime code refused even when digest matches`);
    } finally {
      fOverFail.created.value.dispose();
    }
  }

  // Concurrency (CONFLICT), G18 guidance revocation on new read & idle invalidate (P36, P62), abort & dispose!
  {
    let blockNextRead = false;
    const gate = deferred();
    const entered = deferred();
    const f = await buildPreflightFixture({
      state: {
        intercept: a => {
          if (blockNextRead && a.method === 'eth_chainId') {
            entered.resolve();
            return gate.promise;
          }
          return undefined;
        },
      },
    });
    const p = f.created.value;
    try {
      // Establish valid guidance first -> view() returns allow-guidance!
      const initialOk = await p.read();
      assert.equal(initialOk.ok && initialOk.value.decision === 'allow-guidance', true, `${tag}: initial guidance established`);
      assert.equal(p.view().ok, true, `${tag}: view returns cached guidance`);

      // P62: idle invalidate() MUST immediately revoke cached guidance!
      p.invalidate();
      assert.equal(p.view().ok === false && p.view().error.code === 'UNAVAILABLE', true, `${tag}: idle invalidate revokes cached guidance`);

      // Re-establish cached guidance, then start a blocked 2nd read -> P36: new read MUST clear last BEFORE completion!
      f.state.chainIdCalls = 0;
      f.state.genesisCalls = 0;
      f.state.finTagCalls = 0;
      assert.equal((await p.read()).ok && p.view().ok, true, `${tag}: guidance re-established before in-flight read test`);

      const preAc = new AbortController();
      preAc.abort();
      assert.equal((await p.read(preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted read -> CANCELLED`);

      blockNextRead = true;
      const ac = new AbortController();
      const first = p.read(ac.signal);
      await entered.promise;
      assert.equal(p.view().ok === false && p.view().error.code === 'UNAVAILABLE', true, `${tag}: starting new read immediately hides previous guidance`);
      const second = await p.read();
      assert.equal(second.ok === false && second.error.code === 'CONFLICT', true, `${tag}: concurrent read -> CONFLICT`);
      ac.abort();
      assert.equal((await first).error.code, 'CANCELLED', `${tag}: mid-flight abort -> CANCELLED`);
      assert.equal(p.view().ok === false && p.view().error.code === 'UNAVAILABLE', true, `${tag}: view stays UNAVAILABLE after cancelled read`);
      gate.resolve('0x7a69');
    } finally {
      p.dispose();
    }
    assert.equal((await p.read()).error.code, 'LOCKED', `${tag}: read after dispose -> LOCKED`);
    assert.equal(p.view().error.code, 'LOCKED', `${tag}: view after dispose -> LOCKED`);
  }

  {
    const gate = deferred();
    const entered = deferred();
    const f = await buildPreflightFixture({
      state: {
        intercept: a => {
          if (a.method === 'eth_getCode') {
            entered.resolve();
            return gate.promise;
          }
          return undefined;
        },
      },
    });
    const p = f.created.value;
    try {
      const inflight = p.read();
      await entered.promise;
      p.invalidate();
      assert.equal((await inflight).error.code, 'CANCELLED', `${tag}: invalidate aborts active read with CANCELLED`);
      gate.resolve(CODE);
    } finally {
      p.dispose();
    }
  }
});

// ============================================================================
// TEST 3: packages/wallet/src/evm-execution.ts (D9 marker-before-send execution)
// ============================================================================
test('PBT: parsePreparedEvmRequest canonical bounds & createEvmExecution D9 BROADCAST_UNKNOWN barrier matrix', async () => {
  const seed = 0x51a7c003;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=evm-execution`;

  const account = randAddress(rng);
  const otherAccount = randAddress(rng);
  const to = randAddress(rng);
  const txHashLower = `0x${randHex(rng, 32)}`;
  const txHashUpper = `0x${txHashLower.slice(2).toUpperCase()}`;

  const validReq = {
    version: 1,
    chainId: '31337',
    from: account,
    to,
    value: '7',
    data: '0x1234abcd',
    nonce: '1',
  };
  const parsed = parsePreparedEvmRequest(JSON.stringify(validReq));
  assert.deepEqual(parsed, validReq, `${tag}: canonical PreparedEvmRequestV1 parses identically`);
  assert.equal(Object.isFrozen(parsed), true, `${tag}: parsed request is frozen`);

  // Boundary max values (2^256-1 value & chainId, 2^64-1 nonce, empty '0x' data)!
  const maxReq = {
    version: 1,
    chainId: ((1n << 256n) - 1n).toString(),
    from: account,
    to,
    value: ((1n << 256n) - 1n).toString(),
    data: '0x',
    nonce: ((1n << 64n) - 1n).toString(),
  };
  assert.deepEqual(parsePreparedEvmRequest(JSON.stringify(maxReq)), maxReq, `${tag}: max u256/u64 boundary request accepted`);

  assert.throws(() => parsePreparedEvmRequest('{'), SyntaxError, `${tag}: malformed JSON throws SyntaxError`);
  assert.throws(
    () => parsePreparedEvmRequest(JSON.stringify({ ...validReq, extra: 1 })),
    err => err?.name === 'IntentSchemaError',
    `${tag}: unknown extra field throws IntentSchemaError`,
  );

  // Invalid preparedRequest cases!
  const invalidReqs = [
    123,
    JSON.stringify(validReq, null, 2),
    `{"version":1,"version":1,"chainId":"31337","from":"${account}","to":"${to}","value":"7","data":"0x1234","nonce":"1"}`,
    JSON.stringify({ chainId: '31337', version: 1, from: account, to, value: '7', data: '0x', nonce: '0' }),
    JSON.stringify({ ...validReq, version: 2 }),
    JSON.stringify({ ...validReq, chainId: '0' }),
    JSON.stringify({ ...validReq, chainId: (1n << 256n).toString() }),
    JSON.stringify({ ...validReq, value: '-1' }),
    JSON.stringify({ ...validReq, value: (1n << 256n).toString() }),
    JSON.stringify({ ...validReq, nonce: '01' }),
    JSON.stringify({ ...validReq, nonce: (1n << 64n).toString() }),
    JSON.stringify({ ...validReq, from: ZERO_ADDRESS }),
    JSON.stringify({ ...validReq, from: `0x${account.slice(2).toUpperCase()}` }),
    JSON.stringify({ ...validReq, to: ZERO_ADDRESS }),
    JSON.stringify({ ...validReq, data: '0x123' }),
    JSON.stringify({ ...validReq, data: '0xABCD' }),
    JSON.stringify({ ...validReq, data: `0x${'ab'.repeat(33_000)}` }),
  ];
  for (let i = 0; i < invalidReqs.length; i++) {
    assert.throws(() => parsePreparedEvmRequest(invalidReqs[i]), /INVALID_INPUT/, `${tag} badReq[${i}]: refused INVALID_INPUT`);
  }

  function makeExecSetup(overrides = {}) {
    const req = { ...validReq, ...(overrides.req ?? {}) };
    const intent = {
      version: 1,
      intentId: encodeBase64url(randBytes(rng, 32)),
      binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: randHex(rng, 32) },
      account,
      action: 'fund',
      state: 'prepared',
      walletGeneration: 3,
      expectedEscrowState: 'absent',
      preparedRequest: JSON.stringify(req),
      submission: { chain: 'evm', hash: null, nonce: req.nonce },
      replacementOf: null,
      createdAt: 0,
      updatedAt: 0,
      ...(overrides.intent ?? {}),
    };
    const events = [];
    const sendParams = [];
    let current = true;
    let state = 'absent';
    let accountsCalls = 0;
    let chainCalls = 0;
    const session = { account, chainId: '31337', generation: 3, ...(overrides.session ?? {}) };

    const journal = {
      reserve: async () => {
        events.push('reserve');
        if (state !== 'absent') return { ok: false, error: { code: 'CONFLICT' } };
        state = 'prepared';
        return { ok: true, value: 'rec-1' };
      },
      markSending: async () => {
        events.push('markSending');
        state = 'broadcast-unknown';
        return { ok: true, value: undefined };
      },
      recordBroadcast: async (_id, h) => {
        events.push('recordBroadcast');
        state = `pending:${h}`;
        return { ok: true, value: undefined };
      },
      ...(overrides.journal ?? {}),
    };

    const baseProviderRequest = async ({ method, params }) => {
      events.push(method);
      if (overrides.onRpc) {
        const out = await overrides.onRpc({ method, params, accountsCalls, chainCalls, state });
        if (out !== undefined) return out;
      }
      if (method === 'eth_accounts') {
        accountsCalls++;
        return [account];
      }
      if (method === 'eth_chainId') {
        chainCalls++;
        return '0x7a69';
      }
      if (method === 'eth_sendTransaction') {
        sendParams.push(params);
        return overrides.sendHash ?? txHashUpper;
      }
      throw new Error(`unexpected ${method}`);
    };

    const provider = overrides.providerFactory
      ? overrides.providerFactory({ baseRequest: baseProviderRequest, setCurrent: v => { current = v; } })
      : { request: baseProviderRequest, ...(overrides.provider ?? {}) };

    const validateCanonical =
      overrides.validateCanonical ??
      (async () => {
        events.push('validateCanonical');
        return { ok: true, value: undefined };
      });

    const execution = createEvmExecution({
      provider,
      session,
      isCurrent: overrides.isCurrent ?? (() => current),
      journal,
      validateCanonical,
    });
    return { execution, intent, events, sendParams, provider, journal, setCurrent: v => { current = v; } };
  }

  const flushTurns = async () => {
    for (let t = 0; t < 6; t++) await (async () => {})();
  };

  // 1. Constructor validation.
  const baseForCtor = makeExecSetup();
  baseForCtor.execution.dispose();
  for (const badOpts of [
    null,
    { provider: null, session: { account, chainId: '31337', generation: 0 }, isCurrent: () => true, journal: baseForCtor.journal, validateCanonical: () => ({ ok: true, value: undefined }) },
    { provider: baseForCtor.provider, session: { account: ZERO_ADDRESS, chainId: '31337', generation: 0 }, isCurrent: () => true, journal: baseForCtor.journal, validateCanonical: () => ({ ok: true, value: undefined }) },
    { provider: baseForCtor.provider, session: { account, chainId: '0', generation: 0 }, isCurrent: () => true, journal: baseForCtor.journal, validateCanonical: () => ({ ok: true, value: undefined }) },
    { provider: baseForCtor.provider, session: { account, chainId: '31337', generation: -1 }, isCurrent: () => true, journal: baseForCtor.journal, validateCanonical: () => ({ ok: true, value: undefined }) },
  ]) {
    assert.throws(() => createEvmExecution(badOpts), /INVALID_INPUT/, `${tag}: invalid createEvmExecution options throws INVALID_INPUT`);
  }

  // 2. Exact ordered happy path + uppercase hash normalization + replay refusal + dispose!
  {
    const s = makeExecSetup();
    const res = await s.execution.submit(s.intent, 0);
    assert.equal(res.ok && res.value.hash === txHashLower, true, `${tag}: happy submit succeeds and lowercases returned hash`);
    assert.deepEqual(
      s.events,
      ['validateCanonical', 'eth_accounts', 'eth_chainId', 'reserve', 'markSending', 'eth_accounts', 'eth_chainId', 'eth_sendTransaction', 'recordBroadcast'],
      `${tag}: exact 9-step ordered execution pipeline`,
    );
    assert.deepEqual(
      s.sendParams,
      [[{ from: account, to, value: '0x7', data: '0x1234abcd', nonce: '0x1', chainId: '0x7a69' }]],
      `${tag}: exact eth_sendTransaction hex payload`,
    );
    const replay = await s.execution.submit(s.intent, 0);
    assert.equal(replay.ok === false && replay.error.code === 'CONFLICT', true, `${tag}: second submit refused CONFLICT by journal`);
    assert.equal(s.sendParams.length, 1, `${tag}: eth_sendTransaction called strictly once`);
    s.execution.dispose();
    const postDispose = await s.execution.submit(s.intent, 0);
    assert.equal(postDispose.ok === false && postDispose.error.code === 'LOCKED', true, `${tag}: submit after dispose -> LOCKED`);
  }

  // 3. Pre-marker fail-closed matrix (ZERO markSending, ZERO eth_sendTransaction!).
  {
    const sLocked = makeExecSetup();
    sLocked.setCurrent(false);
    assert.equal((await sLocked.execution.submit(sLocked.intent, 0)).error.code, 'LOCKED', `${tag}: !isCurrent() -> LOCKED`);
    sLocked.execution.dispose();

    // L3 (E16): truthy non-boolean isCurrent() MUST fail LOCKED!
    const sTruthyCurrent = makeExecSetup({ isCurrent: () => 'yes' });
    assert.equal((await sTruthyCurrent.execution.submit(sTruthyCurrent.intent, 0)).error.code, 'LOCKED', `${tag}: truthy non-boolean isCurrent() -> LOCKED`);
    sTruthyCurrent.execution.dispose();

    // M5 (E61): synchronous dispose() inside isCurrent() on 3rd hit (L287 right before validateCanonical) returning true MUST fail LOCKED with 0 port calls!
    let selfExec = null;
    let selfDisposeHits = 0;
    const sSelfDispose = makeExecSetup({
      isCurrent: () => {
        if (++selfDisposeHits === 3) selfExec.dispose();
        return true;
      },
    });
    selfExec = sSelfDispose.execution;
    assert.equal((await sSelfDispose.execution.submit(sSelfDispose.intent, 0)).error.code, 'LOCKED', `${tag}: sync dispose inside isCurrent() at L287 returning true -> LOCKED`);
    assert.equal(selfDisposeHits, 3, `${tag}: sync dispose triggered exactly on 3rd isCurrent() call`);
    assert.equal(sSelfDispose.events.length, 0, `${tag}: sync dispose inside isCurrent at L287 prevents validateCanonical`);

    // L4 (E62): disposed execution MUST NOT invoke isCurrent() on subsequent submit()!
    let isCurrentCallsAfterDispose = 0;
    const sNoCallPostDispose = makeExecSetup({
      isCurrent: () => {
        isCurrentCallsAfterDispose++;
        return true;
      },
    });
    sNoCallPostDispose.execution.dispose();
    assert.equal((await sNoCallPostDispose.execution.submit(sNoCallPostDispose.intent, 0)).error.code, 'LOCKED', `${tag}: disposed submit -> LOCKED`);
    assert.equal(isCurrentCallsAfterDispose, 0, `${tag}: disposed execution skips isCurrent callback`);

    const sBadSig = makeExecSetup();
    assert.equal((await sBadSig.execution.submit(sBadSig.intent, 0, { aborted: false })).error.code, 'INVALID_INPUT', `${tag}: fake AbortSignal object -> INVALID_INPUT`);
    const forgedProtoSig = Object.create(AbortSignal.prototype);
    assert.equal((await sBadSig.execution.submit(sBadSig.intent, 0, forgedProtoSig)).error.code, 'INVALID_INPUT', `${tag}: forged AbortSignal prototype -> INVALID_INPUT`);
    // M3 (E12): real AbortSignal with tampered prototype -> INVALID_INPUT!
    const tamperedAc = new AbortController();
    Object.setPrototypeOf(tamperedAc.signal, Object.create(AbortSignal.prototype));
    assert.equal((await sBadSig.execution.submit(sBadSig.intent, 0, tamperedAc.signal)).error.code, 'INVALID_INPUT', `${tag}: real AbortSignal with tampered prototype -> INVALID_INPUT`);

    const preAc = new AbortController();
    preAc.abort();
    assert.equal((await sBadSig.execution.submit(sBadSig.intent, 0, preAc.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted signal -> CANCELLED`);
    assert.equal((await sBadSig.execution.submit(sBadSig.intent, -1)).error.code, 'INVALID_INPUT', `${tag}: negative expectedRevision -> INVALID_INPUT`);
    // H8 (E25, E26, E28, E29) + existing intent binding guards!
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, state: 'pending' }, 0)).error.code, 'INVALID_INPUT', `${tag}: non-prepared intent.state -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, submission: { chain: 'evm', hash: txHashLower, nonce: validReq.nonce } }, 0)).error.code, 'INVALID_INPUT', `${tag}: non-null submission.hash -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, preparedRequest: JSON.stringify({ ...validReq, from: otherAccount }) }, 0)).error.code, 'INVALID_INPUT', `${tag}: preparedRequest.from !== session.account -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, preparedRequest: JSON.stringify({ ...validReq, chainId: '1' }) }, 0)).error.code, 'INVALID_INPUT', `${tag}: preparedRequest.chainId !== session.chainId -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, walletGeneration: 9 }, 0)).error.code, 'INVALID_INPUT', `${tag}: mismatched walletGeneration -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, account: otherAccount }, 0)).error.code, 'INVALID_INPUT', `${tag}: mismatched account -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, submission: { chain: 'evm', hash: null, nonce: '9' } }, 0)).error.code, 'INVALID_INPUT', `${tag}: mismatched submission.nonce -> INVALID_INPUT`);
    assert.equal((await sBadSig.execution.submit({ ...sBadSig.intent, replacementOf: encodeBase64url(randBytes(rng, 32)) }, 0)).error.code, 'INVALID_INPUT', `${tag}: non-null replacementOf -> INVALID_INPUT`);
    assert.equal(sBadSig.events.length, 0, `${tag}: pre-input refusals invoke 0 ports`);
    sBadSig.execution.dispose();

    const hostileArr = [];
    Object.defineProperty(hostileArr, '0', { enumerable: true, get() { return account; } });
    // M3 (E34): hostile accessor ok on validateCanonical result must not be invoked!
    let validOkGetterHits = 0;
    const hostileValidRes = { value: undefined };
    Object.defineProperty(hostileValidRes, 'ok', { enumerable: true, get() { validOkGetterHits++; return true; } });
    const preCases = [
      ['bad-validator-val', { validateCanonical: async () => ({ ok: true, value: 'not-undef' }) }, 'INTEGRITY_FAILURE'],
      ['bad-validator-false', { validateCanonical: async () => ({ ok: false, error: { code: 'CONFLICT' } }) }, 'INTEGRITY_FAILURE'],
      ['bad-validator-getter-ok', { validateCanonical: async () => hostileValidRes }, 'INTEGRITY_FAILURE'],
      ['wrong-account', { onRpc: ({ method }) => (method === 'eth_accounts' ? [otherAccount] : undefined) }, 'UNAUTHORIZED'],
      ['zero-account', { onRpc: ({ method }) => (method === 'eth_accounts' ? [ZERO_ADDRESS] : undefined) }, 'UNAUTHORIZED'],
      ['empty-accounts', { onRpc: ({ method }) => (method === 'eth_accounts' ? [] : undefined) }, 'UNAUTHORIZED'],
      ['accessor-accounts', { onRpc: ({ method }) => (method === 'eth_accounts' ? hostileArr : undefined) }, 'UNAUTHORIZED'],
      ['wrong-chain', { onRpc: ({ method }) => (method === 'eth_chainId' ? '0x1' : undefined) }, 'WRONG_CHAIN'],
      ['upper-chain', { onRpc: ({ method }) => (method === 'eth_chainId' ? '0x7A69' : undefined) }, 'WRONG_CHAIN'],
      ['user-rejected-accounts', { onRpc: ({ method }) => { if (method === 'eth_accounts') throw { code: 4001 }; return undefined; } }, 'USER_REJECTED'],
      ['generic-throw-accounts', { onRpc: ({ method }) => { if (method === 'eth_accounts') throw new Error('SECRET_TOKEN_XYZ'); return undefined; } }, 'UNAVAILABLE'],
      ['reserve-bad-ok', { journal: { reserve: async () => ({ ok: 'yes' }) } }, 'INTEGRITY_FAILURE'],
      ['reserve-bad-error', { journal: { reserve: async () => ({ ok: false, error: null }) } }, 'INTEGRITY_FAILURE'],
      ['non-fn-provider', { provider: { request: 'bad' } }, 'UNAVAILABLE'],
    ];
    for (const [label, ov, code] of preCases) {
      const s = makeExecSetup(ov);
      try {
        const res = await s.execution.submit(s.intent, 0);
        assert.equal(res.ok === false && res.error.code === code, true, `${tag} pre:${label} -> ${code}`);
        assert.equal(s.events.includes('markSending'), false, `${tag} pre:${label}: never reaches markSending`);
        assert.equal(s.events.includes('eth_sendTransaction'), false, `${tag} pre:${label}: never reaches eth_sendTransaction`);
        assert.equal(JSON.stringify(res).includes('SECRET_TOKEN_XYZ'), false, `${tag} pre:${label}: no secret leakage`);
      } finally {
        s.execution.dispose();
      }
    }
    assert.equal(validOkGetterHits, 0, `${tag}: validateCanonical hostile ok getter never evaluated`);

    // Active slot resets cleanly after a non-aborted pre-marker failure so next attempt can run!
    let failOnce = true;
    const sRetryAfterPreFail = makeExecSetup({
      onRpc: ({ method }) => {
        if (method === 'eth_accounts' && failOnce) {
          failOnce = false;
          throw { code: 4001 };
        }
        return undefined;
      },
    });
    try {
      assert.equal((await sRetryAfterPreFail.execution.submit(sRetryAfterPreFail.intent, 0)).error.code, 'USER_REJECTED', `${tag}: pre-marker 4001 returns USER_REJECTED`);
      assert.equal((await sRetryAfterPreFail.execution.submit(sRetryAfterPreFail.intent, 0)).ok, true, `${tag}: slot released cleanly after pre-marker failure`);
    } finally {
      sRetryAfterPreFail.execution.dispose();
    }
  }

  // 4. D9 Post-Marker BROADCAST_UNKNOWN Barrier Matrix (EVERY failure after markSending starts -> BROADCAST_UNKNOWN!).
  {
    for (const code of ['LOCKED', 'CANCELLED', 'CONFLICT', 'UNAVAILABLE', 'BROADCAST_UNKNOWN']) {
      const s = makeExecSetup({ journal: { markSending: async () => ({ ok: false, error: { code, message: 'SECRET_TOKEN_XYZ' } }) } });
      try {
        const res = await s.execution.submit(s.intent, 0);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} markErr:${code} -> BROADCAST_UNKNOWN`);
        assert.equal(s.events.includes('eth_sendTransaction'), false, `${tag} markErr:${code}: never calls eth_sendTransaction`);
      } finally {
        s.execution.dispose();
      }
    }

    // Mark throws, final eth_accounts drift, final eth_chainId drift, send 4001, send malformed hash, recordBroadcast error/throw!
    const postCases = [
      ['mark-throws', { journal: { markSending: async () => { throw new Error('SECRET_TOKEN_XYZ'); } } }, 0],
      ['final-account-drift', { onRpc: ({ method, accountsCalls }) => (method === 'eth_accounts' && accountsCalls === 1 ? [otherAccount] : undefined) }, 0],
      ['final-chain-drift', { onRpc: ({ method, chainCalls }) => (method === 'eth_chainId' && chainCalls === 1 ? '0x1' : undefined) }, 0],
      ['final-chain-upper', { onRpc: ({ method, chainCalls }) => (method === 'eth_chainId' && chainCalls === 1 ? '0x7A69' : undefined) }, 0],
      ['final-account-throws', { onRpc: ({ method, accountsCalls }) => { if (method === 'eth_accounts' && accountsCalls === 1) throw { code: 4001 }; return undefined; } }, 0],
      ['send-4001', { onRpc: ({ method }) => { if (method === 'eth_sendTransaction') throw { code: 4001, message: 'SECRET_TOKEN_XYZ' }; return undefined; } }, 1],
      ['send-malformed-hash', { sendHash: '0x1234' }, 1],
      ['recordBroadcast-fails', { journal: { recordBroadcast: async () => ({ ok: false, error: { code: 'LOCKED' } }) } }, 1],
      ['recordBroadcast-throws', { journal: { recordBroadcast: async () => { throw new Error('SECRET_TOKEN_XYZ'); } } }, 1],
    ];
    for (const [label, ov, expectedSends] of postCases) {
      const s = makeExecSetup(ov);
      try {
        const res = await s.execution.submit(s.intent, 0);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} post:${label} -> BROADCAST_UNKNOWN`);
        const sends = s.events.filter(e => e === 'eth_sendTransaction').length;
        assert.equal(sends, expectedSends, `${tag} post:${label}: send count === ${expectedSends}`);
        assert.equal(JSON.stringify(res).includes('SECRET_TOKEN_XYZ'), false, `${tag} post:${label}: no secret leakage`);
      } finally {
        s.execution.dispose();
      }
    }

    // H9 (E58): final provider.request property getter retiring session right before eth_sendTransaction -> BROADCAST_UNKNOWN & 0 sends!
    {
      let requestGets = 0;
      const sGetterRetire = makeExecSetup({
        providerFactory: ({ baseRequest, setCurrent }) => ({
          get request() {
            requestGets++;
            if (requestGets === 5) setCurrent(false);
            return baseRequest;
          },
        }),
      });
      try {
        const res = await sGetterRetire.execution.submit(sGetterRetire.intent, 0);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: getter retirement on final provider.request lookup -> BROADCAST_UNKNOWN`);
        assert.equal(requestGets, 5, `${tag}: getter retired exactly on 5th lookup (pre-send)`);
        assert.equal(sGetterRetire.events.includes('eth_sendTransaction'), false, `${tag}: getter retirement prevents eth_sendTransaction`);
      } finally {
        sGetterRetire.execution.dispose();
      }
    }

    // M3 (E57): session retired during recordBroadcast -> BROADCAST_UNKNOWN (not ok: true)!
    {
      const sRetireRec = makeExecSetup({
        journal: {
          recordBroadcast: async () => {
            sRetireRec.setCurrent(false);
            return { ok: true, value: undefined };
          },
        },
      });
      try {
        const res = await sRetireRec.execution.submit(sRetireRec.intent, 0);
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag}: session retirement during recordBroadcast -> BROADCAST_UNKNOWN`);
      } finally {
        sRetireRec.execution.dispose();
      }
    }

    // Abort & dispose during pre-marker validator (-> CANCELLED / LOCKED)!
    for (const mode of ['abort', 'dispose']) {
      const entered = deferred();
      const gate = deferred();
      const sVal = makeExecSetup({
        validateCanonical: async () => {
          entered.resolve();
          await gate.promise;
          return { ok: true, value: undefined };
        },
      });
      const ac = new AbortController();
      const pending = sVal.execution.submit(sVal.intent, 0, ac.signal);
      await entered.promise;
      if (mode === 'abort') ac.abort();
      else sVal.execution.dispose();
      const res = await pending;
      assert.equal(res.ok === false && res.error.code === (mode === 'abort' ? 'CANCELLED' : 'LOCKED'), true, `${tag} validator-${mode}: settles ${mode === 'abort' ? 'CANCELLED' : 'LOCKED'}`);
      gate.resolve();
      await flushTurns();
      assert.equal(sVal.events.includes('eth_sendTransaction'), false, `${tag} validator-${mode}: never sends`);
      sVal.execution.dispose();
    }

    // C3 (E21, E23): dispose() AND abort() during in-flight markSending -> BOTH return BROADCAST_UNKNOWN & 0 sends; abort holds physical slot!
    for (const mode of ['abort', 'dispose']) {
      const entered = deferred();
      const gate = deferred();
      const sMark = makeExecSetup({
        journal: {
          reserve: async () => ({ ok: true, value: 'rec-open' }),
          markSending: async () => {
            entered.resolve();
            return gate.promise;
          },
        },
      });
      try {
        const ac = new AbortController();
        const pending = sMark.execution.submit(sMark.intent, 0, ac.signal);
        await entered.promise;
        if (mode === 'abort') ac.abort();
        else sMark.execution.dispose();
        const res = await pending;
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} markSending-${mode}: settles BROADCAST_UNKNOWN`);
        if (mode === 'abort') {
          const evBefore = sMark.events.length;
          const intent2 = { ...sMark.intent, intentId: encodeBase64url(randBytes(rng, 32)) };
          const concurrent = await sMark.execution.submit(intent2, 0);
          assert.equal(concurrent.ok === false && concurrent.error.code === 'CONFLICT', true, `${tag}: abort during markSending holds physical slot`);
          assert.equal(sMark.events.length, evBefore, `${tag}: held slot during markSending invokes zero ports`);
        }
        gate.resolve({ ok: true, value: undefined });
        await flushTurns();
        assert.equal(sMark.events.includes('eth_sendTransaction'), false, `${tag} markSending-${mode}: late mark completion never sends`);
      } finally {
        sMark.execution.dispose();
      }
    }

    // C1 (E54), C2 (E48), C3 (E20): abort() AND dispose() during in-flight eth_sendTransaction -> BROADCAST_UNKNOWN,
    // unshadowed physical slot hold (fresh intent + 0 port calls), and flushed check proving recordBroadcast never runs!
    for (const mode of ['abort', 'dispose']) {
      const entered = deferred();
      const gate = deferred();
      const sSend = makeExecSetup({
        journal: {
          reserve: async () => { sSend.events.push('reserve'); return { ok: true, value: 'rec-open' }; },
          markSending: async () => { sSend.events.push('markSending'); return { ok: true, value: undefined }; },
          recordBroadcast: async () => { sSend.events.push('recordBroadcast'); return { ok: true, value: undefined }; },
        },
        onRpc: ({ method }) => {
          if (method === 'eth_sendTransaction') {
            entered.resolve();
            return gate.promise;
          }
          return undefined;
        },
      });
      try {
        const ac = new AbortController();
        const pending = sSend.execution.submit(sSend.intent, 0, ac.signal);
        await entered.promise;
        if (mode === 'abort') ac.abort();
        else sSend.execution.dispose();
        const res = await pending;
        assert.equal(res.ok === false && res.error.code === 'BROADCAST_UNKNOWN', true, `${tag} send-${mode}: settles BROADCAST_UNKNOWN`);

        const intent2 = { ...sSend.intent, intentId: encodeBase64url(randBytes(rng, 32)) };
        const eventsBefore = sSend.events.length;
        if (mode === 'abort') {
          const concurrent = await sSend.execution.submit(intent2, 0);
          assert.equal(concurrent.ok === false && concurrent.error.code === 'CONFLICT', true, `${tag}: physical send slot held while provider unsettled`);
          assert.equal(sSend.events.length, eventsBefore, `${tag}: physical send slot blocks BEFORE calling validateCanonical or journal`);
        }

        // Resolve provider & flush microtasks BEFORE asserting recordBroadcast was skipped (kills E48) and slot freed (kills E54)!
        gate.resolve(txHashLower);
        await flushTurns();
        assert.equal(sSend.events.includes('recordBroadcast'), false, `${tag} send-${mode}: late resolved send never calls recordBroadcast`);

        if (mode === 'abort') {
          const afterDrain = await sSend.execution.submit(intent2, 0);
          assert.equal(afterDrain.ok, true, `${tag}: physical slot freed only AFTER unsettled provider resolves`);
          assert.equal(sSend.events.length > eventsBefore, true, `${tag}: post-drain submission invokes execution pipeline`);
        }
      } finally {
        sSend.execution.dispose();
      }
    }
  }
});

// ============================================================================
// TEST 4: packages/chain-evm/src/reader.ts (EvmChainReader)
// ============================================================================
test('PBT: EvmChainReader legacy/canonical layouts, EIP-1898 pinning, receipt & settlement evidence, and slot caps', async () => {
  const seed = 0x51a7c004;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=chain-evm-reader`;

  assert.equal(MAX_RPC_READS, 4, `${tag}: MAX_RPC_READS === 4`);
  assert.equal(MAX_RUNTIME_CODE_BYTES, 24_576, `${tag}: MAX_RUNTIME_CODE_BYTES === 24_576`);

  const LEGACY_SEL = selectorOf('escrows(bytes32)');
  const CANONICAL_SEL = selectorOf('getTrade(bytes32)');
  assert.notEqual(LEGACY_SEL, CANONICAL_SEL, `${tag}: independent selectors differ`);

  const seller = randAddress(rng);
  const buyer = randAddress(rng);
  const contract = randAddress(rng);
  const token = randAddress(rng);
  const otherAddr = randAddress(rng);
  const code = '0x6080604052600080fd';
  const codeHash = toHex(keccak_256(Buffer.from(code.slice(2), 'hex')));
  const tradeId = randHex(rng, 32);
  const binding = { chain: 'evm', networkId: 'local', deploymentId: 'escrow', tradeId };
  const wanted = { seller, buyer, asset: ZERO_ADDRESS, amountBaseUnits: '1000', expirySeconds: '2000' };

  const genHash = `0x${randHex(rng, 32)}`;
  const h8 = `0x${randHex(rng, 32)}`;
  const h9 = `0x${randHex(rng, 32)}`;
  const h10 = `0x${randHex(rng, 32)}`;
  const h11 = `0x${randHex(rng, 32)}`;
  const hFork = `0x${randHex(rng, 32)}`;
  const txHash = `0x${randHex(rng, 32)}`;
  const txData = `0x12345678${tradeId}`;
  const creditData = '0x87654321';

  const genesis = { number: '0x0', hash: genHash, timestamp: '0x1' };
  const b8 = { number: '0x8', hash: h8, timestamp: '0x50' };
  const b9 = { number: '0x9', hash: h9, timestamp: '0x5a' };
  const b10 = { number: '0xa', hash: h10, timestamp: '0x64' };
  const b11 = { number: '0xb', hash: h11, timestamp: '0x6e' };

  const networkBase = {
    id: 'local',
    chain: 'evm',
    chainIdentity: '31337',
    genesisHash: genHash,
    finality: { kind: 'evm-finalized-tag' },
    assets: [
      { id: 'native', kind: 'native', address: null },
      { id: 'token', kind: 'erc20', address: token },
    ],
  };
  const deploymentBase = {
    id: 'escrow',
    address: contract,
    runtime: { kind: 'evm-code', keccak256: codeHash, upgradeable: false },
    supportedAssetIds: ['native', 'token'],
  };

  const encodeLegacy = (status = 1, ch = {}) => {
    const x = { ...wanted, ...ch };
    return `0x${[word(x.seller), word(x.buyer), word(x.asset), word(x.amountBaseUnits), word(x.expirySeconds), word(status)].join('')}`;
  };
  const encodeCanonical = (status = 1, ch = {}) => {
    const x = { ...wanted, ...ch };
    return `0x${[word(x.seller), word(x.expirySeconds), word(status), word(x.buyer), word(x.asset), word(x.amountBaseUnits)].join('')}`;
  };

  function makeReader(overrides = {}) {
    const calls = [];
    let escrowResp = overrides.escrow ?? encodeLegacy(1);
    const rpc = {
      async request(input) {
        calls.push({ method: input.method, params: input.params ? structuredClone(input.params) : [] });
        if (overrides.handle) {
          const out = await overrides.handle(input);
          if (out !== undefined) return out;
        }
        switch (input.method) {
          case 'eth_chainId':
            return '0x7a69';
          case 'eth_getBlockByNumber': {
            const p = input.params[0];
            if (p === '0x0') return genesis;
            if (p === 'finalized' || p === '0xa') return b10;
            if (p === '0x8') return b8;
            if (p === '0x9') return b9;
            if (p === '0xb') return b11;
            return null;
          }
          case 'eth_getCode':
            return code;
          case 'eth_call':
            return escrowResp;
          case 'eth_getTransactionReceipt':
            return null;
          default:
            throw new Error(`unexpected ${input.method}`);
        }
      },
    };
    const registry = {
      network: id => (id === 'local' ? { ...networkBase, ...(overrides.network ?? {}) } : null),
      deployment: (_n, id) => (id === 'escrow' ? { ...deploymentBase, ...(overrides.deployment ?? {}) } : null),
    };
    const reader = new EvmChainReader({ rpc, registry, now: () => 500, ...(overrides.options ?? {}) });
    return { reader, calls, setEscrow: v => { escrowResp = v; } };
  }

  const req = () => ({ generation: 2, requestSequence: 4, signal: new AbortController().signal });

  // 1. Constructor guards (timeoutMs + escrowLayouts policy snapshot).
  const dummyRpc = { request: async () => '0x7a69' };
  const dummyReg = { network: () => null, deployment: () => null };
  for (const badTimeout of [0, -1, 60_001, 1.5]) {
    assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, timeoutMs: badTimeout }), /Invalid EVM reader timeout/, `${tag}: timeoutMs=${badTimeout} throws`);
  }
  const tooManyLayouts = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [i.toString(16).padStart(64, '0'), 'canonical-get-trade-v1']));
  const proxyLayouts = new Proxy({ [codeHash]: 'canonical-get-trade-v1' }, { getOwnPropertyDescriptor() { throw new Error('SECRET_TOKEN_XYZ'); } });
  for (const badLayouts of [
    { [codeHash.toUpperCase()]: 'canonical-get-trade-v1' },
    { [`0x${codeHash}`]: 'canonical-get-trade-v1' },
    { [Symbol('s')]: 'canonical-get-trade-v1' },
    tooManyLayouts,
    proxyLayouts,
    new Map([[codeHash, 'canonical-get-trade-v1']]),
    { [codeHash]: 'unknown-layout' },
    'canonical-get-trade-v1',
  ]) {
    assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, escrowLayouts: badLayouts }), /Invalid EVM escrow layout policy/, `${tag}: hostile escrowLayouts throws`);
  }

  // 2. Legacy default + null-proto canonical layout + unmapped digest refusal + EIP-1898 immutable anchor!
  {
    const leg = makeReader();
    try {
      const live = await leg.reader.validateLive('local', 'escrow');
      assert.equal(live.ok && live.value.height === '10' && live.value.codeKeccak256 === codeHash, true, `${tag}: validateLive returns pinned anchor`);
      const snap = await leg.reader.read(binding, req(), wanted);
      assert.equal(snap.ok && snap.value.escrow.state === 'funded' && snap.value.observation.finality === 'finalized', true, `${tag}: legacy read decodes funded`);
      const ethCall = leg.calls.find(c => c.method === 'eth_call');
      assert.equal(ethCall.params[0].data, `0x${LEGACY_SEL}${tradeId}`, `${tag}: legacy layout sends escrows(bytes32) selector`);
      assert.deepEqual(ethCall.params[1], { blockHash: h10, requireCanonical: true }, `${tag}: eth_call sends exact EIP-1898 anchor`);
      leg.setEscrow(`0x${'0'.repeat(384)}`);
      const absent = await leg.reader.readValidated(binding, req(), wanted);
      assert.equal(absent.ok && absent.value.state === 'absent', true, `${tag}: readValidated decodes all-zero absent`);

      // H16 (R93): ERC-20 admitted asset succeeds & unlisted ERC-20 fails UNSUPPORTED_PROVIDER!
      const wantedToken = { ...wanted, asset: token };
      leg.setEscrow(encodeLegacy(1, { asset: token }));
      const erc20Snap = await leg.reader.read(binding, req(), wantedToken);
      assert.equal(erc20Snap.ok && erc20Snap.value.escrow.asset === token, true, `${tag}: admitted ERC-20 escrow read succeeds`);
      const unlistedAsset = await leg.reader.read(binding, req(), { ...wanted, asset: otherAddr });
      assert.equal(unlistedAsset.ok === false && unlistedAsset.error.code === 'UNSUPPORTED_PROVIDER', true, `${tag}: unlisted ERC-20 asset refused UNSUPPORTED_PROVIDER`);
    } finally {
      leg.reader.dispose();
    }

    // M9 (R94): validateLive final #recheck drift -> INTEGRITY_FAILURE!
    const liveDrift = makeReader({
      handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa' ? { ...b10, hash: hFork } : undefined),
    });
    try {
      const dr = await liveDrift.reader.validateLive('local', 'escrow');
      assert.equal(dr.ok === false && dr.error.code === 'INTEGRITY_FAILURE', true, `${tag}: validateLive #recheck drift -> INTEGRITY_FAILURE`);
    } finally {
      liveDrift.reader.dispose();
    }

    const nullProtoLayouts = Object.assign(Object.create(null), { [codeHash]: 'canonical-get-trade-v1' });
    const can = makeReader({ escrow: encodeCanonical(2), options: { escrowLayouts: nullProtoLayouts } });
    try {
      const snap = await can.reader.read(binding, req(), wanted);
      assert.equal(snap.ok && snap.value.escrow.state === 'released', true, `${tag}: canonical layout decodes released`);
      const ethCall = can.calls.find(c => c.method === 'eth_call');
      assert.equal(ethCall.params[0].data, `0x${CANONICAL_SEL}${tradeId}`, `${tag}: canonical layout sends getTrade(bytes32) selector`);
    } finally {
      can.reader.dispose();
    }

    const unmapped = makeReader({ options: { escrowLayouts: {} } });
    try {
      const r = await unmapped.reader.read(binding, req(), wanted);
      assert.equal(r.ok === false && r.error.code === 'UNSUPPORTED_PROVIDER', true, `${tag}: unmapped runtime hash -> UNSUPPORTED_PROVIDER`);
      assert.equal(unmapped.calls.some(c => c.method === 'eth_call'), false, `${tag}: unmapped digest never issues eth_call`);
    } finally {
      unmapped.reader.dispose();
    }

    // Hostile RPC attempting to mutate params[1] during eth_getCode cannot alter eth_call anchor!
    const mutating = makeReader({
      handle: i => {
        if (i.method === 'eth_getCode') {
          Reflect.set(i.params[1], 'blockHash', hFork);
          Reflect.set(i.params[1], 'requireCanonical', false);
        }
        return undefined;
      },
    });
    try {
      assert.equal((await mutating.reader.read(binding, req(), wanted)).ok, true, `${tag}: frozen EIP-1898 param survives RPC mutation attempt`);
      const c = mutating.calls.find(x => x.method === 'eth_call');
      assert.deepEqual(c.params[1], { blockHash: h10, requireCanonical: true }, `${tag}: eth_call anchor remains unmutated`);
    } finally {
      mutating.reader.dispose();
    }
  }

  // 3. decodeEscrow, live, recheck & expectation failure matrix!
  {
    let getterHits = 0;
    const hostileHdr = { number: '0xa', timestamp: '0x64' };
    Object.defineProperty(hostileHdr, 'hash', { get() { getterHits++; return h10; } });

    const dirtyAddrWord = `0x${'0'.repeat(23)}1${seller.slice(2)}${encodeLegacy(1).slice(66)}`;
    const badEscrows = [
      encodeLegacy(4),
      encodeLegacy(0),
      encodeLegacy(1, { seller: ZERO_ADDRESS }),
      encodeLegacy(1, { buyer: ZERO_ADDRESS }),
      encodeLegacy(1, { buyer: seller }),
      encodeLegacy(1, { amountBaseUnits: '0' }),
      encodeLegacy(1, { expirySeconds: '0' }),
      encodeLegacy(1, { expirySeconds: (1n << 64n).toString() }),
      encodeLegacy(1, { seller: otherAddr }),
      encodeLegacy(1, { buyer: otherAddr }),
      encodeLegacy(1, { asset: token }),
      encodeLegacy(1, { amountBaseUnits: '999' }),
      encodeLegacy(1, { expirySeconds: '2001' }),
      dirtyAddrWord,
      encodeLegacy(1).slice(0, -2),
    ];
    const s = makeReader();
    try {
      for (let i = 0; i < badEscrows.length; i++) {
        s.setEscrow(badEscrows[i]);
        const r = await s.reader.read(binding, req(), wanted);
        assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag} badEscrow[${i}] -> INTEGRITY_FAILURE`);
      }
      assert.equal((await s.reader.read({ ...binding, tradeId: 'bad' }, req(), wanted)).error.code, 'INVALID_INPUT', `${tag}: bad tradeId -> INVALID_INPUT`);
      assert.equal((await s.reader.read(binding, req(), { ...wanted, buyer: seller })).error.code, 'INVALID_INPUT', `${tag}: seller===buyer expectation -> INVALID_INPUT`);
      assert.equal((await s.reader.read(binding, { generation: -1, requestSequence: 0, signal: new AbortController().signal }, wanted)).error.code, 'INVALID_INPUT', `${tag}: negative generation -> INVALID_INPUT`);
    } finally {
      s.reader.dispose();
    }

    // H11 (R42): digest-pinned MAX_RUNTIME_CODE_BYTES exact cap vs +1 overflow!
    const exactCodeBytes = new Uint8Array(MAX_RUNTIME_CODE_BYTES);
    exactCodeBytes.fill(0x60);
    const overCodeBytes = new Uint8Array(MAX_RUNTIME_CODE_BYTES + 1);
    overCodeBytes.fill(0x60);
    const exactCodeHex = `0x${toHex(exactCodeBytes)}`;
    const overCodeHex = `0x${toHex(overCodeBytes)}`;
    const exactCodeDigest = toHex(keccak_256(exactCodeBytes));
    const overCodeDigest = toHex(keccak_256(overCodeBytes));

    const mMaxCode = makeReader({
      deployment: { runtime: { kind: 'evm-code', keccak256: exactCodeDigest, upgradeable: false } },
      handle: i => (i.method === 'eth_getCode' ? exactCodeHex : undefined),
    });
    try {
      assert.equal((await mMaxCode.reader.read(binding, req(), wanted)).ok, true, `${tag}: exact MAX_RUNTIME_CODE_BYTES accepted when digest matches`);
    } finally {
      mMaxCode.reader.dispose();
    }

    const liveFaults = [
      ['wrong-chain', { handle: i => (i.method === 'eth_chainId' ? '0x1' : undefined) }, 'WRONG_CHAIN'],
      ['wrong-genesis-hash', { network: { genesisHash: hFork } }, 'WRONG_CHAIN'],
      ['wrong-genesis-height', { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x0' ? { number: '0x1', hash: genHash, timestamp: '0x1' } : undefined) }, 'WRONG_CHAIN'],
      ['network-chain-solana', { network: { chain: 'solana' } }, 'UNSUPPORTED_PROVIDER'],
      ['network-finality-kind', { network: { finality: { kind: 'confirmations' } } }, 'UNSUPPORTED_PROVIDER'],
      ['runtime-kind-other', { deployment: { runtime: { kind: 'other', keccak256: codeHash, upgradeable: false } } }, 'UNSUPPORTED_PROVIDER'],
      ['upgradeable', { deployment: { runtime: { kind: 'evm-code', keccak256: codeHash, upgradeable: true } } }, 'UNSUPPORTED_PROVIDER'],
      ['unsupported-asset', { deployment: { supportedAssetIds: [] } }, 'UNSUPPORTED_PROVIDER'],
      ['bad-code', { handle: i => (i.method === 'eth_getCode' ? '0x6000' : undefined) }, 'INTEGRITY_FAILURE'],
      ['oversized-code-digest-pinned', {
        deployment: { runtime: { kind: 'evm-code', keccak256: overCodeDigest, upgradeable: false } },
        handle: i => (i.method === 'eth_getCode' ? overCodeHex : undefined),
      }, 'INTEGRITY_FAILURE'],
      ['hostile-hdr', { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === 'finalized' ? hostileHdr : undefined) }, 'INTEGRITY_FAILURE'],
      ['recheck-hash', { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa' ? { ...b10, hash: hFork } : undefined) }, 'INTEGRITY_FAILURE'],
      ['recheck-time', { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa' ? { ...b10, timestamp: '0x65' } : undefined) }, 'INTEGRITY_FAILURE'],
      ['recheck-height', { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa' ? { ...b10, number: '0xb' } : undefined) }, 'INTEGRITY_FAILURE'],
    ];
    for (const [label, ov, codeRes] of liveFaults) {
      const m = makeReader(ov);
      try {
        const r = await m.reader.read(binding, req(), wanted);
        assert.equal(r.ok === false && r.error.code === codeRes, true, `${tag} liveFault:${label} -> ${codeRes}`);
      } finally {
        m.reader.dispose();
      }
    }
    assert.equal(getterHits, 0, `${tag}: hostile header getter never evaluated`);
  }

  // 4. receipt(): unknown, pending, finalized (success & reverted), reorged, split-backend anchor, final recheck & binding mismatches!
  {
    const expectedTx = { hash: txHash, from: seller, to: contract, data: txData, value: '0', nonce: '9' };
    const nativeReceipt = { transactionHash: txHash, blockHash: h10, blockNumber: '0xa', from: seller, to: contract, status: '0x1' };
    const nativeTx = { hash: txHash, from: seller, to: contract, blockHash: h10, blockNumber: '0xa', nonce: '0x9', input: txData, value: '0x0' };

    const mkReceiptReader = (rOv = {}, tOv = {}, extraHandle = null) =>
      makeReader({
        handle: i => {
          if (extraHandle) {
            const x = extraHandle(i);
            if (x !== undefined) return x;
          }
          if (i.method === 'eth_getTransactionReceipt') return rOv === null ? null : { ...nativeReceipt, ...rOv };
          if (i.method === 'eth_getTransactionByHash') return { ...nativeTx, ...tOv };
          return undefined;
        },
      });

    const rUnknown = mkReceiptReader(null);
    try {
      const r = await rUnknown.reader.receipt(binding, expectedTx);
      assert.equal(r.ok && r.value.kind === 'unknown' && r.value.succeeded === null && r.value.anchor === null, true, `${tag}: missing receipt -> unknown`);
    } finally {
      rUnknown.reader.dispose();
    }

    const rFin = mkReceiptReader();
    try {
      const r = await rFin.reader.receipt(binding, expectedTx);
      assert.equal(r.ok && r.value.kind === 'finalized' && r.value.succeeded === true && r.value.nonce === '9', true, `${tag}: finalized success receipt`);
      const wrongTo = await rFin.reader.receipt(binding, { ...expectedTx, to: otherAddr });
      assert.equal(wrongTo.ok === false && wrongTo.error.code === 'WRONG_CHAIN', true, `${tag}: expected.to !== deployment.address -> WRONG_CHAIN`);
    } finally {
      rFin.reader.dispose();
    }

    const rRev = mkReceiptReader({ status: '0x0' });
    try {
      const r = await rRev.reader.receipt(binding, expectedTx);
      assert.equal(r.ok && r.value.kind === 'finalized' && r.value.succeeded === false, true, `${tag}: reverted receipt succeeded=false`);
    } finally {
      rRev.reader.dispose();
    }

    const rPend = mkReceiptReader({ blockNumber: '0xb', blockHash: h11 }, { blockNumber: '0xb', blockHash: h11 });
    try {
      const r = await rPend.reader.receipt(binding, expectedTx);
      assert.equal(r.ok && r.value.kind === 'pending' && r.value.succeeded === true, true, `${tag}: receipt above finalized -> pending`);
    } finally {
      rPend.reader.dispose();
    }

    const rReorg = mkReceiptReader({ blockHash: hFork }, { blockHash: hFork });
    try {
      const r = await rReorg.reader.receipt(binding, expectedTx);
      assert.equal(r.ok && r.value.kind === 'reorged' && r.value.succeeded === null, true, `${tag}: non-canonical receipt -> reorged & succeeded=null`);
    } finally {
      rReorg.reader.dispose();
    }

    // H13 (R69): split-backend canonical header at finalized height disagrees with anchor hash (1st 0xa=hFork, 2nd #recheck 0xa=h10)!
    let split0xaCalls = 0;
    const rSplitAnchor = mkReceiptReader(
      { blockHash: hFork },
      { blockHash: hFork },
      i => {
        if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') {
          split0xaCalls++;
          return split0xaCalls === 1 ? { ...b10, hash: hFork } : b10;
        }
        return undefined;
      },
    );
    try {
      const r = await rSplitAnchor.reader.receipt(binding, expectedTx);
      assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag}: split-backend canonical header at finalized height -> INTEGRITY_FAILURE`);
    } finally {
      rSplitAnchor.reader.dispose();
    }

    // M3 (R98): #inclusion canonical header returns wrong block height (1st 0xa={number:'0x9',hash:h10}, 2nd #recheck=b10)!
    let splitHeightCalls = 0;
    const rSplitHeight = mkReceiptReader({}, {}, i => {
      if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') {
        splitHeightCalls++;
        return splitHeightCalls === 1 ? { number: '0x9', hash: h10, timestamp: '0x64' } : b10;
      }
      return undefined;
    });
    try {
      const r = await rSplitHeight.reader.receipt(binding, expectedTx);
      assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag}: canonical header height mismatch -> INTEGRITY_FAILURE`);
    } finally {
      rSplitHeight.reader.dispose();
    }

    // H17 (R95): receipt final #recheck drift (1st 0xa=b10 for inclusion, 2nd 0xa=hFork for #recheck)!
    let recheck0xaCalls = 0;
    const rRecheckDrift = mkReceiptReader({}, {}, i => {
      if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') {
        recheck0xaCalls++;
        return recheck0xaCalls === 1 ? b10 : { ...b10, hash: hFork };
      }
      return undefined;
    });
    try {
      const r = await rRecheckDrift.reader.receipt(binding, expectedTx);
      assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag}: receipt final #recheck drift -> INTEGRITY_FAILURE`);
    } finally {
      rRecheckDrift.reader.dispose();
    }

    // H12 (R56, R58) + M7 (R61): unshadowed receipt.from/tx.from and tx.blockNumber mismatches!
    const receiptFaults = [
      [{ transactionHash: hFork }, {}],
      [{ from: buyer }, { from: buyer }],
      [{}, { from: buyer }],
      [{ to: buyer }, {}],
      [{ status: '0x2' }, {}],
      [{}, { to: buyer }],
      [{}, { nonce: '0xa' }],
      [{}, { input: '0xdeadbeef' }],
      [{}, { value: '0x1' }],
      [{}, { blockHash: hFork }],
      [{}, { blockNumber: '0x9' }],
    ];
    for (let i = 0; i < receiptFaults.length; i++) {
      const m = mkReceiptReader(receiptFaults[i][0], receiptFaults[i][1]);
      try {
        const r = await m.reader.receipt(binding, expectedTx);
        assert.equal(r.ok === false && r.error.code === 'INTEGRITY_FAILURE', true, `${tag} receiptFault[${i}] -> INTEGRITY_FAILURE`);
      } finally {
        m.reader.dispose();
      }
    }
  }

  // 5. settlement(): released & refunded happy paths, prior<observed / prior>observed / prior===observed, interleaved logs, and all integrity checks!
  {
    const observed10 = { height: '10', hash: h10, timestampSeconds: '100', codeKeccak256: codeHash };
    const prior9 = { height: '9', hash: h9, timestampSeconds: '90', codeKeccak256: codeHash };
    const baseLog = {
      transactionHash: txHash,
      transactionIndex: '0x2',
      blockHash: h10,
      blockNumber: '0xa',
      removed: false,
      address: contract,
      data: `0x${word(ZERO_ADDRESS)}${word(1000)}`,
      topics: [`0x${randHex(rng, 32)}`],
      logIndex: '0x4',
    };
    const otherContractLog = { ...baseLog, address: otherAddr, logIndex: '0x2', data: '0xdead' };

    async function runSettlement({
      state = 'released',
      escrowEncoded = encodeCanonical(2),
      expected = wanted,
      observed = observed10,
      previous = observed10,
      receiptOv = {},
      txOv = {},
      logs = [otherContractLog, baseLog],
      creditResp = `0x${word(1700)}`,
      layout = 'canonical-get-trade-v1',
      toAddr = contract,
      extraHandle = null,
    } = {}) {
      const m = makeReader({
        options: { escrowLayouts: { [codeHash]: layout } },
        handle: i => {
          if (extraHandle) {
            const x = extraHandle(i);
            if (x !== undefined) return x;
          }
          if (i.method === 'eth_getTransactionReceipt') {
            return {
              transactionHash: txHash,
              blockHash: h10,
              blockNumber: '0xa',
              from: state === 'released' ? seller : buyer,
              to: contract,
              status: '0x1',
              transactionIndex: '0x2',
              gasUsed: '0x5208',
              effectiveGasPrice: '0x2',
              logs,
              ...receiptOv,
            };
          }
          if (i.method === 'eth_getTransactionByHash') {
            return {
              hash: txHash,
              from: state === 'released' ? seller : buyer,
              to: contract,
              blockHash: h10,
              blockNumber: '0xa',
              nonce: '0x9',
              input: txData,
              value: '0x0',
              transactionIndex: '0x2',
              chainId: '0x7a69',
              gas: '0x6000',
              gasPrice: '0x2',
              ...txOv,
            };
          }
          if (i.method === 'eth_call') {
            return i.params[0].data === creditData ? creditResp : escrowEncoded;
          }
          return undefined;
        },
      });
      try {
        return await m.reader.settlement(binding, expected, {
          state,
          hash: txHash,
          observed,
          previous,
          to: toAddr,
          data: txData,
          creditData,
        });
      } finally {
        m.reader.dispose();
      }
    }

    // Happy released (skips non-escrow log, checks monotonic logIndex, computes feeWei=42000 & aggregateCredit=1700)!
    const relOk = await runSettlement();
    assert.equal(relOk.ok, true, `${tag}: settlement(released) succeeds`);
    assert.equal(relOk.value.feeWei, '42000', `${tag}: feeWei === gasUsed * effectiveGasPrice`);
    assert.equal(relOk.value.aggregateCredit, '1700', `${tag}: aggregateCredit decoded`);
    assert.equal(relOk.value.payer, seller, `${tag}: released payer === seller`);
    assert.equal(relOk.value.logs.length, 1, `${tag}: non-escrow logs filtered out`);

    // Happy released with prior9 < observed10 (included at block 9)!
    const relPrior = await runSettlement({
      previous: prior9,
      receiptOv: { blockNumber: '0x9', blockHash: h9 },
      txOv: { blockNumber: '0x9', blockHash: h9 },
      logs: [{ ...baseLog, blockNumber: '0x9', blockHash: h9 }],
    });
    assert.equal(relPrior.ok && relPrior.value.height === '9', true, `${tag}: settlement with prior9 < observed10 succeeds`);

    // M4 (R79): Happy released with prior10 > observed9 (included at block 9)!
    const relPriorGtObs = await runSettlement({
      observed: prior9,
      previous: observed10,
      receiptOv: { blockNumber: '0x9', blockHash: h9 },
      txOv: { blockNumber: '0x9', blockHash: h9 },
      logs: [{ ...baseLog, blockNumber: '0x9', blockHash: h9 }],
    });
    assert.equal(relPriorGtObs.ok && relPriorGtObs.value.height === '9', true, `${tag}: settlement with prior10 > observed9 succeeds`);

    // H10 (R08): exact 64-log positive control (63 non-escrow + 1 escrow log)!
    const exact64Logs = [
      ...Array.from({ length: 63 }, (_, i) => ({ ...otherContractLog, logIndex: hexQty(i + 1) })),
      { ...baseLog, logIndex: hexQty(64) },
    ];
    const rel64Ok = await runSettlement({ logs: exact64Logs });
    assert.equal(rel64Ok.ok && rel64Ok.value.logs.length === 1, true, `${tag}: exact 64-log receipt accepted`);

    // Happy refunded (timestamp 100 >= expiry 100, non-seller buyer payer allowed)!
    const refundWanted = { ...wanted, expirySeconds: '100' };
    const refOk = await runSettlement({
      state: 'refunded',
      expected: refundWanted,
      escrowEncoded: encodeCanonical(3, { expirySeconds: '100' }),
    });
    assert.equal(refOk.ok && refOk.value.payer === buyer, true, `${tag}: settlement(refunded) succeeds at timestamp===expiry with buyer payer`);

    const txAt8 = {
      receiptOv: { blockNumber: '0x8', blockHash: h8 },
      txOv: { blockNumber: '0x8', blockHash: h8 },
      logs: [{ ...baseLog, blockNumber: '0x8', blockHash: h8 }],
    };
    const txAt9 = {
      receiptOv: { blockNumber: '0x9', blockHash: h9 },
      txOv: { blockNumber: '0x9', blockHash: h9 },
      logs: [{ ...baseLog, blockNumber: '0x9', blockHash: h9 }],
    };
    const over64WithEscrow = [
      ...Array.from({ length: 64 }, (_, i) => ({ ...otherContractLog, logIndex: hexQty(i + 1) })),
      { ...baseLog, logIndex: hexQty(65) },
    ];
    let split0x9Calls = 0;
    let split0x9HashCalls = 0;
    let settleRecheckCalls = 0;

    // Settlement refusals!
    const settleRefusals = [
      ['legacy-layout', { layout: 'legacy-escrows-v1' }, 'UNSUPPORTED_PROVIDER'],
      ['wrong-to', { toAddr: otherAddr }, 'UNSUPPORTED_PROVIDER'],
      ['invalid-state', { state: 'funded' }, 'INVALID_INPUT'],
      ['escrow-state-mismatch', { escrowEncoded: encodeCanonical(1) }, 'INTEGRITY_FAILURE'],
      ['unfinalized-inclusion', { receiptOv: { blockNumber: '0xb', blockHash: h11 }, txOv: { blockNumber: '0xb', blockHash: h11 }, logs: [{ ...baseLog, blockNumber: '0xb', blockHash: h11 }] }, 'UNAVAILABLE'],
      ['reverted', { receiptOv: { status: '0x0' } }, 'INTEGRITY_FAILURE'],
      ['released-wrong-payer', { receiptOv: { from: buyer }, txOv: { from: buyer } }, 'INTEGRITY_FAILURE'],
      ['zero-gasUsed', { receiptOv: { gasUsed: '0x0' } }, 'INTEGRITY_FAILURE'],
      ['fee-u256-overflow', {
        receiptOv: { gasUsed: '0x100000000000000000000000000000000', effectiveGasPrice: '0x100000000000000000000000000000000' },
        txOv: { gas: '0x100000000000000000000000000000000', gasPrice: '0x100000000000000000000000000000000' },
      }, 'INTEGRITY_FAILURE'],
      ['gas-lt-gasUsed', { txOv: { gas: '0x5207' } }, 'INTEGRITY_FAILURE'],
      ['gasPrice-mismatch', { txOv: { gasPrice: '0x3' } }, 'INTEGRITY_FAILURE'],
      ['wrong-tx-chainId', { txOv: { chainId: '0x1' } }, 'INTEGRITY_FAILURE'],
      ['txIndex-mismatch', { txOv: { transactionIndex: '0x3' } }, 'INTEGRITY_FAILURE'],
      ['empty-logs', { logs: [] }, 'INTEGRITY_FAILURE'],
      ['no-escrow-logs', { logs: [otherContractLog] }, 'INTEGRITY_FAILURE'],
      ['non-monotonic-logIndex', { logs: [baseLog, baseLog] }, 'INTEGRITY_FAILURE'],
      ['too-many-escrow-logs', { logs: [{ ...baseLog, logIndex: '0x1' }, { ...baseLog, logIndex: '0x2' }, { ...baseLog, logIndex: '0x3' }] }, 'INTEGRITY_FAILURE'],
      ['over-64-logs-with-escrow', { logs: over64WithEscrow }, 'INTEGRITY_FAILURE'],
      ['removed-log', { logs: [{ ...baseLog, removed: true }] }, 'INTEGRITY_FAILURE'],
      ['bad-log-data-len', { logs: [{ ...baseLog, data: '0x1234' }] }, 'INTEGRITY_FAILURE'],
      ['wrong-log-txHash', { logs: [{ ...baseLog, transactionHash: hFork }] }, 'INTEGRITY_FAILURE'],
      ['wrong-log-blockHash', { logs: [{ ...baseLog, blockHash: hFork }] }, 'INTEGRITY_FAILURE'],
      ['wrong-log-blockNumber', { logs: [{ ...baseLog, blockNumber: '0x9' }] }, 'INTEGRITY_FAILURE'],
      ['wrong-log-txIndex', { logs: [{ ...baseLog, transactionIndex: '0x3' }] }, 'INTEGRITY_FAILURE'],
      ['too-many-log-topics', { logs: [{ ...baseLog, topics: Array.from({ length: 5 }, () => `0x${randHex(rng, 32)}`) }] }, 'INTEGRITY_FAILURE'],
      ['wrong-observed-hash', { observed: { ...observed10, hash: hFork } }, 'INTEGRITY_FAILURE'],
      ['wrong-observed-time-at-head', { ...txAt9, observed: { ...observed10, timestampSeconds: '99' }, previous: { ...observed10, timestampSeconds: '99' } }, 'INTEGRITY_FAILURE'],
      ['observed-above-head', { observed: { ...observed10, height: '11' } }, 'INTEGRITY_FAILURE'],
      ['headTime-lt-observed-time', {
        ...txAt9,
        observed: { ...prior9, timestampSeconds: '101' },
        previous: { ...prior9, timestampSeconds: '101' },
        extraHandle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9' ? { number: '0x9', hash: h9, timestamp: '0x65' } : undefined),
      }, 'INTEGRITY_FAILURE'],
      ['prior-hist-hash-mismatch', { ...txAt8, previous: { ...prior9, hash: hFork } }, 'INTEGRITY_FAILURE'],
      ['prior-hist-time-mismatch', { ...txAt8, previous: { ...prior9, timestampSeconds: '89' } }, 'INTEGRITY_FAILURE'],
      ['prior-eq-obs-hash-mismatch', { ...txAt9, observed: observed10, previous: { ...observed10, hash: hFork } }, 'INTEGRITY_FAILURE'],
      ['prior-eq-obs-time-mismatch', { ...txAt9, observed: observed10, previous: { ...observed10, timestampSeconds: '99' } }, 'INTEGRITY_FAILURE'],
      ['prior-lt-obs-time-inversion', {
        ...txAt8,
        observed: { height: '10', hash: h10, timestampSeconds: '95', codeKeccak256: codeHash },
        previous: { height: '9', hash: h9, timestampSeconds: '100', codeKeccak256: codeHash },
        extraHandle: i => {
          if (i.method === 'eth_getBlockByNumber' && (i.params[0] === 'finalized' || i.params[0] === '0xb')) return b11;
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') return { number: '0xa', hash: h10, timestamp: '0x5f' };
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9') return { number: '0x9', hash: h9, timestamp: '0x64' };
          return undefined;
        },
      }, 'INTEGRITY_FAILURE'],
      ['prior-gt-obs-time-inversion', {
        ...txAt8,
        observed: { height: '9', hash: h9, timestampSeconds: '100', codeKeccak256: codeHash },
        previous: { height: '10', hash: h10, timestampSeconds: '95', codeKeccak256: codeHash },
        extraHandle: i => {
          if (i.method === 'eth_getBlockByNumber' && (i.params[0] === 'finalized' || i.params[0] === '0xb')) return b11;
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') return { number: '0xa', hash: h10, timestamp: '0x5f' };
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9') return { number: '0x9', hash: h9, timestamp: '0x64' };
          return undefined;
        },
      }, 'INTEGRITY_FAILURE'],
      ['predates-fail-late-tx-vs-prior', { previous: prior9 }, 'INTEGRITY_FAILURE'],
      ['predates-fail-late-tx-vs-obs', { observed: prior9, previous: observed10 }, 'INTEGRITY_FAILURE'],
      ['predates-same-height-split-time', {
        ...txAt9,
        observed: prior9,
        previous: prior9,
        extraHandle: i => {
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9') {
            split0x9Calls++;
            return split0x9Calls === 1 ? b9 : { number: '0x9', hash: h9, timestamp: '0x5b' };
          }
          return undefined;
        },
      }, 'INTEGRITY_FAILURE'],
      ['predates-same-height-split-hash', {
        observed: prior9,
        previous: prior9,
        receiptOv: { blockNumber: '0x9', blockHash: hFork },
        txOv: { blockNumber: '0x9', blockHash: hFork },
        logs: [{ ...baseLog, blockNumber: '0x9', blockHash: hFork }],
        extraHandle: i => {
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9') {
            split0x9HashCalls++;
            return split0x9HashCalls === 1 ? b9 : { number: '0x9', hash: hFork, timestamp: '0x5a' };
          }
          return undefined;
        },
      }, 'INTEGRITY_FAILURE'],
      ['predates-lt-height-time-gt-obs', {
        ...txAt9,
        observed: observed10,
        previous: observed10,
        extraHandle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === '0x9' ? { number: '0x9', hash: h9, timestamp: '0x69' } : undefined),
      }, 'INTEGRITY_FAILURE'],
      ['settlement-final-recheck-drift', {
        extraHandle: i => {
          if (i.method === 'eth_getBlockByNumber' && i.params[0] === '0xa') {
            settleRecheckCalls++;
            return settleRecheckCalls === 1 ? b10 : { ...b10, hash: hFork };
          }
          return undefined;
        },
      }, 'INTEGRITY_FAILURE'],
      ['released-at-expiry', { expected: refundWanted, escrowEncoded: encodeCanonical(2, { expirySeconds: '100' }) }, 'INTEGRITY_FAILURE'],
      ['refunded-before-expiry', { state: 'refunded', escrowEncoded: encodeCanonical(3) }, 'INTEGRITY_FAILURE'],
      ['malformed-credit', { creditResp: '0x0' }, 'INTEGRITY_FAILURE'],
    ];
    for (const [label, opts, codeRes] of settleRefusals) {
      const r = await runSettlement(opts);
      assert.equal(r.ok === false && r.error.code === codeRes, true, `${tag} settlement:${label} -> ${codeRes} (got ${r.ok ? 'ok' : r.error.code})`);
    }
  }

  // 6. MAX_RPC_READS = 4 physical slot cap, deterministic drain, abort & dispose!
  {
    const gates = [];
    const entered = Array.from({ length: 5 }, () => deferred());
    const m = makeReader({
      handle: i => {
        if (i.method === 'eth_chainId') {
          const idx = gates.length;
          const g = deferred();
          gates.push(g);
          entered[idx]?.resolve();
          return g.promise;
        }
        return undefined;
      },
    });
    try {
      const controllers = Array.from({ length: MAX_RPC_READS }, () => new AbortController());
      const jobs = controllers.map(c => m.reader.validateLive('local', 'escrow', c.signal));
      await Promise.all(entered.slice(0, 4).map(e => e.promise));
      assert.equal(gates.length, 4, `${tag}: 4 validateLive calls fill 4 physical RPC slots`);
      // Abort 0..2 while keeping 3 live; 5th call MUST fail LIMIT_EXCEEDED!
      for (let i = 0; i < 3; i++) controllers[i].abort();
      for (let i = 0; i < 3; i++) {
        assert.equal((await jobs[i]).error.code, 'CANCELLED', `${tag}: aborted job[${i}] settles CANCELLED`);
      }
      const fifth = await m.reader.validateLive('local', 'escrow');
      assert.equal(fifth.ok === false && fifth.error.code === 'LIMIT_EXCEEDED', true, `${tag}: 5th concurrent read refused LIMIT_EXCEEDED`);

      // Resolve live job[3] -> awaits physical slot release in .finally()!
      gates[3].resolve('0x7a69');
      assert.equal((await jobs[3]).ok, true, `${tag}: live job[3] succeeds and frees 1 slot`);

      // Now a new read can start!
      const sixth = m.reader.validateLive('local', 'escrow');
      await entered[4].promise;
      assert.equal(gates.length, 5, `${tag}: 6th read starts after slot freed`);
      m.reader.dispose();
      assert.equal((await sixth).error.code, 'CANCELLED', `${tag}: dispose cancels active 6th read`);
      assert.equal((await m.reader.validateLive('local', 'escrow')).error.code, 'CANCELLED', `${tag}: read after dispose -> CANCELLED`);
      const callsBeforeDrain = m.calls.length;
      for (let i = 0; i < 3; i++) gates[i].resolve('0x7a69');
      gates[4].resolve('0x7a69');
      // Drain async continuations of aborted/disposed physical RPCs before asserting zero follow-up calls.
      for (let t = 0; t < 8; t++) await (async () => {})();
      assert.equal(m.calls.length, callsBeforeDrain, `${tag}: drained late responses issue zero follow-up RPCs`);
    } finally {
      m.reader.dispose();
      for (const g of gates) g.resolve('0x7a69');
    }
  }
});
