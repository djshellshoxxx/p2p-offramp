import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { RegistryService } from '../../domain/index.ts';
import { EvmWalletAdapter } from '../src/evm-adapter.ts';
import { peerAcceptanceTypedData } from '../src/evm-peer-acceptance.ts';

const ADAPTER_URL = new URL('../src/evm-adapter.ts', import.meta.url).href;
const DOMAIN_URL = new URL('../../domain/index.ts', import.meta.url).href;
const PEER_URL = new URL('../src/evm-peer-acceptance.ts', import.meta.url).href;
const TERMS_URL = new URL('../src/evm-terms.ts', import.meta.url).href;

const sellerAccount = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const buyerAccount = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const seller = sellerAccount.address.toLowerCase();
const buyer = buyerAccount.address.toLowerCase();
const ESCROW = `0x${'22'.repeat(20)}`;
const ESCROW_UPG = `0x${'33'.repeat(20)}`;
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
    deployments: [
      {
        id: 'escrow-v1',
        address: ESCROW,
        protocolVersion: 1,
        artifactSha256: 'a'.repeat(64),
        runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
        supportedAssetIds: ['native'],
      },
    ],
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

const REPO_ROOT = new URL('../../..', import.meta.url);

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('EvmWalletAdapter validates AbortSignal brand on connect/signTerms/signPeerAcceptance and works with shadowed native AbortSignals', async () => {
  const wallet = new FakeWallet();
  const adapter = new EvmWalletAdapter(wallet, 'fake', await makeRegistry());

  // Spoofed/throwing signals must fail closed with INVALID_INPUT without throwing or calling provider
  for (const badSignal of [
    null,
    { aborted: false },
    { get aborted() { throw new Error('SECRET_SIGNAL'); } },
    'aborted',
  ]) {
    const r = await adapter.connect('local-evm', badSignal);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'INVALID_INPUT');
  }
  assert.deepEqual(wallet.calls, []);

  // Shadowed native AbortSignal works cleanly when live and cancels cleanly when aborted
  const ac = new AbortController();
  Object.defineProperty(ac.signal, 'aborted', { get() { throw new Error('SECRET_SHADOWED'); }, configurable: true });
  const connected = await adapter.connect('local-evm', ac.signal);
  assert.equal(connected.ok, true);
  const session = connected.value;
  wallet.calls = [];

  for (const badSignal of [null, { aborted: false }, { get aborted() { throw new Error('SECRET_SIGNAL'); } }]) {
    const rt = await adapter.signTerms(session, domain, terms, 'seller', badSignal);
    assert.equal(rt.ok, false);
    assert.equal(rt.error.code, 'INVALID_INPUT');
    const rp = await adapter.signPeerAcceptance(session, terms, peerReq, badSignal);
    assert.equal(rp.ok, false);
    assert.equal(rp.error.code, 'INVALID_INPUT');
  }
  assert.deepEqual(wallet.calls, []);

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

test('EvmWalletAdapter resists Object.prototype.value bypass of selectedAccount/providerCode and Object.prototype.toJSON/String.prototype.toJSON EIP-712 forgery', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createHash } from 'node:crypto';
    import { privateKeyToAccount } from 'viem/accounts';
    import { schnorr } from '@noble/curves/secp256k1.js';
    import { RegistryService } from ${JSON.stringify(DOMAIN_URL)};
    import { EvmWalletAdapter } from ${JSON.stringify(ADAPTER_URL)};
    import { peerAcceptanceTypedData } from ${JSON.stringify(PEER_URL)};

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

    // 2. Object.prototype.toJSON & String.prototype.toJSON must NOT forge EIP-712 typed-data JSON for signTerms or signPeerAcceptance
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
    } finally {
      delete Object.prototype.toJSON;
      delete String.prototype.toJSON;
    }
  `);
});

test('EvmWalletAdapter guards request getter disposal across all RPCs, preserves CANCELLED/LOCKED during pre-prompt chainId/throw, reads providerCode once, rejects upgradeable deployments, and treats dispose as terminal', async () => {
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
        if (requestGets === 2) adapter.dispose(); // 2nd get is eth_chainId inside connect()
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

  // 4. providerCode reads error.code descriptor at most once in connect()
  {
    let codeChecks = 0;
    const errProxy = new Proxy({ code: 4999 }, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'code') codeChecks++;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const wallet = new FakeWallet();
    wallet.beforeRequest.set('eth_requestAccounts', () => { throw errProxy; });
    const adapter = new EvmWalletAdapter(wallet, 'fake', reg);
    const r = await adapter.connect('local-evm');
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'UNAVAILABLE');
    assert.equal(codeChecks, 1, 'providerCode must inspect error.code descriptor at most once');
  }

  // 5. Upgradeable / wrong-version registry deployment is refused before prompting the wallet; invalid provider/networkId fail closed; disconnect after dispose is a terminal no-op
  {
    const mockUpgReg = {
      network: id => reg.network(id),
      deployment: (nid, did) => did === 'escrow-upg'
        ? { id: 'escrow-upg', address: ESCROW_UPG, protocolVersion: 1, artifactSha256: 'c'.repeat(64), runtime: { kind: 'evm-code', keccak256: 'd'.repeat(64), upgradeable: true }, supportedAssetIds: ['native'] }
        : reg.deployment(nid, did),
    };
    const wallet = new FakeWallet();
    const adapter = new EvmWalletAdapter(wallet, 'fake', mockUpgReg);
    const session = (await adapter.connect('local-evm')).value;
    wallet.calls = [];
    const upgDomain = { chainId: '31337', verifyingContract: ESCROW_UPG };
    const upgTerms = { ...terms, deploymentId: 'escrow-upg' };
    assert.equal((await adapter.signTerms(session, upgDomain, upgTerms, 'seller')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await adapter.signPeerAcceptance(session, upgTerms, peerReq)).error.code, 'UNSUPPORTED_PROVIDER');
    assert.deepEqual(wallet.calls, []);

    const events = [];
    adapter.subscribe(e => events.push(e));
    adapter.dispose();
    await adapter.disconnect();
    assert.deepEqual(events, [], 'disconnect after dispose must not emit events');
    assert.equal((await new EvmWalletAdapter(null, 'fake', reg).connect('local-evm')).error.code, 'UNSUPPORTED_PROVIDER');
    assert.equal((await new EvmWalletAdapter(wallet, 'fake', reg).connect(123)).error.code, 'UNSUPPORTED_PROVIDER');
  }
});

test('EvmWalletAdapter resists prototype tampering across RegExp, String, Uint8Array.from, parseInt, Array, Set, Function.prototype.call, AbortSignal, and Array.prototype[0]', () => {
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

    // Pre-compute genuine signatures cleanly BEFORE poisoning prototypes used by viem/evm-terms internals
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
    const origSetAdd = Set.prototype.add;
    const origSetDel = Set.prototype.delete;
    const origSetClear = Set.prototype.clear;
    const origSetIter = Set.prototype[Symbol.iterator];
    const origFnCall = Function.prototype.call;
    const origStrMatch = String.prototype.match;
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
    let returnBadHex = false;
    const capturedTypedData = [];
    const wallet = {
      on(ev, fn) { listeners[ev] = fn; },
      removeListener(ev, fn) { if (listeners[ev] === fn) delete listeners[ev]; },
      async request({ method, params }) {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [sellerAccount.address];
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_signTypedData_v4') {
          if (returnBadHex) return '0x' + 'zz'.repeat(65);
          // At this point buildTradeTermsTypedData / buildPeerAcceptanceTypedData has ALREADY built params[1] under poisoned Array.prototype.{map,push,[0]}!
          Object.defineProperty(capturedTypedData, capturedTypedData.length, { value: params[1], writable: true, enumerable: true, configurable: true });
          // Restore only @noble/curves internal EC-recovery array helpers before verifyEoaSignature runs.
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
      Set.prototype.add = () => { throw new Error('POISON Set.add'); };
      Set.prototype.delete = () => { throw new Error('POISON Set.delete'); };
      Set.prototype.clear = () => { throw new Error('POISON Set.clear'); };
      Set.prototype[Symbol.iterator] = () => { throw new Error('POISON Set.iter'); };
      String.prototype.toLowerCase = () => '0x0000000000000000000000000000000000000000';
      Object.defineProperty(AbortSignal.prototype, 'aborted', { get() { return true; }, configurable: true });

      // During connect(), RegExp.prototype.test, String.prototype.match, Uint8Array.from, parseInt, and Function.prototype.call are ALL poisoned!
      RegExp.prototype.test = () => { throw new Error('POISON RegExp.test'); };
      String.prototype.match = () => { throw new Error('POISON String.match'); };
      Uint8Array.from = () => { throw new Error('POISON Uint8Array.from'); };
      globalThis.parseInt = () => 0;
      Function.prototype.call = () => { throw new Error('POISON call'); };

      const unsub = adapter.subscribe(ev => {
        Object.defineProperty(events, events.length, { value: ev.reason, writable: true, enumerable: true, configurable: true });
      });
      const conn = await adapter.connect('local-evm', acSignal);
      assert.equal(conn.ok, true);
      const sess = conn.value;
      assert.equal(sess.account, seller);

      // Restore helpers used internally by imported evm-terms/evm-peer-acceptance while keeping evm-adapter's own Array/Set/String.toLowerCase/AbortSignal/Array.prototype[0] poisoned!
      RegExp.prototype.test = origRegExpTest;
      String.prototype.match = origStrMatch;
      Uint8Array.from = origU8From;
      globalThis.parseInt = origParseInt;
      Function.prototype.call = origFnCall;

      // Unsupported ERC-20 asset MUST still fail with UNSUPPORTED_PROVIDER despite poisoned Array.prototype.find/includes!
      const badAssetTerms = { ...terms, assetKind: 'erc20', asset: '0x' + '11'.repeat(20) };
      const rBadAsset = await adapter.signTerms(sess, domain, badAssetTerms, 'seller', acSignal);
      assert.equal(rBadAsset.ok, false);
      assert.equal(rBadAsset.error.code, 'UNSUPPORTED_PROVIDER');

      // Malformed hex signature rejected cleanly by decodeHexSignature65 under poisoned Array/Set/String/AbortSignal (without hitting verifyEoaSignature)
      returnBadHex = true;
      const rBadSig = await adapter.signTerms(sess, domain, terms, 'seller', acSignal);
      assert.equal(rBadSig.ok, false);
      assert.equal(rBadSig.error.code, 'INTEGRITY_FAILURE');
      returnBadHex = false;

      const rt = await adapter.signTerms(sess, domain, terms, 'seller', acSignal);
      assert.equal(rt.ok, true);
      assert.equal(rt.value.byteLength, 65);
      assert.equal(capturedTypedData[0].includes('"primaryType":"TradeTerms"'), true);

      poisonNobleArray();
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
      Set.prototype.add = origSetAdd;
      Set.prototype.delete = origSetDel;
      Set.prototype.clear = origSetClear;
      Set.prototype[Symbol.iterator] = origSetIter;
      Function.prototype.call = origFnCall;
      String.prototype.match = origStrMatch;
      String.prototype.toLowerCase = origStrToLower;
      RegExp.prototype.test = origRegExpTest;
      Uint8Array.from = origU8From;
      globalThis.parseInt = origParseInt;
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAborted);
      delete Array.prototype['0'];
    }
  `);
});
