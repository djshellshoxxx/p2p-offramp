import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { RegistryService } from '../../domain/index.ts';
import { EvmWalletAdapter } from '../src/evm-adapter.ts';

const ADAPTER_URL = new URL('../src/evm-adapter.ts', import.meta.url).href;
const DOMAIN_URL = new URL('../../domain/index.ts', import.meta.url).href;
const REPO_ROOT = new URL('../../..', import.meta.url);

const sellerAccount = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const buyerAccount = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const seller = sellerAccount.address.toLowerCase();
const buyer = buyerAccount.address.toLowerCase();
const ESCROW = `0x${'22'.repeat(20)}`;
const ESCROW_UPG = `0x${'33'.repeat(20)}`;
const EVIL_TOKEN = `0x${'99'.repeat(20)}`;
const sellerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(1))).toString('hex');
const buyerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(2))).toString('hex');

const registryJson = {
  version: 1,
  releaseId: 'fixture-hardening-0001',
  networks: [{
    id: 'local-evm',
    chain: 'evm',
    chainIdentity: '31337',
    genesisHash: `0x${'ab'.repeat(32)}`,
    endpoints: [{ id: 'local', url: 'http://127.0.0.1:8545/' }],
    finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
    deployments: [{
      id: 'escrow-v1',
      address: ESCROW,
      protocolVersion: 1,
      artifactSha256: 'a'.repeat(64),
      runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
      supportedAssetIds: ['native'],
    }],
    environment: 'local',
  }],
};

async function makeRegistry() {
  const bytes = new TextEncoder().encode(JSON.stringify(registryJson));
  const service = new RegistryService();
  const loaded = await service.load(bytes, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(loaded.ok, true);
  return service;
}

const domain = Object.freeze({ chainId: '31337', verifyingContract: ESCROW });
const terms = Object.freeze({
  orderId: 'a'.repeat(64),
  revision: '1',
  networkId: 'local-evm',
  deploymentId: 'escrow-v1',
  seller,
  buyer,
  assetKind: 'native',
  asset: `0x${'0'.repeat(40)}`,
  amountBaseUnits: '1000000000000000000',
  privateAgreementHash: 'b'.repeat(64),
  capabilitiesHash: 'c'.repeat(64),
  sellerNonce: 'd'.repeat(64),
  acceptBeforeSeconds: '1700000000',
  escrowExpirySeconds: '1700086400',
});
const peerReq = Object.freeze({
  role: 'seller',
  ownMessagingKey: sellerKey,
  counterpartyMessagingKey: buyerKey,
  notAfterSeconds: '1699995000',
  nowSeconds: '1699990000',
});

function forViem(data) {
  const fields = data.types[data.primaryType];
  const message = { ...data.message };
  for (const { name, type } of fields) {
    if (type.startsWith('uint')) message[name] = BigInt(message[name]);
  }
  return { ...data, domain: { ...data.domain, chainId: BigInt(data.domain.chainId) }, message };
}

class FakeWallet {
  calls = [];
  listeners = new Map();
  chainId = '0x7a69';
  accounts = [sellerAccount.address];
  beforeRequest = new Map();
  rawTypedData = [];
  on(event, fn) { this.listeners.set(event, fn); }
  removeListener(event, fn) { if (this.listeners.get(event) === fn) this.listeners.delete(event); }
  emit(event, value) { this.listeners.get(event)?.(value); }
  async request({ method, params }) {
    this.calls.push(method);
    await this.beforeRequest.get(method)?.();
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [...this.accounts];
    if (method === 'eth_chainId') return this.chainId;
    if (method === 'eth_signTypedData_v4') {
      this.rawTypedData.push(params[1]);
      return sellerAccount.signTypedData(forViem(JSON.parse(params[1])));
    }
    throw Object.assign(new Error('SECRET'), { code: 4200 });
  }
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('H-1: EvmWalletAdapter isolates AbortSignal via AbortSignal.any, rejects Proxy signals & kAborted leaks, and supports shadowed native AbortSignals', async () => {
  const wallet = new FakeWallet();
  const adapter = new EvmWalletAdapter(wallet, 'fake', await makeRegistry());

  const abortedAc = new AbortController();
  abortedAc.abort();
  const liveAc = new AbortController();
  let proxyTrapsHit = 0;

  const badSignals = [
    null,
    { aborted: false },
    { get aborted() { throw new Error('SECRET_SIGNAL'); } },
    'aborted',
    // H-1: Proxy wrapping an aborted signal, a live signal, or a plain {} must all be rejected without leaking internal symbols
    new Proxy(abortedAc.signal, { get() { proxyTrapsHit++; return false; } }),
    new Proxy(liveAc.signal, {}),
    new Proxy({}, { get() { proxyTrapsHit++; return false; } }),
    new Proxy({}, { getPrototypeOf() { return AbortSignal.prototype; }, get() { proxyTrapsHit++; return false; } }),
  ];

  for (const badSignal of badSignals) {
    const r = await adapter.connect('local-evm', badSignal);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'INVALID_INPUT');
  }
  assert.deepEqual(wallet.calls, []);
  assert.equal(proxyTrapsHit, 0, 'Proxy get trap must not be invoked to capture internal AbortSignal symbols');

  // Shadowed native AbortSignal works cleanly when live and cancels cleanly when aborted
  const ac = new AbortController();
  Object.defineProperty(ac.signal, 'aborted', { get() { throw new Error('SECRET_SHADOWED'); }, configurable: true });
  const connected = await adapter.connect('local-evm', ac.signal);
  assert.equal(connected.ok, true);
  const session = connected.value;
  wallet.calls = [];

  for (const badSignal of badSignals) {
    const rt = await adapter.signTerms(session, domain, terms, 'seller', badSignal);
    assert.equal(rt.ok, false);
    assert.equal(rt.error.code, 'INVALID_INPUT');
    const rp = await adapter.signPeerAcceptance(session, terms, peerReq, badSignal);
    assert.equal(rp.ok, false);
    assert.equal(rp.error.code, 'INVALID_INPUT');
  }
  assert.deepEqual(wallet.calls, []);
  assert.equal(proxyTrapsHit, 0);

  const signedT = await adapter.signTerms(session, domain, terms, 'seller', ac.signal);
  assert.equal(signedT.ok, true);
  const signedP = await adapter.signPeerAcceptance(session, terms, peerReq, ac.signal);
  assert.equal(signedP.ok, true);

  ac.abort();
  wallet.calls = [];
  assert.equal((await adapter.signTerms(session, domain, terms, 'seller', ac.signal)).error.code, 'CANCELLED');
  assert.equal((await adapter.signPeerAcceptance(session, terms, peerReq, ac.signal)).error.code, 'CANCELLED');
  assert.equal((await adapter.connect('local-evm', ac.signal)).error.code, 'CANCELLED');
  assert.deepEqual(wallet.calls, []);
  adapter.dispose();
});

test('H-2, M-1, M-2: EvmWalletAdapter resists sparse asset arrays, missing asset ids, throwing/stateful registry getters, and post-await chainIdentity TOCTOU', async () => {
  const reg = await makeRegistry();
  const erc20Terms = { ...terms, assetKind: 'erc20', asset: EVIL_TOKEN };

  // 1. H-2 (no-pollution): sparse supportedAssetIds + asset entry omitting `id` must NOT match undefined === undefined
  {
    const sparseIds = new Array(1);
    const mockReg = {
      network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: '31337', assets: [{ kind: 'erc20', address: EVIL_TOKEN }] }),
      deployment: () => ({ id: 'escrow-v1', address: ESCROW, protocolVersion: 1, runtime: { kind: 'evm-code', upgradeable: false }, supportedAssetIds: sparseIds }),
    };
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', mockReg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    assert.equal((await adapter.signTerms(session, domain, erc20Terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await adapter.signPeerAcceptance(session, erc20Terms, peerReq)).error.code, 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(wallet.calls, []);
    adapter.dispose();
  }

  // 2. M-1: stateful 4-read deployment.runtime getter must be refused (own data descriptor required, never invoked)
  {
    let runtimeGets = 0;
    const mockReg = {
      network: id => reg.network(id),
      deployment: () => ({
        id: 'escrow-v1',
        address: ESCROW,
        protocolVersion: 1,
        get runtime() {
          runtimeGets++;
          if (runtimeGets <= 2) return {};
          if (runtimeGets === 3) return { kind: 'evm-code', upgradeable: true };
          return { kind: 'other', upgradeable: false };
        },
        supportedAssetIds: ['native'],
      }),
    };
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', mockReg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    assert.equal((await adapter.signTerms(session, domain, terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await adapter.signPeerAcceptance(session, terms, peerReq)).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal(runtimeGets, 0, 'deployment.runtime getter must never be invoked');
    assert.deepEqual(wallet.calls, []);
    adapter.dispose();
  }

  // 3. M-2: throwing registry getters (including { code: 4001 }), missing chainIdentity, and disposing chainIdentity getter never throw unhandled or prompt wallet
  {
    const wallet = new FakeWallet();
    const throwChainReg = { network: () => ({ get chain() { throw new Error('LEAKED_CONNECT_SECRET'); } }) };
    const r1 = await new EvmWalletAdapter(wallet, 'fake', throwChainReg).connect('local-evm');
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'UNSUPPORTED_PROVIDER');
    assert.doesNotMatch(JSON.stringify(r1), /LEAKED_CONNECT_SECRET/);

    const throw4001Reg = {
      network: () => ({
        id: 'local-evm',
        chain: 'evm',
        get chainIdentity() { throw Object.assign(new Error('LEAKED_4001'), { code: 4001 }); },
      }),
    };
    const r2 = await new EvmWalletAdapter(wallet, 'fake', throw4001Reg).connect('local-evm');
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, 'UNSUPPORTED_PROVIDER', 'registry getter throwing code 4001 must not be misclassified as USER_REJECTED');

    const missingChainIdReg = { network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: undefined }) };
    const r3 = await new EvmWalletAdapter(wallet, 'fake', missingChainIdReg).connect('local-evm');
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(wallet.calls, [], 'missing network.chainIdentity must fail before prompting eth_requestAccounts');

    let adapterDisposeRef;
    const disposeGetterReg = {
      network: () => ({
        id: 'local-evm',
        chain: 'evm',
        get chainIdentity() { adapterDisposeRef.dispose(); return '31337'; },
      }),
    };
    adapterDisposeRef = new EvmWalletAdapter(wallet, 'fake', disposeGetterReg);
    const r4 = await adapterDisposeRef.connect('local-evm');
    assert.equal(r4.ok, false);
    assert.equal(r4.error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal(adapterDisposeRef.inspect(), null);

    // Throwing deployment.protocolVersion getter during signTerms / signPeerAcceptance returns UNSUPPORTED_PROVIDER (never unhandled)
    const throwDepReg = {
      network: id => reg.network(id),
      deployment: () => ({ get protocolVersion() { throw new Error('LEAKED_SIGN_SECRET'); } }),
    };
    const a5 = new EvmWalletAdapter(wallet, 'fake', throwDepReg);
    const s5 = (await a5.connect('local-evm')).value;
    wallet.calls = [];
    const r5t = await a5.signTerms(s5, domain, terms, 'seller');
    assert.equal(r5t.ok, false);
    assert.equal(r5t.error.code, 'UNSUPPORTED_PROVIDER');
    const r5p = await a5.signPeerAcceptance(s5, terms, peerReq);
    assert.equal(r5p.ok, false);
    assert.equal(r5p.error.code, 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(wallet.calls, []);
    a5.dispose();

    // Mutating network.chainIdentity after preflight (during eth_accounts await) must NOT bypass WRONG_CHAIN check
    const mutableNet = {
      id: 'local-evm',
      chain: 'evm',
      chainIdentity: '31337',
      assets: [{ id: 'native', kind: 'native', address: null }],
    };
    const mutableReg = {
      network: () => mutableNet,
      deployment: (nid, did) => reg.deployment(nid, did),
    };
    const w6 = new FakeWallet();
    const a6 = new EvmWalletAdapter(w6, 'fake', mutableReg);
    const s6 = (await a6.connect('local-evm')).value;
    w6.beforeRequest.set('eth_accounts', () => {
      mutableNet.chainIdentity = '1';
      w6.chainId = '0x1';
    });
    const r6 = await a6.signTerms(s6, domain, terms, 'seller');
    assert.equal(r6.ok, false);
    assert.equal(r6.error.code, 'WRONG_CHAIN', 'post-await mutation of network.chainIdentity must not match switched wallet chain 0x1');
    a6.dispose();

    // R2 L-1: connect() must refuse when registry.network(networkId) returns an entry whose id !== networkId
    const mismatchIdReg = { network: () => ({ id: 'other-evm', chain: 'evm', chainIdentity: '31337', assets: [] }) };
    const w7 = new FakeWallet();
    const r7 = await new EvmWalletAdapter(w7, 'fake', mismatchIdReg).connect('local-evm');
    assert.equal(r7.ok, false);
    assert.equal(r7.error.code, 'UNSUPPORTED_PROVIDER', 'R2 L-1: connect() must reject mismatched network.id');
    assert.deepEqual(w7.calls, []);
  }

  // R2 H-1: %ArrayIteratorPrototype%.next + Object.prototype.{done,value} poisoning must NOT bypass pre-abort, mid-flight cancel, or Object.create(AbortSignal.prototype)
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { EvmWalletAdapter } from ${JSON.stringify(ADAPTER_URL)};

    const seller = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
    const reg = { network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: '31337', assets: [] }) };
    const arrIterProto = Object.getPrototypeOf([][Symbol.iterator]());
    const origNext = arrIterProto.next;
    const origArrIter = Array.prototype[Symbol.iterator];

    arrIterProto.next = () => ({ value: undefined, done: true });
    Array.prototype[Symbol.iterator] = () => { throw new Error('POISON Array.iter'); };
    Object.defineProperty(Object.prototype, 'done', { value: true, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'value', { value: undefined, configurable: true, writable: true });
    try {
      const wallet = {
        on() {}, removeListener() {},
        async request({ method }) { return method === 'eth_chainId' ? '0x7a69' : [seller]; },
      };
      const a = new EvmWalletAdapter(wallet, 'fake', reg);

      // 1. Pre-aborted signal MUST fail with CANCELLED
      const ab = new AbortController();
      ab.abort();
      const rAb = await a.connect('local-evm', ab.signal);
      assert.equal(rAb.ok, false);
      assert.equal(rAb.error.code, 'CANCELLED', 'R2 H-1: pre-aborted signal must not be bypassed');

      // 2. Object.create(AbortSignal.prototype) spoof MUST fail with INVALID_INPUT
      const rSpoof = await a.connect('local-evm', Object.create(AbortSignal.prototype));
      assert.equal(rSpoof.ok, false);
      assert.equal(rSpoof.error.code, 'INVALID_INPUT', 'R2 H-1: Object.create(AbortSignal.prototype) must be rejected');

      // 3. Mid-flight abort MUST fail with CANCELLED
      const live = new AbortController();
      const w2 = {
        on() {}, removeListener() {},
        async request({ method }) {
          if (method === 'eth_requestAccounts') live.abort();
          return method === 'eth_chainId' ? '0x7a69' : [seller];
        },
      };
      const rMid = await new EvmWalletAdapter(w2, 'fake', reg).connect('local-evm', live.signal);
      assert.equal(rMid.ok, false);
      assert.equal(rMid.error.code, 'CANCELLED', 'R2 H-1: mid-flight abort must not be bypassed');

      // 4. Live valid signal MUST still connect cleanly
      const liveOk = new AbortController();
      const rOk = await a.connect('local-evm', liveOk.signal);
      assert.equal(rOk.ok, true);
      a.dispose();
    } finally {
      arrIterProto.next = origNext;
      Array.prototype[Symbol.iterator] = origArrIter;
      delete Object.prototype.done;
      delete Object.prototype.value;
    }
  `);
});

test('EvmWalletAdapter resists Object.prototype pollution (value, toJSON, params, chain, protocolVersion, upgradeable, address) & Array.prototype[0] sparse asset injection', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { privateKeyToAccount } from 'viem/accounts';
    import { schnorr } from '@noble/curves/secp256k1.js';
    import { RegistryService } from ${JSON.stringify(DOMAIN_URL)};
    import { EvmWalletAdapter } from ${JSON.stringify(ADAPTER_URL)};

    const sellerAccount = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    const buyerAccount = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    const seller = sellerAccount.address.toLowerCase();
    const buyer = buyerAccount.address.toLowerCase();
    const ESCROW = '0x' + '22'.repeat(20);
    const EVIL_TOKEN = '0x' + '99'.repeat(20);
    const sellerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(1))).toString('hex');
    const buyerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(2))).toString('hex');

    const regJson = {
      version: 1, releaseId: 'fixture-0001',
      networks: [{
        id: 'local-evm', chain: 'evm', chainIdentity: '31337', genesisHash: '0x' + 'ab'.repeat(32),
        endpoints: [{ id: 'local', url: 'http://127.0.0.1:8545/' }], finality: { kind: 'evm-finalized-tag' },
        assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
        deployments: [{ id: 'escrow-v1', address: ESCROW, protocolVersion: 1, artifactSha256: 'a'.repeat(64),
          runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false }, supportedAssetIds: ['native'] }],
        environment: 'local',
      }],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(regJson));
    const reg = new RegistryService();
    assert.equal((await reg.load(bytes, createHash('sha256').update(bytes).digest('hex'))).ok, true);

    const domain = { chainId: '31337', verifyingContract: ESCROW };
    const terms = {
      orderId: 'a'.repeat(64), revision: '1', networkId: 'local-evm', deploymentId: 'escrow-v1',
      seller, buyer, assetKind: 'native', asset: '0x' + '0'.repeat(40), amountBaseUnits: '1000000000000000000',
      privateAgreementHash: 'b'.repeat(64), capabilitiesHash: 'c'.repeat(64), sellerNonce: 'd'.repeat(64),
      acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400',
    };
    const erc20Terms = { ...terms, assetKind: 'erc20', asset: EVIL_TOKEN };
    const peerReq = { role: 'seller', ownMessagingKey: sellerKey, counterpartyMessagingKey: buyerKey, notAfterSeconds: '1699995000', nowSeconds: '1699990000' };

    const forViem = data => {
      const fields = data.types[data.primaryType];
      const message = { ...data.message };
      for (const { name, type } of fields) if (type.startsWith('uint')) message[name] = BigInt(message[name]);
      return { ...data, domain: { ...data.domain, chainId: BigInt(data.domain.chainId) }, message };
    };

    // Baseline clean typed-data JSON before polluting toJSON
    const rawSigned = [];
    const baseWallet = {
      on() {}, removeListener() {},
      async request({ method, params }) {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [seller];
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_signTypedData_v4') {
          rawSigned.push(params[1]);
          return sellerAccount.signTypedData(forViem(JSON.parse(params[1])));
        }
        throw new Error('unexpected');
      },
    };
    const baseAdapter = new EvmWalletAdapter(baseWallet, 'fake', reg);
    const baseSess = (await baseAdapter.connect('local-evm')).value;
    assert.equal((await baseAdapter.signTerms(baseSess, domain, terms, 'seller')).ok, true);
    assert.equal((await baseAdapter.signPeerAcceptance(baseSess, terms, peerReq)).ok, true);
    const expectedTermsJson = rawSigned[0];
    const expectedPeerJson = rawSigned[1];
    baseAdapter.dispose();

    // 1. Object.prototype.value pollution must NOT bypass accessor rejection in selectedAccount or forge providerCode
    Object.defineProperty(Object.prototype, 'value', { value: seller, configurable: true, writable: true });
    try {
      const accessorWallet = {
        on() {}, removeListener() {},
        async request({ method }) {
          if (method === 'eth_requestAccounts') {
            const arr = [];
            const d = Object.create(null);
            d.enumerable = true;
            d.get = () => buyer;
            Object.defineProperty(arr, '0', d);
            return arr;
          }
          return '0x7a69';
        },
      };
      const a1 = new EvmWalletAdapter(accessorWallet, 'fake', reg);
      const r1 = await a1.connect('local-evm');
      assert.equal(r1.ok, false);
      assert.equal(r1.error.code, 'UNAUTHORIZED', 'Object.prototype.value must not forge selectedAccount on accessor array');

      Object.defineProperty(Object.prototype, 'value', { value: 4001, configurable: true, writable: true });
      const errWallet = {
        on() {}, removeListener() {},
        async request() {
          const e = new Error('boom');
          const d = Object.create(null);
          d.configurable = true;
          d.get = () => 5000;
          Object.defineProperty(e, 'code', d);
          throw e;
        },
      };
      const a2 = new EvmWalletAdapter(errWallet, 'fake', reg);
      const r2 = await a2.connect('local-evm');
      assert.equal(r2.ok, false);
      assert.equal(r2.error.code, 'UNAVAILABLE', 'Object.prototype.value must not forge providerCode on accessor error');
    } finally {
      delete Object.prototype.value;
    }

    // 2. H-2 + M-1 + M-3: Object.prototype.{params,chain,protocolVersion,upgradeable,address} & Array.prototype[0] sparse asset injection
    Object.defineProperty(Object.prototype, 'params', { value: ['INJECTED_PARAM'], configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'chain', { value: 'evm', configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'protocolVersion', { value: 1, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'upgradeable', { value: false, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'address', { value: EVIL_TOKEN, configurable: true, writable: true });
    try {
      // M-3: no-param RPC args must have params === undefined despite Object.prototype.params
      const seenParams = [];
      const inspectWallet = {
        on() {}, removeListener() {},
        async request(args) {
          if (args.method !== 'eth_signTypedData_v4') seenParams.push([args.method, args.params]);
          if (args.method === 'eth_requestAccounts' || args.method === 'eth_accounts') return [seller];
          if (args.method === 'eth_chainId') return '0x7a69';
          throw new Error('unexpected');
        },
      };
      const aParams = new EvmWalletAdapter(inspectWallet, 'fake', reg);
      assert.equal((await aParams.connect('local-evm')).ok, true);
      for (const [m, p] of seenParams) {
        assert.equal(p, undefined, 'M-3: ' + m + ' args.params must not inherit Object.prototype.params');
      }
      aParams.dispose();

      // M-1: network missing own chain must fail despite Object.prototype.chain='evm'
      const incNetReg = { network: () => ({ id: 'local-evm', chainIdentity: '31337' }) };
      assert.equal((await new EvmWalletAdapter(inspectWallet, 'fake', incNetReg).connect('local-evm')).error.code, 'UNSUPPORTED_PROVIDER');

      // M-1: deployment missing own protocolVersion/upgradeable must fail despite Object.prototype pollution
      const incDepReg = {
        network: id => reg.network(id),
        deployment: () => ({ id: 'escrow-v1', address: ESCROW, runtime: { kind: 'evm-code' }, supportedAssetIds: ['native'] }),
      };
      const aIncDep = new EvmWalletAdapter(inspectWallet, 'fake', incDepReg);
      const sIncDep = (await aIncDep.connect('local-evm')).value;
      assert.equal((await aIncDep.signTerms(sIncDep, domain, terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
      aIncDep.dispose();

      // H-2: asset missing own address must fail despite Object.prototype.address=EVIL_TOKEN
      const incAssetReg = {
        network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: '31337', assets: [{ id: 'native', kind: 'erc20' }] }),
        deployment: (nid, did) => reg.deployment(nid, did),
      };
      const aIncAsset = new EvmWalletAdapter(inspectWallet, 'fake', incAssetReg);
      const sIncAsset = (await aIncAsset.connect('local-evm')).value;
      assert.equal((await aIncAsset.signTerms(sIncAsset, domain, erc20Terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
      aIncAsset.dispose();

      // H-2: sparse assets & sparse supportedAssetIds must resist Array.prototype[0] injection
      Object.defineProperty(Array.prototype, '0', { value: { id: 'native', kind: 'erc20', address: EVIL_TOKEN }, configurable: true, writable: true });
      const sparseAssetsReg = {
        network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: '31337', assets: new Array(1) }),
        deployment: (nid, did) => reg.deployment(nid, did),
      };
      const aSparseA = new EvmWalletAdapter(inspectWallet, 'fake', sparseAssetsReg);
      const sSparseA = (await aSparseA.connect('local-evm')).value;
      assert.equal((await aSparseA.signTerms(sSparseA, domain, erc20Terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
      aSparseA.dispose();

      Object.defineProperty(Array.prototype, '0', { value: 'evil-tok', configurable: true, writable: true });
      const sparseIdsReg = {
        network: () => ({ id: 'local-evm', chain: 'evm', chainIdentity: '31337', assets: [{ id: 'evil-tok', kind: 'erc20', address: EVIL_TOKEN }] }),
        deployment: () => ({ id: 'escrow-v1', address: ESCROW, protocolVersion: 1, runtime: { kind: 'evm-code', upgradeable: false }, supportedAssetIds: new Array(1) }),
      };
      const aSparseIds = new EvmWalletAdapter(inspectWallet, 'fake', sparseIdsReg);
      const sSparseIds = (await aSparseIds.connect('local-evm')).value;
      assert.equal((await aSparseIds.signTerms(sSparseIds, domain, erc20Terms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
      aSparseIds.dispose();
    } finally {
      delete Array.prototype['0'];
      delete Object.prototype.params;
      delete Object.prototype.chain;
      delete Object.prototype.protocolVersion;
      delete Object.prototype.upgradeable;
      delete Object.prototype.address;
    }

    // 3. Object.prototype.toJSON & String.prototype.toJSON must NOT forge EIP-712 typed-data JSON for signTerms or signPeerAcceptance
    const pollutedSigned = [];
    const pollWallet = {
      on() {}, removeListener() {},
      async request({ method, params }) {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [seller];
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_signTypedData_v4') {
          pollutedSigned.push(params[1]);
          delete Object.prototype.toJSON;
          delete String.prototype.toJSON;
          const sig = await sellerAccount.signTypedData(forViem(JSON.parse(params[1])));
          Object.defineProperty(Object.prototype, 'toJSON', { value() { return 'FORGED_OBJ'; }, configurable: true, writable: true });
          Object.defineProperty(String.prototype, 'toJSON', { value() { return 'FORGED_STR'; }, configurable: true, writable: true });
          return sig;
        }
        throw new Error('unexpected');
      },
    };
    Object.defineProperty(Object.prototype, 'toJSON', { value() { return 'FORGED_OBJ'; }, configurable: true, writable: true });
    Object.defineProperty(String.prototype, 'toJSON', { value() { return 'FORGED_STR'; }, configurable: true, writable: true });
    try {
      const a3 = new EvmWalletAdapter(pollWallet, 'fake', reg);
      const s3 = (await a3.connect('local-evm')).value;
      const rt = await a3.signTerms(s3, domain, terms, 'seller');
      assert.equal(rt.ok, true);
      const rp = await a3.signPeerAcceptance(s3, terms, peerReq);
      assert.equal(rp.ok, true);
      assert.equal(pollutedSigned[0], expectedTermsJson, 'signTerms typed-data JSON must be byte-identical under toJSON pollution');
      assert.equal(pollutedSigned[1], expectedPeerJson, 'signPeerAcceptance typed-data JSON must be byte-identical under toJSON pollution');
      a3.dispose();
    } finally {
      delete Object.prototype.toJSON;
      delete String.prototype.toJSON;
    }
  `);
});

test('L-1, L-2, L-3 & RPC guards: on/removeListener getter TOCTOU, reconnect detach, exact partial rollback, post-providerCode guard, pre-prompt chainId abort, and upgradeable refusal', async () => {
  const reg = await makeRegistry();

  // 1. Pre-prompt eth_chainId abort when chainId simultaneously changes must return CANCELLED (not WRONG_CHAIN) and preserve session
  for (const method of ['terms', 'peer']) {
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    const ac = new AbortController();
    let begin, release;
    const waiting = new Promise(r => { begin = r; });
    const gate = new Promise(r => { release = r; });
    wallet.beforeRequest.set('eth_chainId', async () => { begin(); await gate; });
    const pending = method === 'terms'
      ? adapter.signTerms(session, domain, terms, 'seller', ac.signal)
      : adapter.signPeerAcceptance(session, terms, peerReq, ac.signal);
    await waiting;
    ac.abort();
    wallet.chainId = '0x1';
    release();
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'CANCELLED', `${method}: abort during pre-prompt eth_chainId must return CANCELLED, not WRONG_CHAIN`);
    assert.equal(adapter.inspect(), session, `${method}: cancelled pre-prompt chainId must not invalidate session`);
    adapter.dispose();
  }

  // 2. Pre-prompt RPC throw after abort/dispose must return CANCELLED/LOCKED (not UNAVAILABLE)
  for (const mode of ['abort', 'dispose']) {
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const session = (await adapter.connect('local-evm')).value;
    const ac = new AbortController();
    wallet.beforeRequest.set('eth_accounts', async () => {
      if (mode === 'abort') ac.abort();
      else adapter.dispose();
      throw new Error('SECRET rpc failure');
    });
    const res = await adapter.signTerms(session, domain, terms, 'seller', ac.signal);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, mode === 'abort' ? 'CANCELLED' : 'LOCKED');
    adapter.dispose();
  }

  // 3. Hostile `get request()` getter disposing adapter right before eth_chainId in connect() or eth_accounts in signTerms() blocks the RPC
  {
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const rawRequest = wallet.request.bind(wallet);
    let requestGets = 0;
    Object.defineProperty(wallet, 'request', {
      get() {
        requestGets++;
        if (requestGets === 2) adapter.dispose();
        return rawRequest;
      },
      configurable: true,
    });
    const r = await adapter.connect('local-evm');
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'CONFLICT');
    assert.deepEqual(wallet.calls, ['eth_requestAccounts'], 'eth_chainId must not be invoked after request getter disposed adapter');
  }
  {
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    const rawRequest = wallet.request.bind(wallet);
    Object.defineProperty(wallet, 'request', {
      get() {
        adapter.dispose();
        return rawRequest;
      },
      configurable: true,
    });
    const r = await adapter.signTerms(session, domain, terms, 'seller');
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'LOCKED');
    assert.deepEqual(wallet.calls, [], 'eth_accounts must not be invoked after request getter disposed adapter');
  }

  // 4. L-1: `get on()` disposing adapter prevents `get removeListener()` access; reconnect with missing `on` detaches all 3 prior listeners
  {
    let removeGetCalled = false;
    let adapterRef;
    const provider = {
      get on() { adapterRef.dispose(); return () => {}; },
      get removeListener() { removeGetCalled = true; return () => {}; },
      request: async () => [seller],
    };
    adapterRef = new EvmWalletAdapter(provider, 'fake', reg);
    const r = await adapterRef.connect('local-evm');
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'CONFLICT');
    assert.equal(removeGetCalled, false, 'L-1: removeListener getter must not execute after on getter disposed adapter');

    const w2 = new FakeWallet();
    const a2 = new EvmWalletAdapter(w2, 'fake', reg);
    assert.equal((await a2.connect('local-evm')).ok, true);
    assert.equal(w2.listeners.size, 3);
    w2.on = undefined;
    const r2 = await a2.connect('local-evm');
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal(w2.listeners.size, 0, 'L-1: reconnect failure due to missing on must detach prior listeners');
    a2.dispose();
  }

  // 5. L-2: throwing on('accountsChanged') detaches ONLY 'accountsChanged', never unattempted 'chainChanged'/'disconnect'
  {
    const onCalls = [];
    const removeCalls = [];
    const provider = {
      on(ev) {
        onCalls.push(ev);
        throw new Error('fail on first event');
      },
      removeListener(ev) { removeCalls.push(ev); },
      request: async () => [seller],
    };
    const r = await new EvmWalletAdapter(provider, 'fake', reg).connect('local-evm');
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'UNAVAILABLE');
    assert.deepEqual(onCalls, ['accountsChanged']);
    assert.deepEqual(removeCalls, ['accountsChanged'], 'L-2: rollback must not call removeListener for unattempted events');
  }

  // 6. L-3: Proxy error whose getOwnPropertyDescriptor('code') aborts signal returns CANCELLED (not USER_REJECTED), and providerCode reads code once
  {
    let codeChecks = 0;
    const ac = new AbortController();
    const errProxy = new Proxy({ code: 4001 }, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'code') {
          codeChecks++;
          ac.abort();
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const wallet = new FakeWallet();
    wallet.beforeRequest.set('eth_requestAccounts', () => { throw errProxy; });
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const r = await adapter.connect('local-evm', ac.signal);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'CANCELLED', 'L-3: abort triggered during error code inspection must win over USER_REJECTED');
    assert.equal(codeChecks, 1, 'providerCode must inspect error.code descriptor at most once');
  }

  // 7. Upgradeable deployment refused before prompting; null provider / non-string networkId fail closed; disconnect after dispose makes 0 detach calls
  {
    const mockUpgReg = {
      network: id => reg.network(id),
      deployment: (nid, did) => did === 'escrow-upg'
        ? { id: 'escrow-upg', address: ESCROW_UPG, protocolVersion: 1, artifactSha256: 'c'.repeat(64), runtime: { kind: 'evm-code', keccak256: 'd'.repeat(64), upgradeable: true }, supportedAssetIds: ['native'] }
        : reg.deployment(nid, did),
    };
    let removeCount = 0;
    const wallet = new FakeWallet();
    const origRemove = wallet.removeListener.bind(wallet);
    wallet.removeListener = (ev, fn) => { removeCount++; origRemove(ev, fn); };
    const adapter = new EvmWalletAdapter(wallet, 'fake', mockUpgReg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    const upgDomain = { chainId: '31337', verifyingContract: ESCROW_UPG };
    const upgTerms = { ...terms, deploymentId: 'escrow-upg' };
    assert.equal((await adapter.signTerms(session, upgDomain, upgTerms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await adapter.signPeerAcceptance(session, upgTerms, peerReq)).error.code, 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(wallet.calls, []);

    adapter.dispose();
    assert.equal(removeCount, 3);
    await adapter.disconnect();
    assert.equal(removeCount, 3, 'disconnect after dispose must be a terminal no-op');
    assert.equal((await new EvmWalletAdapter(null, 'fake', reg).connect('local-evm')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await new EvmWalletAdapter(wallet, 'fake', reg).connect(123)).error.code, 'UNSUPPORTED_PROVIDER');
  }
});

test('EvmWalletAdapter resists prototype tampering across RegExp, String, Uint8Array.from, parseInt (including decodeHexSignature65 — M-4), Array, Set, Function.prototype.call, AbortSignal, and Array.prototype[0]', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { privateKeyToAccount } from 'viem/accounts';
    import { schnorr } from '@noble/curves/secp256k1.js';
    import { RegistryService } from ${JSON.stringify(DOMAIN_URL)};
    import { EvmWalletAdapter } from ${JSON.stringify(ADAPTER_URL)};

    const sellerAccount = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    const buyerAccount = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
    const seller = sellerAccount.address.toLowerCase();
    const buyer = buyerAccount.address.toLowerCase();
    const ESCROW = '0x' + '22'.repeat(20);
    const sellerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(1))).toString('hex');
    const buyerKey = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(2))).toString('hex');

    const regJson = {
      version: 1, releaseId: 'fixture-0001',
      networks: [{
        id: 'local-evm', chain: 'evm', chainIdentity: '31337', genesisHash: '0x' + 'ab'.repeat(32),
        endpoints: [{ id: 'local', url: 'http://127.0.0.1:8545/' }], finality: { kind: 'evm-finalized-tag' },
        assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
        deployments: [{ id: 'escrow-v1', address: ESCROW, protocolVersion: 1, artifactSha256: 'a'.repeat(64),
          runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false }, supportedAssetIds: ['native'] }],
        environment: 'local',
      }],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(regJson));
    const reg = new RegistryService();
    assert.equal((await reg.load(bytes, createHash('sha256').update(bytes).digest('hex'))).ok, true);

    const domain = { chainId: '31337', verifyingContract: ESCROW };
    const terms = {
      orderId: 'a'.repeat(64), revision: '1', networkId: 'local-evm', deploymentId: 'escrow-v1',
      seller, buyer, assetKind: 'native', asset: '0x' + '0'.repeat(40), amountBaseUnits: '1000000000000000000',
      privateAgreementHash: 'b'.repeat(64), capabilitiesHash: 'c'.repeat(64), sellerNonce: 'd'.repeat(64),
      acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400',
    };
    const peerReq = { role: 'seller', ownMessagingKey: sellerKey, counterpartyMessagingKey: buyerKey, notAfterSeconds: '1699995000', nowSeconds: '1699990000' };

    const preSigs = [];
    const forViem = data => {
      const fields = data.types[data.primaryType];
      const message = { ...data.message };
      for (const { name, type } of fields) if (type.startsWith('uint')) message[name] = BigInt(message[name]);
      return { ...data, domain: { ...data.domain, chainId: BigInt(data.domain.chainId) }, message };
    };
    {
      const preWallet = {
        on() {}, removeListener() {},
        async request({ method, params }) {
          if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [seller];
          if (method === 'eth_chainId') return '0x7a69';
          if (method === 'eth_signTypedData_v4') {
            const sig = await sellerAccount.signTypedData(forViem(JSON.parse(params[1])));
            preSigs.push(sig);
            return sig;
          }
          throw new Error('unexpected');
        },
      };
      const pa = new EvmWalletAdapter(preWallet, 'fake', reg);
      const ps = (await pa.connect('local-evm')).value;
      assert.equal((await pa.signTerms(ps, domain, terms, 'seller')).ok, true);
      assert.equal((await pa.signPeerAcceptance(ps, terms, peerReq)).ok, true);
      pa.dispose();
    }

    const cachedNet = reg.network('local-evm');
    const cachedDep = reg.deployment('local-evm', 'escrow-v1');
    const isolatedReg = {
      network(id) { return id === 'local-evm' ? cachedNet : null; },
      deployment(nid, did) { return nid === 'local-evm' && did === 'escrow-v1' ? cachedDep : null; },
    };

    const origFind = Array.prototype.find;
    const origIncludes = Array.prototype.includes;
    const origMap = Array.prototype.map;
    const origPush = Array.prototype.push;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSetAdd = Set.prototype.add;
    const origSetDel = Set.prototype.delete;
    const origSetClear = Set.prototype.clear;
    const origSetIter = Set.prototype[Symbol.iterator];
    const origFnCall = Function.prototype.call;
    const origStrMatch = String.prototype.match;
    const origStrSlice = String.prototype.slice;
    const origStrToLower = String.prototype.toLowerCase;
    const origRegExpTest = RegExp.prototype.test;
    const origU8From = Uint8Array.from;
    const origParseInt = globalThis.parseInt;
    const origAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');

    let arrSetterHits = 0;
    const poisonNobleArray = () => {
      Object.defineProperty(Array.prototype, '0', { set() { arrSetterHits++; }, get() { return undefined; }, configurable: true });
      Array.prototype.map = () => { throw new Error('POISON Array.map'); };
      Array.prototype.push = () => { throw new Error('POISON Array.push'); };
    };
    const restoreNobleArray = () => {
      Array.prototype.map = origMap;
      Array.prototype.push = origPush;
      delete Array.prototype['0'];
    };

    const listeners = Object.create(null);
    let sigIdx = 0;
    const capturedTypedData = [];
    const wallet = {
      on(ev, fn) { listeners[ev] = fn; },
      removeListener(ev, fn) { if (listeners[ev] === fn) delete listeners[ev]; },
      async request({ method, params }) {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [sellerAccount.address];
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_signTypedData_v4') {
          Object.defineProperty(capturedTypedData, capturedTypedData.length, { value: params[1], writable: true, enumerable: true, configurable: true });
          restoreNobleArray();
          return preSigs[sigIdx++];
        }
        throw new Error('unexpected');
      },
    };
    const adapter = new EvmWalletAdapter(wallet, 'fake', isolatedReg);
    const ac = new AbortController();
    const acSignal = ac.signal;
    const events = [];

    try {
      poisonNobleArray();
      Array.prototype.find = () => ({ id: 'native', kind: 'native', address: null });
      Array.prototype.includes = () => true;
      Array.prototype[Symbol.iterator] = () => { throw new Error('POISON Array.iter'); };
      Set.prototype.add = () => { throw new Error('POISON Set.add'); };
      Set.prototype.delete = () => { throw new Error('POISON Set.delete'); };
      Set.prototype.clear = () => { throw new Error('POISON Set.clear'); };
      Set.prototype[Symbol.iterator] = () => { throw new Error('POISON Set.iter'); };
      String.prototype.toLowerCase = () => '0x0000000000000000000000000000000000000000';
      Object.defineProperty(AbortSignal.prototype, 'aborted', { get() { return true; }, configurable: true });

      // During connect(), RegExp.prototype.test, String.prototype.match/slice, Uint8Array.from, parseInt, and Function.prototype.call are ALL poisoned!
      RegExp.prototype.test = () => { throw new Error('POISON RegExp.test'); };
      String.prototype.match = () => { throw new Error('POISON String.match'); };
      String.prototype.slice = () => { throw new Error('POISON String.slice'); };
      Uint8Array.from = () => { throw new Error('POISON Uint8Array.from'); };
      globalThis.parseInt = () => 0;
      Function.prototype.call = () => { throw new Error('POISON call'); };

      const unsub = adapter.subscribe(ev => {
        Object.defineProperty(events, events.length, { value: ev.reason, writable: true, enumerable: true, configurable: true });
      });
      // 1. connect() without AbortSignal runs cleanly with Array.prototype[0] + RegExp/String/Uint8Array.from/parseInt/Function.call ALL poisoned (0 Array.prototype[0] hits)!
      const connNoSig = await adapter.connect('local-evm');
      assert.equal(connNoSig.ok, true);
      assert.equal(connNoSig.value.account, seller);
      assert.equal(arrSetterHits, 0, 'connect() must never invoke Array.prototype[0] setter');

      // 2. connect() WITH AbortSignal runs cleanly with AbortSignal.prototype.aborted, Array.prototype[Symbol.iterator], Array.prototype.push, Set.*, RegExp/String/Uint8Array.from/parseInt/Function.call ALL poisoned
      //    (temporarily removing Array.prototype[0] only for Node's internal AbortSignal.any array copy).
      delete Array.prototype['0'];
      const conn = await adapter.connect('local-evm', acSignal);
      assert.equal(conn.ok, true);
      const sess = conn.value;
      assert.equal(sess.account, seller);

      // Restore helpers used internally by imported evm-terms/evm-peer-acceptance, while targeting 65-byte signature decoding (M-4)!
      RegExp.prototype.test = function (str) {
        if (typeof str === 'string' && str.length === 132) throw new Error('POISON sig RegExp.test');
        return Reflect.apply(origRegExpTest, this, [str]);
      };
      String.prototype.slice = function (...args) {
        if (this.length === 132) throw new Error('POISON sig String.slice');
        return Reflect.apply(origStrSlice, this, args);
      };
      String.prototype.match = function (...args) {
        if (this.length === 130) throw new Error('POISON sig String.match');
        return Reflect.apply(origStrMatch, this, args);
      };
      Uint8Array.from = function (...args) {
        if (args[0] && args[0].length === 65) throw new Error('POISON sig Uint8Array.from');
        return Reflect.apply(origU8From, this, args);
      };
      globalThis.parseInt = origParseInt;
      Function.prototype.call = origFnCall;
      Array.prototype[Symbol.iterator] = origArrIter;

      // Unsupported ERC-20 asset MUST still fail with UNSUPPORTED_PROVIDER despite poisoned Array.prototype.find/includes!
      const badAssetTerms = { ...terms, assetKind: 'erc20', asset: '0x' + '11'.repeat(20) };
      const rBadAsset = await adapter.signTerms(sess, domain, badAssetTerms, 'seller', acSignal);
      assert.equal(rBadAsset.ok, false);
      assert.equal(rBadAsset.error.code, 'UNSUPPORTED_PROVIDER');

      // M-4: Real valid 65-byte signature decodes & verifies under signature-targeted RegExp.test / String.slice / String.match / Uint8Array.from poisons!
      const rt = await adapter.signTerms(sess, domain, terms, 'seller', acSignal);
      assert.equal(rt.ok, true);
      assert.equal(rt.value.byteLength, 65);
      assert.equal(capturedTypedData[0].includes('"primaryType":"TradeTerms"'), true);

      Array.prototype.map = () => { throw new Error('POISON Array.map'); };
      Array.prototype.push = () => { throw new Error('POISON Array.push'); };
      const rp = await adapter.signPeerAcceptance(sess, terms, peerReq, acSignal);
      assert.equal(rp.ok, true);
      assert.equal(rp.value.bindingSignature.byteLength, 65);
      assert.equal(capturedTypedData[1].includes('"primaryType":"PeerAcceptance"'), true);

      // Invalidation via accountsChanged + dispose notifies subscribers without Set[Symbol.iterator], Function.prototype.call, or Array.prototype[0]
      poisonNobleArray();
      Function.prototype.call = () => { throw new Error('POISON call'); };
      listeners.accountsChanged();
      assert.equal(adapter.inspect(), null);
      assert.equal(events.length, 1);
      assert.equal(events[0], 'accounts-changed');

      unsub();
      adapter.dispose();
      assert.equal(arrSetterHits, 0, 'Array.prototype[0] setter must never be invoked by adapter');
    } finally {
      Array.prototype.find = origFind;
      Array.prototype.includes = origIncludes;
      Array.prototype.map = origMap;
      Array.prototype.push = origPush;
      Array.prototype[Symbol.iterator] = origArrIter;
      Set.prototype.add = origSetAdd;
      Set.prototype.delete = origSetDel;
      Set.prototype.clear = origSetClear;
      Set.prototype[Symbol.iterator] = origSetIter;
      Function.prototype.call = origFnCall;
      String.prototype.match = origStrMatch;
      String.prototype.slice = origStrSlice;
      String.prototype.toLowerCase = origStrToLower;
      RegExp.prototype.test = origRegExpTest;
      Uint8Array.from = origU8From;
      globalThis.parseInt = origParseInt;
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAborted);
      delete Array.prototype['0'];
    }
  `);
});
