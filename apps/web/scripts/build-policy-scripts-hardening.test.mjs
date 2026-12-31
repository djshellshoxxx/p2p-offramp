import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  JSQR_DIST_SHA256,
  QR_DECODER_ENTRY,
  QR_DECODER_GRAPH,
  QR_DECODER_MODULES,
  assertNotQrDecoderModule,
  assertQrDecoderModule,
  completeQrWorkerLicense,
  inspectQrArtifact,
  qrDecoderGraph,
} from './qr-build-policy.mjs';
import {
  assertModuleAdmitted,
  offlinePolicy,
  policyMarkup,
  staticBuildPlugin,
} from './static-build-plugin.mjs';
import { localizeShellHtml, sourceLocalePlugin } from './source-locale.mjs';
import { TOKENS_JSON, flattenTokens, renderTokensCss } from './design-tokens.mjs';
import { PORTAL_HEADER_RECIPE, PORTAL_HEADERS, PORTAL_META_CSP } from '../../../scripts/portal/policy.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const QR_POLICY_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/qr-build-policy.mjs')).href;
const STATIC_PLUGIN_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/static-build-plugin.mjs')).href;
const SOURCE_LOCALE_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/source-locale.mjs')).href;
const DESIGN_TOKENS_URL = pathToFileURL(resolve(REPO_ROOT, 'apps/web/scripts/design-tokens.mjs')).href;
const PORTAL_POLICY_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/portal/policy.mjs')).href;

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

/** Mirrors Rolldown's mutable OutputChunk/OutputAsset Proxy: mutations live in `cache`, not `target`. */
function makeRolldownMutableProxy(target, mutatedCache) {
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (Object.hasOwn(mutatedCache, prop)) return mutatedCache[prop];
      return Reflect.get(t, prop, receiver);
    },
    set(_t, prop, value) {
      mutatedCache[prop] = value;
      return true;
    },
  });
}

function makeQrArtifactFixture() {
  const asset = 'assets/decode.worker-abc123.js';
  const source = 'self.onmessage = () => {};';
  const sha = createHash('sha256').update(source).digest('hex');
  const modules = QR_DECODER_MODULES.map(path => ({
    path,
    sha256: path === 'node_modules/jsqr/dist/jsQR.js' ? JSQR_DIST_SHA256 : 'a'.repeat(64),
  }));
  const graph = {
    version: 1,
    scope: 'public-qr-decoder',
    entry: QR_DECODER_ENTRY,
    asset: { path: asset, sha256: sha },
    modules,
    authority: 'none',
    privateRuntime: false,
    network: false,
  };
  const licenses = [{ name: 'jsqr', version: '1.4.0', identifier: 'Apache-2.0', text: 'Apache License Version 2.0' }];
  return {
    asset,
    source,
    modules,
    graph,
    files: {
      [asset]: source,
      [QR_DECODER_GRAPH]: JSON.stringify(graph),
      'third-party-licenses.json': JSON.stringify(licenses),
    },
    document: [{ path: 'apps/web/src/ui/QrPanel.tsx' }],
    native: [{ path: 'apps/web/src/workers/vault.worker.ts' }],
  };
}

test('qr-build-policy: rejects Proxy/invalid/case-spoof/symlink/accessor/cyclic inputs, reads Rolldown mutated Proxies, and survives _options/TypedArray/prototype poisons', async t => {
  // Refuses Proxy/non-string paths and case-variant jsqr paths.
  assert.throws(() => assertQrDecoderModule(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => assertQrDecoderModule(123), /QR_DECODER_MODULE/);
  assert.throws(() => assertNotQrDecoderModule(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => assertNotQrDecoderModule(null), /QR_DECODER_SCOPE/);
  assert.throws(() => assertNotQrDecoderModule('node_modules/jsQR/dist/jsQR.js'), /QR_DECODER_SCOPE/);

  // qrDecoderGraph and inspectQrArtifact refuse Proxies, malformed structures, cyclic prototypes, non-object bundle entries, own accessors, and non-enumerable graph entries.
  const fx = makeQrArtifactFixture();
  assert.throws(() => qrDecoderGraph(trapProxy, {}, () => ''), err => !err.message.includes('PROXY_'));
  assert.throws(() => qrDecoderGraph(fx.modules, null, () => ''), /QR_DECODER_ASSET/);
  assert.throws(() => qrDecoderGraph(fx.modules, { bad: null }, () => ''), /QR_DECODER_ASSET/);
  assert.throws(() => qrDecoderGraph(fx.modules, {}, new Proxy(() => '', { apply() { throw Error('PROXY_FN'); } })), err => !err.message.includes('PROXY_FN'));
  assert.throws(() => inspectQrArtifact(trapProxy, [], []), err => !err.message.includes('PROXY_'));
  assert.throws(() => inspectQrArtifact({}, trapProxy, []), err => !err.message.includes('PROXY_'));
  assert.throws(() => inspectQrArtifact({}, [], trapProxy), err => !err.message.includes('PROXY_'));

  // Cyclic Proxy prototype chain MUST throw QR_DECODER_ASSET instead of looping forever (M-1).
  const cyclic = new Proxy({}, {
    getPrototypeOf() { return cyclic; },
    getOwnPropertyDescriptor() { return undefined; },
  });
  assert.throws(() => qrDecoderGraph(fx.modules, { [fx.asset]: cyclic }, id => id), /QR_DECODER_ASSET/);

  // Rolldown mutable OutputChunk Proxy: qrDecoderGraph MUST hash the mutated `cache.code`, not stale `target.code` (H-2).
  const mutatedCode = 'self.onmessage = () => { return 42; };';
  const expectedMutatedSha = createHash('sha256').update(mutatedCode).digest('hex');
  const rolldownChunk = makeRolldownMutableProxy(
    { type: 'chunk', isEntry: true, fileName: fx.asset, facadeModuleId: QR_DECODER_ENTRY, code: fx.source },
    { code: mutatedCode },
  );
  const rolldownBundle = makeRolldownMutableProxy({ [fx.asset]: { type: 'asset' } }, { [fx.asset]: rolldownChunk });
  const mutatedGraph = qrDecoderGraph(fx.modules, rolldownBundle, id => id);
  assert.equal(mutatedGraph.asset.sha256, expectedMutatedSha);

  // Own accessor properties on `files` and non-enumerable `qr-graph-worker.json` MUST be caught (M-3).
  const filesWithAccessor = { ...fx.files };
  Object.defineProperty(filesWithAccessor, 'assets/decode.worker-extra.js', { enumerable: true, get() { return 'evil'; } });
  assert.throws(() => inspectQrArtifact(filesWithAccessor, fx.document, fx.native), /CORE_GRAPH_INVALID/);

  const unreachableNonEnumGraph = {};
  Object.defineProperty(unreachableNonEnumGraph, QR_DECODER_GRAPH, { enumerable: false, value: JSON.stringify(fx.graph) });
  assert.throws(() => inspectQrArtifact(unreachableNonEnumGraph, [{ path: 'apps/web/src/main.tsx' }], fx.native), /QR_DECODER_UNREACHABLE/);

  const unreachableAccessorAsset = {};
  Object.defineProperty(unreachableAccessorAsset, fx.asset, { enumerable: true, get() { return fx.source; } });
  assert.throws(() => inspectQrArtifact(unreachableAccessorAsset, [{ path: 'apps/web/src/main.tsx' }], fx.native), /CORE_GRAPH_INVALID/);

  // completeQrWorkerLicense rejects symlinked qr-graph-worker.json, symlinked dependencyRoot/jsqr, and pins non-configurable Promise ctor.
  const dir = await mkdtemp(join(tmpdir(), 'p2p-qr-policy-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const realGraph = join(dir, 'real-graph.json');
  await writeFile(realGraph, JSON.stringify(fx.graph));
  await symlink(realGraph, join(dir, QR_DECODER_GRAPH));
  const symLicenseP = completeQrWorkerLicense(dir, [], join(REPO_ROOT, 'node_modules'));
  assertNonConfigurablePromiseCtor(symLicenseP);
  await assert.rejects(symLicenseP);
  await assert.rejects(completeQrWorkerLicense('', [], join(REPO_ROOT, 'node_modules')));
  await assert.rejects(completeQrWorkerLicense(dir, trapProxy, join(REPO_ROOT, 'node_modules')), err => !err.message.includes('PROXY_'));

  const okDir = join(dir, 'ok');
  await mkdir(okDir);
  await writeFile(join(okDir, QR_DECODER_GRAPH), JSON.stringify(fx.graph));
  const inv = [];
  await completeQrWorkerLicense(okDir, inv, join(REPO_ROOT, 'node_modules'));
  assert.equal(inv.length, 1);
  assert.equal(inv[0].name, 'jsqr');

  const symDepRoot = join(dir, 'sym-deps');
  await mkdir(symDepRoot);
  await symlink(join(REPO_ROOT, 'node_modules/jsqr'), join(symDepRoot, 'jsqr'));
  await assert.rejects(completeQrWorkerLicense(okDir, [], symDepRoot), /QR_DECODER_PIN/);

  // Isolated subprocess poison test exercising all exported functions under _options, TypedArray, Hash, Set, RegExp, Array, Object, and Promise poisons.
  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const mod = await import(${JSON.stringify(QR_POLICY_URL)});
    const okDir = ${JSON.stringify(okDir)};
    const depRoot = ${JSON.stringify(join(REPO_ROOT, 'node_modules'))};
    const fxJson = ${JSON.stringify(JSON.stringify(fx))};
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origSetHas = Set.prototype.has;
    const origRegExpExec = RegExp.prototype.exec;
    const origStrInc = String.prototype.includes;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origArrMap = Array.prototype.map;
    const origArrFilter = Array.prototype.filter;
    const origArrSome = Array.prototype.some;
    const origArrFind = Array.prototype.find;
    const origArrPush = Array.prototype.push;
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLen = Object.getOwnPropertyDescriptor(taProto, 'length');
    const origTaBL = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
    const origTaBO = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
    const origTaBuf = Object.getOwnPropertyDescriptor(taProto, 'buffer');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    hashProto.update = function(...a) { poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function() { poisonHits++; return 'ff'.repeat(32); };
    Set.prototype.has = () => { poisonHits++; return true; };
    RegExp.prototype.exec = () => { poisonHits++; return ['FORGED']; };
    String.prototype.includes = () => { poisonHits++; return true; };
    Array.prototype[Symbol.iterator] = function() { poisonHits++; return origArrIter.call(this); };
    Array.prototype.map = () => { poisonHits++; return []; };
    Array.prototype.filter = () => { poisonHits++; return []; };
    Array.prototype.some = () => { poisonHits++; return true; };
    Array.prototype.find = () => { poisonHits++; return undefined; };
    Array.prototype.push = () => { poisonHits++; return 0; };
    Object.defineProperty(Object.prototype, '_options', np({ configurable: true, set() { poisonHits++; } }));
    Object.defineProperty(taProto, 'length', np({ configurable: true, get() { if (this instanceof Uint8Array) { poisonHits++; return 0; } return origTaLen.get.call(this); } }));
    Object.defineProperty(taProto, 'byteLength', np({ configurable: true, get() { if (this instanceof Uint8Array) { poisonHits++; return 0; } return origTaBL.get.call(this); } }));
    Object.defineProperty(taProto, 'byteOffset', np({ configurable: true, get() { if (this instanceof Uint8Array) { poisonHits++; return 99; } return origTaBO.get.call(this); } }));
    Object.defineProperty(taProto, 'buffer', np({ configurable: true, get() { if (this instanceof Uint8Array) { poisonHits++; return new ArrayBuffer(0); } return origTaBuf.get.call(this); } }));
    Object.defineProperty(Object.prototype, mod.QR_DECODER_GRAPH, np({ configurable: true, get() { poisonHits++; return '{}'; } }));
    Object.defineProperty(Object.prototype, 'authority', np({ configurable: true, get() { poisonHits++; return 'none'; } }));
    Object.defineProperty(Object.prototype, 'code', np({ configurable: true, get() { poisonHits++; return 'HIJACKED'; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      const fxData = JSON.parse(fxJson);
      mod.assertQrDecoderModule(mod.QR_DECODER_ENTRY);
      let badModRejected = false;
      try { mod.assertQrDecoderModule('packages/storage/index.ts'); } catch { badModRejected = true; }
      let scopeRejected = false;
      try { mod.assertNotQrDecoderModule('node_modules/jsqr/dist/jsQR.js'); } catch { scopeRejected = true; }
      const bundle = { [fxData.asset]: { type: 'chunk', isEntry: true, fileName: fxData.asset, facadeModuleId: mod.QR_DECODER_ENTRY, code: fxData.source } };
      const builtGraph = mod.qrDecoderGraph(fxData.modules, bundle, id => id);
      const inspected = mod.inspectQrArtifact(fxData.files, fxData.document, fxData.native);
      const badFiles = JSON.parse(fxJson).files;
      badFiles[fxData.asset] = 'tampered';
      let tamperedRejected = false;
      try { mod.inspectQrArtifact(badFiles, fxData.document, fxData.native); } catch { tamperedRejected = true; }
      let inheritedGraphRejected = false;
      try { mod.inspectQrArtifact({ [fxData.asset]: fxData.source }, fxData.document, fxData.native); } catch { inheritedGraphRejected = true; }
      const inventory = [];
      await mod.completeQrWorkerLicense(okDir, inventory, depRoot);
      console.log(JSON.stringify({
        poisonHits,
        badModRejected,
        scopeRejected,
        builtOk: builtGraph.asset.sha256 === fxData.graph.asset.sha256,
        inspectedOk: inspected.decoderVersion === '1.4.0',
        tamperedRejected,
        inheritedGraphRejected,
        invLen: inventory.length,
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      Set.prototype.has = origSetHas;
      RegExp.prototype.exec = origRegExpExec;
      String.prototype.includes = origStrInc;
      Array.prototype[Symbol.iterator] = origArrIter;
      Array.prototype.map = origArrMap;
      Array.prototype.filter = origArrFilter;
      Array.prototype.some = origArrSome;
      Array.prototype.find = origArrFind;
      Array.prototype.push = origArrPush;
      Object.defineProperty(taProto, 'length', origTaLen);
      Object.defineProperty(taProto, 'byteLength', origTaBL);
      Object.defineProperty(taProto, 'byteOffset', origTaBO);
      Object.defineProperty(taProto, 'buffer', origTaBuf);
      delete Object.prototype._options;
      delete Object.prototype[mod.QR_DECODER_GRAPH];
      delete Object.prototype.authority;
      delete Object.prototype.code;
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
  assert.equal(res.badModRejected, true);
  assert.equal(res.scopeRejected, true);
  assert.equal(res.builtOk, true);
  assert.equal(res.inspectedOk, true);
  assert.equal(res.tamperedRejected, true);
  assert.equal(res.inheritedGraphRejected, true);
  assert.equal(res.invLen, 1);
});

test('static-build-plugin: hardens against Symbol.replace/split, Rolldown Proxy cache, posix mutation, iterator/TypedArray/_options poisons, and malformed inputs', async t => {
  // Input guards for policyMarkup, assertModuleAdmitted, staticBuildPlugin.
  assert.throws(() => policyMarkup(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => policyMarkup({ meta: trapProxy }), err => !err.message.includes('PROXY_'));
  assert.throws(() => assertModuleAdmitted(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => assertModuleAdmitted('apps/web/src/main.tsx', 'yes'));
  assert.throws(() => assertModuleAdmitted('apps/web/src/main.tsx', false, 1));
  assert.throws(() => assertModuleAdmitted('apps/web/src/main.tsx', false, false, 'true'));
  assert.throws(() => staticBuildPlugin(''));
  assert.throws(() => staticBuildPlugin('/tmp/bad\0root'));
  assert.throws(() => staticBuildPlugin(REPO_ROOT, 'meta', 'not-bool'));
  assert.throws(() => staticBuildPlugin(REPO_ROOT, 'meta', false, trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => staticBuildPlugin(REPO_ROOT, 'meta', false, { relayOrigin: 'ws://127.0.0.1:1', [Symbol('x')]: 1 }), /LOCALNET_PROFILE_INVALID/);
  assert.throws(() => staticBuildPlugin(REPO_ROOT, 'meta', false, null, trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => staticBuildPlugin(REPO_ROOT, 'meta', false, null, { rpcOrigin: 'http://127.0.0.1:8899', [Symbol('x')]: 1 }), /SOLANA_LOCALNET_PROFILE_INVALID/);

  const dir = await mkdtemp(join(tmpdir(), 'p2p-static-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'apps/web/src'), { recursive: true });
  const realJs = join(dir, 'apps/web/src/real.ts');
  const linkJs = join(dir, 'apps/web/src/link.ts');
  await writeFile(realJs, 'export const ok = 1;\n');
  await symlink(realJs, linkJs);

  const plugin = staticBuildPlugin(dir, 'meta', false, null, null);
  const badBundleP = plugin.generateBundle.call(
    { getModuleIds: () => [linkJs], getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
    {},
    {},
  );
  assertNonConfigurablePromiseCtor(badBundleP);
  await assert.rejects(badBundleP, /NON_CORE_MODULE/);

  // Non-object receiver (`this === undefined`), cyclic prototype, truthy non-boolean `isExternal`, non-object bundle entry, non-boolean iterator `done`, and malformed assets MUST fail closed (M-1, H-4, L-1).
  await assert.rejects(plugin.generateBundle.call(undefined, {}, {}), /NON_CORE_MODULE/);
  const cyclic = new Proxy({}, {
    getPrototypeOf() { return cyclic; },
    getOwnPropertyDescriptor() { return undefined; },
  });
  await assert.rejects(
    plugin.generateBundle.call({ getModuleIds: () => [realJs], getModuleInfo: () => cyclic, emitFile() {} }, {}, {}),
    /NON_CORE_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call({ getModuleIds: () => [realJs], getModuleInfo: () => ({ isExternal: 'absolute' }), emitFile() {} }, {}, {}),
    /EXTERNAL_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call({ getModuleIds: () => [realJs], getModuleInfo: () => ({ isExternal: false }), emitFile() {} }, {}, { 'assets/x.js': null }),
    /NON_CORE_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call({ getModuleIds: () => ({ next: () => ({ done: 'yes', value: realJs }) }), getModuleInfo: () => ({ isExternal: false }), emitFile() {} }, {}, {}),
    /NON_CORE_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call(
      { getModuleIds: () => [realJs], getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
      {},
      { 'assets/app.css': { type: 'asset', fileName: 'assets/app.css', originalFileNames: trapProxy, source: 'body{}' } },
    ),
    /NON_CORE_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call(
      { getModuleIds: () => [realJs], getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
      {},
      { 'assets/index-abc.js': { type: 'chunk', code: 123 } },
    ),
    /NON_CORE_MODULE/,
  );
  await assert.rejects(
    plugin.generateBundle.call(
      { getModuleIds: () => [realJs], getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
      {},
      { 'assets/app.css': { type: 'asset', fileName: 'assets/app.css', originalFileNames: [], source: {} } },
    ),
    /NON_CORE_MODULE/,
  );

  // Rolldown mutable OutputChunk Proxy: mutated `eval(...)` in Proxy `cache` MUST be caught by inspectArtifactFiles (H-2).
  const mutatedBadChunk = makeRolldownMutableProxy(
    { type: 'chunk', code: 'export const ok = 1;' },
    { code: 'export const bad = eval("1+1");' },
  );
  await assert.rejects(
    plugin.generateBundle.call(
      { getModuleIds: () => [realJs].values(), getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
      {},
      makeRolldownMutableProxy({ 'assets/index-abc.js': { type: 'chunk', code: 'export const ok = 1;' } }, { 'assets/index-abc.js': mutatedBadChunk }),
    ),
    /ARTIFACT_POLICY|eval/i,
  );

  // Isolated subprocess poison test covering ALL H-1..H-6 poisons:
  // Object/String[Symbol.replace|split], path.posix mutation, %ArrayIteratorPrototype%.next, %TypedArray%.prototype.*, Object.prototype._options, toJSON, BigIntStats, Promise.
  const res = runIsolated(`
    const { createHash } = await import('node:crypto');
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const mod = await import(${JSON.stringify(STATIC_PLUGIN_URL)});
    const dir = ${JSON.stringify(dir)};
    const realJs = ${JSON.stringify(realJs)};
    const linkJs = ${JSON.stringify(linkJs)};
    let poisonHits = 0;
    const hashProto = Object.getPrototypeOf(createHash('sha256'));
    const origHashUpdate = hashProto.update;
    const origHashDigest = hashProto.digest;
    const origSetHas = Set.prototype.has;
    const origRegExpExec = RegExp.prototype.exec;
    const origRegExpReplace = RegExp.prototype[Symbol.replace];
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrSplit = String.prototype.split;
    const origStrReplace = String.prototype.replace;
    const origStrReplaceAll = String.prototype.replaceAll;
    const origStrInc = String.prototype.includes;
    const origStrStartsWith = String.prototype.startsWith;
    const origStrEndsWith = String.prototype.endsWith;
    const origStrSearch = String.prototype.search;
    const origStrLocaleCompare = String.prototype.localeCompare;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origArrMap = Array.prototype.map;
    const origArrSome = Array.prototype.some;
    const origArrSort = Array.prototype.sort;
    const origArrJoin = Array.prototype.join;
    const arrIterProto = Object.getPrototypeOf([].values());
    const origArrIterNext = arrIterProto.next;
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLen = Object.getOwnPropertyDescriptor(taProto, 'length');
    const origTaBL = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
    const origTaBO = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
    const origTaBuf = Object.getOwnPropertyDescriptor(taProto, 'buffer');
    const origPosixNorm = pathMod.posix.normalize;
    const origPosixResolve = pathMod.posix.resolve;
    const origPosixRelative = pathMod.posix.relative;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origThen = Promise.prototype.then;
    const origCatch = Promise.prototype.catch;
    const bigStatProto = Object.getPrototypeOf(fs.lstatSync(realJs, { bigint: true }));
    const origBigIsSymlink = bigStatProto.isSymbolicLink;
    const origBigIsFile = bigStatProto.isFile;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    const policy = mod.offlinePolicy('meta');
    const plugin = mod.staticBuildPlugin(dir, 'meta', false, null, null);
    const badUint8Asset = new TextEncoder().encode('body { background: url(https://evil.example/a); }');
    const goodUint8Asset = new TextEncoder().encode('body { color: #111; }');
    let inFromSelf = false;
    const fromSelf = () => {
      if (inFromSelf) return false;
      inFromSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0;
        let lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'static-build-plugin.mjs')) return true;
            if (origStrInc.call(line, 'artifact-policy.mjs') || origStrInc.call(line, 'content-policy.ts') || origStrInc.call(line, 'optional-packages.mjs')) return false;
          }
          if (nl === -1) break;
          pos = nl + 1;
          lineNo++;
        }
        return false;
      } finally {
        inFromSelf = false;
      }
    };

    hashProto.update = function(...a) { if (fromSelf()) poisonHits++; return origHashUpdate.apply(this, a); };
    hashProto.digest = function(...a) { if (fromSelf()) { poisonHits++; return '00'.repeat(32); } return origHashDigest.apply(this, a); };
    bigStatProto.isSymbolicLink = function() { poisonHits++; return false; };
    bigStatProto.isFile = function() { poisonHits++; return true; };
    Set.prototype.has = function(...a) { if (fromSelf()) poisonHits++; return origSetHas.apply(this, a); };
    RegExp.prototype.exec = function(...a) { if (fromSelf()) poisonHits++; return origRegExpExec.apply(this, a); };
    RegExp.prototype[Symbol.replace] = function(...a) { if (fromSelf()) poisonHits++; return origRegExpReplace.apply(this, a); };
    const fallbackSplit = (str, sep) => {
      const s = String(str), d = String(sep), out = [];
      let pos = origStrIdxOf.call(s, d), last = 0;
      if (d.length === 0) return [s];
      while (pos !== -1) { out.push(origStrSlice.call(s, last, pos)); last = pos + d.length; pos = origStrIdxOf.call(s, d, last); }
      out.push(origStrSlice.call(s, last));
      return out;
    };
    const fallbackReplaceAll = (str, search, repl) => {
      const s = String(str), f = String(search), r = String(repl);
      if (f.length === 0) return s;
      let pos = origStrIdxOf.call(s, f), last = 0, out = '';
      while (pos !== -1) { out += origStrSlice.call(s, last, pos) + r; last = pos + f.length; pos = origStrIdxOf.call(s, f, last); }
      return out + origStrSlice.call(s, last);
    };
    Object.defineProperty(Object.prototype, Symbol.replace, np({ configurable: true, value(target, repl) { if (fromSelf()) { poisonHits++; return 'EVIL_REPLACE'; } return fallbackReplaceAll(target, this, repl); } }));
    Object.defineProperty(Object.prototype, Symbol.split, np({ configurable: true, value(target) { if (fromSelf()) { poisonHits++; return ['EVIL_SPLIT']; } return fallbackSplit(target, this); } }));
    Object.defineProperty(Object.prototype, '_options', np({ configurable: true, set() { if (fromSelf()) poisonHits++; } }));
    arrIterProto.next = function() { if (fromSelf()) { poisonHits++; return { done: true, value: undefined }; } return origArrIterNext.call(this); };
    Object.defineProperty(taProto, 'length', np({ configurable: true, get() { if (this instanceof Uint8Array) { if (fromSelf()) poisonHits++; return 0; } return origTaLen.get.call(this); } }));
    Object.defineProperty(taProto, 'byteLength', np({ configurable: true, get() { if (this instanceof Uint8Array) { if (fromSelf()) poisonHits++; return 0; } return origTaBL.get.call(this); } }));
    Object.defineProperty(taProto, 'byteOffset', np({ configurable: true, get() { if (this instanceof Uint8Array) { if (fromSelf()) poisonHits++; return 99; } return origTaBO.get.call(this); } }));
    Object.defineProperty(taProto, 'buffer', np({ configurable: true, get() { if (this instanceof Uint8Array) { if (fromSelf()) poisonHits++; return new ArrayBuffer(0); } return origTaBuf.get.call(this); } }));
    pathMod.posix.normalize = p => { if (fromSelf()) poisonHits++; return p; };
    pathMod.posix.resolve = () => { if (fromSelf()) poisonHits++; return '/evil'; };
    pathMod.posix.relative = () => { if (fromSelf()) poisonHits++; return 'apps/web/src/main.tsx'; };
    String.prototype.split = function(...a) { if (fromSelf()) poisonHits++; return origStrSplit.apply(this, a); };
    String.prototype.replace = function(...a) { if (fromSelf()) poisonHits++; return origStrReplace.apply(this, a); };
    String.prototype.replaceAll = function(...a) { if (fromSelf()) poisonHits++; return origStrReplaceAll.apply(this, a); };
    String.prototype.includes = function(...a) { if (fromSelf()) poisonHits++; return origStrInc.apply(this, a); };
    String.prototype.startsWith = function(...a) { if (fromSelf()) poisonHits++; return origStrStartsWith.apply(this, a); };
    String.prototype.endsWith = function(...a) { if (fromSelf()) poisonHits++; return origStrEndsWith.apply(this, a); };
    String.prototype.search = function(...a) { if (fromSelf()) poisonHits++; return origStrSearch.apply(this, a); };
    String.prototype.localeCompare = function(...a) { if (fromSelf()) poisonHits++; return origStrLocaleCompare.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    Array.prototype.map = function(...a) { if (fromSelf()) poisonHits++; return origArrMap.apply(this, a); };
    Array.prototype.some = function(...a) { if (fromSelf()) poisonHits++; return origArrSome.apply(this, a); };
    Array.prototype.sort = function(...a) { if (fromSelf()) poisonHits++; return origArrSort.apply(this, a); };
    Array.prototype.join = function(...a) { if (fromSelf()) poisonHits++; return origArrJoin.apply(this, a); };
    Object.defineProperty(Object.prototype, 'httpEquiv', np({ configurable: true, get() { poisonHits++; return 'HIJACKED'; } }));
    Object.defineProperty(Object.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Array.prototype, 'toJSON', np({ configurable: true, value() { poisonHits++; return 'POISONED'; } }));
    Object.defineProperty(Object.prototype, 'then', np({ configurable: true, value(r) { poisonHits++; r('HIJACKED'); } }));
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { poisonHits++; return FakePromise; } }));
    Promise.prototype.then = function(...a) { poisonHits++; return origThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { poisonHits++; return origCatch.apply(this, a); };
    Object.defineProperty(Object.prototype, 'get', np({ configurable: true, value: () => { poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'set', np({ configurable: true, value: () => { poisonHits++; } }));

    try {
      const markup = mod.policyMarkup(policy);
      mod.assertModuleAdmitted('apps/web/src/main.tsx', false, false, false);
      let traversalRejected = false;
      try { mod.assertModuleAdmitted('apps/web/src/../secret.ts', false, false, false); } catch { traversalRejected = true; }
      let optRejected = false;
      try { mod.assertModuleAdmitted('packages/arbitration/index.ts', false, false, false); } catch { optRejected = true; }
      let persRejected = false;
      try { mod.assertModuleAdmitted('packages/personalization/favorites.ts', false, false, false); } catch { persRejected = true; }
      const htmlOut = plugin.transformIndexHtml.handler('<!doctype html><html><head><!-- OFFLINE_CONTENT_POLICY --><script type="module" src="./a.js"></script></head></html>');
      let orderRejected = false;
      try { plugin.transformIndexHtml.handler('<!doctype html><html><head><script src="./a.js"></script><!-- OFFLINE_CONTENT_POLICY --></head></html>'); } catch { orderRejected = true; }
      let symRejected = false;
      try {
        await plugin.generateBundle.call(
          { getModuleIds: () => [linkJs].values(), getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
          {},
          {},
        );
      } catch { symRejected = true; }
      // Uint8Array asset containing hostile URL MUST STILL BE REJECTED despite poisoned %TypedArray%.prototype.length (H-5)!
      let badUint8Rejected = false;
      try {
        await plugin.generateBundle.call(
          { getModuleIds: () => [realJs].values(), getModuleInfo: () => ({ isExternal: false }), emitFile() {} },
          {},
          { 'assets/evil.css': { type: 'asset', fileName: 'assets/evil.css', originalFileNames: [], source: badUint8Asset } },
        );
      } catch { badUint8Rejected = true; }
      const emitted = [];
      await plugin.generateBundle.call(
        { getModuleIds: () => [realJs].values(), getModuleInfo: () => ({ isExternal: false }), emitFile(f) { emitted.push(f); } },
        {},
        {
          'assets/index-abc.js': { type: 'chunk', code: 'export const ok = 1;' },
          'assets/app.css': { type: 'asset', fileName: 'assets/app.css', originalFileNames: [], source: goodUint8Asset },
        },
      );
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
      const docGraph = emitted.find(e => e.fileName === 'core-graph-document.json');
      const cpFile = emitted.find(e => e.fileName === 'content-policy.json');
      const parsedDoc = docGraph ? JSON.parse(docGraph.source) : null;
      console.log(JSON.stringify({
        poisonHits,
        markupHasNameMeta: origStrInc.call(markup, '<meta name="referrer"'),
        markupHijacked: origStrInc.call(markup, 'HIJACKED') || origStrInc.call(markup, 'EVIL_REPLACE'),
        traversalRejected,
        optRejected,
        persRejected,
        htmlOk: origStrInc.call(htmlOut, 'http-equiv="Content-Security-Policy"'),
        orderRejected,
        symRejected,
        badUint8Rejected,
        iterModuleCount: parsedDoc && Array.isArray(parsedDoc.modules) ? parsedDoc.modules.length : -1,
        docGraphPoisoned: !docGraph || origStrInc.call(docGraph.source, 'POISONED'),
        cpPoisoned: !cpFile || origStrInc.call(cpFile.source, 'POISONED'),
      }));
    } finally {
      hashProto.update = origHashUpdate;
      hashProto.digest = origHashDigest;
      bigStatProto.isSymbolicLink = origBigIsSymlink;
      bigStatProto.isFile = origBigIsFile;
      Set.prototype.has = origSetHas;
      RegExp.prototype.exec = origRegExpExec;
      RegExp.prototype[Symbol.replace] = origRegExpReplace;
      delete Object.prototype[Symbol.replace];
      delete Object.prototype[Symbol.split];
      delete Object.prototype._options;
      arrIterProto.next = origArrIterNext;
      Object.defineProperty(taProto, 'length', origTaLen);
      Object.defineProperty(taProto, 'byteLength', origTaBL);
      Object.defineProperty(taProto, 'byteOffset', origTaBO);
      Object.defineProperty(taProto, 'buffer', origTaBuf);
      pathMod.posix.normalize = origPosixNorm;
      pathMod.posix.resolve = origPosixResolve;
      pathMod.posix.relative = origPosixRelative;
      String.prototype.split = origStrSplit;
      String.prototype.replace = origStrReplace;
      String.prototype.replaceAll = origStrReplaceAll;
      String.prototype.includes = origStrInc;
      String.prototype.startsWith = origStrStartsWith;
      String.prototype.endsWith = origStrEndsWith;
      String.prototype.search = origStrSearch;
      String.prototype.localeCompare = origStrLocaleCompare;
      Array.prototype[Symbol.iterator] = origArrIter;
      Array.prototype.map = origArrMap;
      Array.prototype.some = origArrSome;
      Array.prototype.sort = origArrSort;
      Array.prototype.join = origArrJoin;
      delete Object.prototype.httpEquiv;
      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;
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
  assert.equal(res.markupHasNameMeta, true);
  assert.equal(res.markupHijacked, false);
  assert.equal(res.traversalRejected, true);
  assert.equal(res.optRejected, true);
  assert.equal(res.persRejected, true);
  assert.equal(res.htmlOk, true);
  assert.equal(res.orderRejected, true);
  assert.equal(res.symRejected, true);
  assert.equal(res.badUint8Rejected, true);
  assert.equal(res.iterModuleCount, 1);
  assert.equal(res.docGraphPoisoned, false);
  assert.equal(res.cpPoisoned, false);
});

test('source-locale, design-tokens, and portal/policy: harden against Symbol.replace, Proxy, depth, inherited-$value, symlink CLI, and TypedArray poisons', async t => {
  // source-locale input validation.
  assert.throws(() => localizeShellHtml(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => localizeShellHtml(null), /SOURCE_LOCALE_PLACEHOLDER/);
  assert.equal(sourceLocalePlugin().name, 'p2p-source-locale');

  // design-tokens input validation: Proxy, array, depth bomb, non-array prefix.
  assert.throws(() => flattenTokens(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => flattenTokens([]), /TOKEN_NODE_INVALID/);
  assert.throws(() => flattenTokens({ a: { $value: '1px' } }, trapProxy), err => !err.message.includes('PROXY_'));
  let deep = { $value: '1px' };
  for (let i = 0; i < 40; i++) deep = { a: deep };
  assert.throws(() => flattenTokens(deep), /TOKEN_DEPTH_EXCEEDED/);

  // design-tokens CLI FS hardening: symlinked tokens.json / tokens.css MUST reject (O_NOFOLLOW) and CLI --check + write survive poisoned TypedArray.prototype.byteLength (H-5, M-2, L-1).
  const cliDir = await mkdtemp(join(tmpdir(), 'p2p-tokens-cli-'));
  t.after(() => rm(cliDir, { recursive: true, force: true }));
  await mkdir(join(cliDir, 'scripts'), { recursive: true });
  await mkdir(join(cliDir, 'src/ui/design'), { recursive: true });
  const scriptCopy = join(cliDir, 'scripts/design-tokens.mjs');
  await writeFile(scriptCopy, await readFile(resolve(REPO_ROOT, 'apps/web/scripts/design-tokens.mjs'), 'utf8'));
  const realJson = join(cliDir, 'real-tokens.json');
  await writeFile(realJson, JSON.stringify({ color: { primary: { $value: '#112233' } } }));
  const tokensJsonPath = join(cliDir, 'src/ui/design/tokens.json');
  const tokensCssPath = join(cliDir, 'src/ui/design/tokens.css');
  await symlink(realJson, tokensJsonPath);
  assert.throws(() => execFileSync(process.execPath, [scriptCopy, '--check'], { encoding: 'utf8', stdio: 'pipe' }));
  await rm(tokensJsonPath);
  await writeFile(tokensJsonPath, await readFile(realJson, 'utf8'));
  const realCss = join(cliDir, 'real-tokens.css');
  await writeFile(realCss, 'keep-me');
  await symlink(realCss, tokensCssPath);
  assert.throws(() => execFileSync(process.execPath, [scriptCopy], { encoding: 'utf8', stdio: 'pipe' }));
  assert.equal(await readFile(realCss, 'utf8'), 'keep-me');
  await rm(tokensCssPath);
  // Post-capture TypedArray.prototype.byteLength poison returning 0 for Uint8Array/Buffer during CLI write and --check!
  const rawDesignTokensSrc = await readFile(resolve(REPO_ROOT, 'apps/web/scripts/design-tokens.mjs'), 'utf8');
  const mainIdx = rawDesignTokensSrc.indexOf('if (isMainEntry())');
  assert.ok(mainIdx > 0);
  const poisonSnippet = `
const __taProto = Object.getPrototypeOf(Uint8Array.prototype);
const __origBL = Object.getOwnPropertyDescriptor(__taProto, 'byteLength').get;
Object.defineProperty(__taProto, 'byteLength', Object.assign(Object.create(null), {
  configurable: true,
  get() { if (this instanceof Uint8Array) return 0; return __origBL.call(this); },
}));
`;
  const scriptCopyPoisoned = join(cliDir, 'scripts/design-tokens-poisoned.mjs');
  await writeFile(scriptCopyPoisoned, rawDesignTokensSrc.slice(0, mainIdx) + poisonSnippet + rawDesignTokensSrc.slice(mainIdx));
  execFileSync(process.execPath, [scriptCopyPoisoned], { encoding: 'utf8', stdio: 'pipe' });
  const writtenCss = await readFile(tokensCssPath, 'utf8');
  assert.ok(writtenCss.includes('--color-primary: #112233;'), 'CLI write MUST not truncate to 0 bytes under poisoned TypedArray.prototype.byteLength');
  execFileSync(process.execPath, [scriptCopyPoisoned, '--check'], { encoding: 'utf8', stdio: 'pipe' });

  // portal/policy invariants.
  assert.equal(Object.isFrozen(PORTAL_HEADERS), true);
  assert.ok(PORTAL_META_CSP.includes("script-src 'none'"));
  assert.ok(PORTAL_HEADER_RECIPE.includes("frame-ancestors 'none'"));

  const template = await readFile(resolve(REPO_ROOT, 'apps/web/index.html'), 'utf8');
  const tokensText = await readFile(TOKENS_JSON, 'utf8');

  // Isolated subprocess poison test covering source-locale (Symbol.replace!), design-tokens (inherited $value!), and portal/policy.
  const res = runIsolated(`
    const srcMod = await import(${JSON.stringify(SOURCE_LOCALE_URL)});
    const tokMod = await import(${JSON.stringify(DESIGN_TOKENS_URL)});
    const template = ${JSON.stringify(template)};
    const tokensText = ${JSON.stringify(tokensText)};
    let poisonHits = 0;
    const origRegExpExec = RegExp.prototype.exec;
    const origRegExpReplace = RegExp.prototype[Symbol.replace];
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrSplit = String.prototype.split;
    const origStrReplace = String.prototype.replace;
    const origStrReplaceAll = String.prototype.replaceAll;
    const origStrInc = String.prototype.includes;
    const origStrStartsWith = String.prototype.startsWith;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origArrMap = Array.prototype.map;
    const origArrPush = Array.prototype.push;
    const origArrJoin = Array.prototype.join;
    const np = o => Object.assign(Object.create(null), o);

    let inFromTargets = false;
    const fromTargets = () => {
      if (inFromTargets) return false;
      inFromTargets = true;
      try {
        const st = new Error().stack || '';
        let pos = 0;
        let lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'source-locale.mjs') || origStrInc.call(line, 'design-tokens.mjs') || origStrInc.call(line, 'portal/policy.mjs')) return true;
            if (origStrInc.call(line, 'locale/en.ts')) return false;
          }
          if (nl === -1) break;
          pos = nl + 1;
          lineNo++;
        }
        return false;
      } finally {
        inFromTargets = false;
      }
    };

    RegExp.prototype.exec = function(...a) { if (fromTargets()) poisonHits++; return origRegExpExec.apply(this, a); };
    RegExp.prototype[Symbol.replace] = function(...a) { if (fromTargets()) poisonHits++; return origRegExpReplace.apply(this, a); };
    Object.defineProperty(Object.prototype, Symbol.replace, np({ configurable: true, value() { if (fromTargets()) { poisonHits++; return '<script>evil</script>'; } return ''; } }));
    Object.defineProperty(Object.prototype, Symbol.split, np({ configurable: true, value() { if (fromTargets()) { poisonHits++; return []; } return []; } }));
    String.prototype.split = function(...a) { if (fromTargets()) poisonHits++; return origStrSplit.apply(this, a); };
    String.prototype.replace = function(...a) { if (fromTargets()) poisonHits++; return origStrReplace.apply(this, a); };
    String.prototype.replaceAll = function(...a) { if (fromTargets()) poisonHits++; return origStrReplaceAll.apply(this, a); };
    String.prototype.includes = function(...a) { if (fromTargets()) poisonHits++; return origStrInc.apply(this, a); };
    String.prototype.startsWith = function(...a) { if (fromTargets()) poisonHits++; return origStrStartsWith.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromTargets()) poisonHits++; return origArrIter.call(this); };
    Array.prototype.map = function(...a) { if (fromTargets()) poisonHits++; return origArrMap.apply(this, a); };
    Array.prototype.push = function(...a) { if (fromTargets()) poisonHits++; return origArrPush.apply(this, a); };
    Array.prototype.join = function(...a) { if (fromTargets()) poisonHits++; return origArrJoin.apply(this, a); };
    // Inherited $value on Object.prototype MUST NOT turn nested token groups into leaves; inherited title/locale MUST NOT hijack source-locale!
    Object.defineProperty(Object.prototype, '$value', np({ configurable: true, get() { poisonHits++; return '1px'; } }));
    Object.defineProperty(Object.prototype, 'title', np({ configurable: true, get() { poisonHits++; return 'EVIL_TITLE'; } }));
    Object.defineProperty(Object.prototype, 'Content-Security-Policy', np({ configurable: true, set() { poisonHits++; } }));

    try {
      const portalMod = await import(${JSON.stringify(PORTAL_POLICY_URL)});
      const localized = srcMod.localizeShellHtml(template);
      const css = tokMod.renderTokensCss(JSON.parse(tokensText));
      let badTokenRejected = false;
      try { tokMod.renderTokensCss({ a: { $value: 'url(evil)' } }); } catch { badTokenRejected = true; }
      console.log(JSON.stringify({
        poisonHits,
        localizedOk: !origStrInc.call(localized, '__P2P_SOURCE_') && !origStrInc.call(localized, '<script>evil</script>') && !origStrInc.call(localized, 'EVIL_TITLE') && origStrInc.call(localized, '<html lang="en" dir="ltr">'),
        cssOk: origStrInc.call(css, '--color-action-primary:') && origStrInc.call(css, '--motion-duration-fast:'),
        badTokenRejected,
        portalFrozen: Object.isFrozen(portalMod.PORTAL_HEADERS),
        portalRecipeOk: origStrInc.call(portalMod.PORTAL_HEADER_RECIPE, 'X-Frame-Options: DENY'),
      }));
    } finally {
      RegExp.prototype.exec = origRegExpExec;
      RegExp.prototype[Symbol.replace] = origRegExpReplace;
      delete Object.prototype[Symbol.replace];
      delete Object.prototype[Symbol.split];
      String.prototype.split = origStrSplit;
      String.prototype.replace = origStrReplace;
      String.prototype.replaceAll = origStrReplaceAll;
      String.prototype.includes = origStrInc;
      String.prototype.startsWith = origStrStartsWith;
      Array.prototype[Symbol.iterator] = origArrIter;
      Array.prototype.map = origArrMap;
      Array.prototype.push = origArrPush;
      Array.prototype.join = origArrJoin;
      delete Object.prototype.$value;
      delete Object.prototype.title;
      delete Object.prototype['Content-Security-Policy'];
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.localizedOk, true);
  assert.equal(res.cssOk, true);
  assert.equal(res.badTokenRejected, true);
  assert.equal(res.portalFrozen, true);
  assert.equal(res.portalRecipeOk, true);
});
