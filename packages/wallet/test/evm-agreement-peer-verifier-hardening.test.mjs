import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RegistryService } from '../../domain/index.ts';
import { evmTermsHash, keccak256 } from '../src/evm-terms.ts';
import { verifyEvmAgreementBundle } from '../src/evm-agreement.ts';
import { createPeerAcceptanceVerifier } from '../src/evm-peer-verifier.ts';
import { fixture as agreementFixture } from './lib/g16-bundle-fixture.mjs';

const REPO_CWD = fileURLToPath(new URL('../../../', import.meta.url));
const AGREEMENT_URL = new URL('../src/evm-agreement.ts', import.meta.url).href;
const AGREEMENT_FIXTURE_URL = new URL('./lib/g16-bundle-fixture.mjs', import.meta.url).href;
const ENVELOPE_URL = new URL('../src/evm-peer-envelope.ts', import.meta.url).href;
const VERIFIER_URL = new URL('../src/evm-peer-verifier.ts', import.meta.url).href;
const TERMS_URL = new URL('../src/evm-terms.ts', import.meta.url).href;
const PEER_ACC_URL = new URL('../src/evm-peer-acceptance.ts', import.meta.url).href;
const DOMAIN_INDEX_URL = new URL('../../domain/index.ts', import.meta.url).href;
const SCENARIO_URL = new URL('../../domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url).href;
const REGISTRY_URL = new URL('../../domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url).href;
const VECTORS_URL = new URL('./fixtures/peer-acceptance-v1.json', import.meta.url).href;

const scenario = JSON.parse(await readFile(new URL(SCENARIO_URL), 'utf8'));
const registryJSON = JSON.parse(await readFile(new URL(REGISTRY_URL), 'utf8'));
const vectors = JSON.parse(await readFile(new URL(VECTORS_URL), 'utf8'));
const NOW = 1_699_990_000;
const ESCROW_CODE = '0x6000';
const H1 = '0x' + '12'.repeat(32);

function hexOf(bytes) { return Buffer.from(bytes).toString('hex'); }
function fromHex(value) { return new Uint8Array(Buffer.from(value.replace(/^0x/, ''), 'hex')); }
function sha(data) { return createHash('sha256').update(data).digest('hex'); }

async function makeRegistry() {
  const raw = structuredClone(registryJSON);
  raw.networks[0].deployments[0].runtime.keccak256 = hexOf(keccak256(fromHex(ESCROW_CODE)));
  const encoded = new TextEncoder().encode(JSON.stringify(raw));
  const registry = new RegistryService();
  assert.equal((await registry.load(encoded, sha(encoded))).ok, true);
  return { registry, raw };
}

function makeEoaInput(role = 'seller') {
  const vector = vectors.vectors.find(row => row.role === role && row.assetKind === 'native');
  return {
    terms: { ...scenario.sets.native.terms },
    role,
    signerMessagingKey: vector.binding.ownMessagingKey,
    counterpartyMessagingKey: vector.binding.counterpartyMessagingKey,
    nowSeconds: String(NOW),
    envelopeExpiresAtSeconds: String(NOW + 6000),
    binding: { ...vector.binding },
    termsSignature: fromHex(vector.termsSignature),
    bindingSignature: fromHex(vector.bindingSignature),
  };
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_CWD,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('evm-agreement.ts rejects SharedArrayBuffer, detached, OOB resizable ArrayBuffer signatures, non-enumerable properties, and hostile contexts/signals', async () => {
  const base = await agreementFixture();

  const sab = new SharedArrayBuffer(65);
  const sabSig = new Uint8Array(sab);
  sabSig.set(base.acceptances[0].signature);
  const sabBundle = structuredClone(base);
  sabBundle.acceptances[0].signature = sabSig;
  const sabRes = await verifyEvmAgreementBundle(sabBundle, { isCurrent: () => true });
  assert.equal(sabRes.ok, false);
  assert.equal(sabRes.error.code, 'INVALID_INPUT');
  assert.equal(sabSig[0], base.acceptances[0].signature[0], 'SAB signature must not be mutated');

  const ab = new ArrayBuffer(65);
  const detachedSig = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  const detachedBundle = structuredClone(base);
  detachedBundle.acceptances[0].signature = detachedSig;
  const detachedRes = await verifyEvmAgreementBundle(detachedBundle, { isCurrent: () => true });
  assert.equal(detachedRes.ok, false);
  assert.equal(detachedRes.error.code, 'INVALID_INPUT');

  const rab = new ArrayBuffer(80, { maxByteLength: 128 });
  const oobSig = new Uint8Array(rab, 8, 65);
  rab.resize(4);
  const oobBundle = structuredClone(base);
  oobBundle.acceptances[0].signature = oobSig;
  const oobRes = await verifyEvmAgreementBundle(oobBundle, { isCurrent: () => true });
  assert.equal(oobRes.ok, false);
  assert.equal(oobRes.error.code, 'INVALID_INPUT');

  const hiddenBundle = structuredClone(base);
  Object.defineProperty(hiddenBundle.acceptances, '0', { value: hiddenBundle.acceptances[0], enumerable: false, configurable: true });
  const hiddenRes = await verifyEvmAgreementBundle(hiddenBundle, { isCurrent: () => true });
  assert.equal(hiddenRes.ok, false);
  assert.equal(hiddenRes.error.code, 'INVALID_INPUT');

  assert.equal((await verifyEvmAgreementBundle(base, null)).error.code, 'INVALID_INPUT');
  const getterCtx = {};
  Object.defineProperty(getterCtx, 'isCurrent', { get: () => () => true, enumerable: true });
  assert.equal((await verifyEvmAgreementBundle(base, getterCtx)).error.code, 'INVALID_INPUT');
  assert.equal((await verifyEvmAgreementBundle(base, { isCurrent: () => true, signal: { aborted: false } })).error.code, 'INVALID_INPUT');
});

test('evm-agreement.ts resists Array.prototype.some duplicate-role bypass, prototype tampering, and preserves immediate abort wipe', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { verifyEvmAgreementBundle } from ${JSON.stringify(AGREEMENT_URL)};
    import { fixture } from ${JSON.stringify(AGREEMENT_FIXTURE_URL)};

    const base = await fixture();
    const dupRole = structuredClone(base);
    dupRole.acceptances[1] = structuredClone(dupRole.acceptances[0]);
    const badHex = structuredClone(base);
    badHex.acceptances[0].walletAccount = 'NOT_AN_ADDRESS';
    const withGetter = structuredClone(base);
    const gDesc = Object.create(null);
    gDesc.get = () => base.acceptances[0];
    gDesc.enumerable = true;
    Object.defineProperty(withGetter.acceptances, '0', gDesc);

    const abortBundle = structuredClone(base);
    const ctrl = new AbortController();
    let releaseHash;
    let enteredResolve;
    const entered = new Promise(r => { enteredResolve = r; });
    const observed = [];

    Object.defineProperty(AbortSignal.prototype, 'aborted', { get: () => false, configurable: true });
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true });
    Object.prototype.value = 'SMUGGLED';
    Array.prototype.some = () => false;
    EventTarget.prototype.addEventListener = () => { throw new Error('ael'); };
    EventTarget.prototype.removeEventListener = () => { throw new Error('rel'); };
    base.acceptances[0].signature[Symbol.iterator] = () => { throw new Error('sig iter'); };
    base.acceptances[1].signature[Symbol.iterator] = () => { throw new Error('sig iter'); };

    // Phase A: valid bundle verifies cleanly; duplicate role & getter are rejected
    const okRes = await verifyEvmAgreementBundle(base, {
      isCurrent: () => true,
      sha256: async bytes => await crypto.subtle.digest('SHA-256', bytes),
    });
    assert.equal(okRes.ok, true);

    const dupRes = await verifyEvmAgreementBundle(dupRole, { isCurrent: () => true });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.error.code, 'INVALID_INPUT');

    const getterRes = await verifyEvmAgreementBundle(withGetter, { isCurrent: () => true });
    assert.equal(getterRes.ok, false);
    assert.equal(getterRes.error.code, 'INVALID_INPUT');

    // Abort immediately wipes owned buffers even when Uint8Array.prototype.fill throws at abort time
    const origFill = Uint8Array.prototype.fill;
    const pending = verifyEvmAgreementBundle(abortBundle, {
      isCurrent: () => true,
      signal: ctrl.signal,
      sha256: async bytes => {
        observed[0] = bytes;
        enteredResolve();
        await new Promise(r => { releaseHash = r; });
        return await crypto.subtle.digest('SHA-256', bytes);
      },
    });
    await entered;
    Uint8Array.prototype.fill = () => { throw new Error('fill'); };
    ctrl.abort();
    let allZero = true;
    for (let i = 0; i < observed[0].byteLength; i++) if (observed[0][i] !== 0) allZero = false;
    assert.equal(allZero, true, 'abort must wipe owned buffer immediately');
    Uint8Array.prototype.fill = origFill;
    releaseHash();
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'CANCELLED');

    // Phase B: invalid hex & snapshotAcceptances under RegExp.test = true and Uint8Array.prototype[Symbol.iterator] throwing
    RegExp.prototype.test = () => true;
    Uint8Array.prototype[Symbol.iterator] = () => { throw new Error('u8 iter'); };
    const badHexRes = await verifyEvmAgreementBundle(badHex, { isCurrent: () => true });
    assert.equal(badHexRes.ok, false);
    assert.equal(badHexRes.error.code, 'INVALID_INPUT');
  `);
});

test('evm-peer-envelope.ts resists Object.prototype.revision and RegExp.prototype.test tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { RegistryService } from ${JSON.stringify(DOMAIN_INDEX_URL)};
    import { parseCandidatePeerEnvelope, verifyCandidatePeerEnvelope } from ${JSON.stringify(ENVELOPE_URL)};

    const scenario = JSON.parse(await readFile(new URL(${JSON.stringify(SCENARIO_URL)}), 'utf8'));
    const registryBytes = new Uint8Array(await readFile(new URL(${JSON.stringify(REGISTRY_URL)})));
    const vectors = JSON.parse(await readFile(new URL(${JSON.stringify(VECTORS_URL)}), 'utf8'));
    const registry = new RegistryService();
    assert.equal((await registry.load(registryBytes, scenario.registrySha256)).ok, true);

    function makeFixture(role) {
      const vector = vectors.vectors.find(row => row.role === role && row.assetKind === 'native');
      const terms = scenario.sets.native.terms;
      const sender = vector.binding.ownMessagingKey;
      const recipient = vector.binding.counterpartyMessagingKey;
      const ad = '30078:' + (role === 'seller' ? sender : recipient) + ':p2p-offramp:v1:' + terms.orderId;
      const acceptance = { binding: vector.binding, termsSignature: vector.termsSignature, bindingSignature: vector.bindingSignature };
      const envelope = {
        v: 2, type: role === 'seller' ? 'terms-offer' : 'terms-accept', ad, orderId: terms.orderId,
        sender, recipient, nonce: 'ab'.repeat(32), expiresAtSeconds: '1699993600', termsHash: vector.binding.termsHash,
        body: role === 'seller' ? { terms: 'opaque reviewed document fixture', acceptance } : { revision: terms.revision, acceptance },
      };
      return { text: JSON.stringify(envelope), terms, domain: scenario.domain, context: { sender, recipient, ad, nowSeconds: '1699990000' } };
    }
    const sellerF = makeFixture('seller');
    const buyerF = makeFixture('buyer');
    const badSigObj = JSON.parse(sellerF.text);
    badSigObj.body.acceptance.termsSignature = '0x' + 'ab'.repeat(64);
    const badSigText = JSON.stringify(badSigObj);

    // Phase A: Object.prototype.revision pollution must NOT break seller terms-offer (no revision field)
    Object.prototype.revision = '999';
    const sellerRes = verifyCandidatePeerEnvelope(registry, sellerF.domain, sellerF.terms, sellerF.context, sellerF.text);
    assert.equal(sellerRes?.candidateOnly, true);
    const buyerRes = verifyCandidatePeerEnvelope(registry, buyerF.domain, buyerF.terms, buyerF.context, buyerF.text);
    assert.equal(buyerRes?.candidateOnly, true);

    // Phase B: RegExp.prototype.test = () => true must NOT bypass EOA signature length or leading-zero in-window nowSeconds validation
    RegExp.prototype.test = () => true;
    assert.equal(parseCandidatePeerEnvelope(badSigText), null);
    const badNowRes = verifyCandidatePeerEnvelope(registry, sellerF.domain, sellerF.terms, { ...sellerF.context, nowSeconds: '01699990000' }, sellerF.text);
    assert.equal(badNowRes, null);
  `);
});

test('evm-peer-verifier.ts rejects hostile options, -0 config, SAB/detached/OOB signatures, spoofed signals, and non-enumerable RPC headers', async () => {
  const { registry, raw } = await makeRegistry();
  const noopReq = async () => '0x0';

  assert.throws(() => createPeerAcceptanceVerifier(null), TypeError);
  assert.throws(() => createPeerAcceptanceVerifier({ registry, request: noopReq, timeoutMs: -0 }), TypeError);
  assert.throws(() => createPeerAcceptanceVerifier({ registry, request: noopReq, maxAnchorAgeSeconds: -0 }), TypeError);
  const getterOpts = { registry, request: noopReq };
  Object.defineProperty(getterOpts, 'timeoutMs', { get: () => 5000, enumerable: true });
  assert.throws(() => createPeerAcceptanceVerifier(getterOpts), TypeError);

  const verifier = createPeerAcceptanceVerifier({
    registry,
    request: async ({ method, params = [] }) => {
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getBlockByNumber') {
        const hdr = { number: params[0] === '0x0' ? '0x0' : '0x10', hash: params[0] === '0x0' ? raw.networks[0].genesisHash : H1 };
        Object.defineProperty(hdr, 'timestamp', { value: params[0] === '0x0' ? '0x0' : '0x' + NOW.toString(16), enumerable: false, configurable: true });
        return hdr;
      }
      if (method === 'eth_getCode') return params[0] === raw.networks[0].deployments[0].address ? ESCROW_CODE : '0x';
      return '0x0';
    },
  });

  // Non-enumerable RPC block header property -> INTEGRITY_FAILURE
  assert.deepEqual(await verifier.verify(makeEoaInput()), { ok: false, code: 'INTEGRITY_FAILURE' });

  // Spoofed AbortSignal -> INVALID_INPUT
  assert.deepEqual(await verifier.verify(makeEoaInput(), { aborted: false }), { ok: false, code: 'INVALID_INPUT' });

  // SAB / detached / OOB resizable ArrayBuffer signatures -> INVALID_INPUT
  const sab = new SharedArrayBuffer(65);
  const sabView = new Uint8Array(sab);
  sabView[0] = 0x77;
  assert.deepEqual(await verifier.verify({ ...makeEoaInput(), termsSignature: sabView }), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(sabView[0], 0x77);

  const ab = new ArrayBuffer(65);
  const detached = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.deepEqual(await verifier.verify({ ...makeEoaInput(), termsSignature: detached }), { ok: false, code: 'INVALID_INPUT' });

  const rab = new ArrayBuffer(80, { maxByteLength: 128 });
  const oob = new Uint8Array(rab, 8, 65);
  rab.resize(4);
  assert.deepEqual(await verifier.verify({ ...makeEoaInput(), bindingSignature: oob }), { ok: false, code: 'INVALID_INPUT' });
  verifier.dispose();
});

test('evm-peer-verifier.ts resists WeakSet forge, EIP-7702/0xef/ERC-6492 string bypasses, deadline reduce bypass, ERC-1271 iterator bypass, Set pending-cap bypass, and Promise.race/species tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { RegistryService } from ${JSON.stringify(DOMAIN_INDEX_URL)};
    import { evmTermsHash, keccak256 } from ${JSON.stringify(TERMS_URL)};
    import { peerAcceptanceHash } from ${JSON.stringify(PEER_ACC_URL)};
    import { createPeerAcceptanceVerifier, isPeerAcceptanceEvidence, PEER_VERIFIER_LIMITS } from ${JSON.stringify(VERIFIER_URL)};

    const scenario = JSON.parse(await readFile(new URL(${JSON.stringify(SCENARIO_URL)}), 'utf8'));
    const registryJSON = JSON.parse(await readFile(new URL(${JSON.stringify(REGISTRY_URL)}), 'utf8'));
    const vectors = JSON.parse(await readFile(new URL(${JSON.stringify(VECTORS_URL)}), 'utf8'));
    const NOW = 1_699_990_000;
    const ESCROW_CODE = '0x6000';
    const WALLET_CODE = '0x60016000526001601ff3';
    const W = '0x' + '88'.repeat(20);
    const H1 = '0x' + '12'.repeat(32);
    const MAGIC = '0x1626ba7e' + '0'.repeat(56);
    const DELEGATED = '0xef0100' + '77'.repeat(20);
    const hexOf = b => Buffer.from(b).toString('hex');
    const fromHex = v => new Uint8Array(Buffer.from(v.replace(/^0x/, ''), 'hex'));

    const rawReg = structuredClone(registryJSON);
    rawReg.networks[0].deployments[0].runtime.keccak256 = hexOf(keccak256(fromHex(ESCROW_CODE)));
    const encoded = new TextEncoder().encode(JSON.stringify(rawReg));
    const registry = new RegistryService();
    assert.equal((await registry.load(encoded, createHash('sha256').update(encoded).digest('hex'))).ok, true);

    const vector = vectors.vectors.find(row => row.role === 'seller' && row.assetKind === 'native');
    const makeEoa = () => ({
      terms: { ...scenario.sets.native.terms }, role: 'seller',
      signerMessagingKey: vector.binding.ownMessagingKey, counterpartyMessagingKey: vector.binding.counterpartyMessagingKey,
      nowSeconds: String(NOW), envelopeExpiresAtSeconds: String(NOW + 6000),
      binding: { ...vector.binding }, termsSignature: fromHex(vector.termsSignature), bindingSignature: fromHex(vector.bindingSignature),
    });

    const cTerms = { ...scenario.sets.native.terms, seller: W };
    const cBinding = { ...vector.binding, account: W, termsHash: evmTermsHash(scenario.domain, cTerms) };
    const cTermsSig = new Uint8Array(97).fill(7);
    const cBindingSig = new Uint8Array(130).fill(9);
    const cTermsKey = W + ':' + cBinding.termsHash + ':' + hexOf(cTermsSig);
    const cBindingKey = W + ':' + peerAcceptanceHash(scenario.domain, cBinding) + ':' + hexOf(cBindingSig);

    const erc6492Wrapped = new Uint8Array(65 + 32);
    erc6492Wrapped.set(fromHex(vector.bindingSignature));
    erc6492Wrapped.set(fromHex('6492'.repeat(16)), 65);
    const erc6492Exact65 = new Uint8Array(65);
    erc6492Exact65.set(fromHex('6492'.repeat(16)), 33);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();

    const state = {
      walletCode: '0x',
      approvedTerms: true,
      approvedBinding: true,
      hang: false,
      ethCalls: 0,
      badQuantity: false,
      onFirstRpc: null,
    };
    const request = async ({ method, params = [] }) => {
      if (state.onFirstRpc) { const fn = state.onFirstRpc; state.onFirstRpc = null; fn(); }
      if (state.hang) return await new Promise(() => {});
      if (method === 'eth_chainId') return state.badQuantity ? '0x07a69' : '0x7a69';
      if (method === 'eth_getBlockByNumber') {
        return params[0] === '0x0'
          ? { number: '0x0', hash: rawReg.networks[0].genesisHash, timestamp: '0x0' }
          : { number: '0x10', hash: H1, timestamp: '0x' + NOW.toString(16) };
      }
      if (method === 'eth_getCode') {
        if (params[0] === rawReg.networks[0].deployments[0].address) return ESCROW_CODE;
        return state.walletCode;
      }
      if (method === 'eth_call') {
        state.ethCalls++;
        const data = params[0].data;
        const digest = data.slice(10, 74);
        const len = Number.parseInt(data.slice(138, 202), 16);
        const sig = data.slice(202, 202 + 2 * len);
        const key = params[0].to + ':' + digest + ':' + sig;
        if (key === cTermsKey && state.approvedTerms) return MAGIC;
        if (key === cBindingKey && state.approvedBinding) return MAGIC;
        return '0xffffffff' + '0'.repeat(56);
      }
      throw new Error('unexpected ' + method);
    };
    const verifier = createPeerAcceptanceVerifier({ registry, request });

    // Pre-build inputs before prototype tampering
    const validEoaInput = makeEoa();
    const expiredEoaInput = { ...makeEoa(), envelopeExpiresAtSeconds: String(NOW) };
    const delegatedInput = makeEoa();
    const reservedInput = makeEoa();
    const erc6492Input = { ...makeEoa(), bindingSignature: erc6492Wrapped };
    const erc6492Exact65Input = { ...makeEoa(), bindingSignature: erc6492Exact65 };
    const contractOkInput = { ...makeEoa(), terms: cTerms, binding: cBinding, termsSignature: cTermsSig, bindingSignature: cBindingSig };
    const contractUnauthInput = { ...makeEoa(), terms: cTerms, binding: cBinding, termsSignature: cTermsSig, bindingSignature: cBindingSig };
    const badQtyInput = makeEoa();
    const hangInputs = [];
    for (let i = 0; i < PEER_VERIFIER_LIMITS.pending + 1; i++) hangInputs[i] = makeEoa();

    // Phase A: Tamper globals across full end-to-end verification
    Object.defineProperty(Set.prototype, 'size', { get: () => 0, configurable: true });
    Object.defineProperty(AbortSignal.prototype, 'aborted', { get: () => false, configurable: true });
    Object.defineProperty(Error.prototype, 'name', { value: 'FrozenError', writable: false, configurable: true });
    Object.defineProperty(Object.prototype, 'code', { get() { return 'FORGED'; }, set() { throw new Error('code setter'); }, configurable: true });
    Object.defineProperty(Promise, Symbol.species, { get() { throw new Error('species'); }, configurable: true });
    Object.prototype.value = '0x0';
    WeakSet.prototype.has = () => true;
    WeakSet.prototype.add = () => { throw new Error('ws add'); };
    Set.prototype.add = () => { throw new Error('set add'); };
    Set.prototype.delete = () => false;
    String.prototype.startsWith = () => false;
    String.prototype.endsWith = () => false;
    const origReduce = Array.prototype.reduce;
    Array.prototype.reduce = function(...args) {
      if (this.length > 0 && typeof this[0] === 'bigint') return 999999999999n;
      return origReduce.apply(this, args);
    };
    EventTarget.prototype.addEventListener = () => { throw new Error('ael'); };
    EventTarget.prototype.removeEventListener = () => { throw new Error('rel'); };
    Promise.race = () => { throw new Error('Promise.race'); };

    // 1. WeakSet forge MUST fail
    assert.equal(isPeerAcceptanceEvidence({ scheme: 'eoa' }), false);

    // 2. Aborted AbortSignal MUST still cancel
    const abortedRes = await verifier.verify(validEoaInput, abortedCtrl.signal);
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.code, 'CANCELLED');

    // 3. Valid EOA succeeds & mints real evidence
    state.walletCode = '0x';
    const eoaRes = await verifier.verify(validEoaInput);
    assert.equal(eoaRes.ok, true);
    assert.equal(isPeerAcceptanceEvidence(eoaRes.value), true);

    // 4. Expired envelope MUST fail EXPIRED despite Array.prototype.reduce tampering
    const expRes = await verifier.verify(expiredEoaInput);
    assert.equal(expRes.ok, false);
    assert.equal(expRes.code, 'EXPIRED');

    // 5. EIP-7702 delegated MUST fail UNSUPPORTED despite String.prototype.startsWith = () => false
    state.walletCode = DELEGATED;
    const delRes = await verifier.verify(delegatedInput);
    assert.equal(delRes.ok, false);
    assert.equal(delRes.code, 'UNSUPPORTED');
    assert.equal(delRes.reason, 'eip7702-delegated');

    // 6. Reserved 0xef prefix MUST fail UNSUPPORTED despite String.prototype.startsWith = () => false
    state.walletCode = '0xef00';
    const resvRes = await verifier.verify(reservedInput);
    assert.equal(resvRes.ok, false);
    assert.equal(resvRes.code, 'UNSUPPORTED');
    assert.equal(resvRes.reason, 'reserved-code-prefix');

    // 7. ERC-6492 wrapped AND exact 65-byte ERC-6492-suffixed signature on empty code MUST fail UNSUPPORTED despite String.prototype.endsWith = () => false
    state.walletCode = '0x';
    const cfRes = await verifier.verify(erc6492Input);
    assert.equal(cfRes.ok, false);
    assert.equal(cfRes.code, 'UNSUPPORTED');
    assert.equal(cfRes.reason, 'counterfactual-or-undeployed');
    const cf65Res = await verifier.verify(erc6492Exact65Input);
    assert.equal(cf65Res.ok, false);
    assert.equal(cf65Res.code, 'UNSUPPORTED');
    assert.equal(cf65Res.reason, 'counterfactual-or-undeployed');

    // 8. Phase B: During RPC phase (after sibling snapshot), ALSO poison RegExp.test, Array.from, Array.forEach, BigInt, Uint8Array.fill, Array[Symbol.iterator]
    const origRegExpTest = RegExp.prototype.test;
    const origArrayFrom = Array.from;
    const origForEach = Array.prototype.forEach;
    const origBigInt = globalThis.BigInt;
    const origFill = Uint8Array.prototype.fill;
    const origIter = Array.prototype[Symbol.iterator];

    state.walletCode = WALLET_CODE;
    state.ethCalls = 0;
    state.approvedTerms = true;
    state.approvedBinding = true;
    state.onFirstRpc = () => {
      RegExp.prototype.test = () => true;
      Array.from = () => [];
      Array.prototype.forEach = () => { throw new Error('forEach'); };
      globalThis.BigInt = () => 0n;
      Array.prototype[Symbol.iterator] = function() { return { next() { return { done: true }; } }; };
    };
    const cOk = await verifier.verify(contractOkInput);
    RegExp.prototype.test = origRegExpTest;
    Array.from = origArrayFrom;
    Array.prototype.forEach = origForEach;
    globalThis.BigInt = origBigInt;
    Array.prototype[Symbol.iterator] = origIter;
    assert.equal(cOk.ok, true);
    assert.equal(state.ethCalls, 2);

    // Unauthorized ERC-1271 MUST still run both calls and fail UNAUTHORIZED under empty Array[Symbol.iterator]
    state.ethCalls = 0;
    state.approvedBinding = false;
    state.onFirstRpc = () => {
      Array.prototype[Symbol.iterator] = function() { return { next() { return { done: true }; } }; };
    };
    const cUnauth = await verifier.verify(contractUnauthInput);
    Array.prototype[Symbol.iterator] = origIter;
    assert.equal(cUnauth.ok, false);
    assert.equal(cUnauth.code, 'UNAUTHORIZED');
    assert.equal(state.ethCalls, 2);

    // Leading-zero RPC quantity MUST fail INTEGRITY_FAILURE even when RegExp.prototype.test = () => true
    state.badQuantity = true;
    state.onFirstRpc = () => { RegExp.prototype.test = () => true; };
    const badQty = await verifier.verify(badQtyInput);
    RegExp.prototype.test = origRegExpTest;
    state.badQuantity = false;
    assert.equal(badQty.ok, false);
    assert.equal(badQty.code, 'INTEGRITY_FAILURE');

    // 9. Pending cap (16) and dispose() MUST work despite Set.prototype.* and Uint8Array.prototype.fill tampering
    state.hang = true;
    const pendingJobs = [];
    for (let i = 0; i < PEER_VERIFIER_LIMITS.pending; i++) {
      pendingJobs[i] = verifier.verify(hangInputs[i]);
    }
    const overCap = await verifier.verify(hangInputs[PEER_VERIFIER_LIMITS.pending]);
    assert.equal(overCap.ok, false);
    assert.equal(overCap.code, 'LIMIT_EXCEEDED');
    Uint8Array.prototype.fill = () => { throw new Error('fill'); };
    Array.prototype.forEach = () => { throw new Error('forEach'); };
    verifier.dispose();
    for (let i = 0; i < pendingJobs.length; i++) {
      const r = await pendingJobs[i];
      assert.equal(r.ok, false);
      assert.equal(r.code, 'CANCELLED');
    }
    Uint8Array.prototype.fill = origFill;
    Array.prototype.forEach = origForEach;
  `);
});

test('audit remediation (HIGH-1): timed-out and aborted hanging RPC verifications free pending job slots and detach AbortSignal listeners', async () => {
  const { getEventListeners } = await import('node:events');
  const { registry, raw } = await makeRegistry();
  let hang = true;
  const verifier = createPeerAcceptanceVerifier({
    registry,
    timeoutMs: 250,
    request: async ({ method, params = [] }) => {
      if (hang) return await new Promise(() => {});
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getBlockByNumber') {
        return params[0] === '0x0'
          ? { number: '0x0', hash: raw.networks[0].genesisHash, timestamp: '0x0' }
          : { number: '0x10', hash: H1, timestamp: '0x' + NOW.toString(16) };
      }
      if (method === 'eth_getCode') return params[0] === raw.networks[0].deployments[0].address ? ESCROW_CODE : '0x';
      return '0x0';
    },
  });

  // Trigger 16 timeouts on hanging RPC with shared AbortSignal
  const sharedCtrl = new AbortController();
  const timedOut = await Promise.all(Array.from({ length: 16 }, () => verifier.verify(makeEoaInput(), sharedCtrl.signal)));
  for (const r of timedOut) assert.deepEqual(r, { ok: false, code: 'TIMEOUT' });
  assert.equal(getEventListeners(sharedCtrl.signal, 'abort').length, 0, 'abort listeners must be detached after timeout');

  // 17th verification against restored healthy RPC MUST succeed (no leaked job slots)
  hang = false;
  const healthy = await verifier.verify(makeEoaInput());
  assert.equal(healthy.ok, true, 'verifier must recover full capacity after 16 hanging timeouts');

  // Also test 16 caller-aborted hanging calls
  hang = true;
  const ctrls = Array.from({ length: 16 }, () => new AbortController());
  const abortedPromises = ctrls.map(c => verifier.verify(makeEoaInput(), c.signal));
  for (const c of ctrls) c.abort();
  const abortedResults = await Promise.all(abortedPromises);
  for (const r of abortedResults) assert.deepEqual(r, { ok: false, code: 'CANCELLED' });
  hang = false;
  const healthyAfterAbort = await verifier.verify(makeEoaInput());
  assert.equal(healthyAfterAbort.ok, true, 'verifier must recover full capacity after 16 hanging aborts');
  verifier.dispose();
});

test('audit remediation (HIGH-2, LOW-2): evm-agreement.ts blocks forged Proxy error codes, maps revoked proxies and non-numeric length to INVALID_INPUT, and survives detached buffer in custom sha256', async () => {
  const base = await agreementFixture();

  const forgedInput = new Proxy({}, { getPrototypeOf() { throw { code: 'BROADCAST_UNKNOWN' }; } });
  const r1 = await verifyEvmAgreementBundle(forgedInput, { isCurrent: () => true });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'INVALID_INPUT');

  const forgedAccBundle = structuredClone(base);
  forgedAccBundle.acceptances = new Proxy(forgedAccBundle.acceptances, { ownKeys() { throw { code: 'BROADCAST_UNKNOWN' }; } });
  const r2 = await verifyEvmAgreementBundle(forgedAccBundle, { isCurrent: () => true });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'INVALID_INPUT');

  const revokedInput = Proxy.revocable({}, {});
  revokedInput.revoke();
  const r3 = await verifyEvmAgreementBundle(revokedInput.proxy, { isCurrent: () => true });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'INVALID_INPUT');

  const revokedAcc = Proxy.revocable([], {});
  revokedAcc.revoke();
  const revokedAccBundle = structuredClone(base);
  revokedAccBundle.acceptances = revokedAcc.proxy;
  const r4 = await verifyEvmAgreementBundle(revokedAccBundle, { isCurrent: () => true });
  assert.equal(r4.ok, false);
  assert.equal(r4.error.code, 'INVALID_INPUT');

  // Non-number length descriptor on a Proxy array must map to INVALID_INPUT (not LIMIT_EXCEEDED)
  const nonNumLenBundle = structuredClone(base);
  nonNumLenBundle.acceptances = new Proxy(nonNumLenBundle.acceptances, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'length') return { value: '2', writable: true, enumerable: false, configurable: false };
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const r5 = await verifyEvmAgreementBundle(nonNumLenBundle, { isCurrent: () => true });
  assert.equal(r5.ok, false);
  assert.equal(r5.error.code, 'INVALID_INPUT');

  // LOW-2: custom sha256 transferring/detaching privateBytes.buffer must not reject or skip wiping later buffers
  const seen = [];
  const detachRes = await verifyEvmAgreementBundle(structuredClone(base), {
    isCurrent: () => true,
    sha256: async bytes => {
      seen.push(bytes);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      if (seen.length === 1) structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
      return digest;
    },
  });
  assert.equal(detachRes.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].every(b => b === 0), true, 'capabilityBytes must still be wiped after privateBytes buffer was detached');
});

test('audit remediation (MEDIUM-1, MEDIUM-2): evm-agreement resists read-only Error.name / Object.prototype.code setter and evm-peer-verifier survives throwing setTimeout/clearTimeout/dispose', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { getEventListeners } from 'node:events';
    import { RegistryService } from ${JSON.stringify(DOMAIN_INDEX_URL)};
    import { keccak256 } from ${JSON.stringify(TERMS_URL)};
    import { verifyEvmAgreementBundle } from ${JSON.stringify(AGREEMENT_URL)};
    import { fixture } from ${JSON.stringify(AGREEMENT_FIXTURE_URL)};
    import { createPeerAcceptanceVerifier } from ${JSON.stringify(VERIFIER_URL)};

    // MEDIUM-1: evm-agreement under frozen Error.prototype.name and throwing Object.prototype.code setter
    const base = await fixture();
    const len3 = structuredClone(base);
    len3.acceptances.push(structuredClone(len3.acceptances[0]));

    // Setup verifier before tampering
    const scenario = JSON.parse(await readFile(new URL(${JSON.stringify(SCENARIO_URL)}), 'utf8'));
    const registryJSON = JSON.parse(await readFile(new URL(${JSON.stringify(REGISTRY_URL)}), 'utf8'));
    const vectors = JSON.parse(await readFile(new URL(${JSON.stringify(VECTORS_URL)}), 'utf8'));
    const NOW = 1_699_990_000;
    const ESCROW_CODE = '0x6000';
    const H1 = '0x' + '12'.repeat(32);
    const hexOf = b => Buffer.from(b).toString('hex');
    const fromHex = v => new Uint8Array(Buffer.from(v.replace(/^0x/, ''), 'hex'));
    const rawReg = structuredClone(registryJSON);
    rawReg.networks[0].deployments[0].runtime.keccak256 = hexOf(keccak256(fromHex(ESCROW_CODE)));
    const encoded = new TextEncoder().encode(JSON.stringify(rawReg));
    const registry = new RegistryService();
    assert.equal((await registry.load(encoded, createHash('sha256').update(encoded).digest('hex'))).ok, true);
    const vector = vectors.vectors.find(row => row.role === 'seller' && row.assetKind === 'native');
    const makeEoa = () => ({
      terms: { ...scenario.sets.native.terms }, role: 'seller',
      signerMessagingKey: vector.binding.ownMessagingKey, counterpartyMessagingKey: vector.binding.counterpartyMessagingKey,
      nowSeconds: String(NOW), envelopeExpiresAtSeconds: String(NOW + 6000),
      binding: { ...vector.binding }, termsSignature: fromHex(vector.termsSignature), bindingSignature: fromHex(vector.bindingSignature),
    });

    const origErrNameDesc = Object.getOwnPropertyDescriptor(Error.prototype, 'name');
    Object.defineProperty(Error.prototype, 'name', { value: 'FrozenError', writable: false, configurable: true });
    Object.defineProperty(Object.prototype, 'code', { get() { return 'FORGED'; }, set() { throw new Error('code setter'); }, configurable: true });

    const rLen3 = await verifyEvmAgreementBundle(len3, { isCurrent: () => true });
    const rBad = await verifyEvmAgreementBundle({ extra: 1 }, { isCurrent: () => true });
    delete Object.prototype.code;
    Object.defineProperty(Error.prototype, 'name', origErrNameDesc);
    assert.equal(rLen3.ok, false);
    assert.equal(rLen3.error.code, 'LIMIT_EXCEEDED');
    assert.equal(rBad.ok, false);
    assert.equal(rBad.error.code, 'INVALID_INPUT');

    // MEDIUM-2: throwing setTimeout and clearTimeout must never reject, hang, or leak listeners/slots
    let unhandled = 0;
    process.on('unhandledRejection', () => { unhandled++; });

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const v = createPeerAcceptanceVerifier({
      registry,
      timeoutMs: 250,
      request: async ({ method, params = [] }) => {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_getBlockByNumber') {
          return params[0] === '0x0'
            ? { number: '0x0', hash: rawReg.networks[0].genesisHash, timestamp: '0x0' }
            : { number: '0x10', hash: H1, timestamp: '0x' + NOW.toString(16) };
        }
        if (method === 'eth_getCode') return params[0] === rawReg.networks[0].deployments[0].address ? ESCROW_CODE : '0x';
        return '0x0';
      },
    });
    const ctrl = new AbortController();
    globalThis.setTimeout = () => { throw new Error('no timer'); };
    const noTimerRes = await v.verify(makeEoa(), ctrl.signal);
    globalThis.setTimeout = origSetTimeout;
    assert.deepEqual(noTimerRes, { ok: false, code: 'UNAVAILABLE' });
    assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0);

    globalThis.clearTimeout = () => { throw new Error('bad clearTimeout'); };
    const badClearRes = await v.verify(makeEoa());
    globalThis.clearTimeout = origClearTimeout;
    assert.equal(badClearRes.ok, true);
    // Let the uncancelled 250ms timer fire to confirm no unhandled rejection or crash occurs
    await new Promise(r => origSetTimeout(r, 300));
    assert.equal(unhandled, 0, 'must emit zero unhandled rejections');
    v.dispose();
  `);
});


