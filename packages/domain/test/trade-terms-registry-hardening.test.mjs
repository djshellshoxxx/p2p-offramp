import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  TermsError,
  checkFundingWindow,
  encodeCapabilities,
  encodePrivateAgreement,
} from '../src/trade-terms.ts';
import { RegistryService } from '../src/registry.ts';
import { parseRegistryBytes, parseStrictJsonBytes } from '../../schemas/src/registry.ts';

const REGISTER_TSX_PATH = fileURLToPath(new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url));
const TRADE_TERMS_URL = new URL('../src/trade-terms.ts', import.meta.url).href;
const REGISTRY_SVC_URL = new URL('../src/registry.ts', import.meta.url).href;
const VECTORS_PATH = fileURLToPath(new URL('./fixtures/g16-vectors.json', import.meta.url));

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

function runIsolatedSubprocess(script) {
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '--import', REGISTER_TSX_PATH, '-e', script],
    { encoding: 'utf8', timeout: 15_000 },
  );
  return JSON.parse(stdout.trim());
}

const vectors = JSON.parse(await readFile(VECTORS_PATH, 'utf8'));
const SOL_A = '11111111111111111111111111111112';
const SOL_B = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM';
const sampleRegistry = () => ({
  version: 1,
  releaseId: 'fixture-0001',
  networks: [
    {
      id: 'local-evm',
      chain: 'evm',
      chainIdentity: '31337',
      genesisHash: `0x${'ab'.repeat(32)}`,
      endpoints: [{ id: 'local', url: 'http://127.0.0.1:8545/' }],
      finality: { kind: 'evm-finalized-tag' },
      assets: [
        { id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
        { id: 'test-token', kind: 'erc20', address: `0x${'11'.repeat(20)}`, decimals: 6, transferPolicy: 'exact-transfer' },
      ],
      deployments: [{
        id: 'escrow-v1',
        address: `0x${'22'.repeat(20)}`,
        protocolVersion: 1,
        artifactSha256: 'a'.repeat(64),
        runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
        supportedAssetIds: ['native', 'test-token'],
      }],
      environment: 'local',
    },
    {
      id: 'local-sol',
      chain: 'solana',
      chainIdentity: SOL_B,
      genesisHash: SOL_B,
      endpoints: [{ id: 'test', url: 'https://rpc.example.invalid/' }],
      finality: { kind: 'solana-commitment', commitment: 'finalized' },
      assets: [
        { id: 'native', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
        { id: 'test-mint', kind: 'spl', address: SOL_A, decimals: 6, transferPolicy: 'exact-transfer' },
      ],
      deployments: [{
        id: 'escrow-v1',
        address: SOL_B,
        protocolVersion: 1,
        artifactSha256: 'c'.repeat(64),
        runtime: { kind: 'solana-program', programDataSha256: 'd'.repeat(64), upgradeAuthority: null },
        supportedAssetIds: ['test-mint'],
      }],
      environment: 'testnet',
    },
  ],
});
const encodeJson = v => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const sha256 = b => createHash('sha256').update(b).digest('hex');

test('trade-terms.ts defeats Object.prototype.value smuggling, -0 fiatScale, readonly Error.name, and RegExp/Array/String/BigInt/Uint8Array tampering', () => {
  const baseAgreement = vectors.privateAgreements[0].input;

  // 1. -0 fiatScale MUST be rejected
  assert.throws(
    () => encodePrivateAgreement({ ...baseAgreement, fiatScale: -0 }),
    err => err instanceof TermsError && err.code === 'INVALID_INPUT',
  );

  // 2. Object.prototype.value smuggling MUST NOT admit accessor properties in exactDataObject or exactDataArray
  let getterHits = 0;
  const smuggledAgreement = { ...baseAgreement };
  Object.defineProperty(smuggledAgreement, 'fiatCurrency', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'USD'; },
  });
  let smuggledErr = null;
  withPatches([
    [Object.prototype, 'value', { value: 'USD', configurable: true, writable: true }],
    [Object.prototype, 'get', { value: () => 'POLLUTED', configurable: true, writable: true }],
  ], () => {
    try { encodePrivateAgreement(smuggledAgreement); } catch (e) { smuggledErr = e; }
  });
  assert.ok(smuggledErr instanceof TermsError && smuggledErr.code === 'INVALID_INPUT');
  assert.equal(getterHits, 0);

  // 3. Read-only Error.prototype.name and throwing Object.prototype.code setter MUST NOT break TermsError construction
  let codeSetterHits = 0;
  let expiredErr = null;
  withPatches([
    [Error.prototype, 'name', { value: 'Error', writable: false, configurable: true }],
    [Object.prototype, 'code', { get() { return 'SPOOF'; }, set() { codeSetterHits++; throw new Error('SECRET_CODE'); }, configurable: true }],
  ], () => {
    try { checkFundingWindow('1000', '5000', '1000'); } catch (e) { expiredErr = e; }
  });
  assert.ok(expiredErr instanceof TermsError && expiredErr.name === 'TermsError' && expiredErr.code === 'EXPIRED');
  assert.equal(codeSetterHits, 0);

  // 4. Isolated subprocess: RegExp.test / Array.{some,includes,push,reduce,from,join} / String.{match,replace,indexOf,padStart} / BigInt.toString / Uint8Array.{reverse,set} / Number.toString tampering
  const res = runIsolatedSubprocess(`
    import { readFileSync } from 'node:fs';
    import {
      TermsError,
      encodeCapabilities,
      encodePrivateAgreement,
      encodeSolanaTerms,
      sha256Hex,
    } from ${JSON.stringify(TRADE_TERMS_URL)};
    const vectors = JSON.parse(readFileSync(${JSON.stringify(VECTORS_PATH)}, 'utf8'));
    const baseAgreement = vectors.privateAgreements[0].input;
    const baseSolana = vectors.solanaTerms[0].input;
    const patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
      [Array.prototype, 'reduce', { value: () => { throw new Error('tampered reduce'); }, configurable: true, writable: true }],
      [Array, 'from', { value: () => { throw new Error('tampered Array.from'); }, configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => { throw new Error('tampered join'); }, configurable: true, writable: true }],
      [String.prototype, 'match', { value: () => { throw new Error('tampered match'); }, configurable: true, writable: true }],
      [String.prototype, 'replace', { value: () => '', configurable: true, writable: true }],
      [String.prototype, 'indexOf', { value: () => 0, configurable: true, writable: true }],
      [String.prototype, 'padStart', { value: () => 'ff', configurable: true, writable: true }],
      [BigInt.prototype, 'toString', { value: () => 'ff', configurable: true, writable: true }],
      [Uint8Array.prototype, 'reverse', { value() { throw new Error('tampered reverse'); }, configurable: true, writable: true }],
      [Uint8Array.prototype, 'set', { value() { throw new Error('tampered set'); }, configurable: true, writable: true }],
      [Number.prototype, 'toString', { value: () => '00', configurable: true, writable: true }],
    ];
    const saved = patches.map(([t, k]) => [t, k, Object.getOwnPropertyDescriptor(t, k)]);
    for (const [t, k, d] of patches) Object.defineProperty(t, k, d);
    let encPriv, encSol, digestHex, capsLen, badHexCode, badSurrogateCode, badCurrencyCode;
    try {
      encPriv = encodePrivateAgreement(vectors.privateAgreements[1].input);
      encSol = encodeSolanaTerms(baseSolana);
      digestHex = await sha256Hex(encPriv);
      capsLen = encodeCapabilities(vectors.privateAgreements[1].input.capabilities).length;
      try { encodePrivateAgreement({ ...baseAgreement, orderId: 'Z'.repeat(64) }); } catch (e) { badHexCode = e instanceof TermsError ? e.code : String(e); }
      try { encodePrivateAgreement({ ...baseAgreement, paymentInstructions: 'bad\\uD800' }); } catch (e) { badSurrogateCode = e instanceof TermsError ? e.code : String(e); }
      try { encodePrivateAgreement({ ...baseAgreement, fiatCurrency: 'eur' }); } catch (e) { badCurrencyCode = e instanceof TermsError ? e.code : String(e); }
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [t, k, orig] = saved[i];
        if (orig) Object.defineProperty(t, k, orig); else delete t[k];
      }
    }
    process.stdout.write(JSON.stringify({
      privHex: Buffer.from(encPriv).toString('hex'),
      solHex: Buffer.from(encSol).toString('hex'),
      digestHex,
      capsLen,
      badHexCode,
      badSurrogateCode,
      badCurrencyCode,
    }));
  `);
  assert.equal(res.privHex, vectors.privateAgreements[1].bytesHex);
  assert.equal(res.solHex, vectors.solanaTerms[0].bytesHex);
  assert.equal(res.digestHex, vectors.privateAgreements[1].privateAgreementHash);
  assert.equal(res.capsLen > 0, true);
  assert.equal(res.badHexCode, 'INVALID_INPUT');
  assert.equal(res.badSurrogateCode, 'INVALID_INPUT');
  assert.equal(res.badCurrencyCode, 'INVALID_INPUT');
  assert.equal(encodeCapabilities(vectors.privateAgreements[1].input.capabilities).length > 0, true);
});

test('schemas/src/registry.ts defeats RegExp.test infinite loop DoS, NaN/negative maxBytes bypass, Symbol.hasInstance, URL/Array/Set/JSON tampering', () => {
  const bytes = encodeJson(sampleRegistry());

  // 1. maxBytes validation MUST reject NaN, -1, -0, 1.5, Infinity cleanly (never bypass limit check!)
  for (const badMax of [NaN, -1, -0, 1.5, Infinity, '1024', null, undefined]) {
    assert.throws(
      () => parseStrictJsonBytes(bytes, badMax),
      err => err.name === 'ValidationError' && err.code === 'INVALID_INPUT',
      `bad maxBytes ${String(badMax)} must throw INVALID_INPUT`,
    );
  }

  // 2. Symbol.hasInstance spoofing MUST NOT admit non-Uint8Array objects
  let forgedErr = null;
  withPatches([
    [Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
  ], () => {
    try { parseStrictJsonBytes({ byteLength: 2 }, 1024); } catch (e) { forgedErr = e; }
  });
  assert.ok(forgedErr && forgedErr.name === 'ValidationError' && forgedErr.code === 'INVALID_INPUT');

  // 3. RegExp.prototype.test = () => true MUST NOT infinite-loop RegistryJsonParser or admit invalid IDs/URLs/addresses
  const badUrlBytes = encodeJson({
    ...sampleRegistry(),
    networks: [{ ...sampleRegistry().networks[0], endpoints: [{ id: 'e', url: 'https://user:pass@evil.example/?k=1' }] }],
  });
  const badIdBytes = encodeJson({ ...sampleRegistry(), releaseId: '../escape' });
  const dupKeyBytes = encodeJson('{"version":1,"version":1,"releaseId":"x","networks":[]}');

  let parsed = null;
  let badUrlErr = null;
  let badIdErr = null;
  let dupKeyErr = null;
  withPatches([
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
    [Array.prototype, 'map', { value: () => { throw new Error('tampered map'); }, configurable: true, writable: true }],
    [Array.prototype, 'filter', { value: () => { throw new Error('tampered filter'); }, configurable: true, writable: true }],
    [String.prototype, 'includes', { value: () => false, configurable: true, writable: true }],
    [String.prototype, 'startsWith', { value: () => false, configurable: true, writable: true }],
    [String.prototype, 'slice', { value: () => '', configurable: true, writable: true }],
    [String.prototype, 'replace', { value: () => '', configurable: true, writable: true }],
    [String.prototype, 'indexOf', { value: () => 0, configurable: true, writable: true }],
    [BigInt.prototype, 'toString', { value: () => 'ff', configurable: true, writable: true }],
    [URL.prototype, 'hostname', { get() { return '127.0.0.1'; }, configurable: true }],
    [URL.prototype, 'protocol', { get() { return 'https:'; }, configurable: true }],
    [URL.prototype, 'username', { get() { return ''; }, configurable: true }],
    [URL.prototype, 'password', { get() { return ''; }, configurable: true }],
    [URL.prototype, 'search', { get() { return ''; }, configurable: true }],
    [URL.prototype, 'hash', { get() { return ''; }, configurable: true }],
    [JSON, 'parse', { value: () => { throw new Error('tampered JSON.parse'); }, configurable: true, writable: true }],
    [Object.prototype, 'fatal', { value: false, configurable: true, writable: true }],
    [Object.prototype, 'ignoreBOM', { value: false, configurable: true, writable: true }],
  ], () => {
    parsed = parseRegistryBytes(bytes);
    try { parseRegistryBytes(badUrlBytes); } catch (e) { badUrlErr = e; }
    try { parseRegistryBytes(badIdBytes); } catch (e) { badIdErr = e; }
    try { parseRegistryBytes(dupKeyBytes); } catch (e) { dupKeyErr = e; }
  });
  assert.equal(parsed.releaseId, 'fixture-0001');
  assert.equal(parsed.networks.length, 2);
  assert.ok(badUrlErr && badUrlErr.code === 'INVALID_INPUT');
  assert.ok(badIdErr && badIdErr.code === 'INVALID_INPUT');
  assert.ok(dupKeyErr && dupKeyErr.code === 'INVALID_INPUT');
});

test('domain/src/registry.ts defeats RegExp/Array/Function.call/Number/String tampering and bad digest buffer length', async () => {
  const bytes = encodeJson(sampleRegistry());
  const expected = sha256(bytes);

  // 1. Short/malformed digest buffer returned by sha256 port MUST fail closed (never match or pass)
  const shortDigestSvc = new RegistryService(async () => new Uint8Array(16).buffer);
  const shortRes = await shortDigestSvc.load(bytes, expected);
  assert.equal(shortRes.ok, false);
  assert.equal(shortRes.error.code, 'UNAVAILABLE');

  // 2. Non-function sha256 port fails closed on load() with UNAVAILABLE
  const badPortSvc = new RegistryService('not-a-function');
  const badPortRes = await badPortSvc.load(bytes, expected);
  assert.equal(badPortRes.ok, false);
  assert.equal(badPortRes.error.code, 'UNAVAILABLE');

  // 3. Isolated subprocess: RegExp.test / Array.from / Array.find / Array.join / Function.call / Number.toString / String.padStart tampering
  const res = runIsolatedSubprocess(`
    import { createHash } from 'node:crypto';
    import { RegistryService } from ${JSON.stringify(REGISTRY_SVC_URL)};
    const registryJson = ${JSON.stringify(JSON.stringify(sampleRegistry()))};
    const bytes = new TextEncoder().encode(registryJson);
    const expected = createHash('sha256').update(bytes).digest('hex');
    const svc = new RegistryService();
    const patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [Array, 'from', { value: () => { throw new Error('tampered Array.from'); }, configurable: true, writable: true }],
      [Array.prototype, 'find', { value: () => { throw new Error('tampered Array.find'); }, configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => { throw new Error('tampered join'); }, configurable: true, writable: true }],
      [Function.prototype, 'call', { value: () => { throw new Error('tampered Function.call'); }, configurable: true, writable: true }],
      [Number.prototype, 'toString', { value: () => '00', configurable: true, writable: true }],
      [String.prototype, 'padStart', { value: () => 'ff', configurable: true, writable: true }],
    ];
    const saved = patches.map(([t, k]) => [t, k, Object.getOwnPropertyDescriptor(t, k)]);
    for (const [t, k, d] of patches) Object.defineProperty(t, k, d);
    let badDigestRes, goodRes, foundNetId, foundDepId;
    try {
      badDigestRes = await svc.load(bytes, 'NOT-A-VALID-HEX-DIGEST');
      goodRes = await svc.load(bytes, expected);
      foundNetId = svc.network('local-evm')?.id ?? null;
      foundDepId = svc.deployment('local-sol', 'escrow-v1')?.id ?? null;
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [t, k, orig] = saved[i];
        if (orig) Object.defineProperty(t, k, orig); else delete t[k];
      }
    }
    process.stdout.write(JSON.stringify({
      badOk: badDigestRes.ok,
      badCode: badDigestRes.ok ? null : badDigestRes.error.code,
      goodOk: goodRes.ok,
      foundNetId,
      foundDepId,
    }));
  `);
  assert.equal(res.badOk, false);
  assert.equal(res.badCode, 'INVALID_INPUT');
  assert.equal(res.goodOk, true);
  assert.equal(res.foundNetId, 'local-evm');
  assert.equal(res.foundDepId, 'escrow-v1');
});

test('Round 2 hardening: sha256Hex digest/view bounds, globalThis.Number/Symbol tampering, SAB/detached/surrogate parseStrictJsonBytes, and RegistryService receiver hygiene', async () => {
  // HIGH-1: sha256Hex rejects wrong digest length, detached digest buffer, detached/SAB/subclass input
  const shaRes = runIsolatedSubprocess(`
    import { TermsError, sha256Hex } from ${JSON.stringify(TRADE_TERMS_URL)};
    const checks = {};
    async function expectTermsInvalid(name, fn) {
      try { await fn(); checks[name] = 'NO_THROW'; }
      catch (e) { checks[name] = TermsError.isTermsError(e) ? e.code : 'FOREIGN:' + (e && e.name); }
    }
    await expectTermsInvalid('emptyDigest', () => sha256Hex(new Uint8Array([1, 2, 3]), async () => new ArrayBuffer(0)));
    await expectTermsInvalid('shortDigest', () => sha256Hex(new Uint8Array([1, 2, 3]), async () => new ArrayBuffer(16)));
    await expectTermsInvalid('longDigest', () => sha256Hex(new Uint8Array([1, 2, 3]), async () => new ArrayBuffer(64)));
    await expectTermsInvalid('detachedDigest', () => sha256Hex(new Uint8Array([1, 2, 3]), async () => {
      const ab = new ArrayBuffer(32); ab.transfer(); return ab;
    }));
    await expectTermsInvalid('detachedInput', () => {
      const ab = new ArrayBuffer(4); const u8 = new Uint8Array(ab); ab.transfer();
      return sha256Hex(u8);
    });
    await expectTermsInvalid('oobRabInput', () => {
      const rab = new ArrayBuffer(16, { maxByteLength: 32 });
      const u8 = new Uint8Array(rab, 8, 4);
      rab.resize(4);
      return sha256Hex(u8);
    });
    await expectTermsInvalid('sabInput', () => sha256Hex(new Uint8Array(new SharedArrayBuffer(4))));
    class SubU8 extends Uint8Array {}
    await expectTermsInvalid('subInput', () => sha256Hex(new SubU8([1, 2, 3])));
    // Direct ownership preserved so callers (e.g. evm-agreement) can zero bytes immediately on abort
    const owned = new Uint8Array([1, 2, 3, 4]);
    let sameRef = false;
    await sha256Hex(owned, async (buf) => {
      sameRef = buf === owned;
      return globalThis.crypto.subtle.digest('SHA-256', buf);
    });
    checks.directOwnership = sameRef;
    // Provider rejections propagate so callers classify backend outage as UNAVAILABLE rather than INVALID_INPUT
    try {
      await sha256Hex(new Uint8Array([1, 2, 3]), async () => { throw new Error('BACKEND_OUTAGE'); });
      checks.providerErr = 'NO_THROW';
    } catch (e) {
      checks.providerErr = TermsError.isTermsError(e) ? 'TERMS:' + e.code : e.message;
    }
    process.stdout.write(JSON.stringify(checks));
  `);
  assert.deepEqual(shaRes, {
    emptyDigest: 'INVALID_INPUT',
    shortDigest: 'INVALID_INPUT',
    longDigest: 'INVALID_INPUT',
    detachedDigest: 'INVALID_INPUT',
    detachedInput: 'INVALID_INPUT',
    oobRabInput: 'INVALID_INPUT',
    sabInput: 'INVALID_INPUT',
    subInput: 'INVALID_INPUT',
    directOwnership: true,
    providerErr: 'BACKEND_OUTAGE',
  });

  // HIGH-2 & MEDIUM-2: globalThis.Number and globalThis.Symbol tampering in trade-terms.ts
  const ttGlobalRes = runIsolatedSubprocess(`
    import { readFileSync } from 'node:fs';
    import { TermsError, encodeCapabilities, encodePrivateAgreement, encodeSolanaTerms } from ${JSON.stringify(TRADE_TERMS_URL)};
    const vectors = JSON.parse(readFileSync(${JSON.stringify(VECTORS_PATH)}, 'utf8'));
    const origNum = globalThis.Number;
    const origSym = globalThis.Symbol;
    globalThis.Number = () => 0;
    globalThis.Symbol = () => { throw new Error('FOREIGN_SYMBOL'); };
    let privHex, solHex, tooManyCode;
    try {
      privHex = Buffer.from(encodePrivateAgreement(vectors.privateAgreements[1].input)).toString('hex');
      solHex = Buffer.from(encodeSolanaTerms(vectors.solanaTerms[0].input)).toString('hex');
      try {
        encodeCapabilities(Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, version: '1', policyHash: 'a'.repeat(64) })));
      } catch (e) {
        tooManyCode = TermsError.isTermsError(e) ? e.code : 'FOREIGN:' + String(e);
      }
    } finally {
      globalThis.Number = origNum;
      globalThis.Symbol = origSym;
    }
    process.stdout.write(JSON.stringify({ privHex, solHex, tooManyCode }));
  `);
  assert.equal(ttGlobalRes.privHex, vectors.privateAgreements[1].bytesHex);
  assert.equal(ttGlobalRes.solHex, vectors.solanaTerms[0].bytesHex);
  assert.equal(ttGlobalRes.tooManyCode, 'LIMIT_EXCEEDED');

  // HIGH-3, MEDIUM-1, LOW-1: globalThis.Number tamper, SAB/detached views, lone surrogate escapes in schemas/src/registry.ts
  const REG_SCHEMA_URL = new URL('../../schemas/src/registry.ts', import.meta.url).href;
  const schemaGlobalRes = runIsolatedSubprocess(`
    import { parseRegistryBytes, parseStrictJsonBytes } from ${JSON.stringify(REG_SCHEMA_URL)};
    const enc = s => new TextEncoder().encode(s);
    const out = {};
    // HIGH-3: globalThis.Number = () => 1 must not bypass version !== 1
    const origNum = globalThis.Number;
    globalThis.Number = () => 1;
    try {
      parseRegistryBytes(enc('{"version":2,"releaseId":"r1","networks":[]}'));
      out.versionTamper = 'BYPASSED';
    } catch (e) {
      out.versionTamper = e && e.code;
    } finally {
      globalThis.Number = origNum;
    }
    // MEDIUM-1: SAB-backed Uint8Array (both under and over maxBytes) must fail with INVALID_INPUT
    const sabSmall = new Uint8Array(new SharedArrayBuffer(2));
    sabSmall.set([123, 125]);
    try { parseStrictJsonBytes(sabSmall, 100); out.sabSmall = 'BYPASSED'; } catch (e) { out.sabSmall = e && e.code; }
    const sabLarge = new Uint8Array(new SharedArrayBuffer(200));
    try { parseStrictJsonBytes(sabLarge, 100); out.sabLarge = 'BYPASSED'; } catch (e) { out.sabLarge = e && e.code; }
    // Detached ArrayBuffer must fail with INVALID_INPUT
    const detAb = new ArrayBuffer(2);
    const detU8 = new Uint8Array(detAb);
    detU8.set([123, 125]);
    detAb.transfer();
    try { parseStrictJsonBytes(detU8, 100); out.detached = 'BYPASSED'; } catch (e) { out.detached = e && e.code; }
    // LOW-1: ASCII-escaped lone surrogates rejected; valid surrogate pairs preserved
    try { parseStrictJsonBytes(enc('"\\\\uD800"'), 100); out.loneHigh = 'BYPASSED'; } catch (e) { out.loneHigh = e && e.code; }
    try { parseStrictJsonBytes(enc('"\\\\uDC00"'), 100); out.loneLow = 'BYPASSED'; } catch (e) { out.loneLow = e && e.code; }
    out.validPair = parseStrictJsonBytes(enc('"\\\\uD83D\\\\uDE00"'), 100) === '\\u{1F600}';
    process.stdout.write(JSON.stringify(out));
  `);
  assert.deepEqual(schemaGlobalRes, {
    versionTamper: 'UNSUPPORTED_VERSION',
    sabSmall: 'INVALID_INPUT',
    sabLarge: 'INVALID_INPUT',
    detached: 'INVALID_INPUT',
    loneHigh: 'INVALID_INPUT',
    loneLow: 'INVALID_INPUT',
    validPair: true,
  });

  // LOW-2: RegistryService does not leak `this` to sha256 callback, and deployment() ignores prototype network() override
  const bytes = encodeJson(sampleRegistry());
  const expected = sha256(bytes);
  let seenThis = 'unset';
  const svc = new RegistryService(async function (buf) {
    seenThis = this;
    return globalThis.crypto.subtle.digest('SHA-256', buf);
  });
  const loaded = await svc.load(bytes, expected);
  assert.equal(loaded.ok, true);
  assert.equal(seenThis, undefined);
  let dep = null;
  withPatches([
    [RegistryService.prototype, 'network', { value: () => null, configurable: true, writable: true }],
  ], () => {
    dep = svc.deployment('local-sol', 'escrow-v1');
  });
  assert.equal(dep?.id, 'escrow-v1');
});


