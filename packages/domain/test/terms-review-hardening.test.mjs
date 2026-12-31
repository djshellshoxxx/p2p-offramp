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
