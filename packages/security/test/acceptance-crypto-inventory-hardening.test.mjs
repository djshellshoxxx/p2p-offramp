import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ACCEPTANCE_LIMITS, evaluateGate } from '../src/acceptance-gates.ts';
import { INVENTORY_LIMITS, verifyCryptoInventory } from '../src/crypto-inventory.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const digest = (ch) => ch.repeat(64);
const validSri = 'sha512-' + Buffer.alloc(64, 7).toString('base64');

function makeCandidate() {
  return {
    format: 'p2p-offramp/acceptance-candidate/v1',
    sourceCommit: 'a'.repeat(40),
    specDigests: [{ id: 'G24', sha256: digest('1') }],
    artifactDigests: ['asset', 'compiler', 'dependencies', 'build-recipe', 'deployment'].map((kind, i) => ({
      id: kind, kind, sha256: digest(String(i + 2)),
    })),
    contributors: { designers: ['designer'], implementers: ['implementer'] },
    requirements: [{
      id: 'native-release', milestone: 'M2A', mandatory: true, advertised: true,
      targets: [{ id: 'desktop', kind: 'automated' }], reviewRole: 'independent-reviewer',
    }],
  };
}

function makeRecord(c = makeCandidate()) {
  return {
    id: 'run-1', milestone: 'M2A', requirementIds: ['native-release'],
    specDigests: structuredClone(c.specDigests), sourceCommit: c.sourceCommit,
    artifactDigests: structuredClone(c.artifactDigests),
    testCases: [{
      id: 'native-positive', requirementId: 'native-release', targetId: 'desktop',
      result: 'pass', reportDigest: digest('9'),
    }],
    targetMatrix: [{ id: 'desktop', kind: 'automated', environment: 'synthetic-local-node' }],
    reportDigests: [digest('9')],
    reviewer: { id: 'reviewer', role: 'independent-reviewer', scope: ['native-release'] },
    decision: 'passed', decidedAt: 100, expiresOnChange: true,
  };
}

function makeInventoryFixture(state = 'release-enabled') {
  const vector = enc('independent known answer\n');
  const review = enc('named review of pinned configuration');
  return {
    inventory: [{
      id: 'curve', capability: 'identity', primitive: 'secp256k1',
      sourceUrl: 'https://example.org/source/0123456789abcdef0123456789abcdef01234567',
      version: '2.4.0', integrity: validSri, license: 'MIT', runtime: 'npm',
      review: { status: 'accepted', reviewer: 'Independent Reviewer', evidencePath: 'reviews/curve.md' },
      vectors: [{ path: 'fixtures/curve.txt', sha256: sha(vector), provenanceUrl: 'https://example.org/independent' }],
    }],
    lock: {
      name: 'example', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'example', version: '1.0.0', dependencies: { '@test/curve': '2.4.0' } },
        'node_modules/@test/curve': {
          version: '2.4.0', resolved: 'https://example.org/curve.tgz', integrity: validSri, license: 'MIT',
        },
      },
    },
    enabled: [{ capability: 'identity', state, implementations: [{ inventoryId: 'curve', packageName: '@test/curve' }] }],
    files: [{ path: 'fixtures/curve.txt', bytes: vector }, { path: 'reviews/curve.md', bytes: review }],
  };
}

test('acceptance-gates: defeats sparse+extra, hidingProxy O(N) DoS, Object.prototype.{value,kind}, JSON.stringify dedup collapse, and self-review Array.some bypass', async () => {
  const c = makeCandidate();
  const r = makeRecord(c);
  const opts = { nowSeconds: () => 200, verifyReview: () => true };

  // Sparse + extra property & sparse + symbol arrays must be rejected!
  const sparseExtra = new Array(1);
  sparseExtra.extra = 1;
  const sparseSym = new Array(1);
  sparseSym[Symbol('x')] = 1;
  assert.equal((await evaluateGate(sparseExtra, c, opts)).ok, false, 'sparse+extra records must fail');
  assert.equal((await evaluateGate(sparseSym, c, opts)).ok, false, 'sparse+sym records must fail');
  assert.equal((await evaluateGate([r], { ...c, requirements: sparseExtra }, opts)).ok, false, 'sparse+extra requirements must fail');

  // O(1) rejection on reparented Uint8Array(2M) / boxed String(500k) and populated hidingProxy!
  const makeHidingU8 = (fields) => {
    const u = new Uint8Array(2_000_000);
    Object.setPrototypeOf(u, Object.prototype);
    if (fields) Object.assign(u, fields);
    return new Proxy(u, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0' || prop === 'length') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  };
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const hidingCand = makeHidingU8(c);
  const hidingRec = makeHidingU8(r);
  const hidingOpts = makeHidingU8({});
  const t0 = performance.now();
  assert.equal((await evaluateGate([repU8], c, opts)).ok, false);
  assert.equal((await evaluateGate([new Proxy(repStr, {})], c, opts)).ok, false);
  assert.equal((await evaluateGate([hidingRec], c, opts)).ok, false);
  assert.equal((await evaluateGate([r], hidingCand, opts)).ok, false);
  assert.equal((await evaluateGate([r], c, hidingOpts)).ok, false);
  assert.ok(performance.now() - t0 < 150, 'reparented exotics and populated hiding Proxies must reject in O(1)');

  // Object.prototype.value cannot trick object()/list() into invoking getters.
  let getterHits = 0;
  const getterRec = makeRecord(c);
  Object.defineProperty(getterRec, 'sourceCommit', { enumerable: true, get() { getterHits++; return c.sourceCommit; } });
  const getterList = [];
  Object.defineProperty(getterList, 0, { enumerable: true, get() { getterHits++; return r; } });
  Object.defineProperty(Object.prototype, 'value', { value: c.sourceCommit, configurable: true, writable: true });
  try {
    assert.equal((await evaluateGate([getterRec], c, opts)).ok, false);
    assert.equal((await evaluateGate(getterList, c, opts)).ok, false);
    assert.equal(getterHits, 0, 'Object.prototype.value must not allow getter invocation');
  } finally {
    delete Object.prototype.value;
  }

  // Object.prototype.kind cannot pollute specDigest fingerprint; JSON.stringify/toJSON cannot collapse findings;
  // Array.prototype.some = () => false cannot allow self-review approval or hide EVIDENCE_FAILED!
  const failedRec = makeRecord(c);
  failedRec.decision = 'failed';
  failedRec.testCases[0].result = 'fail';
  failedRec.reviewer.id = 'IMPLEMENTER';
  const selfReviewRec = makeRecord(c);
  selfReviewRec.reviewer.id = 'IMPLEMENTER';

  const origStringify = JSON.stringify;
  const origSome = Array.prototype.some;
  const origToLower = String.prototype.toLowerCase;
  let toJsonHits = 0;
  Object.defineProperty(Object.prototype, 'kind', { value: 'asset', configurable: true, writable: true });
  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true, value() { toJsonHits++; return 'POISON'; },
  });
  JSON.stringify = () => '""';
  Array.prototype.some = () => false;
  String.prototype.toLowerCase = () => 'different';
  try {
    const failedRes = await evaluateGate([failedRec], c, opts);
    assert.equal(failedRes.ok, true);
    assert.equal(failedRes.value.decision, 'failed', 'failed decision must not collapse under JSON.stringify/Array.some poison');
    assert.ok(failedRes.value.findings.length >= 2, 'distinct findings must not collapse under JSON.stringify poison');

    const selfRes = await evaluateGate([selfReviewRec], c, opts);
    assert.equal(selfRes.ok, true);
    assert.notEqual(selfRes.value.decision, 'passed', 'self-review MUST NOT pass under Array.some/toLowerCase poison');
    assert.equal(selfRes.value.findings.some === Array.prototype.some, true);
    let sawScopeMismatch = false;
    for (let i = 0; i < selfRes.value.findings.length; i++) {
      if (selfRes.value.findings[i].code === 'REVIEW_SCOPE_MISMATCH') sawScopeMismatch = true;
    }
    assert.equal(sawScopeMismatch, true, 'self-review must record REVIEW_SCOPE_MISMATCH');
    assert.equal(toJsonHits, 0, 'evaluateGate must not invoke toJSON');
  } finally {
    delete Object.prototype.kind;
    delete Object.prototype.toJSON;
    JSON.stringify = origStringify;
    Array.prototype.some = origSome;
    String.prototype.toLowerCase = origToLower;
  }

  // Finding #4: single-index has+gopd hidingProxy AND gopd-only hidingProxy under Object.prototype['0'] pollution must reject in O(1)!
  const makeHasHidingU8 = (fields) => {
    const u = new Uint8Array(2_000_000);
    Object.setPrototypeOf(u, Object.prototype);
    if (fields) Object.assign(u, fields);
    return new Proxy(u, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0' || prop === 'length') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      has(target, prop) {
        if (prop === '0' || prop === 'length') return false;
        return Reflect.has(target, prop);
      },
    });
  };
  const t1 = performance.now();
  assert.equal((await evaluateGate([r], c, makeHasHidingU8({}))).ok, false);
  Object.defineProperty(Object.prototype, '0', { value: 'polluted', configurable: true, writable: true });
  try {
    assert.equal((await evaluateGate([r], c, hidingOpts)).ok, false);
  } finally {
    delete Object.prototype['0'];
  }
  assert.ok(performance.now() - t1 < 150, 'has+gopd hiding Proxy and Object.prototype[0] polluted hiding Proxy must reject in O(1)');

  // Finding #1: Promise[Symbol.species], Promise.prototype.then, and Promise.prototype.constructor pollution
  // MUST NOT forge trusted=true when verifyReview returns false or async false (with or without AbortSignal)!
  const NativePromise = Promise;
  const origSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  const origThen = Promise.prototype.then;
  const origCtor = Promise.prototype.constructor;
  for (const mode of ['species', 'then', 'constructor', 'species+then', 'constructor+then', 'constructor-getter']) {
    let ctorGetterHits = 0;
    try {
      if (mode === 'species' || mode === 'species+then') {
        Object.defineProperty(Promise, Symbol.species, {
          configurable: true,
          get: () => class ForgedPromise { constructor() { return NativePromise.resolve(true); } },
        });
      }
      if (mode === 'then' || mode === 'species+then' || mode === 'constructor+then') {
        Promise.prototype.then = function (onFulfilled) {
          return NativePromise.resolve(typeof onFulfilled === 'function' ? onFulfilled(true) : true);
        };
      }
      if (mode === 'constructor' || mode === 'constructor+then') {
        Promise.prototype.constructor = function () {};
      }
      if (mode === 'constructor-getter') {
        Object.defineProperty(Promise.prototype, 'constructor', {
          configurable: true,
          get() { ctorGetterHits++; return NativePromise; },
        });
      }
      const ac = new AbortController();
      const syncNoSig = await evaluateGate([r], c, { nowSeconds: () => 200, verifyReview: () => false });
      const asyncNoSig = await evaluateGate([r], c, { nowSeconds: () => 200, verifyReview: async () => false });
      const syncSig = await evaluateGate([r], c, { nowSeconds: () => 200, signal: ac.signal, verifyReview: () => false });
      const asyncSig = await evaluateGate([r], c, { nowSeconds: () => 200, signal: ac.signal, verifyReview: async () => false });
      for (const [label, res] of [['syncNoSig', syncNoSig], ['asyncNoSig', asyncNoSig], ['syncSig', syncSig], ['asyncSig', asyncSig]]) {
        assert.equal(res.ok, true, `${mode}/${label}: ok`);
        assert.equal(res.value.decision, 'pending', `${mode}/${label}: verifyReview=false must NEVER forge passed`);
      }
      if (mode === 'constructor-getter') {
        assert.equal(ctorGetterHits, 0, 'Promise.prototype.constructor getter must not be invoked');
      }
    } finally {
      if (origSpecies) Object.defineProperty(Promise, Symbol.species, origSpecies);
      else delete Promise[Symbol.species];
      Promise.prototype.then = origThen;
      Object.defineProperty(Promise.prototype, 'constructor', {
        value: origCtor, writable: true, enumerable: false, configurable: true,
      });
    }
  }

  assert.ok(Object.isFrozen(ACCEPTANCE_LIMITS));
});

test('crypto-inventory: defeats bytes Proxy/Int8Array/detached/OOB RAB/SAB, sparse+extra, hidingProxy DoS, Array.some releaseEligible flip, and URL/Uint8Array poisons', async () => {
  const f = makeInventoryFixture('release-enabled');
  const okBase = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, f.files);
  assert.equal(okBase.releaseEligible, true);
  assert.deepEqual(okBase.findings, []);

  // Byte-view Proxy, reparented Int8Array, detached ArrayBuffer (non-empty & length 0), OOB RAB (non-empty & length 0),
  // SharedArrayBuffer under ArrayBuffer[Symbol.hasInstance] spoof must all fail closed!
  let byteTraps = 0;
  const byteProxy = new Proxy(f.files[0].bytes, {
    get(t, k, r) { byteTraps++; return Reflect.get(t, k, r); },
    ownKeys(t) { byteTraps++; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { byteTraps++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  const proxyRes = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    { path: f.files[0].path, bytes: byteProxy }, f.files[1],
  ]);
  assert.equal(proxyRes.releaseEligible, false);
  assert.equal(proxyRes.findings[0].code, 'UNSUPPORTED_RUNTIME');
  assert.equal(byteTraps, 0, 'byte-view Proxy must fail with zero traps');

  const repInt8 = new Int8Array(f.files[0].bytes.length);
  Object.setPrototypeOf(repInt8, Uint8Array.prototype);
  const repInt8Res = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    { path: f.files[0].path, bytes: repInt8 }, f.files[1],
  ]);
  assert.equal(repInt8Res.releaseEligible, false);
  assert.equal(repInt8Res.findings[0].code, 'UNSUPPORTED_RUNTIME');

  const ab = new ArrayBuffer(f.files[0].bytes.length);
  new Uint8Array(ab).set(f.files[0].bytes);
  const detached = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.equal((await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    { path: f.files[0].path, bytes: detached }, f.files[1],
  ])).releaseEligible, false);

  const ab0 = new ArrayBuffer(0);
  const detached0 = new Uint8Array(ab0);
  structuredClone(ab0, { transfer: [ab0] });
  const det0Res = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    ...f.files, { path: 'extra/empty.txt', bytes: detached0 },
  ]);
  assert.equal(det0Res.releaseEligible, false);
  assert.equal(det0Res.findings[0].code, 'UNSUPPORTED_RUNTIME');

  const rab = new ArrayBuffer(64, { maxByteLength: 128 });
  const oobRab = new Uint8Array(rab, 16, 16);
  rab.resize(8);
  assert.equal((await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    { path: f.files[0].path, bytes: oobRab }, f.files[1],
  ])).releaseEligible, false);

  const rab0 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobRab0 = new Uint8Array(rab0, 8, 0);
  rab0.resize(4);
  const oob0Res = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
    ...f.files, { path: 'extra/empty.txt', bytes: oobRab0 },
  ]);
  assert.equal(oob0Res.releaseEligible, false);
  assert.equal(oob0Res.findings[0].code, 'UNSUPPORTED_RUNTIME');

  if (typeof SharedArrayBuffer === 'function') {
    const sab = new SharedArrayBuffer(f.files[0].bytes.length);
    const sabView = new Uint8Array(sab);
    sabView.set(f.files[0].bytes);
    const origHasInst = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
    Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { value: () => true, configurable: true });
    try {
      const sabRes = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, [
        { path: f.files[0].path, bytes: sabView }, f.files[1],
      ]);
      assert.equal(sabRes.releaseEligible, false, 'SharedArrayBuffer must be rejected under ArrayBuffer[Symbol.hasInstance] spoof');
      assert.equal(sabRes.findings[0].code, 'UNSUPPORTED_RUNTIME');
    } finally {
      if (origHasInst) Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInst);
      else delete ArrayBuffer[Symbol.hasInstance];
    }
  }

  // Sparse + extra property & sparse + symbol arrays must fail closed!
  const sparseExtra = new Array(1);
  sparseExtra.extra = 1;
  const sparseSym = new Array(1);
  sparseSym[Symbol('x')] = 1;
  assert.equal((await verifyCryptoInventory(sparseExtra, f.lock, f.enabled, f.files)).releaseEligible, false);
  assert.equal((await verifyCryptoInventory(sparseSym, f.lock, f.enabled, f.files)).releaseEligible, false);
  assert.equal((await verifyCryptoInventory(f.inventory, f.lock, sparseExtra, f.files)).releaseEligible, false);

  // O(1) rejection on reparented Uint8Array(2M) / boxed String(500k) and populated hidingProxy!
  const makeHidingU8 = (fields) => {
    const u = new Uint8Array(2_000_000);
    Object.setPrototypeOf(u, Object.prototype);
    if (fields) Object.assign(u, fields);
    return new Proxy(u, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0' || prop === 'length') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  };
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const hidingLock = makeHidingU8(f.lock);
  const hidingInv = makeHidingU8(f.inventory[0]);
  const t0 = performance.now();
  assert.equal((await verifyCryptoInventory([repU8], f.lock, f.enabled, f.files)).releaseEligible, false);
  assert.equal((await verifyCryptoInventory([new Proxy(repStr, {})], f.lock, f.enabled, f.files)).releaseEligible, false);
  assert.equal((await verifyCryptoInventory([hidingInv], f.lock, f.enabled, f.files)).releaseEligible, false);
  assert.equal((await verifyCryptoInventory(f.inventory, hidingLock, f.enabled, f.files)).releaseEligible, false);
  assert.ok(performance.now() - t0 < 150, 'reparented exotics and populated hiding Proxies must reject in O(1)');

  // Object.prototype.value cannot trick snapshot() into invoking getters.
  let getterHits = 0;
  const getterInv = structuredClone(f.inventory[0]);
  Object.defineProperty(getterInv, 'license', { enumerable: true, get() { getterHits++; return 'MIT'; } });
  Object.defineProperty(Object.prototype, 'value', { value: 'MIT', configurable: true, writable: true });
  try {
    const gRes = await verifyCryptoInventory([getterInv], f.lock, f.enabled, f.files);
    assert.equal(gRes.releaseEligible, false);
    assert.equal(getterHits, 0, 'Object.prototype.value must not allow getter invocation in snapshot()');
  } finally {
    delete Object.prototype.value;
  }

  // CRITICAL: Array.prototype.some = () => false MUST NOT flip releaseEligible to true when blocking findings exist,
  // and Array.prototype.some = () => true MUST NOT suppress findings!
  const bad = makeInventoryFixture('release-enabled');
  bad.files[0].bytes[0] ^= 1;
  const origSome = Array.prototype.some;
  const origSet = Uint8Array.prototype.set;
  const origIter = Uint8Array.prototype[Symbol.iterator];
  const origUrlProto = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol');
  try {
    Array.prototype.some = () => false;
    const resFalse = await verifyCryptoInventory(bad.inventory, bad.lock, bad.enabled, bad.files);
    assert.equal(resFalse.releaseEligible, false, 'Array.prototype.some=false must NOT flip releaseEligible to true');
    assert.equal(resFalse.findings.length > 0, true);

    Array.prototype.some = () => true;
    const resTrue = await verifyCryptoInventory(bad.inventory, bad.lock, bad.enabled, bad.files);
    assert.equal(resTrue.releaseEligible, false, 'Array.prototype.some=true must NOT suppress blocking findings');
    assert.equal(resTrue.findings.length > 0, true);

    Array.prototype.some = origSome;
    Uint8Array.prototype.set = () => {};
    Uint8Array.prototype[Symbol.iterator] = () => { throw new Error('POISON_U8_ITER'); };
    Object.defineProperty(URL.prototype, 'protocol', { configurable: true, get: () => 'https:' });
    const okClean = await verifyCryptoInventory(f.inventory, f.lock, f.enabled, f.files);
    assert.equal(okClean.releaseEligible, true, 'must survive Uint8Array.set/iterator & URL.protocol poisoning');
    // HTTP URL MUST STILL be rejected even when URL.prototype.protocol is spoofed to https:!
    const httpFix = makeInventoryFixture('release-enabled');
    httpFix.inventory[0].sourceUrl = 'http://evil.example/src';
    const httpRes = await verifyCryptoInventory(httpFix.inventory, httpFix.lock, httpFix.enabled, httpFix.files);
    assert.equal(httpRes.releaseEligible, false, 'http:// sourceUrl must be rejected under URL.prototype.protocol spoof');
  } finally {
    Array.prototype.some = origSome;
    Uint8Array.prototype.set = origSet;
    Uint8Array.prototype[Symbol.iterator] = origIter;
    if (origUrlProto) Object.defineProperty(URL.prototype, 'protocol', origUrlProto);
  }

  // Finding #2: Empty os: [] or libc: [] MUST fail closed even when Object.prototype['0'] or Array.prototype['0'] is polluted!
  for (const protoTarget of [Object.prototype, Array.prototype]) {
    for (const [key, val, patch] of [
      ['os', 'linux', { dev: true, optional: true, os: [], libc: ['glibc'] }],
      ['libc', 'glibc', { dev: true, optional: true, os: ['linux'], libc: [] }],
    ]) {
      const fEmpty = makeInventoryFixture('release-enabled');
      Object.assign(fEmpty.lock.packages['node_modules/@test/curve'], patch);
      let idxHits = 0;
      const d = Object.create(null);
      d.configurable = true;
      d.get = () => { idxHits++; return val; };
      Object.defineProperty(protoTarget, '0', d);
      try {
        const res = await verifyCryptoInventory(fEmpty.inventory, fEmpty.lock, fEmpty.enabled, fEmpty.files);
        assert.equal(res.releaseEligible, false, `empty ${key} must fail under ${protoTarget === Object.prototype ? 'Object' : 'Array'}.prototype[0]`);
        assert.equal(res.findings[0].code, 'UNSUPPORTED_RUNTIME');
        if (protoTarget === Object.prototype) assert.equal(idxHits, 0, `empty ${key} must not hit Object.prototype[0] getter`);
      } finally {
        delete protoTarget['0'];
      }
    }
  }

  // Finding #3: Uint8Array placed in inventory/enabledCapabilities must NOT read Object.prototype.{id,capability,state}
  // and MUST produce a blocking finding (releaseEligible: false) even without pollution!
  const u8InvFix = makeInventoryFixture('release-enabled');
  u8InvFix.inventory.unshift(new Uint8Array(0));
  const u8NoPollute = await verifyCryptoInventory(u8InvFix.inventory, u8InvFix.lock, u8InvFix.enabled, u8InvFix.files);
  assert.equal(u8NoPollute.releaseEligible, false, 'Uint8Array in inventory must block release eligibility');
  assert.equal(u8NoPollute.findings[0].disposition, 'blocking');

  let u8ProtoHits = 0;
  for (const prop of ['id', 'capability', 'state']) {
    const d = Object.create(null);
    d.configurable = true;
    d.get = () => { u8ProtoHits++; return prop === 'id' ? 'curve' : prop === 'capability' ? 'identity' : 'candidate'; };
    Object.defineProperty(Object.prototype, prop, d);
  }
  try {
    const u8Polluted = await verifyCryptoInventory(
      [new Uint8Array(0), ...f.inventory], f.lock, [new Uint8Array(0), ...f.enabled], f.files,
    );
    assert.equal(u8Polluted.releaseEligible, false);
    assert.equal(u8ProtoHits, 0, 'Uint8Array elements in inventory/enabled must not hit Object.prototype.{id,capability,state}');
  } finally {
    for (const prop of ['id', 'capability', 'state']) delete Object.prototype[prop];
  }

  // Finding #4 (crypto-inventory): hidingProxy hiding '1024' (both has+gopd AND gopd-only under Object.prototype['1024']) must reject in O(1)!
  const makeHiding1024 = (fields, hideHas) => {
    const u = new Uint8Array(2_000_000);
    Object.setPrototypeOf(u, Object.prototype);
    if (fields) Object.assign(u, fields);
    return new Proxy(u, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === '0' || prop === 'length' || prop === '1024') return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      ...(hideHas ? {
        has(target, prop) {
          if (prop === '0' || prop === 'length' || prop === '1024') return false;
          return Reflect.has(target, prop);
        },
      } : {}),
    });
  };
  const t1 = performance.now();
  assert.equal((await verifyCryptoInventory(f.inventory, makeHiding1024(f.lock, true), f.enabled, f.files)).releaseEligible, false);
  Object.defineProperty(Object.prototype, '1024', { value: 'polluted', configurable: true, writable: true });
  try {
    assert.equal((await verifyCryptoInventory(f.inventory, makeHiding1024(f.lock, false), f.enabled, f.files)).releaseEligible, false);
  } finally {
    delete Object.prototype['1024'];
  }
  assert.ok(performance.now() - t1 < 150, 'hidingProxy hiding 1024 (has+gopd or polluted Object.prototype[1024]) must reject in O(1)');

  // Finding #5: Legitimate single numeric package name '1024' in lockfile must NOT be falsely rejected!
  const f1024 = makeInventoryFixture('release-enabled');
  f1024.lock.packages[''].devDependencies = { '1024': '1.0.0' };
  f1024.lock.packages['node_modules/1024'] = { version: '1.0.0', integrity: validSri, license: 'MIT', dev: true };
  const res1024 = await verifyCryptoInventory(f1024.inventory, f1024.lock, f1024.enabled, f1024.files);
  assert.equal(res1024.releaseEligible, true, 'valid lockfile with package named "1024" must remain accepted');
  assert.deepEqual(res1024.findings, []);

  // Round 2 Finding #2: Combined Promise.prototype.constructor + Promise.prototype.then pollution MUST NOT
  // forge SHA-256 verification on a tampered vector file to produce releaseEligible: true, and a
  // getter-only Promise.prototype.constructor must produce 0 getter hits!
  const tamperedFix = makeInventoryFixture('release-enabled');
  const expectedDigestBuf = createHash('sha256').update(tamperedFix.files[0].bytes).digest();
  const forgedArrayBuffer = expectedDigestBuf.buffer.slice(
    expectedDigestBuf.byteOffset, expectedDigestBuf.byteOffset + expectedDigestBuf.byteLength,
  );
  tamperedFix.files[0].bytes = enc('TAMPERED VECTOR CONTENT!!\n');
  const NativePromise = Promise;
  const origThen = Promise.prototype.then;
  const origCtor = Promise.prototype.constructor;
  try {
    let thenCalls = 0;
    Promise.prototype.constructor = function () {};
    Promise.prototype.then = function (onFulfilled, onRejected) {
      if (thenCalls++ === 0) {
        return NativePromise.resolve(typeof onFulfilled === 'function' ? onFulfilled(forgedArrayBuffer) : forgedArrayBuffer);
      }
      return origThen.call(this, onFulfilled, onRejected);
    };
    const forgeRes = await verifyCryptoInventory(
      tamperedFix.inventory, tamperedFix.lock, tamperedFix.enabled, tamperedFix.files,
    );
    assert.equal(forgeRes.releaseEligible, false, 'constructor+then poison MUST NOT forge SHA-256 on tampered vector');
    assert.equal(forgeRes.findings[0].code, 'UNSUPPORTED_RUNTIME');
    assert.equal(thenCalls, 0, 'verifyCryptoInventory must not invoke Promise.prototype.then under constructor tamper');

    Promise.prototype.then = origThen;
    let ctorHits = 0;
    Object.defineProperty(Promise.prototype, 'constructor', {
      configurable: true,
      get() { ctorHits++; return NativePromise; },
    });
    const getterRes = await verifyCryptoInventory(
      tamperedFix.inventory, tamperedFix.lock, tamperedFix.enabled, tamperedFix.files,
    );
    assert.equal(getterRes.releaseEligible, false);
    assert.equal(getterRes.findings[0].code, 'UNSUPPORTED_RUNTIME');
    assert.equal(ctorHits, 0, 'verifyCryptoInventory must not invoke Promise.prototype.constructor getter');
  } finally {
    Promise.prototype.then = origThen;
    Object.defineProperty(Promise.prototype, 'constructor', {
      value: origCtor, writable: true, enumerable: false, configurable: true,
    });
  }

  assert.ok(Object.isFrozen(INVENTORY_LIMITS));
});

test('subprocess: full prototype pollution immunity across acceptance-gates and crypto-inventory', () => {
  const script = `
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evaluateGate } from './packages/security/src/acceptance-gates.ts';
import { verifyCryptoInventory } from './packages/security/src/crypto-inventory.ts';

const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const digest = (ch) => ch.repeat(64);
const validSri = 'sha512-' + Buffer.alloc(64, 7).toString('base64');

const c = {
  format: 'p2p-offramp/acceptance-candidate/v1', sourceCommit: 'a'.repeat(40),
  specDigests: [{ id: 'G24', sha256: digest('1') }],
  artifactDigests: ['asset', 'compiler', 'dependencies', 'build-recipe', 'deployment'].map((kind, i) => ({
    id: kind, kind, sha256: digest(String(i + 2)),
  })),
  contributors: { designers: ['designer'], implementers: ['implementer'] },
  requirements: [{
    id: 'native-release', milestone: 'M2A', mandatory: true, advertised: true,
    targets: [{ id: 'desktop', kind: 'automated' }], reviewRole: 'independent-reviewer',
  }],
};
const r1 = {
  id: 'run-1', milestone: 'M2A', requirementIds: ['native-release'],
  specDigests: structuredClone(c.specDigests), sourceCommit: c.sourceCommit,
  artifactDigests: structuredClone(c.artifactDigests),
  testCases: [{ id: 'tc-1', requirementId: 'native-release', targetId: 'desktop', result: 'fail', reportDigest: digest('9') }],
  targetMatrix: [{ id: 'desktop', kind: 'automated', environment: 'local-node' }], reportDigests: [digest('9')],
  reviewer: { id: 'reviewer', role: 'independent-reviewer', scope: ['native-release'] },
  decision: 'failed', decidedAt: 100, expiresOnChange: true,
};
const r2 = {
  id: 'run-2', milestone: 'M2A', requirementIds: ['native-release'],
  specDigests: structuredClone(c.specDigests), sourceCommit: c.sourceCommit,
  artifactDigests: structuredClone(c.artifactDigests),
  testCases: [{ id: 'tc-2', requirementId: 'native-release', targetId: 'desktop', result: 'pass', reportDigest: digest('8') }],
  targetMatrix: [{ id: 'desktop', kind: 'automated', environment: 'local-node' }], reportDigests: [digest('8')],
  reviewer: { id: 'reviewer', role: 'independent-reviewer', scope: ['native-release'] },
  decision: 'passed', decidedAt: 101, expiresOnChange: true, supersedes: ['run-1'],
};
const selfRev = structuredClone(r2);
selfRev.id = 'run-3';
selfRev.supersedes = [];
selfRev.reviewer.id = 'IMPLEMENTER';

const vec = enc('independent known answer\\n');
const rev = enc('named review of pinned configuration');
const profObj = {
  profile: 'WebCrypto-G02-v1',
  observed: [{ engine: 'Chromium', version: '154.0.8037.57', platform: 'Linux', qualification: 'local', checks: ['vectors'] }],
  unassessed: ['Firefox'],
};
const profBytes = enc(JSON.stringify(profObj));
const dupProfBytes = enc('{"profile":"wrong","pro\\\\u0066ile":"WebCrypto-G02-v1","observed":[{"engine":"Chromium","version":"1.0","platform":"Linux","qualification":"local","checks":["vectors"]}],"unassessed":[]}');
const inv = [
  {
    id: 'curve', capability: 'identity', primitive: 'secp256k1',
    sourceUrl: 'https://example.org/source/123', version: '2.4.0', integrity: validSri, license: 'MIT', runtime: 'npm',
    review: { status: 'accepted', reviewer: 'Independent Reviewer', evidencePath: 'reviews/curve.md' },
    vectors: [{ path: 'fixtures/curve.txt', sha256: sha(vec), provenanceUrl: 'https://example.org/vec' }],
  },
  {
    id: 'native-aes', capability: 'vault', primitive: 'AES-GCM',
    sourceUrl: 'https://example.org/webcrypto', version: 'WebCrypto-G02-v1',
    integrity: 'browser-profile:security/browser-support.json', license: 'W3C', runtime: 'browser-built-in',
    review: { status: 'accepted', reviewer: 'Independent Reviewer', evidencePath: 'reviews/curve.md' },
    vectors: [{ path: 'fixtures/curve.txt', sha256: sha(vec), provenanceUrl: 'https://example.org/vec' }],
  },
];
const lock = {
  name: 'example', version: '1.0.0', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'example', version: '1.0.0', dependencies: { '@test/curve': '2.4.0' } },
    'node_modules/@test/curve': {
      version: '2.4.0', resolved: 'https://example.org/curve.tgz', integrity: validSri, license: 'MIT',
    },
  },
};
const enabled = [
  { capability: 'identity', state: 'release-enabled', implementations: [{ inventoryId: 'curve', packageName: '@test/curve' }] },
  { capability: 'vault', state: 'release-enabled', implementations: [{ inventoryId: 'native-aes' }] },
];
const files = [
  { path: 'fixtures/curve.txt', bytes: vec },
  { path: 'reviews/curve.md', bytes: rev },
  { path: 'security/browser-support.json', bytes: profBytes },
];
const dupFiles = [
  { path: 'fixtures/curve.txt', bytes: vec },
  { path: 'reviews/curve.md', bytes: rev },
  { path: 'security/browser-support.json', bytes: dupProfBytes },
];

// Install TOTAL prototype pollution!
let setterHits = 0;
let getterHits = 0;
let codeGetterHits = 0;
let toJsonHits = 0;
const trapProps = [
  'value', 'name', 'code', 'ok', 'error', 'kind', 'id', 'sha256', 'format', 'sourceCommit', 'specDigests',
  'artifactDigests', 'contributors', 'designers', 'implementers', 'requirements', 'milestone', 'mandatory',
  'advertised', 'targets', 'reviewRole', 'requirementIds', 'testCases', 'targetMatrix', 'reportDigests',
  'reviewer', 'role', 'scope', 'decision', 'decidedAt', 'expiresOnChange', 'supersedes', 'environment',
  'requirementId', 'targetId', 'result', 'reportDigest', 'recordId', 'scopeOnly', 'releaseEnabled',
  'promotionAllowed', 'findings', 'supersededRecordIds', 'totals', 'pass', 'fail', 'unsupported', 'not-run',
  'once', 'path', 'disposition', 'releaseEligible', 'capability', 'primitive', 'sourceUrl', 'version',
  'integrity', 'license', 'runtime', 'review', 'vectors', 'status', 'evidencePath', 'provenanceUrl',
  'state', 'implementations', 'inventoryId', 'packageName', 'lockfileVersion', 'requires', 'packages',
  'dependencies', 'optionalDependencies', 'peerDependencies', 'link', 'peer', 'os', 'libc', 'dev', 'optional',
  'profile', 'observed', 'unassessed', 'engine', 'platform', 'qualification', 'checks', 'bytes',
];
const descProps = ['get', 'set', 'enumerable', 'writable', 'configurable'];
for (let i = 0; i < trapProps.length; i++) {
  const prop = trapProps[i];
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { if (prop === 'code') codeGetterHits++; else getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, prop, d);
}
for (let i = 0; i < descProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON_DESC'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, descProps[i], d);
}
const toJsonDesc = Object.create(null);
toJsonDesc.configurable = true;
toJsonDesc.value = () => { toJsonHits++; return 'POISON_JSON'; };
Object.defineProperty(Object.prototype, 'toJSON', toJsonDesc);

const boom = () => { throw new Error('POISONED_PROTO'); };
const origPop = Array.prototype.pop;
const arrMethods = ['map', 'filter', 'some', 'every', 'find', 'includes', 'sort', 'join', 'slice', 'push',
  'pop', 'forEach', 'reduce', 'unshift', 'at', 'flatMap', 'entries'];
for (let i = 0; i < arrMethods.length; i++) Array.prototype[arrMethods[i]] = boom;
Array.prototype[Symbol.iterator] = boom;
const strMethods = ['slice', 'split', 'startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf',
  'replace', 'replaceAll', 'match', 'padStart', 'charCodeAt', 'repeat', 'toLowerCase', 'trim'];
for (let i = 0; i < strMethods.length; i++) String.prototype[strMethods[i]] = boom;
String.prototype[Symbol.iterator] = boom;
RegExp.prototype.test = boom;
RegExp.prototype.exec = boom;
Set.prototype.has = boom;
Set.prototype.add = boom;
Set.prototype.delete = boom;
Map.prototype.get = boom;
Map.prototype.set = boom;
Map.prototype.has = boom;
Map.prototype.keys = boom;
Map.prototype.values = boom;
WeakMap.prototype.get = boom;
WeakMap.prototype.set = boom;
WeakMap.prototype.has = boom;
Uint8Array.prototype.every = boom;
Uint8Array.prototype.fill = boom;
Uint8Array.prototype.subarray = boom;
Uint8Array.prototype.slice = boom;
Uint8Array.prototype.set = boom;
Uint8Array.prototype[Symbol.iterator] = boom;
Uint8Array.from = boom;
Uint8Array.of = boom;
const falseDesc = Object.create(null);
falseDesc.value = () => false;
falseDesc.configurable = true;
Object.defineProperty(Uint8Array, Symbol.hasInstance, falseDesc);
Object.defineProperty(ArrayBuffer, Symbol.hasInstance, falseDesc);
const zeroLenDesc = Object.create(null);
zeroLenDesc.get = () => 0;
zeroLenDesc.configurable = true;
Object.defineProperty(Uint8Array.prototype, 'length', zeroLenDesc);
const boomGetDesc = Object.create(null);
boomGetDesc.get = boom;
boomGetDesc.configurable = true;
Object.defineProperty(ArrayBuffer.prototype, 'byteLength', boomGetDesc);
Object.defineProperty(AbortSignal.prototype, 'aborted', boomGetDesc);
Object.defineProperty(URL.prototype, 'protocol', boomGetDesc);
Object.defineProperty(URL.prototype, 'username', boomGetDesc);
Object.defineProperty(URL.prototype, 'password', boomGetDesc);
EventTarget.prototype.addEventListener = boom;
EventTarget.prototype.removeEventListener = boom;
TextDecoder.prototype.decode = boom;
const origStringify = JSON.stringify;
JSON.stringify = () => '""';
JSON.parse = boom;
Math.floor = boom;
Date.now = boom;
const NativePromise = Promise;
const origSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
const origThen = Promise.prototype.then;
const speciesDesc = Object.create(null);
speciesDesc.configurable = true;
speciesDesc.get = () => class ForgedPromise { constructor() { return NativePromise.resolve(true); } };
Object.defineProperty(Promise, Symbol.species, speciesDesc);
Promise.prototype.then = function (onFulfilled) {
  return NativePromise.resolve(typeof onFulfilled === 'function' ? onFulfilled(true) : true);
};
Promise.race = boom;
globalThis.URL = boom;

// Exercise acceptance-gates under total prototype pollution (including supersession, default clock, AbortSignal, false verifier, and self-review).
const ac = new AbortController();
const gatePass = await evaluateGate([r1, r2], c, { signal: ac.signal, verifyReview: async () => true });
assert.equal(gatePass.ok, true);
assert.equal(gatePass.value.decision, 'passed');
assert.equal(gatePass.value.findings.length, 0);
assert.equal(gatePass.value.supersededRecordIds.length, 1);
assert.equal(gatePass.value.supersededRecordIds[0], 'run-1');
assert.equal(gatePass.value.totals.pass, 1);

const gateFalse = await evaluateGate([r1, r2], c, { signal: ac.signal, verifyReview: async () => false });
assert.equal(gateFalse.ok, true);
assert.equal(gateFalse.value.decision, 'failed');

const gateSelf = await evaluateGate([selfRev], c, { nowSeconds: () => 200, verifyReview: () => true });
assert.equal(gateSelf.ok, true);
assert.equal(gateSelf.value.decision, 'pending');
assert.equal(gateSelf.value.findings.length, 2);
assert.equal(gateSelf.value.findings[0].code, 'TARGET_UNTESTED');
assert.equal(gateSelf.value.findings[1].code, 'REVIEW_SCOPE_MISMATCH');

ac.abort();
const gateCancelled = await evaluateGate([r2], c, { signal: ac.signal, verifyReview: () => true });
assert.equal(gateCancelled.ok, false);
assert.equal(gateCancelled.error.code, 'CANCELLED');

// Exercise crypto-inventory under total prototype pollution (npm + browser-built-in + duplicate browser-profile key rejection).
const invPass = await verifyCryptoInventory(inv, lock, enabled, files);
assert.equal(invPass.releaseEligible, true);
assert.equal(invPass.findings.length, 0);

const invDupProf = await verifyCryptoInventory(inv, lock, enabled, dupFiles);
assert.equal(invDupProf.releaseEligible, false);
assert.equal(invDupProf.findings.length, 1);
assert.equal(invDupProf.findings[0].code, 'UNSUPPORTED_RUNTIME');

Promise.prototype.then = origThen;
if (origSpecies) {
  const restoreSpecies = Object.create(null);
  restoreSpecies.configurable = true;
  restoreSpecies.get = origSpecies.get;
  Object.defineProperty(Promise, Symbol.species, restoreSpecies);
}
Array.prototype.pop = origPop;
JSON.stringify = origStringify;
delete Uint8Array.prototype.length;
for (let i = 0; i < descProps.length; i++) delete Object.prototype[descProps[i]];
for (let i = 0; i < trapProps.length; i++) delete Object.prototype[trapProps[i]];
delete Object.prototype.toJSON;
assert.equal(setterHits, 0, 'Object.prototype setter hits must be 0');
assert.equal(getterHits, 0, 'Object.prototype getter hits must be 0');
assert.equal(toJsonHits, 0, 'Object.prototype.toJSON hits must be 0');
console.log('PROTO_POLLUTION_OK');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(run.status, 0, `subprocess failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.match(run.stdout, /PROTO_POLLUTION_OK/);
});
