import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { startAppServices } from '../src/app-services.ts';
import { createLocalDiagnostics } from '../src/diagnostics.ts';
import { AppRuntime } from '../src/runtime/app-runtime.ts';
import { verifyRelease } from '../../../packages/security/index.ts';
import { fixture } from '../../../packages/security/test/lib/release-fixture.mjs';

const PROFILE = 'a'.repeat(32), PASSPHRASE = 'local diagnostics fixture passphrase';
const KEY = 'p2p-offramp-diagnostics-v1';
let priorSecure, priorWindow, storage;

/** In-memory stand-in for window.localStorage that counts every mutation. */
function memoryStorage() {
  const values = new Map(), writes = [];
  return { values, writes,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { writes.push(key); values.set(key, String(value)); },
    removeItem: key => { values.delete(key); } };
}
beforeEach(() => {
  priorSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
  storage = memoryStorage();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
});
afterEach(() => {
  for (const [name, prior] of [['isSecureContext', priorSecure], ['window', priorWindow]])
    if (prior) Object.defineProperty(globalThis, name, prior); else delete globalThis[name];
});

/** Worker double: every command after init succeeds or fails with `code`. */
class Port extends EventTarget {
  code = null;
  postMessage(command) {
    const { config, profileId, passphrase, bytes, sourcePassphrase, destinationPassphrase, source, recordId, offset, expectedRevision, nowMs, favorite, ...base } = command;
    const locked = { state: 'locked', handle: null };
    const result = this.code && command.operation !== 'init' && command.operation !== 'dispose'
      ? { ok: false, error: { code: this.code, messageKey: `runtime.error.${this.code.toLowerCase()}` } } : { ok: true, value: locked };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { ...base, kind: 'response', result } })));
  }
  terminate() {}
}
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
async function configured() {
  const now = Math.floor(Date.now() / 1000);
  const f = fixture(m => { m.createdAt = now - 60; m.expiresAt = now + 3600; });
  const proof = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, nowSeconds: () => now });
  assert.equal(proof.ok, true);
  return { diagnostics: createLocalDiagnostics(proof.value), releaseId: f.manifest.releaseId };
}
const begin = async (port, diagnostics) => value(await startAppServices({ createWorker: () => port, lifecycle: false, diagnostics }));
const stored = () => JSON.parse(storage.values.get(KEY) ?? '{"events":[]}').events;
const brief = event => [event.module, event.operation, event.errorCode, event.routeState, event.chainNamespace];

test('a failed unlock stores exactly one allowlisted event with no passphrase or profile id', async () => {
  const { diagnostics, releaseId } = await configured(), port = new Port(), services = await begin(port, diagnostics);
  assert.deepEqual(stored(), [], 'a successful startup is never recorded');
  port.code = 'AUTHENTICATION_FAILED';
  const result = await services.unlock(PROFILE, PASSPHRASE);
  assert.equal(result.ok, false); assert.equal(result.error.code, 'AUTHENTICATION_FAILED');
  const events = stored();
  assert.equal(events.length, 1);
  assert.deepEqual(brief(events[0]), ['vault', 'unlock', 'AUTHENTICATION_FAILED', 'unknown', 'none']);
  assert.equal(events[0].releaseId, releaseId);
  assert.deepEqual(Object.keys(events[0]).sort(), ['chainNamespace', 'errorCode', 'module', 'operation', 'releaseId', 'routeState', 'storageSchema', 'timeBucket', 'v']);
  const raw = storage.values.get(KEY);
  for (const secret of [PROFILE, PASSPHRASE, 'runtime.error']) assert.equal(raw.includes(secret), false);

  // The existing Settings panel calls: collect, preview the selection, confirm the exact bytes.
  const collected = value(diagnostics.collectDiagnostics());
  const preview = value(diagnostics.previewExport(collected, [0]));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(value(diagnostics.confirmExport(preview)))), events);
  await services.dispose();
});

test('each operation in the closed list records its typed failure under a fixed module', async () => {
  const { diagnostics } = await configured(), port = new Port(), services = await begin(port, diagnostics);
  port.code = 'STORAGE_UNAVAILABLE';
  const calls = [
    ['runtime', 'status', () => services.status()],
    ['vault', 'unlock', () => services.unlock(PROFILE, PASSPHRASE)],
    ['vault', 'create', () => services.create(PASSPHRASE)],
    ['vault', 'listProfiles', () => services.listProfiles()],
    ['backup', 'restore', () => services.restore(new Uint8Array([1]), PASSPHRASE, PASSPHRASE)],
    ['backup', 'exportEncrypted', () => services.exportEncrypted(PROFILE)],
    ['trade-review', 'saveTermsReview', () => services.saveTermsReview('local', new Uint8Array([1]))],
    ['trade-review', 'listTermsReviews', () => services.listTermsReviews()],
    ['trade-review', 'deleteTermsReview', () => services.deleteTermsReview('b'.repeat(32))],
    ['vault', 'listRecoveryReferences', () => services.listRecoveryReferences()],
    ['vault', 'lock', () => services.lock()],
  ];
  for (const [module, operation, call] of calls) {
    const before = stored().length, result = await call();
    assert.equal(result.ok, false, operation);
    assert.equal(stored().length, before + 1, operation);
    assert.deepEqual(brief(stored().at(-1)), [module, operation, result.error.code, 'unknown', 'none'], operation);
  }
  await services.dispose();
});

test('successful calls and operations outside the closed list record nothing', async () => {
  const { diagnostics } = await configured(), port = new Port(), services = await begin(port, diagnostics);
  value(await services.status()); value(await services.lock());
  port.code = 'STORAGE_UNAVAILABLE';
  for (const call of [() => services.verifyBackup(new Uint8Array([1]), PASSPHRASE), () => services.checkBackupVerification(),
    () => services.planRetention(1), () => services.listFavoriteReviews(), () => services.loadTradeTemplates(), () => services.cancelTradeTemplateChange()])
    assert.equal((await call()).ok, false);
  assert.deepEqual(storage.writes, []);
  await services.dispose();
});

test('a failure code that the diagnostics list does not name is returned unchanged and records nothing', async () => {
  const { diagnostics } = await configured(), port = new Port(), services = await begin(port, diagnostics);
  // REKEY_REQUIRED is a runtime code, but the closed diagnostics list (a specified schema) does not name it.
  port.code = 'REKEY_REQUIRED';
  const result = await services.status();
  assert.equal(result.ok, false); assert.equal(result.error.code, 'REKEY_REQUIRED');
  assert.deepEqual(storage.writes, []); assert.deepEqual(stored(), []);
  port.code = 'STORAGE_UNAVAILABLE';
  assert.equal((await services.status()).ok, false);
  assert.deepEqual(stored().map(brief), [['runtime', 'status', 'STORAGE_UNAVAILABLE', 'unknown', 'none']], 'recording still works afterwards');
  await services.dispose();
});

test('a failure code outside the diagnostics list is never handed to the recorder', async () => {
  // The recorder would refuse the code anyway; the caller must not depend on that refusal.
  const seen = [], port = new Port(), services = await begin(port, { record: input => { seen.push(input.errorCode); return { ok: true }; } });
  port.code = 'REKEY_REQUIRED';
  assert.equal((await services.status()).error.code, 'REKEY_REQUIRED');
  assert.deepEqual(seen, [], 'an unlisted code is skipped before the recorder is called');
  port.code = 'LOCKED';
  assert.equal((await services.status()).error.code, 'LOCKED');
  assert.deepEqual(seen, ['LOCKED'], 'a listed code still reaches the recorder');
  await services.dispose();
});

test('a failed startup is recorded as init', async () => {
  const { diagnostics } = await configured();
  const result = await startAppServices({ createWorker: () => { throw Error('SECRET worker detail'); }, lifecycle: false, diagnostics });
  assert.equal(result.ok, false); assert.equal(result.error.code, 'UNSUPPORTED_ENVIRONMENT');
  assert.deepEqual(stored().map(brief), [['runtime', 'init', 'UNSUPPORTED_ENVIRONMENT', 'unknown', 'none']]);
  assert.equal(storage.values.get(KEY).includes('SECRET'), false);
});

test('hostile failure objects and thrown errors leak nothing into diagnostic output', async t => {
  const { diagnostics } = await configured(), port = new Port(), services = await begin(port, diagnostics);
  const secrets = ['SECRET-passphrase', '0x' + 'd'.repeat(40), '0x' + 'e'.repeat(64), 'nsec1SECRET', 'wss://user:SECRET-token@relay.invalid/', 'SECRET message text'];
  const [passphrase, address, hash, key, relay, message] = secrets;
  const hostile = code => Object.freeze({ ok: false, passphrase, profileId: PROFILE,
    error: { code, messageKey: message, message, address, hash, key, relay, cause: Error(message), record: { passphrase } } });
  const replies = [() => hostile('TIMEOUT'), () => hostile(relay), () => hostile({ toString: () => 'TIMEOUT' }),
    () => ({ ok: false, error: { get code() { throw Error(message); } } }), () => { throw Object.assign(Error(message), { code: key, address }); }];
  let reply;
  t.mock.method(AppRuntime.prototype, 'unlock', async () => reply());
  const outcomes = [];
  for (reply of replies) outcomes.push(await services.unlock(PROFILE, passphrase));
  assert.equal(outcomes[1].error.code, relay, 'the caller still receives exactly what the service returned');
  assert.deepEqual(stored().map(brief), [['vault', 'unlock', 'TIMEOUT', 'unknown', 'none'], ['vault', 'unlock', 'PROTOCOL_ERROR', 'unknown', 'none']]);
  const collected = value(diagnostics.collectDiagnostics());
  const preview = value(diagnostics.previewExport(collected, [0, 1]));
  const output = storage.values.get(KEY) + new TextDecoder().decode(preview.bytes) + JSON.stringify(preview.rows) + JSON.stringify(collected);
  for (const secret of [...secrets, PROFILE]) assert.equal(output.includes(secret), false, secret);
  await services.dispose();
});

test('a record failure never changes the result the caller receives', async () => {
  const port = new Port(), plain = await begin(port);
  port.code = 'AUTHENTICATION_FAILED';
  const expected = await plain.unlock(PROFILE, PASSPHRASE);
  const broken = () => { throw Error('SECRET storage failure'); };
  const { diagnostics } = await configured();
  Object.assign(storage, { getItem: broken, setItem: broken, removeItem: broken });
  for (const recorder of [diagnostics, { record: broken }, null]) {
    const failing = new Port(), services = await begin(failing, recorder);
    failing.code = 'AUTHENTICATION_FAILED';
    assert.deepEqual(await services.unlock(PROFILE, PASSPHRASE), expected);
    failing.code = null; value(await services.status());
    await services.dispose();
  }
  await plain.dispose();
});

test('the unsigned shell writes nothing', async () => {
  const port = new Port(), services = await begin(port, createLocalDiagnostics());
  port.code = 'AUTHENTICATION_FAILED';
  assert.equal((await services.unlock(PROFILE, PASSPHRASE)).error.code, 'AUTHENTICATION_FAILED');
  assert.deepEqual(storage.writes, []); assert.equal(storage.values.size, 0);
  await services.dispose();
});

test('OfflineRoot hands its one diagnostics service to app services and the UI', async () => {
  const localPath = path => fileURLToPath(new URL(path, import.meta.url));
  const root = localPath('../src/OfflineRoot.tsx');
  // Only OfflineRoot is real; every import is a port so the composition itself is what is observed.
  const stubs = new Map([
    ['react', 'export const useState = initial => globalThis.ports.useState(initial); export const useEffect = read => globalThis.ports.effects.push(read);'],
    ['react/jsx-runtime', 'export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";'],
    [localPath('../src/app-services.ts'), 'export const startAppServices = options => globalThis.ports.start(options);'],
    [localPath('../src/diagnostics.ts'), 'export const createLocalDiagnostics = () => globalThis.ports.diagnostics;'],
    [localPath('../src/ui/App.tsx'), 'export const App = "app";'],
    [localPath('../src/trade/review-controller.ts'), 'export const noApprovedRegistry = () => null; export const createTradeReviewController = () => ({});'],
    [localPath('../src/sharing/generic-app-link.ts'), 'export const deriveGenericAppLink = () => null;'],
    [localPath('../src/compatibility/probe.ts'), 'export const probeStartupCapabilities = () => null;'],
    [localPath('../src/compatibility/startup.ts'), 'export const startWithRequiredApis = (_, initialize) => initialize();'],
  ]);
  const bundled = await build({ configFile: false, logLevel: 'silent', define: { __P2P_SYNTHETIC_DEMO__: 'false', __P2P_TESTNET__: 'false' },
    plugins: [{ name: 'diagnostics-composition-ports', enforce: 'pre',
      resolveId(id, importer) {
        const path = id.startsWith('.') && importer ? resolve(dirname(importer), id) : id;
        if (stubs.has(path)) return '\0port:' + path;
      },
      load(id) { if (id.startsWith('\0port:')) return stubs.get(id.slice('\0port:'.length)); },
    }], build: { write: false, minify: false, lib: { entry: root, formats: ['iife'], name: 'root' } } });
  const diagnostics = Object.freeze({ record() {} }), effects = [], options = [];
  const context = { window: { addEventListener() {}, removeEventListener() {} }, ports: { diagnostics, effects,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    start: received => { options.push(received); return new Promise(() => {}); } } };
  runInNewContext((Array.isArray(bundled) ? bundled[0] : bundled).output[0].code, context);
  const tree = context.root.OfflineRoot({ entryModuleUrl: 'https://app.example/assets/index.js' });
  assert.equal(tree.props.diagnostics, diagnostics);
  // Effect 1 is trade persistence (needs a real controller); the last effect starts the services.
  effects.at(-1)();
  assert.equal(options.length, 1); assert.equal(options[0].diagnostics, diagnostics);
});
