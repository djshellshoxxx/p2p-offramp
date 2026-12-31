import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RegistryService } from '../src/registry.ts';
import { reviewTermsBytes, reviewTermsDocument, TERMS_REVIEW_FORMAT } from '../src/terms-review.ts';
import { encodeCapabilities, encodePrivateAgreement } from '../src/trade-terms.ts';

const REGISTER_TSX_PATH = fileURLToPath(new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url));
const TERMS_REVIEW_URL = new URL('../src/terms-review.ts', import.meta.url).href;
const REGISTRY_URL = new URL('../src/registry.ts', import.meta.url).href;
const TRADE_TERMS_URL = new URL('../src/trade-terms.ts', import.meta.url).href;

function runIsolatedSubprocess(script) {
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '--import', REGISTER_TSX_PATH, '-e', script],
    { encoding: 'utf8', timeout: 15_000 },
  );
  return JSON.parse(stdout.trim());
}

const sha256 = async bytes => new Uint8Array(createHash('sha256').update(bytes).digest()).buffer;
const registryData = {
  version: 1,
  releaseId: 'fixture-0001',
  networks: [{
    id: 'local-evm',
    chain: 'evm',
    chainIdentity: '31337',
    genesisHash: `0x${'ab'.repeat(32)}`,
    endpoints: [{ id: 'local', url: 'http://127.0.0.1:8545/' }],
    finality: { kind: 'evm-finalized-tag' },
    assets: [
      { id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
      { id: 'unlisted-erc20', kind: 'erc20', address: `0x${'33'.repeat(20)}`, decimals: 6, transferPolicy: 'exact-transfer' },
    ],
    deployments: [{
      id: 'escrow-v1',
      address: `0x${'22'.repeat(20)}`,
      protocolVersion: 1,
      artifactSha256: 'a'.repeat(64),
      runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
      supportedAssetIds: ['native'],
    }],
    environment: 'local',
  }],
};

async function makeDoc(assetKind = 'native', asset = `0x${'00'.repeat(20)}`) {
  const privateAgreement = {
    v: 1,
    orderId: 'a1'.repeat(32),
    revision: '1',
    fiatCurrency: 'USD',
    fiatMinorUnits: '5000',
    fiatScale: 2,
    paymentInstructions: 'Bank transfer memo 123',
    capabilities: [],
    agreementSalt: 'b2'.repeat(32),
  };
  const privBytes = encodePrivateAgreement(privateAgreement);
  const capBytes = encodeCapabilities([]);
  const privateAgreementHash = createHash('sha256').update(privBytes).digest('hex');
  const capabilitiesHash = createHash('sha256').update(capBytes).digest('hex');
  return {
    format: TERMS_REVIEW_FORMAT,
    terms: {
      orderId: 'a1'.repeat(32),
      revision: '1',
      networkId: 'local-evm',
      deploymentId: 'escrow-v1',
      seller: `0x${'11'.repeat(20)}`,
      buyer: `0x${'44'.repeat(20)}`,
      assetKind,
      asset,
      amountBaseUnits: '1000000000000000000',
      privateAgreementHash,
      capabilitiesHash,
      sellerNonce: 'c3'.repeat(32),
      acceptBeforeSeconds: '2000',
      escrowExpirySeconds: '10000',
    },
    privateAgreement,
  };
}

test('terms-review.ts defeats SAB/detached inputs, detached digest buffers, sha256 this-leak, and Array.includes unsupported-asset bypass', async () => {
  const regBytes = new TextEncoder().encode(JSON.stringify(registryData));
  const reg = new RegistryService();
  assert.equal((await reg.load(regBytes, createHash('sha256').update(regBytes).digest('hex'))).ok, true);

  const doc = await makeDoc();
  const docBytes = new TextEncoder().encode(JSON.stringify(doc));

  // 1. SharedArrayBuffer (small and oversized) MUST fail with MALFORMED (not TOO_LARGE or ok)
  const sabSmall = new Uint8Array(new SharedArrayBuffer(docBytes.length));
  sabSmall.set(docBytes);
  assert.deepEqual(await reviewTermsBytes(reg, sabSmall, sha256), { ok: false, code: 'MALFORMED' });
  const sabHuge = new Uint8Array(new SharedArrayBuffer(70_000));
  assert.deepEqual(await reviewTermsBytes(reg, sabHuge, sha256), { ok: false, code: 'MALFORMED' });

  // 2. Detached digest ArrayBuffer MUST fail cleanly with UNAVAILABLE
  const detachedDigest = async () => {
    const ab = new ArrayBuffer(32);
    ab.transfer();
    return ab;
  };
  assert.deepEqual(await reviewTermsDocument(reg, doc, detachedDigest), { ok: false, code: 'UNAVAILABLE' });

  // 3. sha256 receives undefined `this` and its owned buffer copy is zeroed after digest
  let seenThis = 'unset';
  let seenCopy = null;
  const resZero = await reviewTermsDocument(reg, doc, async function (buf) {
    seenThis = this;
    seenCopy = buf;
    return sha256(buf);
  });
  assert.equal(resZero.ok, true);
  assert.equal(seenThis, undefined);
  assert.ok(seenCopy.every(b => b === 0), 'owned digest input buffer must be zeroed');

  // 4. Isolated subprocess: Step 4 canonicalTerms under RegExp.prototype.test = () => true, and Steps 6-10 under Array/String/Number/Function/Symbol.hasInstance tampering
  const unlistedDoc = await makeDoc('erc20', `0x${'33'.repeat(20)}`);
  const badOrderDoc = await makeDoc();
  badOrderDoc.terms.orderId = 'ZZ'.repeat(32);
  const badNetDoc = await makeDoc();
  badNetDoc.terms.networkId = '../escape';
  const badAmountDoc = await makeDoc();
  badAmountDoc.terms.amountBaseUnits = '01';
  const sub = runIsolatedSubprocess(`
    import { createHash } from 'node:crypto';
    import { RegistryService } from ${JSON.stringify(REGISTRY_URL)};
    import { reviewTermsBytes, reviewTermsDocument } from ${JSON.stringify(TERMS_REVIEW_URL)};
    const regBytes = new TextEncoder().encode(${JSON.stringify(JSON.stringify(registryData))});
    const reg = new RegistryService();
    await reg.load(regBytes, createHash('sha256').update(regBytes).digest('hex'));
    const net = reg.network('local-evm');
    const dep = reg.deployment('local-evm', 'escrow-v1');
    const lookup = {
      network: id => (id === 'local-evm' ? net : null),
      deployment: (n, d) => (n === 'local-evm' && d === 'escrow-v1' ? dep : null),
    };
    const sha256 = async b => new Uint8Array(createHash('sha256').update(b).digest()).buffer;
    const validDoc = ${JSON.stringify(doc)};
    const unlistedDoc = ${JSON.stringify(unlistedDoc)};
    const badOrderDoc = ${JSON.stringify(badOrderDoc)};
    const badNetDoc = ${JSON.stringify(badNetDoc)};
    const badAmountDoc = ${JSON.stringify(badAmountDoc)};

    // Phase A: Step 4 canonicalTerms under RegExp.test / String.includes / BigInt.toString / Array.every tampering
    const step4Patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
      [String.prototype, 'includes', { value: () => false, configurable: true, writable: true }],
      [BigInt.prototype, 'toString', { value: () => '999999999999999999999999', configurable: true, writable: true }],
    ];
    const saved4 = [];
    for (let i = 0; i < step4Patches.length; i++) {
      const p = step4Patches[i];
      saved4[i] = [p[0], p[1], Object.getOwnPropertyDescriptor(p[0], p[1])];
      Object.defineProperty(p[0], p[1], p[2]);
    }
    let badOrderRes, badNetRes, badAmountRes;
    try {
      badOrderRes = await reviewTermsDocument(lookup, badOrderDoc, sha256);
      badNetRes = await reviewTermsDocument(lookup, badNetDoc, sha256);
      badAmountRes = await reviewTermsDocument(lookup, badAmountDoc, sha256);
    } finally {
      for (let i = saved4.length - 1; i >= 0; i--) {
        const s = saved4[i];
        if (s[2]) Object.defineProperty(s[0], s[1], s[2]); else delete s[0][s[1]];
      }
    }

    // Phase B: reviewTermsBytes, digestHex, asset allowlist, and capabilities mapping under Array/String/Number/Function/Symbol.hasInstance tampering
    const patches = [
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'find', { value: () => { throw new Error('tampered find'); }, configurable: true, writable: true }],
      [Array.prototype, 'map', { value: () => { throw new Error('tampered map'); }, configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => '00'.repeat(32), configurable: true, writable: true }],
      [String.prototype, 'padStart', { value: () => 'ff', configurable: true, writable: true }],
      [Number.prototype, 'toString', { value: () => '00', configurable: true, writable: true }],
      [Function.prototype, 'call', { value: () => { throw new Error('tampered call'); }, configurable: true, writable: true }],
      [Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
      [ArrayBuffer, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
    ];
    const saved = [];
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      saved[i] = [p[0], p[1], Object.getOwnPropertyDescriptor(p[0], p[1])];
    }
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      Object.defineProperty(p[0], p[1], p[2]);
    }
    let okDoc, unlistedRes, badBytesRes;
    try {
      unlistedRes = await reviewTermsDocument(lookup, unlistedDoc, sha256);
      badBytesRes = await reviewTermsBytes(lookup, { byteLength: 2 }, sha256);
      okDoc = await reviewTermsDocument(lookup, validDoc, sha256);
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const s = saved[i];
        if (s[2]) Object.defineProperty(s[0], s[1], s[2]); else delete s[0][s[1]];
      }
    }
    process.stdout.write(JSON.stringify({
      badOrderCode: badOrderRes.ok ? 'BYPASSED' : badOrderRes.code,
      badNetCode: badNetRes.ok ? 'BYPASSED' : badNetRes.code,
      badAmountCode: badAmountRes.ok ? 'BYPASSED' : badAmountRes.code,
      unlistedCode: unlistedRes.ok ? 'BYPASSED' : unlistedRes.code,
      badBytesCode: badBytesRes.ok ? 'BYPASSED' : badBytesRes.code,
      okDoc: okDoc.ok,
    }));
  `);
  assert.deepEqual(sub, {
    badOrderCode: 'INVALID_TERMS',
    badNetCode: 'INVALID_TERMS',
    badAmountCode: 'INVALID_TERMS',
    unlistedCode: 'UNSUPPORTED_ASSET',
    badBytesCode: 'MALFORMED',
    okDoc: true,
  });
});

test('Round 2 terms-review hardening: Promise.then, sparse capabilities smuggling, missing-cap precedence, non-array registry, non-empty capabilities mapping, and agreementBytes zeroization', async () => {
  const regBytes = new TextEncoder().encode(JSON.stringify(registryData));
  const reg = new RegistryService();
  assert.equal((await reg.load(regBytes, createHash('sha256').update(regBytes).digest('hex'))).ok, true);

  // Low #14: missing capabilities key + v: 2 MUST return INVALID_AGREEMENT (key set beats v)
  const missingCapDoc = await makeDoc();
  missingCapDoc.privateAgreement.v = 2;
  delete missingCapDoc.privateAgreement.capabilities;
  assert.deepEqual(await reviewTermsDocument(reg, missingCapDoc, sha256), { ok: false, code: 'INVALID_AGREEMENT' });

  // Low #15: faulty custom RegistryLookup returning string supportedAssetIds MUST return UNSUPPORTED_ASSET
  const baseDoc = await makeDoc();
  const net = reg.network('local-evm');
  const dep = reg.deployment('local-evm', 'escrow-v1');
  const stringSupportedLookup = {
    network: () => ({ ...net, assets: [{ id: 'n', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }] }),
    deployment: () => ({ ...dep, supportedAssetIds: 'not-an-array' }),
  };
  assert.deepEqual(await reviewTermsDocument(stringSupportedLookup, baseDoc, sha256), { ok: false, code: 'UNSUPPORTED_ASSET' });

  // Isolated subprocess: High #4 (zeroize agreementBytes on AGREEMENT_MISMATCH), High #5 (Promise.prototype.then in reviewTermsBytes),
  // Medium #9 (sparse capabilities + Array.prototype[0] smuggling), non-empty capabilities mapping under Array.prototype.map tampering
  const cap = { id: 'cap-alpha', version: '1', policyHash: 'ab'.repeat(32) };
  const capDoc = await makeDoc();
  capDoc.privateAgreement.capabilities = [cap];
  capDoc.terms.privateAgreementHash = createHash('sha256').update(encodePrivateAgreement(capDoc.privateAgreement)).digest('hex');
  capDoc.terms.capabilitiesHash = createHash('sha256').update(encodeCapabilities([cap])).digest('hex');

  const res = runIsolatedSubprocess(`
    import { createHash } from 'node:crypto';
    import { RegistryService } from ${JSON.stringify(REGISTRY_URL)};
    import { reviewTermsBytes, reviewTermsDocument } from ${JSON.stringify(TERMS_REVIEW_URL)};
    const regBytes = new TextEncoder().encode(${JSON.stringify(JSON.stringify(registryData))});
    const reg = new RegistryService();
    await reg.load(regBytes, createHash('sha256').update(regBytes).digest('hex'));
    const net = reg.network('local-evm');
    const dep = reg.deployment('local-evm', 'escrow-v1');
    const lookup = {
      network: id => (id === 'local-evm' ? net : null),
      deployment: (n, d) => (n === 'local-evm' && d === 'escrow-v1' ? dep : null),
    };
    const sha256 = async b => new Uint8Array(createHash('sha256').update(b).digest()).buffer;
    const baseDoc = ${JSON.stringify(baseDoc)};
    const capDoc = ${JSON.stringify(capDoc)};

    // High #4: agreementBytes allocated during encodePrivateAgreement must be zeroed even on AGREEMENT_MISMATCH
    const mismatchDoc = structuredClone(baseDoc);
    mismatchDoc.privateAgreement.paymentInstructions = 'SECRET_IBAN_12345';
    mismatchDoc.terms.revision = '2';
    const capturedBuffers = [];
    const NativeU8 = globalThis.Uint8Array;
    globalThis.Uint8Array = new Proxy(NativeU8, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget);
        if (inst.byteLength >= 32) capturedBuffers.push(inst);
        return inst;
      },
    });
    let mismatchRes;
    try {
      mismatchRes = await reviewTermsDocument(lookup, mismatchDoc, sha256);
    } finally {
      globalThis.Uint8Array = NativeU8;
    }
    const secretNeedle = new TextEncoder().encode('SECRET_IBAN_12345');
    const containsNeedle = (buf) => {
      for (let i = 0; i <= buf.length - secretNeedle.length; i++) {
        let match = true;
        for (let j = 0; j < secretNeedle.length; j++) if (buf[i + j] !== secretNeedle[j]) { match = false; break; }
        if (match) return true;
      }
      return false;
    };
    const secretLeakedOnMismatch = capturedBuffers.some(containsNeedle);

    // High #5: Promise.prototype.then MUST NOT be invoked by reviewTermsBytes
    let thenHits = 0;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    Object.defineProperty(Promise.prototype, 'then', {
      configurable: true,
      writable: true,
      value(...args) { thenHits++; return origThenDesc.value.apply(this, args); },
    });
    let bytesRes;
    try {
      bytesRes = await reviewTermsBytes(lookup, new TextEncoder().encode(JSON.stringify(baseDoc)), sha256);
    } finally {
      Object.defineProperty(Promise.prototype, 'then', origThenDesc);
    }

    // Medium #9: sparse capabilities array MUST NOT inherit from Array.prototype[0]
    const sparseDoc = structuredClone(capDoc);
    sparseDoc.privateAgreement.capabilities = new Array(1);
    Object.defineProperty(Array.prototype, 0, {
      configurable: true,
      writable: true,
      value: ${JSON.stringify(cap)},
    });
    let sparseRes;
    try {
      sparseRes = await reviewTermsDocument(lookup, sparseDoc, sha256);
    } finally {
      delete Array.prototype[0];
    }

    // Non-empty capabilities mapping under Array.prototype.map tampering
    const origMapDesc = Object.getOwnPropertyDescriptor(Array.prototype, 'map');
    Object.defineProperty(Array.prototype, 'map', {
      configurable: true,
      writable: true,
      value() { throw new Error('tampered map'); },
    });
    let capDocRes;
    try {
      capDocRes = await reviewTermsDocument(lookup, capDoc, sha256);
    } finally {
      Object.defineProperty(Array.prototype, 'map', origMapDesc);
    }

    process.stdout.write(JSON.stringify({
      mismatchCode: mismatchRes.ok ? 'BYPASSED' : mismatchRes.code,
      secretLeakedOnMismatch,
      bytesOk: bytesRes.ok,
      thenHits,
      sparseCode: sparseRes.ok ? 'BYPASSED' : sparseRes.code,
      capDocOk: capDocRes.ok,
      capIds: capDocRes.ok ? capDocRes.value.unsupportedCapabilities : null,
    }));
  `);
  assert.deepEqual(res, {
    mismatchCode: 'AGREEMENT_MISMATCH',
    secretLeakedOnMismatch: false,
    bytesOk: true,
    thenHits: 0,
    sparseCode: 'INVALID_AGREEMENT',
    capDocOk: true,
    capIds: ['cap-alpha'],
  });
});

