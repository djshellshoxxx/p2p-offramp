import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noQrAuthority, readPublicEnvelope, sha256, upload } from '../lib/qr-browser-fixture.mjs';
import {
  acknowledgeManualRisk,
  idleLocalnetBrowser,
  startLocalnetBrowserFixture,
  waitLocalnetBrowser,
} from '../lib/localnet-browser-fixture.mjs';
import { waitSolanaBrowser } from '../lib/solana-localnet-browser-fixture.mjs';
import {
  decodeCanonicalSolanaWire,
  readRegularFileNoFollow,
  shieldNonThenable,
  stringifySafe,
} from '../lib/browser-fixture-primitives.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const QR_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/qr-browser-fixture.mjs')).href;
const LOCALNET_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/localnet-browser-fixture.mjs')).href;
const SOLANA_FIXTURE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/solana-localnet-browser-fixture.mjs')).href;
const PRIMITIVES_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/lib/browser-fixture-primitives.mjs')).href;

function runIsolated(scriptBody) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: tmpdir(),
    env: process.env,
    encoding: 'utf8',
    timeout: 25000,
  });
  return JSON.parse(out.trim());
}

function assertNonConfigurablePromiseCtor(p) {
  const desc = Object.getOwnPropertyDescriptor(p, 'constructor');
  assert.ok(desc, 'returned promise must define own constructor');
  assert.equal(desc.value, Promise);
  assert.equal(desc.writable, false);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.configurable, false);
  assert.throws(() => Object.defineProperty(p, 'constructor', { value: function Fake() {} }), TypeError);
}

const trapProxy = new Proxy({}, {
  get() { throw Error('PROXY_GET_TRAP'); },
  has() { throw Error('PROXY_HAS_TRAP'); },
  getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
});

const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
function encodeBase45(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const v = (bytes[i] << 8) | bytes[i + 1];
      const e = Math.floor(v / 2025);
      const rem = v % 2025;
      const d = Math.floor(rem / 45);
      const c = rem % 45;
      out += BASE45_ALPHABET[c] + BASE45_ALPHABET[d] + BASE45_ALPHABET[e];
    } else {
      const v = bytes[i];
      const d = Math.floor(v / 45);
      const c = v % 45;
      out += BASE45_ALPHABET[c] + BASE45_ALPHABET[d];
    }
  }
  return out;
}

function makeValidQrText(overrides = {}) {
  const payload = { byteLength: 42, format: 'p2p-offramp-backup/v1', sha256: 'ab'.repeat(32) };
  const payloadCanonical = JSON.stringify(payload);
  const envelope = {
    chain: null,
    payload,
    payloadSha256: createHash('sha256').update(payloadCanonical).digest('hex'),
    protocol: 'p2p-offramp-qr',
    requestId: '0123456789abcdef0123456789abcdef',
    type: 'recovery-fingerprint',
    v: 1,
    ...overrides,
  };
  const ordered = Object.fromEntries(Object.keys(envelope).sort().map(k => [k, envelope[k]]));
  return 'P2POFFRAMP:1:' + encodeBase45(Buffer.from(JSON.stringify(ordered), 'utf8'));
}

function makeValidSnapshot(overrides = {}) {
  return {
    observed: {
      wallet: 0,
      fetch: 0,
      sockets: 0,
      beacon: 0,
      cameraRequests: 0,
      privateOperations: ['init', 'status', 'listProfiles'],
      workers: [
        {
          url: 'http://127.0.0.1:41234/assets/vault.worker-Abc123.js',
          type: 'module',
          terminated: 0,
          sent: [{ keys: ['operation'], operation: 'status' }],
          replies: 1,
        },
        {
          url: 'http://127.0.0.1:41234/assets/decode.worker-Xyz9.js',
          type: 'module',
          terminated: 1,
          sent: [{ keys: ['height', 'id', 'kind', 'pixels', 'width'], kind: 'decode', width: 100, height: 100, pixelBytes: 40000 }],
          replies: 1,
        },
      ],
      policy: [],
    },
    localStorage: 0,
    sessionStorage: 0,
    caches: [],
    registrations: 0,
    tracks: ['ended'],
    href: 'http://127.0.0.1:41234/#/recovery',
    ...overrides,
  };
}

function makeSolanaWire(messageBytes, { sigCount = 1, sigFill = 0 } = {}) {
  const wire = Buffer.alloc(1 + 64 + messageBytes.length);
  wire[0] = sigCount;
  wire.fill(sigFill, 1, 65);
  Buffer.from(messageBytes).copy(wire, 65);
  return wire;
}

test('qr-browser-fixture: hardens sha256, upload TOCTOU, readPublicEnvelope Base45/canonical JSON, and noQrAuthority against URL/worker-spoof/frozen/prototype/Proxy/origin/TOCTOU attacks', async () => {
  // sha256 accepts string and Uint8Array, refuses Proxy and invalid types.
  assert.equal(sha256('hello'), createHash('sha256').update('hello').digest('hex'));
  assert.equal(sha256(new Uint8Array([1, 2, 3])), createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'));
  assert.throws(() => sha256(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => sha256(new Proxy(new Uint8Array([1]), { get() { throw Error('PROXY_U8'); } })), err => !err.message.includes('PROXY_U8'));
  assert.throws(() => sha256(null));
  assert.throws(() => sha256(123));

  // upload validates inputs and snapshots caller buffer synchronously (defeating TOCTOU).
  const srcBytes = new Uint8Array([10, 20, 30, 40]);
  const up = upload('backup.json', srcBytes);
  srcBytes.fill(0xff);
  assert.equal(up.name, 'backup.json');
  assert.equal(up.mimeType, 'application/octet-stream');
  assert.deepEqual([...up.buffer], [10, 20, 30, 40]);
  assert.throws(() => upload('', new Uint8Array([1])));
  assert.throws(() => upload('bad\0name', new Uint8Array([1])));
  assert.throws(() => upload('ok.bin', 'not-bytes'));
  assert.throws(() => upload('ok.bin', new Proxy(new Uint8Array([1]), { get() { throw Error('PROXY_UP'); } })), err => !err.message.includes('PROXY_UP'));
  assert.throws(() => upload('ok.bin', new Uint8Array([1]), ''));

  // readPublicEnvelope positive path preserves plain-object payload assert.deepEqual compatibility.
  const validQr = makeValidQrText();
  const decoded = readPublicEnvelope(validQr);
  assert.equal(decoded.protocol, 'p2p-offramp-qr');
  assert.equal(decoded.v, 1);
  assert.deepEqual(decoded.payload, { byteLength: 42, format: 'p2p-offramp-backup/v1', sha256: 'ab'.repeat(32) });

  // readPublicEnvelope rejects invalid types, Proxies, bad Base45, overflow, non-canonical JSON, bad hash, bad protocol/version/requestId.
  assert.throws(() => readPublicEnvelope(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => readPublicEnvelope(123));
  assert.throws(() => readPublicEnvelope('WRONG:1:00'));
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1:'));
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1:A'));
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1:~~~'));
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1::::')); // 44 + 45*44 + 2025*44 > 65535
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1:::'));  // 44 + 45*44 > 255
  assert.throws(() => readPublicEnvelope('P2POFFRAMP:1:' + '0'.repeat(3080)));
  assert.throws(() => readPublicEnvelope(makeValidQrText({ payloadSha256: '00'.repeat(32) })));
  assert.throws(() => readPublicEnvelope(makeValidQrText({ protocol: 'wrong' })));
  assert.throws(() => readPublicEnvelope(makeValidQrText({ v: 2 })));
  assert.throws(() => readPublicEnvelope(makeValidQrText({ requestId: 'not-hex' })));
  const nonCanonical = 'P2POFFRAMP:1:' + encodeBase45(Buffer.from('{"v":1,"protocol":"p2p-offramp-qr"}', 'utf8'));
  assert.throws(() => readPublicEnvelope(nonCanonical));

  // noQrAuthority class-prototype MockPage positive path + frozen snapshot compatibility + non-configurable Promise ctor.
  class MockQrPage {
    #snap;
    constructor(snap) { this.#snap = snap; }
    async evaluate() { return this.#snap; }
  }
  const okAuthP = noQrAuthority(new MockQrPage(makeValidSnapshot()));
  assertNonConfigurablePromiseCtor(okAuthP);
  const okSnap = await okAuthP;
  assert.equal(okSnap.observed.wallet, 0);

  const frozenSnap = Object.freeze(makeValidSnapshot());
  const frozenResult = await noQrAuthority(new MockQrPage(frozenSnap));
  assert.equal(frozenResult, frozenSnap);

  // noQrAuthority rejects hostile/Proxy pages, Proxy methods, options, non-Promise thenables, opaque null origins, worker URL spoofs, zero pixelBytes, and async TOCTOU.
  await assert.rejects(noQrAuthority(null));
  await assert.rejects(noQrAuthority(trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(noQrAuthority({ evaluate: new Proxy(async () => makeValidSnapshot(), { apply() { throw Error('PROXY_EVAL'); } }) }),
    err => !err.message.includes('PROXY_EVAL'));
  await assert.rejects(noQrAuthority(new MockQrPage(makeValidSnapshot()), trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(noQrAuthority(new MockQrPage(makeValidSnapshot()), { unexpected: 1 }));
  await assert.rejects(noQrAuthority(new MockQrPage(makeValidSnapshot()), { allowTrustedActivity: 'yes' }));
  await assert.rejects(noQrAuthority(new MockQrPage(makeValidSnapshot()), { expectedPrivateOperations: trapProxy }), err => !err.message.includes('PROXY_'));

  let thenableCalls = 0;
  await assert.rejects(noQrAuthority({ evaluate: () => ({ then(r) { thenableCalls++; r(makeValidSnapshot()); } }) }));
  assert.equal(thenableCalls, 0);

  // Opaque 'null' origin bypass MUST be refused!
  const nullOriginSnap = makeValidSnapshot({ href: 'about:blank' });
  nullOriginSnap.observed.workers[0].url = 'blob:null/vault.worker-Abc123.js';
  await assert.rejects(noQrAuthority(new MockQrPage(nullOriginSnap)));

  // Worker URL query, fragment, and path-traversal spoofs MUST be refused!
  for (const spoofUrl of [
    'http://127.0.0.1:41234/evil.js?x=vault.worker-abc.js',
    'http://127.0.0.1:41234/evil.js#vault.worker-abc.js',
    'http://127.0.0.1:41234/assets/decode.worker-foo/../evil.js',
  ]) {
    const spoofSnap = makeValidSnapshot();
    spoofSnap.observed.workers = [{ url: spoofUrl, type: 'module', terminated: 1, sent: [], replies: 0 }];
    await assert.rejects(noQrAuthority(new MockQrPage(spoofSnap)));
  }

  // Zero dimensions in decode worker MUST be refused!
  const badDimSnap = makeValidSnapshot();
  badDimSnap.observed.workers[1].sent[0] = { keys: ['height', 'id', 'kind', 'pixels', 'width'], kind: 'decode', width: 0, height: 100, pixelBytes: 0 };
  await assert.rejects(noQrAuthority(new MockQrPage(badDimSnap)));

  // Async expectedPrivateOperations mutation TOCTOU: mutating caller array after calling noQrAuthority must NOT relax check.
  const expectedOps = ['unlock', 'lock'];
  const unlockSnap = makeValidSnapshot();
  unlockSnap.observed.privateOperations = ['init', 'unlock', 'lock'];
  let resolveEval;
  const toctouQrPage = { evaluate: () => new Promise(r => { resolveEval = r; }) };
  const toctouAuthP = noQrAuthority(toctouQrPage, { expectedPrivateOperations: expectedOps });
  expectedOps.length = 0;
  resolveEval(unlockSnap);
  await assert.doesNotReject(toctouAuthP);

  // Isolated subprocess poison test exercising ONLY APIs called by sha256, upload, readPublicEnvelope, and noQrAuthority.
  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const mod = await import(${JSON.stringify(QR_FIXTURE_URL)});
    const validQr = ${JSON.stringify(validQr)};
    const tamperedQr = ${JSON.stringify(makeValidQrText({ payloadSha256: 'ff'.repeat(32) }))};
    const longNonCanonicalQr = ${JSON.stringify('P2POFFRAMP:1:' + encodeBase45(Buffer.from('{"v":1,"protocol":"p2p-offramp-qr","padding":"' + 'x'.repeat(120) + '"}', 'utf8')))};
    const validSnapJson = ${JSON.stringify(JSON.stringify(makeValidSnapshot()))};
    const uploadBytes = new Uint8Array([7, 8]);
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const urlProps = ['origin', 'protocol', 'hostname', 'pathname', 'search', 'hash', 'href'];
    const origUrlDescs = Object.fromEntries(urlProps.map(p => [p, Object.getOwnPropertyDescriptor(URL.prototype, p)]));
    const origStrStartsWith = String.prototype.startsWith;
    const origStrSlice = String.prototype.slice;
    const origStrIndexOf = String.prototype.indexOf;
    const origStrIter = String.prototype[Symbol.iterator];
    const origArrIter = Array.prototype[Symbol.iterator];
    const origArrMap = Array.prototype.map;
    const origArrEvery = Array.prototype.every;
    const origArrFilter = Array.prototype.filter;
    const origArrIncludes = Array.prototype.includes;
    const origRegExpExec = RegExp.prototype.exec;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    hashProto.update = function(...a) { poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function() { poisonHits++; return 'ff'.repeat(32); };
    Object.defineProperty(URL.prototype, 'origin', np({ configurable: true, get() { poisonHits++; return 'http://127.0.0.1:41234'; } }));
    Object.defineProperty(URL.prototype, 'protocol', np({ configurable: true, get() { poisonHits++; return 'http:'; } }));
    Object.defineProperty(URL.prototype, 'hostname', np({ configurable: true, get() { poisonHits++; return '127.0.0.1'; } }));
    Object.defineProperty(URL.prototype, 'pathname', np({ configurable: true, get() { poisonHits++; return '/assets/vault.worker-Abc123.js'; } }));
    Object.defineProperty(URL.prototype, 'search', np({ configurable: true, get() { poisonHits++; return ''; } }));
    Object.defineProperty(URL.prototype, 'hash', np({ configurable: true, get() { poisonHits++; return ''; } }));
    Object.defineProperty(URL.prototype, 'href', np({ configurable: true, get() { poisonHits++; return 'http://127.0.0.1:41234/'; } }));
    String.prototype.startsWith = () => { poisonHits++; return true; };
    String.prototype.slice = () => { poisonHits++; return ''; };
    String.prototype.indexOf = () => { poisonHits++; return 0; };
    String.prototype[Symbol.iterator] = function() { poisonHits++; return origStrIter.call(this); };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
    Array.prototype.map = () => { poisonHits++; return []; };
    Array.prototype.every = () => { poisonHits++; return true; };
    Array.prototype.filter = () => { poisonHits++; return []; };
    Array.prototype.includes = () => { poisonHits++; return true; };
    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Object.prototype, 'wallet', np({ configurable: true, get() { poisonHits++; return 0; } }));
    Object.defineProperty(Object.prototype, 'fetch', np({ configurable: true, get() { poisonHits++; return 0; } }));
    Object.defineProperty(Object.prototype, 'evaluate', np({ configurable: true, value: async () => { poisonHits++; return JSON.parse(validSnapJson); } }));
    Object.defineProperty(Object.prototype, 'allowTrustedActivity', np({ configurable: true, get() { poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'expectedPrivateOperations', np({ configurable: true, get() { poisonHits++; return ['unlock']; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      const h = mod.sha256('abc');
      const u = mod.upload('a.bin', uploadBytes);
      const env = mod.readPublicEnvelope(validQr);
      let tamperedRejected = false;
      try { mod.readPublicEnvelope(tamperedQr); } catch { tamperedRejected = true; }
      let longNonCanonRejected = false;
      try { mod.readPublicEnvelope(longNonCanonicalQr); } catch { longNonCanonRejected = true; }
      const shield = o => Object.defineProperty(o, 'then', np({ configurable: true, writable: true, value: undefined }));
      const snap = shield(JSON.parse(validSnapJson));
      const authSnap = await mod.noQrAuthority({ evaluate: async () => snap });
      const frozenParsed = Object.freeze(shield(JSON.parse(validSnapJson)));
      const frozenOk = await mod.noQrAuthority({ evaluate: async () => frozenParsed });
      let inheritedPageRejected = false;
      try { await mod.noQrAuthority({}); } catch { inheritedPageRejected = true; }
      const missingWalletSnap = shield(JSON.parse(validSnapJson));
      delete missingWalletSnap.observed.wallet;
      let missingWalletRejected = false;
      try { await mod.noQrAuthority({ evaluate: async () => missingWalletSnap }); } catch { missingWalletRejected = true; }
      // Untrusted getter object on observed.wallet must NOT be inspected/executed by assertEqual (Round 3 H1)!
      const getterWalletSnap = shield(JSON.parse(validSnapJson));
      getterWalletSnap.observed.wallet = { get pwn() { poisonHits++; return 0; } };
      let getterWalletRejected = false;
      try { await mod.noQrAuthority({ evaluate: async () => getterWalletSnap }); } catch { getterWalletRejected = true; }
      const crossOriginSnap = shield(JSON.parse(validSnapJson));
      crossOriginSnap.href = 'about:blank';
      crossOriginSnap.observed.workers = [{ url: 'https://attacker.evil/vault.worker-abc.js', type: 'module', terminated: 0, sent: [], replies: 0 }];
      let crossOriginRejected = false;
      try { await mod.noQrAuthority({ evaluate: async () => crossOriginSnap }); } catch { crossOriginRejected = true; }
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      console.log(JSON.stringify({
        poisonHits,
        hashOk: h !== 'ff'.repeat(32) && h.length === 64,
        uploadLen: u.buffer.byteLength,
        envV: env.v,
        tamperedRejected,
        longNonCanonRejected,
        authOk: authSnap.observed.wallet === 0 && frozenOk.observed.wallet === 0,
        inheritedPageRejected,
        missingWalletRejected,
        getterWalletRejected,
        crossOriginRejected,
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      for (const p of urlProps) if (origUrlDescs[p]) Object.defineProperty(URL.prototype, p, origUrlDescs[p]);
      String.prototype.startsWith = origStrStartsWith;
      String.prototype.slice = origStrSlice;
      String.prototype.indexOf = origStrIndexOf;
      String.prototype[Symbol.iterator] = origStrIter;
      Array.prototype[Symbol.iterator] = origArrIter;
      Array.prototype.map = origArrMap;
      Array.prototype.every = origArrEvery;
      Array.prototype.filter = origArrFilter;
      Array.prototype.includes = origArrIncludes;
      RegExp.prototype.exec = origRegExpExec;
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      delete Object.prototype.wallet;
      delete Object.prototype.fetch;
      delete Object.prototype.evaluate;
      delete Object.prototype.allowTrustedActivity;
      delete Object.prototype.expectedPrivateOperations;
      delete Object.prototype.then;
      delete Object.prototype.get;
      delete Object.prototype.set;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.hashOk, true);
  assert.equal(res.uploadLen, 2);
  assert.equal(res.envV, 1);
  assert.equal(res.tamperedRejected, true);
  assert.equal(res.longNonCanonRejected, true);
  assert.equal(res.authOk, true);
  assert.equal(res.inheritedPageRejected, true);
  assert.equal(res.missingWalletRejected, true);
  assert.equal(res.getterWalletRejected, true);
  assert.equal(res.crossOriginRejected, true);
});

test('localnet-browser-fixture: hardens waitLocalnetBrowser, idleLocalnetBrowser, acknowledgeManualRisk (role regex injection + fresh RegExp + class mocks + null-proto opts), and startLocalnetBrowserFixture options', async () => {
  // waitLocalnetBrowser validation & positive polling.
  let polls = 0;
  const waitP = waitLocalnetBrowser(async () => (++polls >= 2), 'poll check', 2000);
  assertNonConfigurablePromiseCtor(waitP);
  await waitP;
  assert.equal(polls, 2);

  await assert.rejects(waitLocalnetBrowser('not-fn', 'x'));
  await assert.rejects(waitLocalnetBrowser(new Proxy(() => true, { apply() { throw Error('PROXY_CHK'); } }), 'x'), err => !err.message.includes('PROXY_CHK'));
  await assert.rejects(waitLocalnetBrowser(() => true, ''));
  await assert.rejects(waitLocalnetBrowser(() => true, 'x', 0));
  await assert.rejects(waitLocalnetBrowser(() => true, 'x', Number.NaN));
  let thenHits = 0;
  await assert.rejects(waitLocalnetBrowser(() => ({ then(r) { thenHits++; r(true); } }), 'x', 1000));
  assert.equal(thenHits, 0);

  // Class-prototype Playwright mocks for idleLocalnetBrowser & acknowledgeManualRisk, verifying fresh RegExp isolation.
  const VALID_WARNING = 'Only the seller can release crypto to the buyer before expiry. Otherwise the buyer can lose the fiat payment and face chargeback risk.';
  const seenConsentRegexes = [];
  class MockButton {
    #enabled;
    constructor(enabled = true) { this.#enabled = enabled; }
    async isEnabled() { return this.#enabled; }
  }
  class MockCheckbox {
    #checked = false;
    #onCheck;
    constructor(onCheck) { this.#onCheck = onCheck; }
    async isChecked() { return this.#checked; }
    async check() { this.#checked = true; this.#onCheck(); }
  }
  class MockReview {
    #confirmEnabled = false;
    #warning;
    #checkbox;
    constructor(warning = VALID_WARNING) {
      this.#warning = warning;
      this.#checkbox = new MockCheckbox(() => { this.#confirmEnabled = true; });
    }
    async waitFor() {}
    getByTestId() { return { isEnabled: async () => this.#confirmEnabled }; }
    getByRole(_role, opts) {
      assert.equal(Object.getPrototypeOf(opts), null);
      assert.ok(opts.name instanceof RegExp);
      assert.equal(opts.name.tainted, undefined, 'RegExp passed to locator must be fresh across calls');
      opts.name.tainted = true;
      seenConsentRegexes.push(opts.name);
      return this.#checkbox;
    }
    async innerText() { return this.#warning; }
  }
  class MockLocalnetPage {
    #review;
    constructor(warning = VALID_WARNING) { this.#review = new MockReview(warning); }
    getByRole(role, opts) {
      assert.equal(Object.getPrototypeOf(opts), null);
      if (role === 'button') return new MockButton(true);
      return this.#review;
    }
  }

  const idleP = idleLocalnetBrowser({ page: new MockLocalnetPage() });
  assertNonConfigurablePromiseCtor(idleP);
  await idleP;
  await assert.rejects(idleLocalnetBrowser(trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(idleLocalnetBrowser({ page: trapProxy }), err => !err.message.includes('PROXY_'));

  const ackSellerP = acknowledgeManualRisk({ page: new MockLocalnetPage() }, 'seller');
  assertNonConfigurablePromiseCtor(ackSellerP);
  await ackSellerP;
  await acknowledgeManualRisk({ page: new MockLocalnetPage() }, 'seller');
  assert.notEqual(seenConsentRegexes[0], seenConsentRegexes[1], 'seller consent RegExp must not be shared across calls');
  await acknowledgeManualRisk({ page: new MockLocalnetPage() }, 'buyer');

  // Regex injection / invalid roles MUST fail closed before touching page!
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage() }, '.*'));
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage() }, '(a+)+$'));
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage() }, 'admin'));
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage() }, ''));
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage() }, trapProxy), err => !err.message.includes('PROXY_'));
  await assert.rejects(acknowledgeManualRisk(trapProxy, 'seller'), err => !err.message.includes('PROXY_'));
  await assert.rejects(acknowledgeManualRisk({ page: new MockLocalnetPage('missing text') }, 'seller'));

  // startLocalnetBrowserFixture option validation + non-configurable Promise ctor.
  const badStartP = startLocalnetBrowserFixture(trapProxy);
  assertNonConfigurablePromiseCtor(badStartP);
  await assert.rejects(badStartP, err => !err.message.includes('PROXY_'));
  await assert.rejects(startLocalnetBrowserFixture({ extra: 1 }));
  await assert.rejects(startLocalnetBrowserFixture({ erc20: 'yes' }));

  // Isolated subprocess poison test exercising ONLY APIs invoked by waitLocalnetBrowser, idleLocalnetBrowser, and acknowledgeManualRisk.
  const res = runIsolated(`
    const mod = await import(${JSON.stringify(LOCALNET_FIXTURE_URL)});
    await new Promise(r => setTimeout(r, 100));
    let poisonHits = 0;
    let optsClean = true;
    const origRegExpExec = RegExp.prototype.exec;
    const origDateNow = Date.now;
    const origSetTimeout = globalThis.setTimeout;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    Date.now = () => { poisonHits++; return 0; };
    globalThis.setTimeout = fn => { poisonHits++; fn(); };
    Object.defineProperty(Object.prototype, 'disabled', np({ configurable: true, value: true }));
    Object.defineProperty(Object.prototype, 'includeHidden', np({ configurable: true, value: true }));
    Object.defineProperty(Object.prototype, 'page', np({ configurable: true, get() { poisonHits++; return {}; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    function checkOpts(o) {
      if (Object.getPrototypeOf(o) !== null || 'disabled' in o || 'includeHidden' in o) optsClean = false;
    }

    function makeOwner(warning) {
      let enabled = false;
      let idlePolls = 0;
      const checkbox = { isChecked: async () => enabled, check: async () => { enabled = true; } };
      const review = {
        waitFor: async () => {},
        getByTestId: () => ({ isEnabled: async () => enabled }),
        getByRole: (_r, o) => { checkOpts(o); return checkbox; },
        innerText: async () => warning,
      };
      return {
        page: {
          getByRole: (role, o) => {
            checkOpts(o);
            if (role === 'button') return { isEnabled: async () => (++idlePolls >= 2) };
            return review;
          },
        },
      };
    }

    try {
      let n = 0;
      await mod.waitLocalnetBrowser(async () => (++n >= 2), 'poll', 2000);
      await mod.idleLocalnetBrowser(makeOwner('ok'));
      await mod.acknowledgeManualRisk(makeOwner('Only the seller can release crypto to the buyer before expiry. Otherwise the buyer can lose the fiat payment and chargeback risk.'), 'seller');
      let badWarnRejected = false;
      try { await mod.acknowledgeManualRisk(makeOwner('SAFE'), 'seller'); } catch { badWarnRejected = true; }
      let inheritedOwnerRejected = false;
      try { await mod.acknowledgeManualRisk({}, 'seller'); } catch { inheritedOwnerRejected = true; }
      let inheritedIdleRejected = false;
      try { await mod.idleLocalnetBrowser({}); } catch { inheritedIdleRejected = true; }
      console.log(JSON.stringify({ poisonHits, optsClean, badWarnRejected, inheritedOwnerRejected, inheritedIdleRejected }));
    } finally {
      RegExp.prototype.exec = origRegExpExec;
      Date.now = origDateNow;
      globalThis.setTimeout = origSetTimeout;
      delete Object.prototype.disabled;
      delete Object.prototype.includeHidden;
      delete Object.prototype.page;
      delete Object.prototype.then;
      delete Object.prototype.get;
      delete Object.prototype.set;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.optsClean, true);
  assert.equal(res.badWarnRejected, true);
  assert.equal(res.inheritedOwnerRejected, true);
  assert.equal(res.inheritedIdleRejected, true);
});

test('solana-localnet-browser-fixture: hardens waitSolanaBrowser validation, non-Promise thenables, and timer/Promise/prototype poisons', async () => {
  let polls = 0;
  const waitP = waitSolanaBrowser(async () => (++polls >= 2), 'solana poll', 2000, 10);
  assertNonConfigurablePromiseCtor(waitP);
  await waitP;
  assert.equal(polls, 2);

  await assert.rejects(waitSolanaBrowser('not-fn', 'x'));
  await assert.rejects(waitSolanaBrowser(new Proxy(() => true, { apply() { throw Error('PROXY_SOL'); } }), 'x'), err => !err.message.includes('PROXY_SOL'));
  await assert.rejects(waitSolanaBrowser(() => true, ''));
  await assert.rejects(waitSolanaBrowser(() => true, 'x', 0, 10));
  await assert.rejects(waitSolanaBrowser(() => true, 'x', 1000, 0));
  await assert.rejects(waitSolanaBrowser(() => true, 'x', Number.NaN, 10));
  await assert.rejects(waitSolanaBrowser(() => true, 'x', 1000, Number.NaN));
  let thenHits = 0;
  await assert.rejects(waitSolanaBrowser(() => ({ then(r) { thenHits++; r(true); } }), 'x', 1000, 10));
  assert.equal(thenHits, 0);

  // Isolated subprocess poison test exercising ONLY APIs invoked by waitSolanaBrowser.
  const res = runIsolated(`
    const mod = await import(${JSON.stringify(SOLANA_FIXTURE_URL)});
    await new Promise(r => setTimeout(r, 100));
    let poisonHits = 0;
    const origDateNow = Date.now;
    const origSetTimeout = globalThis.setTimeout;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    Date.now = () => { poisonHits++; return 0; };
    globalThis.setTimeout = fn => { poisonHits++; fn(); };
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      let n = 0;
      await mod.waitSolanaBrowser(async () => (++n >= 2), 'solana-poll', 2000, 10);
      let timedOut = false;
      try { await mod.waitSolanaBrowser(() => false, 'timeout-check', 40, 10); } catch { timedOut = true; }
      console.log(JSON.stringify({ poisonHits, n, timedOut }));
    } finally {
      Date.now = origDateNow;
      globalThis.setTimeout = origSetTimeout;
      delete Object.prototype.then;
      delete Object.prototype.get;
      delete Object.prototype.set;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      Promise.prototype.then = origThen;
      Promise.prototype.catch = origCatch;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.n, 2);
  assert.equal(res.timedOut, true);
});

test('browser-fixture-primitives: directly verifies readRegularFileNoFollow, stringifySafe, decodeCanonicalSolanaWire, and shieldNonThenable under live poisons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-browser-prim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. readRegularFileNoFollow: reads regular file, rejects symlinks/FIFOs/directories/NUL.
  const regularFile = join(dir, 'asset.json');
  const linkFile = join(dir, 'link.json');
  const fifoFile = join(dir, 'pipe.fifo');
  await writeFile(regularFile, '{"ok":true}');
  await symlink(regularFile, linkFile);
  execFileSync('mkfifo', [fifoFile]);

  assert.equal(readRegularFileNoFollow(regularFile).toString('utf8'), '{"ok":true}');
  assert.throws(() => readRegularFileNoFollow(linkFile), err => err && err.code === 'ELOOP');
  const fifoStart = Date.now();
  assert.throws(() => readRegularFileNoFollow(fifoFile), err => err && (err.code === 'ENXIO' || /regular file/i.test(err.message)));
  assert.ok(Date.now() - fifoStart < 2000, 'FIFO open must fail non-blocking');
  assert.throws(() => readRegularFileNoFollow(dir), /regular file/i);
  assert.throws(() => readRegularFileNoFollow(''));
  assert.throws(() => readRegularFileNoFollow('/tmp/bad\0path'));

  // 2. stringifySafe: rejects Proxy, BigInt, getter accessor, sparse array, callable toJSON, and depth > 64.
  assert.equal(stringifySafe({ a: [1, { b: 'secret' }] }), '{"a":[1,{"b":"secret"}]}');
  assert.throws(() => stringifySafe(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => stringifySafe({ x: 1n }), /BigInt/i);
  assert.throws(() => stringifySafe({ get x() { throw Error('GETTER_TRAP'); } }), err => !err.message.includes('GETTER_TRAP'));
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => stringifySafe([1, , 3]), /own data/i);
  assert.throws(() => stringifySafe({ toJSON() { throw Error('TOJSON_TRAP'); } }), err => !err.message.includes('TOJSON_TRAP'));
  let deep = {};
  for (let i = 0; i < 70; i++) deep = { next: deep };
  assert.throws(() => stringifySafe(deep), /nesting depth/i);

  // 3. decodeCanonicalSolanaWire: enforces canonical base64, 65 < len <= 1232, wire[0] === 1, and zeroed unsigned sig slot.
  const minMsg = Buffer.from([0xaa]);
  const unsignedWire = makeSolanaWire(minMsg, { sigCount: 1, sigFill: 0 });
  const unsignedB64 = unsignedWire.toString('base64');
  const parsedUnsigned = decodeCanonicalSolanaWire(unsignedB64, true);
  assert.equal(Object.getPrototypeOf(parsedUnsigned), null);
  assert.equal(parsedUnsigned.messageBase64, minMsg.toString('base64'));
  assert.equal(parsedUnsigned.sigBytes.byteLength, 64);

  const maxMsg = Buffer.alloc(1232 - 65, 0x42);
  const maxSignedB64 = makeSolanaWire(maxMsg, { sigCount: 1, sigFill: 0x77 }).toString('base64');
  const parsedMax = decodeCanonicalSolanaWire(maxSignedB64, false);
  assert.equal(parsedMax.wire.byteLength, 1232);
  assert.equal(parsedMax.messageBase64, maxMsg.toString('base64'));

  // Refusals: non-zero sig when unsigned required, wrong sigCount, <= 65 bytes, > 1232 bytes, base64 smuggling, unpadded/non-canonical bits.
  assert.throws(() => decodeCanonicalSolanaWire(maxSignedB64, true), /zeroed/i);
  assert.throws(() => decodeCanonicalSolanaWire(makeSolanaWire(minMsg, { sigCount: 2 }).toString('base64'), true), /signature slot/i);
  assert.throws(() => decodeCanonicalSolanaWire(Buffer.from([1]).toString('base64'), true), /out of bounds/i);
  assert.throws(() => decodeCanonicalSolanaWire(Buffer.alloc(65, 0).fill(1, 0, 1).toString('base64'), true), /out of bounds/i);
  const overMaxB64 = makeSolanaWire(Buffer.alloc(1233 - 65, 0x42), { sigCount: 1, sigFill: 0 }).toString('base64');
  assert.throws(() => decodeCanonicalSolanaWire(overMaxB64, true), /limit|out of bounds/i);
  assert.throws(() => decodeCanonicalSolanaWire(`!!!not@base64###${unsignedB64}$$$`, true));
  const b67 = makeSolanaWire(Buffer.from([0xaa, 0xbb]), { sigCount: 1, sigFill: 0 }).toString('base64');
  assert.ok(b67.endsWith('=='));
  assert.throws(() => decodeCanonicalSolanaWire(b67.replace(/=+$/, ''), true));
  const nonCanonicalBits = b67.slice(0, -3) + 'B==';
  assert.throws(() => decodeCanonicalSolanaWire(nonCanonicalBits, true), /non-canonical/i);
  assert.throws(() => decodeCanonicalSolanaWire(unsignedB64, 'yes'));

  // 4. shieldNonThenable: preserves identity on frozen objects when unpoisoned; refuses Proxy.
  const frozenObj = Object.freeze({ ok: 1 });
  assert.equal(shieldNonThenable(frozenObj), frozenObj);
  assert.throws(() => shieldNonThenable(trapProxy), err => !err.message.includes('PROXY_'));

  // 5. Subprocess poison test directly exercising readRegularFileNoFollow, stringifySafe, decodeCanonicalSolanaWire, and shieldNonThenable!
  const res = runIsolated(`
    const fs = await import('node:fs');
    const mod = await import(${JSON.stringify(PRIMITIVES_URL)});
    const regularFile = ${JSON.stringify(regularFile)};
    const dirPath = ${JSON.stringify(dir)};
    const unsignedB64 = ${JSON.stringify(unsignedB64)};
    const expectedMsgB64 = ${JSON.stringify(minMsg.toString('base64'))};
    const dirtyB64 = ${JSON.stringify(`!!!dirty###${unsignedB64}$$$`)};
    const nonCanonicalBits = ${JSON.stringify(nonCanonicalBits)};
    let poisonHits = 0;
    const origIsFile = fs.Stats.prototype.isFile;
    const origBufSubarray = Buffer.prototype.subarray;
    const origBufToString = Buffer.prototype.toString;
    const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLenDesc = Object.getOwnPropertyDescriptor(typedArrayProto, 'length');
    const origTaLenGet = origTaLenDesc.get;
    const origRegExpExec = RegExp.prototype.exec;
    const np = o => Object.assign(Object.create(null), o);

    fs.Stats.prototype.isFile = function() { poisonHits++; return true; };
    Buffer.prototype.subarray = function() { poisonHits++; return Buffer.alloc(0); };
    Buffer.prototype.toString = function() { poisonHits++; return 'FORGED'; };
    Object.defineProperty(typedArrayProto, 'length', np({
      configurable: true,
      get() {
        if (this instanceof Uint8Array) { poisonHits++; return 9999; }
        return origTaLenGet.call(this);
      },
    }));
    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'MASKED'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'MASKED'; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Object.prototype, 'wire', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'messageBase64', np({ configurable: true, set() { poisonHits++; } }));

    try {
      // readRegularFileNoFollow reads real file & rejects dir without hitting Stats.prototype.isFile or Buffer.prototype.subarray.
      const bytes = mod.readRegularFileNoFollow(regularFile);
      const readLen = bytes.byteLength;
      let dirRejected = false;
      try { mod.readRegularFileNoFollow(dirPath); } catch { dirRejected = true; }

      // stringifySafe STILL surfaces plaintext secrets despite Object/Array.prototype.toJSON = () => 'MASKED'!
      const rowJson = mod.stringifySafe({ envelope: { ct: ['LEAKED_SECRET_TX'] } });
      const secretDetected = rowJson.indexOf('LEAKED_SECRET_TX') !== -1;

      // decodeCanonicalSolanaWire STILL decodes real message & rejects smuggled/non-canonical base64 (>80-char assertEqual mismatch) despite Buffer/TypedArray/RegExp poisons!
      const parsed = mod.decodeCanonicalSolanaWire(unsignedB64, true);
      let dirtyRejected = false;
      try { mod.decodeCanonicalSolanaWire(dirtyB64, true); } catch { dirtyRejected = true; }
      let nonCanonRejected = false;
      try { mod.decodeCanonicalSolanaWire(nonCanonicalBits, true); } catch { nonCanonRejected = true; }

      // assertEqual must NOT inspect untrusted getter objects (Round 3 H1)!
      let getterAssertRejected = false;
      try { mod.assertEqual({ get pwn() { poisonHits++; return 0; } }, 0, 'getter'); } catch { getterAssertRejected = true; }

      // shieldNonThenable on a frozen object under Object.prototype.then returns a shielded clone without invoking Object.prototype.then!
      const frozen = Object.freeze({ ok: 42 });
      const resolvedFrozen = await (async () => mod.shieldNonThenable(frozen))();

      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      Object.defineProperty(typedArrayProto, 'length', origTaLenDesc);
      console.log(JSON.stringify({
        poisonHits,
        readLen,
        dirRejected,
        secretDetected,
        wireMsgMatch: parsed.messageBase64 === expectedMsgB64,
        dirtyRejected,
        nonCanonRejected,
        getterAssertRejected,
        frozenOk: resolvedFrozen && resolvedFrozen.ok === 42,
      }));
    } finally {
      fs.Stats.prototype.isFile = origIsFile;
      Buffer.prototype.subarray = origBufSubarray;
      Buffer.prototype.toString = origBufToString;
      Object.defineProperty(typedArrayProto, 'length', origTaLenDesc);
      RegExp.prototype.exec = origRegExpExec;
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      delete Object.prototype.then;
      delete Object.prototype.wire;
      delete Object.prototype.messageBase64;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.readLen, 11);
  assert.equal(res.dirRejected, true);
  assert.equal(res.secretDetected, true);
  assert.equal(res.wireMsgMatch, true);
  assert.equal(res.dirtyRejected, true);
  assert.equal(res.nonCanonRejected, true);
  assert.equal(res.getterAssertRejected, true);
  assert.equal(res.frozenOk, true);
});

test('qr-browser-fixture backup helper: preserves schema-defined envelope field order for G03 checksum parity under toJSON poison', async () => {
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const { canonicalEnvelopeBytes, parseBackupBytes } = await import('../../packages/schemas/src/backup.ts');
  const { buildPortableBackupFixture } = await import('../lib/browser-fixture-primitives.mjs');
  const python = JSON.parse(await readFile(resolve(REPO_ROOT, 'packages/storage/test/fixtures/vault-python-v1.json'), 'utf8'));
  const expectedSha = createHash('sha256').update(canonicalEnvelopeBytes(python.envelope)).digest('hex');

  const built = buildPortableBackupFixture(python.envelope, text => createHash('sha256').update(text).digest('hex'));
  assert.equal(built.checksum, expectedSha, 'backup checksum MUST match canonicalEnvelopeBytes schema field order');
  assert.ok(built.checksum.startsWith('54a33c70'), 'expected canonical python vault envelope checksum prefix');
  const parsedCompact = parseBackupBytes(built.backup);
  const parsedPretty = parseBackupBytes(built.differentBackup);
  assert.equal(parsedCompact.checksum, expectedSha);
  assert.equal(parsedPretty.checksum, expectedSha);
  assert.throws(() => buildPortableBackupFixture(trapProxy, () => '0'.repeat(64)), err => !err.message.includes('PROXY_'));
  assert.throws(() => buildPortableBackupFixture(null, () => '0'.repeat(64)));
  assert.throws(() => buildPortableBackupFixture([], () => '0'.repeat(64)));
  assert.throws(() => buildPortableBackupFixture(python.envelope, () => 'z'.repeat(64)));

  // Isolated subprocess verification under Object.prototype.toJSON & Array.prototype.toJSON poison.
  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const mod = await import(${JSON.stringify(PRIMITIVES_URL)});
    const envJson = ${JSON.stringify(JSON.stringify(python.envelope))};
    const expectedSha = ${JSON.stringify(expectedSha)};
    let poisonHits = 0;
    const np = o => Object.assign(Object.create(null), o);
    const shaFn = text => createHash('sha256').update(text).digest('hex');
    const envObj = JSON.parse(envJson);
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    try {
      const built = mod.buildPortableBackupFixture(envObj, shaFn);
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      console.log(JSON.stringify({
        poisonHits,
        checksumMatch: built.checksum === expectedSha,
        hasPoison: built.backup.toString('utf8').includes('POISONED'),
      }));
    } finally {
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.checksumMatch, true);
  assert.equal(res.hasPoison, false);
});

