import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const UPDATE_ATTEMPTS_PATH = fileURLToPath(new URL('../fixtures/update-attempts.ts', import.meta.url));
const PEER_OFFER_PATH = fileURLToPath(new URL('../fixtures/peer-offer-browser.mjs', import.meta.url));
const DIAGNOSTICS_FIXTURE_PATH = fileURLToPath(new URL('../fixtures/diagnostics-browser.mjs', import.meta.url));
const RECOVERY_REFS_PATH = fileURLToPath(new URL('../fixtures/recovery-references-browser.mjs', import.meta.url));
const ADAPTER_WORKER_PATH = fileURLToPath(new URL('../fixtures/g16-adapter-worker.mjs', import.meta.url));
const PHYSICAL_WORKER_PATH = fileURLToPath(new URL('../fixtures/g16-physical-worker.mjs', import.meta.url));
const UPDATE_RUNTIME_PATH = fileURLToPath(new URL('../fixtures/update-runtime-browser.ts', import.meta.url));

async function bundleCjs(entryPath, externalize = []) {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      target: 'es2022',
      rollupOptions: {
        external: externalize,
      },
      lib: {
        entry: entryPath,
        formats: ['cjs'],
        fileName: () => 'bundle.cjs',
      },
    },
  });
  const list = Array.isArray(output) ? output : [output];
  const chunk = list.flatMap(entry => entry.output).find(item => item.type === 'chunk');
  assert.ok(chunk && typeof chunk.code === 'string', `expected compiled CJS chunk for ${entryPath}`);
  return chunk.code;
}

// ---------- 1. scripts/fixtures/update-attempts.ts ----------

test('update-attempts: AttemptLedger is immune to Object/Function/Map/Promise/Species/Thenable/Number/Error tampering in single-realm VM', async () => {
  const code = await bundleCjs(UPDATE_ATTEMPTS_PATH);
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, queueMicrotask });
  const { AttemptLedger, MAX_UPDATE_ATTEMPTS } = vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
      return mod.exports;
    })`,
    ctx,
  )(code);

  const runProbe = vm.runInContext(
    `(function run(AttemptLedger, MAX_UPDATE_ATTEMPTS, finish) {
      const realCreate = Object.create;
      const realDefineProp = Object.defineProperty;
      const realGetOwnDesc = Object.getOwnPropertyDescriptor;
      const realHasOwn = Object.hasOwn;
      const realIsFrozen = Object.isFrozen;
      const realFreeze = Object.freeze;
      const realPromise = Promise;
      const realPromiseThen = Promise.prototype.then;
      const realError = Error;
      const realApply = Reflect.apply;

      const ledger = new AttemptLedger();
      const plainObj = { accepted: true };
      const preResolvedPlain = new realPromise((res) => res(plainObj));
      const hits = [];
      const descAcc = (getFn, setFn) => {
        const d = realCreate(null);
        d.get = getFn;
        if (setFn) d.set = setFn;
        d.enumerable = false;
        d.configurable = true;
        return d;
      };

      const poisonKeys = [
        'id', 'state', 'result', 'error', 'value', 'then',
        'get', 'set', 'enumerable', 'writable', 'configurable',
      ];
      for (const k of poisonKeys) {
        realDefineProp(Object.prototype, k, descAcc(
          function () { hits.push('get:' + k); return k === 'then' ? () => { hits.push('call:proto-then'); } : 'POISON'; },
          function () { hits.push('set:' + k); throw new realError('setter:' + k); },
        ));
      }
      realDefineProp(Promise, Symbol.species, descAcc(function () {
        hits.push('Promise.species');
        throw new realError('species-trap');
      }));
      realDefineProp(Promise.prototype, 'constructor', descAcc(function () {
        hits.push('Promise.proto.constructor');
        throw new realError('ctor-trap');
      }));
      Error = function () { hits.push('global.Error'); return { message: 'POISON_ERR' }; };
      Function.prototype.call = function () { hits.push('Function.call'); return false; };
      Function.prototype.apply = function () { hits.push('Function.apply'); return false; };
      Function.prototype.bind = function () { hits.push('Function.bind'); return () => false; };
      Map.prototype.get = function () { hits.push('Map.get'); return undefined; };
      Map.prototype.set = function () { hits.push('Map.set'); throw new realError('map-set'); };
      realDefineProp(Map.prototype, 'size', descAcc(function () { hits.push('Map.size'); return 999; }));
      Promise.prototype.then = function () { hits.push('Promise.then'); throw new realError('p-then'); };
      Promise.resolve = function () { hits.push('Promise.resolve'); throw new realError('p-resolve'); };
      Object.freeze = function (x) { hits.push('Object.freeze'); return x; };
      Object.create = function () { hits.push('Object.create'); return {}; };
      Object.defineProperty = function () { hits.push('Object.defineProperty'); return {}; };
      Number.isSafeInteger = function () { hits.push('Number.isSafeInteger'); return true; };

      const own = (o, k) => realGetOwnDesc(o, k)?.value;

      // 1. Primitive fulfillment
      const id1 = ledger.start(() => new realPromise((res) => res('ok-value')));
      const pending1 = ledger.read(id1);
      const pendingState = own(pending1, 'state');
      const pendingFrozen = realIsFrozen(pending1);

      // 2. Sync throw
      const id2 = ledger.start(() => { throw new realError('boom-sync'); });

      // 3. Extensible plain object resolution (via pre-resolved Promise) under poisoned Object.prototype.then
      const id3 = ledger.start(() => preResolvedPlain);

      // 4. Frozen non-Promise object under poisoned Object.prototype.then must fail closed
      const frozenObj = realFreeze({});
      const id4 = ledger.start(() => frozenObj);

      // 5. Native Promise with tampered own configurable constructor -> adopted & restored without SpeciesConstructor
      const customCtor = { [Symbol.species]() { hits.push('custom-species'); throw new realError('custom-species'); } };
      const pTampered = new realPromise((res) => res('tampered-ok'));
      realDefineProp(pTampered, 'constructor', (() => {
        const d = realCreate(null);
        d.value = customCtor; d.enumerable = false; d.writable = true; d.configurable = true;
        return d;
      })());
      const id5 = ledger.start(() => pTampered);

      // 6. Frozen native Promise -> fails closed without reading Promise.prototype.constructor / Promise[Symbol.species]
      const frozenPromise = realFreeze(new realPromise((res) => res('frozen-p')));
      const id6 = ledger.start(() => frozenPromise);

      // 7. Rejecting custom thenable -> state and wait() must both settle as failed (zero divergence)
      const rejectingThenable = {};
      realDefineProp(rejectingThenable, 'then', (() => {
        const d = realCreate(null);
        d.value = (_res, rej) => rej(new realError('thenable-rejected'));
        d.enumerable = true; d.writable = true; d.configurable = true;
        return d;
      })());
      const id7 = ledger.start(() => rejectingThenable);

      // 8. Round 2 M-1 (p1): frozen native Promise with replaced prototype exposing evil constructor/species getter
      const evilProto = realCreate(null);
      realDefineProp(evilProto, 'constructor', descAcc(function () {
        hits.push('EVIL_PROTO_CTOR_GET');
        return { [Symbol.species]() { hits.push('EVIL_SPECIES_CALLED'); } };
      }));
      const p1 = new realPromise((res) => res('p1-secret'));
      Object.setPrototypeOf(p1, evilProto);
      realFreeze(p1);
      const id8 = ledger.start(() => p1);

      // 9. Round 2 M-1 (p2): null-prototype Promise with non-configurable constructor throwing on [Symbol.species]
      const throwingSpeciesCtor = realCreate(null);
      realDefineProp(throwingSpeciesCtor, Symbol.species, descAcc(function () {
        hits.push('THROWING_SPECIES');
        throw new realError('species-boom');
      }));
      const p2 = new realPromise((res) => res('p2-val'));
      Object.setPrototypeOf(p2, null);
      realDefineProp(p2, 'constructor', (() => {
        const d = realCreate(null);
        d.value = throwingSpeciesCtor; d.enumerable = false; d.writable = false; d.configurable = false;
        return d;
      })());
      const id9 = ledger.start(() => p2);

      const waitOne = (p, cb) => {
        realApply(realPromiseThen, p, [
          (v) => cb({ ok: true, value: v }),
          (e) => cb({ ok: false, error: e }),
        ]);
      };

      const results = {};
      const ids = [id1, id2, id3, id4, id5, id6, id7, id8, id9];
      let remaining = ids.length;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        waitOne(ledger.wait(id), (settled) => {
          results[id] = settled;
          remaining--;
          if (remaining === 0) {
            queueMicrotask(() => {
              let badFnThrew = false;
              try { ledger.start(null); } catch { badFnThrew = true; }
              let badIdThrew = false;
              try { ledger.read(-1); } catch { badIdThrew = true; }
              let negZeroThrew = false;
              try { ledger.read(-0); } catch { negZeroThrew = true; }

              const out = realCreate(null);
              out.hits = hits;
              out.id1 = id1;
              out.pendingState = pendingState;
              out.pendingFrozen = pendingFrozen;
              out.r1 = results[id1];
              out.s1 = { state: own(ledger.read(id1), 'state'), result: own(ledger.read(id1), 'result'), frozen: realIsFrozen(ledger.read(id1)) };
              out.r2Ok = results[id2].ok;
              out.s2 = { state: own(ledger.read(id2), 'state'), error: own(ledger.read(id2), 'error'), frozen: realIsFrozen(ledger.read(id2)) };
              out.r3Ok = results[id3].ok;
              out.r3Same = results[id3].value === plainObj;
              out.r3CleanThen = !realHasOwn(plainObj, 'then');
              out.s3State = own(ledger.read(id3), 'state');
              out.r4Ok = results[id4].ok;
              out.s4State = own(ledger.read(id4), 'state');
              out.r5Ok = results[id5].ok;
              out.r5Val = results[id5].value;
              out.r5CtorRestored = realGetOwnDesc(pTampered, 'constructor')?.value === customCtor;
              out.s5State = own(ledger.read(id5), 'state');
              out.r6Ok = results[id6].ok;
              out.s6State = own(ledger.read(id6), 'state');
              out.r7Ok = results[id7].ok;
              out.s7State = own(ledger.read(id7), 'state');
              out.r8Ok = results[id8].ok;
              out.s8State = own(ledger.read(id8), 'state');
              out.r9Ok = results[id9].ok;
              out.s9State = own(ledger.read(id9), 'state');
              out.badFnThrew = badFnThrew;
              out.badIdThrew = badIdThrew;
              out.negZeroThrew = negZeroThrew;
              out.maxAttempts = MAX_UPDATE_ATTEMPTS;
              finish(out);
            });
          }
        });
      }
    })`,
    ctx,
  );

  const r = await new Promise((resolve) => runProbe(AttemptLedger, MAX_UPDATE_ATTEMPTS, resolve));
  assert.deepEqual(Array.from(r.hits), []);
  assert.equal(r.id1, 1);
  assert.equal(r.pendingState, 'pending');
  assert.equal(r.pendingFrozen, true);
  assert.equal(r.r1.ok, true);
  assert.equal(r.r1.value, 'ok-value');
  assert.deepEqual({ ...r.s1 }, { state: 'completed', result: 'ok-value', frozen: true });
  assert.equal(r.r2Ok, false);
  assert.deepEqual({ ...r.s2 }, { state: 'failed', error: 'UPDATE_ATTEMPT_FAILED', frozen: true });
  assert.equal(r.r3Ok, true);
  assert.equal(r.r3Same, true);
  assert.equal(r.r3CleanThen, true);
  assert.equal(r.s3State, 'completed');
  assert.equal(r.r4Ok, false);
  assert.equal(r.s4State, 'failed');
  assert.equal(r.r5Ok, true);
  assert.equal(r.r5Val, 'tampered-ok');
  assert.equal(r.r5CtorRestored, true);
  assert.equal(r.s5State, 'completed');
  assert.equal(r.r6Ok, false);
  assert.equal(r.s6State, 'failed');
  assert.equal(r.r7Ok, false);
  assert.equal(r.s7State, 'failed');
  assert.equal(r.r8Ok, false);
  assert.equal(r.s8State, 'failed');
  assert.equal(r.r9Ok, false);
  assert.equal(r.s9State, 'failed');
  assert.equal(r.badFnThrew, true);
  assert.equal(r.badIdThrew, true);
  assert.equal(r.negZeroThrew, true);
  assert.equal(r.maxAttempts, 32);
});

test('update-attempts: frozen plain objects succeed normally when Object.prototype.then is unpoisoned', async () => {
  const { AttemptLedger } = await import(pathToFileURL(UPDATE_ATTEMPTS_PATH).href);
  const ledger = new AttemptLedger();
  const frozen = Object.freeze({ ok: 1 });
  const id = ledger.start(() => Promise.resolve(frozen));
  const value = await ledger.wait(id);
  assert.equal(value, frozen);
  assert.deepEqual(ledger.read(id), { id, state: 'completed', result: frozen });
});

// ---------- 2. scripts/fixtures/peer-offer-browser.mjs ----------

test('peer-offer-browser: validates canonical loopback relayUrl, orderId, and fields strictly before opening sockets or generating keys', async () => {
  const mod = await import(pathToFileURL(PEER_OFFER_PATH).href);
  assert.equal(typeof mod.assertLoopbackRelayUrl, 'function');

  for (const [input, expected] of [
    ['ws://127.0.0.1:8080', 'ws://127.0.0.1:8080/'],
    ['ws://localhost:8080/', 'ws://localhost:8080/'],
    ['ws://[::1]:8080', 'ws://[::1]:8080/'],
  ]) {
    const normalized = mod.assertLoopbackRelayUrl(input);
    assert.equal(normalized, expected);
    assert.equal(mod.assertLoopbackRelayUrl(normalized), expected);
  }

  for (const bad of [
    '',
    null,
    'https://127.0.0.1:8080',
    'wss://evil.example:8080',
    'ws://evil.example:8080',
    'ws://127.0.0.1.evil.example:8080',
    'ws://user:pass@127.0.0.1:8080',
    'ws://127.0.0.1:8080/?q=1',
    'ws://127.0.0.1:8080/#frag',
    'ws://127.0.0.1:8080/extra',
    'ws://127.0.0.1:8080\\@evil.example',
    'ws://127.0.0.1:8080 ',
    'ws://127.0.0.1:0',
    'ws://127.0.0.1:80',
    'ws://localhost:80/',
    'ws://127.0.0.1:65536',
    'ws://0177.0.0.1:8080',
    'ws://2130706433:8080',
    'ws://127.0.0.1',
    'ws://[::1]',
    'not-a-url',
  ]) {
    assert.throws(() => mod.assertLoopbackRelayUrl(bad), /LOOPBACK_RELAY_URL_INVALID/, String(bad));
  }

  // Malformed, reserved-key, non-enumerable, getter, symbol-keyed, or throwing Proxy fields fail closed
  const withGetter = Object.defineProperty({}, 'amount', { enumerable: true, get() { return '1'; } });
  const withNonEnum = Object.defineProperty({}, 'hidden', { enumerable: false, value: '1' });
  const withSymbol = { [Symbol('s')]: '1' };
  const throwingProxy = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
  const withProtoKey = JSON.parse('{"__proto__": {"polluted": true}}');

  for (const badFields of [
    null,
    [],
    new Map(),
    { app: 'spoof' },
    { v: 99 },
    { maker: '0'.repeat(64) },
    { expiresAtSeconds: '9999999999' },
    { constructor: 'bad' },
    { prototype: 'bad' },
    withProtoKey,
    withGetter,
    withNonEnum,
    withSymbol,
    throwingProxy,
  ]) {
    await assert.rejects(() => mod.publishOffer(badFields, 'ws://127.0.0.1:8080'), /PEER_OFFER_FIELDS_INVALID/);
  }

  await assert.rejects(() => mod.publishOffer({}, 'wss://evil.example'), /LOOPBACK_RELAY_URL_INVALID/);
  await assert.rejects(() => mod.subscribeToOrder('not-hex', 'ws://127.0.0.1:8080'), /PEER_OFFER_ORDER_ID_INVALID/);
  await assert.rejects(() => mod.subscribeToOrder('a'.repeat(64), 'wss://evil.example'), /LOOPBACK_RELAY_URL_INVALID/);
});

test('peer-offer-browser: disposes broker when createRelayPool throws, closes peer when createOrderBook throws, and resists Set.prototype.has and RegExp.prototype.exec poisoning', async () => {
  const code = await bundleCjs(PEER_OFFER_PATH, [
    /packages\/relay\/index\.ts$/,
    /packages\/nostr-crypto\/index\.ts$/,
    /packages\/relay\/test\/support\/harness\.mjs$/,
  ]);
  let brokerDisposed = 0;
  let poolClosed = 0;
  let throwOnPool = false;
  let throwOnBook = false;

  const ctx = vm.createContext({ console, URL, setTimeout, clearTimeout });
  const mod = vm.runInContext(
    `(function(src, hooks) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => {
        if (id.includes('packages/relay/index.ts')) {
          return {
            AD_D_PREFIX: 'ad:',
            AD_KIND: 30078,
            createAdEvent: async () => ({ id: 'e1' }),
            createOrderBook: () => {
              if (hooks.shouldThrowBook()) throw new Error('BOOK_FAIL');
              return { ingest() {}, list: () => [] };
            },
            createRelayPool: () => {
              if (hooks.shouldThrowPool()) throw new Error('POOL_FAIL');
              return {
                publish: async () => ({ ok: true, value: [] }),
                subscribe: () => ({ ok: true }),
                close: () => hooks.onPoolClose(),
              };
            },
          };
        }
        if (id.includes('packages/nostr-crypto/index.ts')) {
          return {
            createLocalNobleNostrProvider: () => ({ generate: async () => ({ secretKey: new Uint8Array(32) }) }),
            createRelayEventCrypto: async () => ({ pubkey: 'a'.repeat(64), dispose() {} }),
            verifyEventSync: () => true,
          };
        }
        if (id.includes('harness.mjs')) {
          return {
            loopbackRelayFixture: () => ({ endpointURLs: {}, relays: [], connect: () => {} }),
            makeBroker: () => ({ broker: { dispose: () => hooks.onBrokerDispose() } }),
          };
        }
        throw new Error('unexpected require: ' + id);
      }, mod, mod.exports);
      Set.prototype.has = () => true;
      RegExp.prototype.exec = () => ['matched'];
      return mod.exports;
    })`,
    ctx,
  )(code, {
    shouldThrowPool: () => throwOnPool,
    shouldThrowBook: () => throwOnBook,
    onBrokerDispose: () => { brokerDisposed++; },
    onPoolClose: () => { poolClosed++; },
  });

  // Set.prototype.has and RegExp.prototype.exec poisoning cannot bypass loopback or orderId validation (Round 2 L-1)
  assert.throws(() => mod.assertLoopbackRelayUrl('ws://evil.example:8080'), /LOOPBACK_RELAY_URL_INVALID/);
  await assert.rejects(() => mod.subscribeToOrder('NOT-HEX-AT-ALL', 'wss://evil.example'), /PEER_OFFER_ORDER_ID_INVALID/);

  // openPeer disposes broker if createRelayPool throws
  throwOnPool = true;
  await assert.rejects(() => mod.subscribeToOrder('a'.repeat(64), 'ws://127.0.0.1:8080'), /POOL_FAIL/);
  assert.equal(brokerDisposed, 1);

  // subscribeToOrder closes peer (pool + broker) if createOrderBook throws
  throwOnPool = false;
  throwOnBook = true;
  await assert.rejects(() => mod.subscribeToOrder('a'.repeat(64), 'ws://127.0.0.1:8080'), /BOOK_FAIL/);
  assert.equal(poolClosed, 1);
  assert.equal(brokerDisposed, 2);
});

// ---------- 3. scripts/fixtures/diagnostics-browser.mjs ----------

test('diagnostics-browser: strictly validates bytes/corpus without iterator traps, enforces non-vacuous verifyRelease guard, revokes prior mount, and cleans up on failure', async () => {
  const code = await bundleCjs(DIAGNOSTICS_FIXTURE_PATH, [
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom/client',
    /packages\/security\/index\.ts$/,
    /packages\/diagnostics\/index\.ts$/,
    /DiagnosticsPanel\.tsx$/,
    /tokens\.css$/,
    /app\.css$/,
  ]);

  let verifyCalls = 0;
  let storageWrites = 0;
  let storageClears = 0;
  let unmounts = 0;
  let rootElement = null;
  let recordOk = true;
  let verifyBehavior = 'ok';
  const pendingVerifies = [];
  const capturedIsCurrent = [];
  const winObj = {};

  const ctx = vm.createContext({
    console,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    EventTarget,
    Event,
    URL,
    crypto: globalThis.crypto,
    document: { getElementById: () => rootElement },
    window: winObj,
    localStorage: {
      getItem: () => null,
      setItem: () => { storageWrites++; },
      removeItem: () => { storageClears++; },
    },
  });

  const mod = vm.runInContext(
    `(function(src, hooks) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => {
        if (id === 'react') return { createElement: () => ({}) };
        if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return { jsx: () => ({}), jsxs: () => ({}), jsxDEV: () => ({}), Fragment: Symbol('Fragment') };
        if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount: () => hooks.onUnmount() }) };
        if (id.includes('packages/security/index.ts')) {
          return {
            verifyRelease: async (_bytes, _env, _keys, _floor, opts) => {
              return hooks.onVerify(opts.isCurrent);
            },
          };
        }
        if (id.includes('packages/diagnostics/index.ts')) {
          return {
            createDiagnostics: ({ storage }) => ({
              record: () => {
                storage.write('x');
                return hooks.isRecordOk() ? { ok: true } : { ok: false };
              },
            }),
          };
        }
        if (id.includes('DiagnosticsPanel.tsx') || id.endsWith('.css')) return { DiagnosticsPanel: () => null };
        throw new Error('unexpected require: ' + id);
      }, mod, mod.exports);
      // Poison Array.prototype[Symbol.iterator] to verify copyStrictByteArray never invokes iterators
      Array.prototype[Symbol.iterator] = function () { throw new Error('ITERATOR_POISON_HIT'); };
      return mod.exports;
    })`,
    ctx,
  )(code, {
    onVerify: (isCurrentFn) => {
      verifyCalls++;
      capturedIsCurrent.push(isCurrentFn);
      if (verifyBehavior === 'throw') return Promise.reject(new Error('VERIFY_THREW'));
      if (verifyBehavior === 'defer') {
        return new Promise((resolve) => pendingVerifies.push(() => resolve({ ok: true, value: { release: true } })));
      }
      return Promise.resolve({ ok: true, value: { release: true } });
    },
    onUnmount: () => { unmounts++; },
    isRecordOk: () => recordOk,
  });

  assert.equal(typeof mod.mountDiagnosticsFixture, 'function');

  // Construct same-realm objects inside the VM so isPlainObject checks match browser realm behavior
  const makeBadCases = vm.runInContext(
    `(() => {
      const sparseBytes = new Array(2);
      sparseBytes[1] = 5;
      const nonEnumCorpus = Object.defineProperties({}, {
        bytes: { value: [1, 2], enumerable: false },
        envelope: { value: {}, enumerable: true },
        key: { value: {}, enumerable: true },
        channel: { value: 'test', enumerable: true },
        assets: { value: [], enumerable: true },
      });
      const throwingProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('trap'); } });
      const throwingAssetsProxy = new Proxy([], { getOwnPropertyDescriptor() { throw new Error('RAW_PROXY_LEAK'); } });
      return [
        null,
        {},
        nonEnumCorpus,
        throwingProxy,
        { bytes: [1, 2], envelope: {}, key: {}, channel: 'test', assets: throwingAssetsProxy },
        { bytes: [-1], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [256], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [1.5], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [NaN], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [-0], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: ['1'], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [{ valueOf: () => 1 }], envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: sparseBytes, envelope: {}, key: {}, channel: 'test', assets: [] },
        { bytes: [1, 2], envelope: {}, key: {}, channel: 'test', assets: 'not-array' },
        { bytes: [1, 2], envelope: {}, key: {}, channel: 'test', assets: [{ path: 'a.js', bytes: [999] }] },
      ];
    })`,
    ctx,
  );

  const badCases = makeBadCases();
  for (let i = 0; i < badCases.length; i++) {
    await assert.rejects(() => mod.mountDiagnosticsFixture(badCases[i]), /DIAGNOSTICS_FIXTURE_INVALID/);
  }

  // Valid-shape same-realm corpus with missing #root fails cleanly before verifyRelease or storage
  const validCorpus = vm.runInContext(
    `({
      bytes: [1, 2],
      envelope: {},
      key: {},
      channel: 'test',
      assets: [{ path: 'app.js', bytes: [0, 255] }],
    })`,
    ctx,
  );
  await assert.rejects(() => mod.mountDiagnosticsFixture(validCorpus), /DIAGNOSTICS_FIXTURE_ROOT_MISSING/);
  assert.equal(verifyCalls, 0);
  assert.equal(storageWrites, 0);

  // First valid mount succeeds (proving verifyRelease stub is non-vacuously wired!)
  rootElement = { id: 'root' };
  const res1 = await mod.mountDiagnosticsFixture(validCorpus);
  assert.equal(res1.verifiedFixture, true);
  assert.equal(verifyCalls, 1);
  assert.equal(capturedIsCurrent[0](), true);

  // Re-mounting revokes prior mount and unmounts prior root
  const res2 = await mod.mountDiagnosticsFixture(validCorpus);
  assert.equal(res2.verifiedFixture, true);
  assert.equal(verifyCalls, 2);
  assert.equal(capturedIsCurrent[0](), false);
  assert.equal(unmounts, 1);
  assert.equal(capturedIsCurrent[1](), true);

  // Setup failure clears localStorage and sets current = false
  recordOk = false;
  await assert.rejects(() => mod.mountDiagnosticsFixture(validCorpus), /DIAGNOSTICS_FIXTURE_RECORD_REFUSED/);
  assert.equal(verifyCalls, 3);
  assert.equal(capturedIsCurrent[1](), false);
  assert.equal(capturedIsCurrent[2](), false);
  assert.equal(storageClears, 1);

  // Throwing verifyRelease sets current = false (Round 2 L-2)
  recordOk = true;
  verifyBehavior = 'throw';
  await assert.rejects(() => mod.mountDiagnosticsFixture(validCorpus), /VERIFY_THREW/);
  assert.equal(capturedIsCurrent[3](), false);

  // Overlapping concurrent mounts revoke superseded mount cleanly instead of orphaning it (Round 2 L-2)
  verifyBehavior = 'defer';
  const overlapA = mod.mountDiagnosticsFixture(validCorpus);
  const overlapB = mod.mountDiagnosticsFixture(validCorpus);
  assert.equal(pendingVerifies.length, 2);
  pendingVerifies[0]();
  pendingVerifies[1]();
  await assert.rejects(() => overlapA, /DIAGNOSTICS_FIXTURE_SUPERSEDED/);
  const resOverlapB = await overlapB;
  assert.equal(resOverlapB.verifiedFixture, true);
  assert.equal(capturedIsCurrent[4](), false);
  assert.equal(capturedIsCurrent[5](), true);
});

// ---------- 4. scripts/fixtures/recovery-references-browser.mjs ----------

test('recovery-references-browser: changeRecoveryFixture rejects invalid profileId even under RegExp.prototype poisoning', async () => {
  const code = await bundleCjs(RECOVERY_REFS_PATH, [
    /packages\/storage\/index\.ts$/,
    /packages\/schemas\/index\.ts$/,
  ]);
  let vaultConstructed = 0;
  const ctx = vm.createContext({ console, crypto: globalThis.crypto });
  const mod = vm.runInContext(
    `(function(src, onVault) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => {
        if (id.includes('packages/storage/index.ts')) {
          return { EncryptedVaultService: class { constructor() { onVault(); } } };
        }
        if (id.includes('packages/schemas/index.ts')) {
          return { encodeIntentPayload: () => '' };
        }
        throw new Error('unexpected require: ' + id);
      }, mod, mod.exports);
      RegExp.prototype.test = () => true;
      RegExp.prototype.exec = () => ['matched'];
      return mod.exports;
    })`,
    ctx,
  )(code, () => { vaultConstructed++; });

  assert.equal(typeof mod.changeRecoveryFixture, 'function');
  for (const bad of ['', null, undefined, 'short', 'A'.repeat(32), 'g'.repeat(32), '../escape', '0'.repeat(31) + 'z']) {
    await assert.rejects(() => mod.changeRecoveryFixture(bad), /FIXTURE_INVALID_PROFILE_ID/);
  }
  assert.equal(vaultConstructed, 0);
});

// ---------- 5. scripts/fixtures/g16-adapter-worker.mjs ----------

test('g16-adapter-worker: ignores malformed/array/same-port/throwing init without latching, handles throwing messages, and never wedges drain when native digest rejects', async () => {
  const code = await bundleCjs(ADAPTER_WORKER_PATH);
  const createFakePort = (withDispatch = true) => {
    const port = {
      started: false,
      onmessage: null,
      onmessageerror: null,
      posted: [],
      postMessage(msg) { this.posted.push(msg); },
      start() { this.started = true; },
    };
    if (withDispatch) port.dispatchEvent = () => {};
    return port;
  };
  const selfObj = {
    onmessage: null,
    addEventListener() {},
  };
  const ctx = vm.createContext({
    console,
    self: selfObj,
    TextEncoder,
    TextDecoder,
    AbortController,
    performance: globalThis.performance,
    crypto: globalThis.crypto,
    MessageEvent: globalThis.MessageEvent,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
    })`,
    ctx,
  )(code);

  assert.equal(typeof selfObj.onmessage, 'function');

  // Malformed init messages MUST NOT throw or latch initialized = true
  const samePort = createFakePort(true);
  const nonEnumInit = Object.defineProperties({}, {
    fixturePort: { value: createFakePort(true), enumerable: false },
    wirePort: { value: createFakePort(true), enumerable: true },
    holdAt: { value: 1, enumerable: true },
  });
  const throwingInitProxy = new Proxy({}, { get() { throw new Error('init-boom'); } });
  assert.doesNotThrow(() => selfObj.onmessage({ data: null }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: {} }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: [] }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: samePort, wirePort: samePort, holdAt: 1 } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(true), wirePort: createFakePort(false), holdAt: 1 } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(true), wirePort: createFakePort(true), holdAt: -1 } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(true), wirePort: createFakePort(true), holdAt: -0 } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(true), wirePort: createFakePort(true), holdAt: 'bad' } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: nonEnumInit }));
  assert.doesNotThrow(() => selfObj.onmessage(throwingInitProxy));

  // Subsequent valid init MUST succeed and emit 'ready'
  const fixturePort = createFakePort(true);
  const wirePort = createFakePort(true);
  selfObj.onmessage({ data: { fixturePort, wirePort, holdAt: 1, failSend: false } });
  assert.equal(fixturePort.started, true);
  assert.equal(wirePort.started, true);
  assert.equal(fixturePort.posted.length, 1);
  assert.equal(fixturePort.posted[0].type, 'ready');

  // Out-of-bounds release emits fixtureError instead of crashing
  await fixturePort.onmessage({ data: { id: 1, command: 'release', mode: 'resolve' } });
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');
  assert.equal(fixturePort.posted.at(-1).id, 1);

  // Null, array, and throwing Proxy fixturePort messages emit fixtureError cleanly
  await fixturePort.onmessage({ data: null });
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');
  await fixturePort.onmessage({ data: [] });
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');
  await fixturePort.onmessage(new Proxy({}, { get() { throw new Error('msg-boom'); } }));
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');

  // Null and throwing Proxy wirePort messages do not throw synchronously
  assert.doesNotThrow(() => wirePort.onmessage({ data: null }));
  assert.doesNotThrow(() => wirePort.onmessage(new Proxy({}, { get() { throw new Error('wire-boom'); } })));
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');

  // Held call whose native digest rejects MUST still reject call.gate so drain settles (M-5 regression)
  const fixturePort2 = createFakePort(true);
  const wirePort2 = createFakePort(true);
  const selfObj2 = { onmessage: null, addEventListener() {} };
  const ctx2 = vm.createContext({
    console,
    self: selfObj2,
    TextEncoder,
    TextDecoder,
    AbortController,
    performance: globalThis.performance,
    crypto: {
      subtle: {
        digest: () => Promise.reject(new Error('DIGEST_FAILED')),
      },
    },
    MessageEvent: globalThis.MessageEvent,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
    })`,
    ctx2,
  )(code);
  selfObj2.onmessage({ data: { fixturePort: fixturePort2, wirePort: wirePort2, holdAt: 1, failSend: false } });
  const { fixture } = await import(pathToFileURL(fileURLToPath(new URL('../../packages/wallet/test/lib/g16-bundle-fixture.mjs', import.meta.url))).href);
  const rawBundle = await fixture();
  const vmBundle = vm.runInContext(
    `(function(json) {
      const b = JSON.parse(json);
      for (const a of b.acceptances) a.signature = Uint8Array.from(a.signature);
      return b;
    })`,
    ctx2,
  )(JSON.stringify({ ...rawBundle, acceptances: rawBundle.acceptances.map(a => ({ ...a, signature: Array.from(a.signature) })) }));
  wirePort2.onmessage({
    data: vm.runInContext(
      `(function(input) { return { version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', input }; })`,
      ctx2,
    )(vmBundle),
  });
  // Wait for 'held' frame
  for (let i = 0; i < 40 && !fixturePort2.posted.some(f => f.type === 'held'); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(fixturePort2.posted.some(f => f.type === 'held'), 'expected held frame');
  await fixturePort2.onmessage({ data: { id: 10, command: 'release', mode: 'resolve' } });
  assert.equal(fixturePort2.posted.at(-1).type, 'fixtureError');
  await fixturePort2.onmessage({ data: { id: 11, command: 'drain' } });
  assert.equal(fixturePort2.posted.at(-1).type, 'drained');
});

// ---------- 6. scripts/fixtures/g16-physical-worker.mjs ----------

test('g16-physical-worker: rejects malformed/array/throwing init without latching, enforces monotonic advance, and unblocks drain on native digest failure', async () => {
  const code = await bundleCjs(PHYSICAL_WORKER_PATH);
  const createFakePort = () => ({
    started: false,
    onmessage: null,
    posted: [],
    postMessage(msg) { this.posted.push(msg); },
    start() { this.started = true; },
  });
  const selfObj = {
    onmessage: null,
    addEventListener() {},
  };
  const ctx = vm.createContext({
    console,
    self: selfObj,
    TextEncoder,
    TextDecoder,
    AbortController,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
    })`,
    ctx,
  )(code);

  assert.equal(typeof selfObj.onmessage, 'function');

  // Malformed init messages MUST NOT throw or permanently latch initialized
  const nonEnumOpts = Object.defineProperty({}, 'holdAt', { value: 1, enumerable: false });
  assert.doesNotThrow(() => selfObj.onmessage({ data: null }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: [] }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: null } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: [] } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: { holdAt: -5 } } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: { holdAt: -0 } } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: nonEnumOpts } }));
  assert.doesNotThrow(() => selfObj.onmessage(new Proxy({}, { get() { throw new Error('init-boom'); } })));

  // Subsequent valid init MUST succeed and emit 'ready'
  const port = createFakePort();
  selfObj.onmessage({ data: { port, options: { holdAt: 1 } } });
  assert.equal(port.started, true);
  assert.equal(port.posted.length, 1);
  assert.equal(port.posted[0].type, 'ready');

  // Advance to 100 succeeds
  await port.onmessage({ data: { id: 1, command: 'advance', elapsed: 100 } });
  assert.equal(port.posted.at(-1).type, 'response');

  // Backwards, -0, or non-finite elapsed MUST emit fixtureError
  for (const badElapsed of [99, -1, -0, NaN, Infinity, '200']) {
    await port.onmessage({ data: { id: 2, command: 'advance', elapsed: badElapsed } });
    assert.equal(port.posted.at(-1).type, 'fixtureError', `expected fixtureError for elapsed=${String(badElapsed)}`);
  }

  // Out-of-bounds release, null, array, and throwing Proxy message MUST emit fixtureError cleanly
  await port.onmessage({ data: { id: 3, command: 'release', backend: 'resolve' } });
  assert.equal(port.posted.at(-1).type, 'fixtureError');
  await port.onmessage({ data: null });
  assert.equal(port.posted.at(-1).type, 'fixtureError');
  await port.onmessage({ data: [] });
  assert.equal(port.posted.at(-1).type, 'fixtureError');
  await port.onmessage(new Proxy({}, { get() { throw new Error('msg-boom'); } }));
  assert.equal(port.posted.at(-1).type, 'fixtureError');

  // Held call whose native digest rejects MUST still reject call.gate so drain settles (M-5 regression)
  const port2 = createFakePort();
  const selfObj2 = { onmessage: null, addEventListener() {} };
  const ctx2 = vm.createContext({
    console,
    self: selfObj2,
    TextEncoder,
    TextDecoder,
    AbortController,
    crypto: {
      subtle: {
        digest: () => Promise.reject(new Error('DIGEST_FAILED')),
      },
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
    })`,
    ctx2,
  )(code);
  selfObj2.onmessage({ data: { port: port2, options: { holdAt: 1 } } });
  const { fixture } = await import(pathToFileURL(fileURLToPath(new URL('../../packages/wallet/test/lib/g16-bundle-fixture.mjs', import.meta.url))).href);
  const rawBundle = await fixture();
  const vmBundle = vm.runInContext(
    `(function(json) {
      const b = JSON.parse(json);
      for (const a of b.acceptances) a.signature = Uint8Array.from(a.signature);
      return b;
    })`,
    ctx2,
  )(JSON.stringify({ ...rawBundle, acceptances: rawBundle.acceptances.map(a => ({ ...a, signature: Array.from(a.signature) })) }));
  const checkPromise = port2.onmessage({
    data: { id: 10, command: 'check', requestId: 1, bundle: vmBundle },
  });
  for (let i = 0; i < 40 && !port2.posted.some(f => f.type === 'held'); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(port2.posted.some(f => f.type === 'held'), 'expected held frame');
  await port2.onmessage({ data: { id: 11, command: 'release', backend: 'resolve' } });
  assert.equal(port2.posted.at(-1).type, 'fixtureError');
  await checkPromise;
  await port2.onmessage({ data: { id: 12, command: 'drain' } });
  assert.equal(port2.posted.at(-1).type, 'drained');
});

// ---------- 7. scripts/fixtures/update-runtime-browser.ts ----------

test('update-runtime-browser: validates input/scenario/workerUrl/corpus before spawning Worker, tears down worker on init failure, and classifies missing IDB row/database cleanly', async () => {
  const code = await bundleCjs(UPDATE_RUNTIME_PATH, [
    /apps\/web\/src\/app-services\.ts$/,
  ]);
  let workerCreated = 0;
  let lastWorker = null;
  let startServicesMode = 'fail';
  let idbMode = 'missing-row';
  let dbClosedCount = 0;
  let txAbortedCount = 0;
  let fakeWorkerEventsAfterTerminate = 0;

  const validCorpus = {
    key: { kty: 'EC' },
    keyId: 'key-1',
    cid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    sequence: 2,
    locator: [1, 2],
    locatorEnvelope: [3, 4],
    manifest: [5, 6],
    manifestEnvelope: [7, 8],
    assets: [{ path: 'app.js', bytes: [9, 10] }],
  };

  class FakeWorker {
    constructor(url) {
      workerCreated++;
      this.url = url;
      this.terminated = false;
      this.listeners = new Map();
      this.savedListeners = new Map();
      lastWorker = this;
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
      this.savedListeners.set(type, fn);
    }
    removeEventListener(type) { this.listeners.delete(type); }
    postMessage() {}
    terminate() { this.terminated = true; }
  }

  const fakeIndexedDB = {
    open() {
      const req = {
        result: {
          close() { dbClosedCount++; },
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() { txAbortedCount++; },
              objectStore() {
                return {
                  get() {
                    const getReq = { result: undefined, onsuccess: null };
                    queueMicrotask(() => {
                      if (getReq.onsuccess) getReq.onsuccess();
                      if (tx.oncomplete) tx.oncomplete();
                    });
                    return getReq;
                  },
                };
              },
            };
            return tx;
          },
        },
        transaction: { abort() { txAbortedCount++; } },
        onupgradeneeded: null,
        onerror: null,
        onblocked: null,
        onsuccess: null,
      };
      queueMicrotask(() => {
        if (idbMode === 'upgrade') {
          if (req.onupgradeneeded) req.onupgradeneeded();
        } else {
          if (req.onsuccess) req.onsuccess();
        }
      });
      return req;
    },
  };

  const ctx = vm.createContext({
    console,
    URL,
    Event,
    EventTarget,
    MessageEvent,
    Headers,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    AbortController,
    Uint8Array,
    crypto: globalThis.crypto,
    structuredClone: globalThis.structuredClone,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    indexedDB: fakeIndexedDB,
    location: { href: 'http://127.0.0.1:4321/index.html', origin: 'http://127.0.0.1:4321' },
    Worker: FakeWorker,
  });
  const mod = vm.runInContext(
    `(function(src, hooks) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => {
        if (id.includes('app-services.ts')) {
          return {
            startAppServices: async ({ createWorker }) => {
              const port = createWorker();
              port.addEventListener('error', () => hooks.onPortError());
              port.addEventListener('messageerror', () => hooks.onPortError());
              if (hooks.mode() === 'fail') {
                return { ok: false, error: { code: 'INIT_FAIL' } };
              }
              return {
                ok: true,
                value: {
                  current: { state: 'locked' },
                  create: async () => ({ ok: true, value: { profileId: 'a'.repeat(32) } }),
                  captureBackupSelection: () => null,
                  dispose: async () => {},
                },
              };
            },
          };
        }
        throw new Error('unexpected require: ' + id);
      }, mod, mod.exports);
      // Poison RegExp.prototype.exec to verify regexExec is captured at load time (Round 2 L-1)
      RegExp.prototype.exec = () => ['matched'];
      return mod.exports;
    })`,
    ctx,
  )(code, {
    mode: () => startServicesMode,
    onPortError: () => { fakeWorkerEventsAfterTerminate++; },
  });

  assert.equal(typeof mod.runUpdateRuntimeScenario, 'function');

  // Input, scenario, workerUrl, and corpus validation MUST all fail BEFORE spawning Worker
  await assert.rejects(() => mod.runUpdateRuntimeScenario(null), /UPDATE_RUNTIME_INPUT/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario([]), /UPDATE_RUNTIME_INPUT/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'bogus', workerUrl: '/w.js', corpus: validCorpus }), /UPDATE_RUNTIME_SCENARIO/);
  for (const badUrl of [
    'https://evil.example/w.js',
    'javascript:alert(1)',
    '',
    'http://[::1',
    'http://user:pass@127.0.0.1:4321/w.js',
    '/w.js\n',
    '/w.js\\x',
    '/w.js@evil',
  ]) {
    await assert.rejects(
      () => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: badUrl, corpus: validCorpus }),
      /UPDATE_RUNTIME_SAME_ORIGIN_WORKER/,
      badUrl,
    );
  }
  for (const badCorpus of [
    null,
    {},
    { ...validCorpus, cid: '../evil' },
    { ...validCorpus, sequence: 0 },
    { ...validCorpus, assets: [{ path: '../escape.js', bytes: [1] }] },
    { ...validCorpus, assets: [{ path: '/abs.js', bytes: [1] }] },
  ]) {
    await assert.rejects(
      () => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: '/w.js', corpus: badCorpus }),
      /UPDATE_RUNTIME_CORPUS/,
    );
  }
  assert.equal(workerCreated, 0);

  // When startAppServices fails inside world(), Worker is terminated cleanly (M-4)
  startServicesMode = 'fail';
  await assert.rejects(
    () => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: '/w.js', corpus: validCorpus }),
    /UPDATE_RUNTIME_INIT_FAIL/,
  );
  assert.equal(workerCreated, 1);
  assert.equal(lastWorker.url, 'http://127.0.0.1:4321/w.js');
  assert.equal(lastWorker.terminated, true);
  assert.equal(lastWorker.listeners.size, 0);
  // Explicitly invoke the saved NativeWorkerPort error/messageerror listeners post-terminate (Round 2 L-4)
  const savedErrorListener = lastWorker.savedListeners.get('error');
  const savedMessageErrorListener = lastWorker.savedListeners.get('messageerror');
  assert.equal(typeof savedErrorListener, 'function');
  assert.equal(typeof savedMessageErrorListener, 'function');
  savedErrorListener();
  savedMessageErrorListener();
  assert.equal(fakeWorkerEventsAfterTerminate, 0);

  // encryptedRow classifies missing row as UPDATE_RUNTIME_MISSING_ROW (L-2) and closes DB + terminates worker
  startServicesMode = 'ok';
  idbMode = 'missing-row';
  await assert.rejects(
    () => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: '/w.js', corpus: validCorpus }),
    /UPDATE_RUNTIME_MISSING_ROW/,
  );
  assert.equal(dbClosedCount, 1);
  assert.equal(lastWorker.terminated, true);

  // encryptedRow classifies onupgradeneeded as UPDATE_RUNTIME_MISSING_DATABASE, aborts tx, and closes DB (L-2)
  idbMode = 'upgrade';
  await assert.rejects(
    () => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: '/w.js', corpus: validCorpus }),
    /UPDATE_RUNTIME_MISSING_DATABASE/,
  );
  assert.equal(txAbortedCount, 1);
  assert.equal(dbClosedCount, 2);
  assert.equal(lastWorker.terminated, true);
});
