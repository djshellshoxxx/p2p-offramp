import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RegistryService } from '../../domain/index.ts';
import { evmTermsHash, keccak256 } from '../src/evm-terms.ts';
import { buildTradeIdOf } from '../src/evm-escrow.ts';
import {
  classifyPaymentPreflightWindow,
  createEvmPaymentPreflight,
} from '../src/evm-payment-preflight.ts';

const template = JSON.parse(await readFile(new URL('../../domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
const scenario = JSON.parse(await readFile(new URL('../../domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url)));
const HEX = bytes => Buffer.from(bytes).toString('hex');
const CODE = '0x6000';
const ANCHOR = `0x${'12'.repeat(32)}`;
const OTHER = `0x${'13'.repeat(32)}`;
const word = value => BigInt(value).toString(16).padStart(64, '0');
const uint = value => `0x${BigInt(value).toString(16)}`;
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const err = (result, code) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code); };

async function makeFixture(overrides = {}) {
  const raw = structuredClone(template);
  const network = raw.networks[0];
  network.deployments[0].runtime.keccak256 = HEX(keccak256(Buffer.from(CODE.slice(2), 'hex')));
  const registry = new RegistryService();
  const encoded = new TextEncoder().encode(JSON.stringify(raw));
  ok(await registry.load(encoded, HEX(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)))));

  const terms = { ...scenario.sets.native.terms, acceptBeforeSeconds: '2000', escrowExpirySeconds: '2401' };
  const domain = { chainId: network.chainIdentity, verifyingContract: network.deployments[0].address };
  const binding = { chain: 'evm', networkId: terms.networkId, deploymentId: terms.deploymentId, tradeId: evmTermsHash(domain, terms) };
  const tradeIdSelector = buildTradeIdOf(domain, terms).data.slice(0, 10);

  const state = {
    clock: 50,
    timestamp: 1500,
    latestTimestamp: null,
    latestHeight: 17,
    latestHash: OTHER,
    phase: 'funded',
    code: CODE,
    stored: { ...terms },
    registryActive: true,
    registryOverride: null,
    ...overrides,
  };
  const calls = [];
  const encodedTrade = (phase, stored) => phase === 'absent'
    ? `0x${word(0).repeat(6)}`
    : `0x${[stored.seller, stored.escrowExpirySeconds, ['absent', 'funded', 'released', 'refunded'].indexOf(phase), stored.buyer, stored.asset, stored.amountBaseUnits].map(word).join('')}`;

  const request = async args => {
    calls.push(structuredClone(args));
    if (state.intercept) {
      const overridden = await state.intercept(args, state);
      if (overridden !== undefined) return overridden;
    }
    switch (args.method) {
      case 'eth_chainId': return '0x7a69';
      case 'eth_getBlockByNumber': {
        const tag = args.params[0];
        if (tag === '0x0') return { number: '0x0', hash: network.genesisHash, timestamp: '0x0' };
        if (tag === 'latest' || (tag === uint(state.latestHeight) && state.latestHeight !== 16)) {
          return { number: uint(state.latestHeight), hash: state.latestHash, timestamp: uint(state.latestTimestamp ?? state.timestamp) };
        }
        return { number: '0x10', hash: ANCHOR, timestamp: uint(state.timestamp) };
      }
      case 'eth_getCode': return state.code;
      case 'eth_call':
        return args.params[0].data.startsWith(tradeIdSelector)
          ? `0x${binding.tradeId}`
          : encodedTrade(state.phase, state.stored);
      default: throw new Error(`Unexpected method ${args.method}`);
    }
  };

  const wrappedRegistry = {
    network(id) {
      if (!state.registryActive) return null;
      return state.registryOverride?.network ? state.registryOverride.network(id) : registry.network(id);
    },
    deployment(nid, did) {
      if (!state.registryActive) return null;
      return state.registryOverride?.deployment ? state.registryOverride.deployment(nid, did) : registry.deployment(nid, did);
    },
  };

  const reader = ok(createEvmPaymentPreflight({
    registry: wrappedRegistry,
    binding,
    terms,
    request,
    monotonicNow: () => state.clock,
  }));
  return { state, calls, reader, terms, binding, domain, raw };
}

test('hostile and malformed AbortSignals fail closed without running getters, leaking diagnostics, or stranding the read slot', async () => {
  const f = await makeFixture();
  try {
    let getterRan = 0;
    for (const hostile of [
      {},
      null,
      { get aborted() { getterRan++; throw new Error('SECRET signal'); } },
      { aborted: false, addEventListener() { throw new Error('SECRET listener'); } },
    ]) {
      const res = await f.reader.read(hostile);
      err(res, 'INVALID_INPUT');
      assert.doesNotMatch(JSON.stringify(res), /SECRET/);
    }
    assert.equal(getterRan, 0);
    assert.equal(f.calls.length, 0);

    // Real AbortController whose own addEventListener was tampered still succeeds via intrinsic EventTarget prototype
    const controller = new AbortController();
    controller.signal.addEventListener = () => { throw new Error('SECRET override'); };
    const good = ok(await f.reader.read(controller.signal));
    assert.equal(good.decision, 'allow-guidance');
  } finally {
    f.reader.dispose();
  }
});

test('mid-flight registry rotation or revocation vetoes guidance with CONFLICT', async () => {
  const f = await makeFixture({
    intercept: (args, state) => {
      if (args.method === 'eth_call') state.registryActive = false;
    },
  });
  try {
    err(await f.reader.read(), 'CONFLICT');
    err(f.reader.view(), 'UNAVAILABLE');
  } finally {
    f.reader.dispose();
  }

  // Registry deployment address mutated mid-flight
  const g = await makeFixture();
  const baseNet = g.raw.networks[0];
  const baseDep = baseNet.deployments[0];
  g.state.intercept = (args, state) => {
    if (args.method === 'eth_call') {
      state.registryOverride = {
        network: () => baseNet,
        deployment: () => ({ ...baseDep, address: `0x${'99'.repeat(20)}` }),
      };
    }
  };
  try {
    err(await g.reader.read(), 'CONFLICT');
    err(g.reader.view(), 'UNAVAILABLE');
  } finally {
    g.reader.dispose();
  }
});

test('0xef-prefixed (EIP-7702 / EIP-3541) escrow runtime code is refused even if keccak256 matches registry', async () => {
  const eip7702Code = `0xef0100${'11'.repeat(20)}`;
  const raw = structuredClone(template);
  const network = raw.networks[0];
  network.deployments[0].runtime.keccak256 = HEX(keccak256(Buffer.from(eip7702Code.slice(2), 'hex')));
  const registry = new RegistryService();
  const encoded = new TextEncoder().encode(JSON.stringify(raw));
  ok(await registry.load(encoded, HEX(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)))));
  const terms = { ...scenario.sets.native.terms, acceptBeforeSeconds: '2000', escrowExpirySeconds: '2401' };
  const domain = { chainId: network.chainIdentity, verifyingContract: network.deployments[0].address };
  const binding = { chain: 'evm', networkId: terms.networkId, deploymentId: terms.deploymentId, tradeId: evmTermsHash(domain, terms) };

  const reader = ok(createEvmPaymentPreflight({
    registry,
    binding,
    terms,
    monotonicNow: () => 50,
    request: async ({ method, params }) => {
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === '0x0') return { number: '0x0', hash: network.genesisHash, timestamp: '0x0' };
        return { number: '0x10', hash: ANCHOR, timestamp: uint(1500) };
      }
      if (method === 'eth_getCode') return eip7702Code;
      throw new Error(`Unexpected ${method}`);
    },
  }));
  try {
    err(await reader.read(), 'INTEGRITY_FAILURE');
  } finally {
    reader.dispose();
  }
});

test('classifyPaymentPreflightWindow distinguishes eligible, post-payment-deadline, escrow-expired, and blocked states with conservative device clock', async () => {
  const f = await makeFixture();
  try {
    // 1. Funded with 901s remaining -> payment-eligible
    const preflightOk = ok(await f.reader.read());
    const eligible = ok(classifyPaymentPreflightWindow(preflightOk));
    assert.equal(eligible.state, 'payment-eligible');
    assert.equal(eligible.buyerMayInitiatePayment, true);
    assert.equal(eligible.sellerMayReleaseBeforeExpiry, true);
    assert.equal(eligible.refundEligibleOnChain, false);
    assert.equal(eligible.establishesFiatReceipt, false);
    assert.equal(eligible.establishesIrreversibility, false);
    assert.equal(eligible.grantsArbitrationAuthority, false);
    assert.equal(eligible.economicPreparationAllowed, false);

    // Tightening with a faster device clock moves buyer into post-payment-deadline-before-escrow-expiry,
    // NEVER into escrow-expired-refund-eligible!
    const tightened = ok(classifyPaymentPreflightWindow(preflightOk, { deviceTimeSeconds: '2500' }));
    assert.equal(tightened.state, 'post-payment-deadline-before-escrow-expiry');
    assert.equal(tightened.buyerMayInitiatePayment, false);
    assert.equal(tightened.sellerMayReleaseBeforeExpiry, true);
    assert.equal(tightened.refundEligibleOnChain, false);

    // Stricter custom buffer (1800s) also tightens to post-payment-deadline-before-escrow-expiry
    const stricterBuffer = ok(classifyPaymentPreflightWindow(preflightOk, { paymentBufferSeconds: 1800 }));
    assert.equal(stricterBuffer.state, 'post-payment-deadline-before-escrow-expiry');
    assert.equal(stricterBuffer.buyerMayInitiatePayment, false);

    // 2. Chain time at near-expiry (1501 -> 900s left) -> post-payment-deadline-before-escrow-expiry
    f.state.latestTimestamp = 1501;
    const preflightNear = ok(await f.reader.read());
    assert.equal(preflightNear.reason, 'near-expiry');
    // Slower device clock (1000) CANNOT relax chain near-expiry!
    const postDeadline = ok(classifyPaymentPreflightWindow(preflightNear, { deviceTimeSeconds: '1000' }));
    assert.equal(postDeadline.state, 'post-payment-deadline-before-escrow-expiry');
    assert.equal(postDeadline.buyerMayInitiatePayment, false);
    assert.equal(postDeadline.sellerMayReleaseBeforeExpiry, true);
    assert.equal(postDeadline.refundEligibleOnChain, false);

    // 3. Chain time at exact escrow expiry (2401 -> 0s left) -> escrow-expired-refund-eligible
    f.state.latestTimestamp = 2401;
    const preflightExpired = ok(await f.reader.read());
    const expired = ok(classifyPaymentPreflightWindow(preflightExpired));
    assert.equal(expired.state, 'escrow-expired-refund-eligible');
    assert.equal(expired.buyerMayInitiatePayment, false);
    assert.equal(expired.sellerMayReleaseBeforeExpiry, false);
    assert.equal(expired.refundEligibleOnChain, true);

    // 4. Stale view -> blocked-stale
    f.state.clock += 30_000;
    const stalePreflight = ok(f.reader.view());
    assert.equal(ok(classifyPaymentPreflightWindow(stalePreflight)).state, 'blocked-stale');

    // 5. Unfunded and mismatch -> blocked-unfunded / blocked-mismatch
    f.state.latestTimestamp = 1500;
    f.state.phase = 'released';
    assert.equal(ok(classifyPaymentPreflightWindow(ok(await f.reader.read()))).state, 'blocked-unfunded');

    f.state.phase = 'funded';
    f.state.stored = { ...f.terms, amountBaseUnits: '1' };
    assert.equal(ok(classifyPaymentPreflightWindow(ok(await f.reader.read()))).state, 'blocked-mismatch');

    // 6. Contradictory remainingSeconds or malformed options rejected
    err(classifyPaymentPreflightWindow({ ...preflightOk, remainingSeconds: '9999' }), 'INTEGRITY_FAILURE');
    err(classifyPaymentPreflightWindow(preflightOk, { paymentBufferSeconds: 899 }), 'INVALID_INPUT');
    err(classifyPaymentPreflightWindow({ ...preflightOk, decision: 'allow-guidance', reason: 'stale' }), 'INVALID_INPUT');
  } finally {
    f.reader.dispose();
  }
});
