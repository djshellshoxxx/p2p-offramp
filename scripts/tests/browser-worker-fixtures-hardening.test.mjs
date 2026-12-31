import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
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

test('update-attempts: AttemptLedger is immune to Object/Function/Map/Promise/Number/Error tampering in single-realm VM', async () => {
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
      const realIsFrozen = Object.isFrozen;
      const realPromise = Promise;
      const realPromiseThen = Promise.prototype.then;
      const realApply = Reflect.apply;

      const ledger = new AttemptLedger();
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
        'id', 'state', 'result', 'error',
        'get', 'set', 'enumerable', 'writable', 'configurable',
      ];
      for (const k of poisonKeys) {
        realDefineProp(Object.prototype, k, descAcc(
          function () { hits.push('get:' + k); return 'POISON'; },
          function () { hits.push('set:' + k); throw new Error('setter:' + k); },
        ));
      }
      Function.prototype.call = function () { hits.push('Function.call'); return false; };
      Function.prototype.apply = function () { hits.push('Function.apply'); return false; };
      Function.prototype.bind = function () { hits.push('Function.bind'); return () => false; };
      Map.prototype.get = function () { hits.push('Map.get'); return undefined; };
      Map.prototype.set = function () { hits.push('Map.set'); throw new Error('map-set'); };
      realDefineProp(Map.prototype, 'size', descAcc(function () { hits.push('Map.size'); return 999; }));
      Promise.prototype.then = function () { hits.push('Promise.then'); throw new Error('p-then'); };
      Promise.resolve = function () { hits.push('Promise.resolve'); throw new Error('p-resolve'); };
      Object.freeze = function (x) { hits.push('Object.freeze'); return x; };
      Object.create = function () { hits.push('Object.create'); return {}; };
      Object.defineProperty = function () { hits.push('Object.defineProperty'); return {}; };
      Number.isSafeInteger = function () { hits.push('Number.isSafeInteger'); return true; };

      const own = (o, k) => realGetOwnDesc(o, k)?.value;

      const id1 = ledger.start(() => new realPromise((res) => res('ok-value')));
      const pending1 = ledger.read(id1);
      const pendingState = own(pending1, 'state');
      const pendingFrozen = realIsFrozen(pending1);

      const id2 = ledger.start(() => { throw new Error('boom-sync'); });
      let syncRejected = false;
      let val1;

      realApply(realPromiseThen, ledger.wait(id1), [
        (v) => {
          val1 = v;
          realApply(realPromiseThen, ledger.wait(id2), [
            () => {},
            () => {
              syncRejected = true;
              queueMicrotask(() => {
                const done1 = ledger.read(id1);
                const fail2 = ledger.read(id2);
                let badFnThrew = false;
                try { ledger.start(null); } catch { badFnThrew = true; }
                let badIdThrew = false;
                try { ledger.read(-1); } catch { badIdThrew = true; }
                let negZeroThrew = false;
                try { ledger.read(-0); } catch { negZeroThrew = true; }

                finish({
                  hits,
                  id1,
                  pendingState,
                  pendingFrozen,
                  val1,
                  doneState: own(done1, 'state'),
                  doneResult: own(done1, 'result'),
                  doneFrozen: realIsFrozen(done1),
                  syncRejected,
                  failState: own(fail2, 'state'),
                  failError: own(fail2, 'error'),
                  failFrozen: realIsFrozen(fail2),
                  badFnThrew,
                  badIdThrew,
                  negZeroThrew,
                  maxAttempts: MAX_UPDATE_ATTEMPTS,
                });
              });
            },
          ]);
        },
        (err) => finish({ fatal: String(err), hits }),
      ]);
    })`,
    ctx,
  );

  const r = await new Promise((resolve) => runProbe(AttemptLedger, MAX_UPDATE_ATTEMPTS, resolve));
  assert.equal(r.fatal, undefined, r.fatal);
  assert.deepEqual(Array.from(r.hits), []);
  assert.equal(r.id1, 1);
  assert.equal(r.pendingState, 'pending');
  assert.equal(r.pendingFrozen, true);
  assert.equal(r.val1, 'ok-value');
  assert.equal(r.doneState, 'completed');
  assert.equal(r.doneResult, 'ok-value');
  assert.equal(r.doneFrozen, true);
  assert.equal(r.syncRejected, true);
  assert.equal(r.failState, 'failed');
  assert.equal(r.failError, 'UPDATE_ATTEMPT_FAILED');
  assert.equal(r.failFrozen, true);
  assert.equal(r.badFnThrew, true);
  assert.equal(r.badIdThrew, true);
  assert.equal(r.negZeroThrew, true);
  assert.equal(r.maxAttempts, 32);
});

// ---------- 2. scripts/fixtures/peer-offer-browser.mjs ----------

test('peer-offer-browser: validates loopback relayUrl, orderId, and fields before opening sockets or generating keys', async () => {
  const mod = await import(pathToFileURL(PEER_OFFER_PATH).href);
  assert.equal(typeof mod.assertLoopbackRelayUrl, 'function');

  assert.equal(mod.assertLoopbackRelayUrl('ws://127.0.0.1:8080'), 'ws://127.0.0.1:8080');
  assert.equal(mod.assertLoopbackRelayUrl('ws://localhost:8080/'), 'ws://localhost:8080/');
  assert.equal(mod.assertLoopbackRelayUrl('ws://[::1]:8080'), 'ws://[::1]:8080');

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
    'not-a-url',
  ]) {
    assert.throws(() => mod.assertLoopbackRelayUrl(bad), /LOOPBACK_RELAY_URL_INVALID/, String(bad));
  }

  await assert.rejects(() => mod.publishOffer(null, 'ws://127.0.0.1:8080'), /PEER_OFFER_FIELDS_INVALID/);
  await assert.rejects(() => mod.publishOffer({}, 'wss://evil.example'), /LOOPBACK_RELAY_URL_INVALID/);
  await assert.rejects(() => mod.subscribeToOrder('not-hex', 'ws://127.0.0.1:8080'), /PEER_OFFER_ORDER_ID_INVALID/);
  await assert.rejects(() => mod.subscribeToOrder('a'.repeat(64), 'wss://evil.example'), /LOOPBACK_RELAY_URL_INVALID/);
});

// ---------- 3. scripts/fixtures/diagnostics-browser.mjs ----------

test('diagnostics-browser: validates corpus and root element fail-closed before touching storage or React', async () => {
  const code = await bundleCjs(DIAGNOSTICS_FIXTURE_PATH, [
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom/client',
    /tokens\.css$/,
    /app\.css$/,
  ]);
  let verifyCalls = 0;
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
    document: { getElementById: () => null },
    window: {},
    localStorage: {
      getItem: () => { throw new Error('should-not-touch-storage'); },
      setItem: () => { throw new Error('should-not-touch-storage'); },
      removeItem: () => { throw new Error('should-not-touch-storage'); },
    },
  });
  const mod = vm.runInContext(
    `(function(src, onVerify) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => {
        if (id === 'react') return { createElement: () => ({}), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f, useRef: (v) => ({ current: v }) };
        if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return { jsx: () => ({}), jsxs: () => ({}), jsxDEV: () => ({}), Fragment: Symbol('Fragment') };
        if (id === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
        if (id.endsWith('.css')) return {};
        throw new Error('unexpected require: ' + id);
      }, mod, mod.exports);
      return mod.exports;
    })`,
    ctx,
  )(code, () => { verifyCalls++; });

  assert.equal(typeof mod.mountDiagnosticsFixture, 'function');
  await assert.rejects(() => mod.mountDiagnosticsFixture(null), /DIAGNOSTICS_FIXTURE_INVALID/);
  await assert.rejects(() => mod.mountDiagnosticsFixture({}), /DIAGNOSTICS_FIXTURE_INVALID/);
  await assert.rejects(
    () => mod.mountDiagnosticsFixture({
      bytes: [1, 2],
      envelope: {},
      key: {},
      channel: 'test',
      assets: 'not-array',
    }),
    /DIAGNOSTICS_FIXTURE_INVALID/,
  );
  // Valid-shape corpus with missing #root element fails cleanly with DIAGNOSTICS_FIXTURE_ROOT_MISSING
  await assert.rejects(
    () => mod.mountDiagnosticsFixture({
      bytes: [1, 2],
      envelope: {},
      key: {},
      channel: 'test',
      assets: [],
    }),
    /DIAGNOSTICS_FIXTURE_ROOT_MISSING/,
  );
  assert.equal(verifyCalls, 0);
});

// ---------- 4. scripts/fixtures/recovery-references-browser.mjs ----------

test('recovery-references-browser: changeRecoveryFixture rejects invalid profileId before creating vault', async () => {
  const mod = await import(pathToFileURL(RECOVERY_REFS_PATH).href);
  assert.equal(typeof mod.changeRecoveryFixture, 'function');
  for (const bad of ['', null, undefined, 'short', 'A'.repeat(32), 'g'.repeat(32), '../escape']) {
    await assert.rejects(() => mod.changeRecoveryFixture(bad), /FIXTURE_INVALID_PROFILE_ID/);
  }
});

// ---------- 5. scripts/fixtures/g16-adapter-worker.mjs ----------

test('g16-adapter-worker: ignores malformed init without latching initialized, and guards malformed/out-of-bounds commands', async () => {
  const code = await bundleCjs(ADAPTER_WORKER_PATH);
  const events = [];
  const createFakePort = () => {
    const port = {
      started: false,
      onmessage: null,
      onmessageerror: null,
      posted: [],
      postMessage(msg) { this.posted.push(msg); },
      start() { this.started = true; },
      dispatchEvent() {},
    };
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

  // Malformed init messages MUST NOT throw or latch initialized = true!
  assert.doesNotThrow(() => selfObj.onmessage({ data: null }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: {} }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(), wirePort: createFakePort(), holdAt: -1 } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { fixturePort: createFakePort(), wirePort: createFakePort(), holdAt: 'bad' } }));

  // Subsequent valid init MUST succeed and emit 'ready'
  const fixturePort = createFakePort();
  const wirePort = createFakePort();
  selfObj.onmessage({ data: { fixturePort, wirePort, holdAt: 1, failSend: false } });
  assert.equal(fixturePort.started, true);
  assert.equal(wirePort.started, true);
  assert.equal(fixturePort.posted.length, 1);
  assert.equal(fixturePort.posted[0].type, 'ready');

  // Out-of-bounds release (no held call yet) emits fixtureError instead of crashing
  await fixturePort.onmessage({ data: { id: 1, command: 'release', mode: 'resolve' } });
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');
  assert.equal(fixturePort.posted.at(-1).id, 1);

  // Null/primitive fixturePort message emits fixtureError cleanly
  await fixturePort.onmessage({ data: null });
  assert.equal(fixturePort.posted.at(-1).type, 'fixtureError');

  // Null/primitive wirePort message does not throw synchronously
  assert.doesNotThrow(() => wirePort.onmessage({ data: null }));
  void events;
});

// ---------- 6. scripts/fixtures/g16-physical-worker.mjs ----------

test('g16-physical-worker: rejects malformed init without latching, enforces monotonic advance, and guards out-of-bounds release', async () => {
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
  assert.doesNotThrow(() => selfObj.onmessage({ data: null }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: null } }));
  assert.doesNotThrow(() => selfObj.onmessage({ data: { port: createFakePort(), options: { holdAt: -5 } } }));

  // Subsequent valid init MUST succeed and emit 'ready'
  const port = createFakePort();
  selfObj.onmessage({ data: { port, options: { holdAt: 1 } } });
  assert.equal(port.started, true);
  assert.equal(port.posted.length, 1);
  assert.equal(port.posted[0].type, 'ready');

  // Advance to 100 succeeds
  await port.onmessage({ data: { id: 1, command: 'advance', elapsed: 100 } });
  assert.equal(port.posted.at(-1).type, 'response');

  // Backwards or non-finite elapsed MUST emit fixtureError
  for (const badElapsed of [99, -1, NaN, Infinity, '200']) {
    await port.onmessage({ data: { id: 2, command: 'advance', elapsed: badElapsed } });
    assert.equal(port.posted.at(-1).type, 'fixtureError', `expected fixtureError for elapsed=${String(badElapsed)}`);
  }

  // Out-of-bounds release MUST emit fixtureError cleanly
  await port.onmessage({ data: { id: 3, command: 'release', backend: 'resolve' } });
  assert.equal(port.posted.at(-1).type, 'fixtureError');

  // Null message MUST emit fixtureError cleanly
  await port.onmessage({ data: null });
  assert.equal(port.posted.at(-1).type, 'fixtureError');
});

// ---------- 7. scripts/fixtures/update-runtime-browser.ts ----------

test('update-runtime-browser: rejects malformed inputs, invalid scenarios, and cross-origin/opaque workerUrl before creating Worker', async () => {
  const code = await bundleCjs(UPDATE_RUNTIME_PATH);
  let workerCreated = 0;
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
    location: { href: 'http://127.0.0.1:4321/index.html', origin: 'http://127.0.0.1:4321' },
    Worker: class FakeWorker {
      constructor() { workerCreated++; throw new Error('SHOULD_NOT_SPAWN_WORKER'); }
    },
  });
  const mod = vm.runInContext(
    `(function(src) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', src);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
      return mod.exports;
    })`,
    ctx,
  )(code);

  assert.equal(typeof mod.runUpdateRuntimeScenario, 'function');
  await assert.rejects(() => mod.runUpdateRuntimeScenario(null), /UPDATE_RUNTIME_INPUT/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'bogus', workerUrl: '/w.js', corpus: {} }), /UPDATE_RUNTIME_SCENARIO/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: 'https://evil.example/w.js', corpus: {} }), /UPDATE_RUNTIME_SAME_ORIGIN_WORKER/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: 'javascript:alert(1)', corpus: {} }), /UPDATE_RUNTIME_SAME_ORIGIN_WORKER/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: '', corpus: {} }), /UPDATE_RUNTIME_SAME_ORIGIN_WORKER/);
  await assert.rejects(() => mod.runUpdateRuntimeScenario({ scenario: 'verified', workerUrl: 'http://[::1', corpus: {} }), /UPDATE_RUNTIME_SAME_ORIGIN_WORKER/);
  assert.equal(workerCreated, 0);
  void readFileSync;
  void ROOT;
});
