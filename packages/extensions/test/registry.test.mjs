import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionRegistry, parseExtensionManifest, EXTENSION_LIMITS } from '../index.ts';

const hash = 'a'.repeat(64), otherHash = 'b'.repeat(64);
const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'local-v1', tradeId: 'synthetic-trade' };
const declared = (changes = {}) => ({ format: 'p2p-offramp-extension', version: 1, id: 'local-evidence', protocolVersion: 1, coreApiVersion: 1,
  capabilities: ['local:display'], schemaHashes: [hash], ...changes });
const ok = value => ({ ok: true, value });
const val = value => { assert.equal(value.ok, true, JSON.stringify(value)); return value.value; };
const bad = (value, code) => { assert.equal(value.ok, false, JSON.stringify(value)); assert.equal(value.error.code, code); assert.doesNotMatch(JSON.stringify(value), /SECRET|sensitive|wallet-private/); };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const signal = () => new AbortController().signal;
const view = () => ({ binding: { ...binding }, chain: null, chainHealth: 'loading', pendingIntentIds: [], fiatClaim: 'none', walletGeneration: 0 });

function fixture(overrides = {}) {
  const state = { context: undefined, signal: undefined, initialized: 0, disposed: 0, parsed: 0, proposed: 0, seen: undefined };
  const instance = { manifest: declared(), async initialize(context, scopedSignal) { state.initialized++; state.context = context; state.signal = scopedSignal; return ok(undefined); }, async dispose() { state.disposed++; }, ...overrides.instance };
  const registration = { instance, validateProposal: (_binding, input) => { state.parsed++; return ok({ schemaHash: hash, value: { approved: input.approved } }); }, ...overrides.registration };
  const registry = val(createExtensionRegistry({ entries: [registration], registeredCapabilities: ['local:display'], ...overrides.options }));
  const context = { readTrade: () => view(), proposeIntent: (_binding, input) => { state.proposed++; state.seen = input; return ok('local-proposal-reference'); }, ...overrides.context };
  const managed = registry.resolve('local-evidence', 1);
  return { state, instance, registration, registry, context, managed };
}

test('core-only empty registry has empty negotiation and no module or economic capability', async () => {
  const registry = val(createExtensionRegistry());
  assert.deepEqual(val(registry.negotiate([])), []);
  assert.equal(registry.resolve('not-installed', 1), null);
  bad(registry.negotiate([declared()]), 'UNSUPPORTED_PROVIDER');
  await registry.disposeAll();
  bad(registry.negotiate([]), 'LOCKED');
});

test('manifest validation snapshots exact immutable values, sorts sets and rejects unsupported wire versions', () => {
  const input = declared({ capabilities: ['z', 'a'], schemaHashes: [otherHash, hash] }), parsed = val(parseExtensionManifest(input));
  input.capabilities[0] = 'mutated'; input.schemaHashes[0] = 'c'.repeat(64);
  assert.deepEqual(parsed.capabilities, ['a', 'z']); assert.deepEqual(parsed.schemaHashes, [hash, otherHash]);
  assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.capabilities) && Object.isFrozen(parsed.schemaHashes));
  for (const change of [{ version: 2 }, { coreApiVersion: 2 }]) bad(parseExtensionManifest(declared(change)), 'UNSUPPORTED_VERSION');
  for (const change of [{ id: 'http://host.invalid/code' }, { id: 'UPPER' }, { id: '' }, { protocolVersion: 0 }, { protocolVersion: 65536 }, { protocolVersion: 1.5 },
    { capabilities: ['duplicate', 'duplicate'] }, { schemaHashes: [hash, hash] }, { schemaHashes: ['A'.repeat(64)] }, { extra: 'not allowed' }]) bad(parseExtensionManifest(declared(change)), 'INVALID_INPUT');
  bad(parseExtensionManifest(declared({ capabilities: Array.from({ length: 17 }, (_, i) => `c-${i}`) })), 'LIMIT_EXCEEDED');
  bad(parseExtensionManifest(declared({ schemaHashes: Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(64, '0')) })), 'LIMIT_EXCEEDED');
});

test('hostile manifest, registration and array properties are rejected without getters or raw exceptions', () => {
  let calls = 0;
  const getter = declared(); Object.defineProperty(getter, 'id', { get() { calls++; throw Error('SECRET'); } });
  bad(parseExtensionManifest(getter), 'INVALID_INPUT');
  const proxy = Proxy.revocable({}, {}); proxy.revoke(); bad(parseExtensionManifest(proxy.proxy), 'INVALID_INPUT');
  const caps = ['x']; Object.defineProperty(caps, '0', { get() { calls++; return 'x'; } });
  bad(parseExtensionManifest(declared({ capabilities: caps })), 'INVALID_INPUT');
  bad(parseExtensionManifest(declared({ capabilities: new Array(1) })), 'INVALID_INPUT');
  const entry = {}; Object.defineProperty(entry, 'instance', { get() { calls++; throw Error('SECRET'); }, enumerable: true });
  bad(createExtensionRegistry({ entries: [entry] }), 'INVALID_INPUT');
  assert.equal(calls, 0);
});

test('only trusted registered capability names and distinct bounded registrations are admitted', () => {
  const instance = { manifest: declared(), initialize: async () => ok(undefined), dispose: async () => {} };
  bad(createExtensionRegistry({ entries: [{ instance }] }), 'UNSUPPORTED_PROVIDER');
  bad(createExtensionRegistry({ entries: [{ instance }, { instance }], registeredCapabilities: ['local:display'] }), 'CONFLICT');
  bad(createExtensionRegistry({ entries: Array.from({ length: 65 }, () => ({ instance })), registeredCapabilities: ['local:display'] }), 'LIMIT_EXCEEDED');
  for (const options of [{ entries: null }, { registeredCapabilities: null }, { generation: null }, { generation: -1 }]) bad(createExtensionRegistry(options), 'INVALID_INPUT');
  assert.equal(EXTENSION_LIMITS.modules, 16);
});

test('negotiation binds exact versions, registered capabilities and schema sets with no input mutation', async () => {
  const instances = ['z-display', 'a-display'].map(id => ({ manifest: declared({ id }), initialize: async () => ok(undefined), dispose: async () => {} }));
  const registry = val(createExtensionRegistry({ entries: instances.map(instance => ({ instance })), registeredCapabilities: ['local:display'] }));
  const offered = instances.map(instance => structuredClone(instance.manifest));
  const result = val(registry.negotiate(offered));
  assert.deepEqual(result.map(item => item.id), ['a-display', 'z-display']);
  offered[0].schemaHashes[0] = otherHash;
  assert.equal(result[1].schemaHashes[0], hash);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result[0]) && Object.isFrozen(result[0].schemaHashes));
  bad(registry.negotiate([declared({ id: 'a-display', protocolVersion: 2 })]), 'UNSUPPORTED_VERSION');
  bad(registry.negotiate([declared({ id: 'a-display', schemaHashes: [otherHash] })]), 'UNSUPPORTED_PROVIDER');
  bad(registry.negotiate([declared({ id: 'a-display', capabilities: [] })]), 'UNSUPPORTED_PROVIDER');
  bad(registry.negotiate([instances[0].manifest, instances[0].manifest]), 'CONFLICT');
  bad(registry.negotiate(Array(17).fill(instances[0].manifest)), 'LIMIT_EXCEEDED');
  assert.equal(registry.resolve('a-display', 2), null); assert.equal(registry.resolve('invalid/path', 1), null);
  await registry.disposeAll();
});

test('managed initialization captures the bundled instance and runs once per owned generation', async () => {
  const f = fixture();
  assert.notEqual(f.managed, f.instance);
  f.instance.initialize = async () => { throw Error('SECRET'); };
  f.instance.manifest.id = 'mutated-after-registration';
  val(await f.managed.initialize(f.context, signal()));
  val(await f.managed.initialize({ readTrade() { throw Error('SECRET'); }, proposeIntent() { throw Error('SECRET'); } }, signal()));
  assert.equal(f.state.initialized, 1); assert.deepEqual(Object.keys(f.state.context).sort(), ['proposeIntent', 'readTrade']);
  assert.ok(Object.isFrozen(f.state.context));
  const result = f.state.context.readTrade(binding);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.binding) && Object.isFrozen(result.pendingIntentIds));
  await f.registry.disposeAll(); assert.equal(f.state.disposed, 1);
  assert.equal(f.state.context.readTrade(binding), null); bad(f.state.context.proposeIntent(binding, {}), 'LOCKED');
});

test('a pending initialization cannot be duplicated and dispose revokes context before draining late completion', async () => {
  const gate = deferred(), started = deferred(); let captured, scopedSignal;
  const f = fixture({ instance: { async initialize(context, scoped) { captured = context; scopedSignal = scoped; started.resolve(); await gate.promise; return ok(undefined); } } });
  const pending = f.managed.initialize(f.context, signal()); await started.promise;
  bad(await f.managed.initialize(f.context, signal()), 'CONFLICT');
  bad(captured.proposeIntent(binding, {}), 'LOCKED');
  const drain = f.registry.disposeAll();
  assert.equal(scopedSignal.aborted, true); assert.equal(captured.readTrade(binding), null);
  assert.equal(f.registry.resolve('local-evidence', 1), null);
  let drained = false; drain.then(() => { drained = true; }); await Promise.resolve(); assert.equal(drained, false);
  gate.resolve(); bad(await pending, 'LOCKED'); await drain; assert.equal(f.state.disposed, 1);
  bad(captured.proposeIntent(binding, { approved: true }), 'LOCKED'); assert.equal(f.state.proposed, 0);
});

test('external cancellation returns promptly, revokes jobs and also applies after readiness', async () => {
  const gate = deferred(), entered = deferred(); let scoped;
  const f = fixture({ instance: { async initialize(context, sourceSignal) { scoped = sourceSignal; entered.resolve(); await gate.promise; return ok(undefined); } } });
  const controller = new AbortController(), pending = f.managed.initialize(f.context, controller.signal); await entered.promise;
  controller.abort(); bad(await pending, 'CANCELLED'); assert.equal(scoped.aborted, true);
  gate.resolve(); await f.registry.disposeAll(); assert.equal(f.state.disposed, 1);
  const active = fixture(), lifetime = new AbortController(); val(await active.managed.initialize(active.context, lifetime.signal));
  lifetime.abort(); assert.equal(active.state.signal.aborted, true); assert.equal(active.state.context.readTrade(binding), null);
  await active.registry.disposeAll(); assert.equal(active.state.disposed, 1);
});

test('retired or throwing generation hooks abort active contexts and forbid late initialization results', async () => {
  let generation = 3;
  const f = fixture({ options: { generation: 3, isCurrent: expected => generation === expected } });
  val(await f.managed.initialize(f.context, signal())); generation++;
  assert.equal(f.state.context.readTrade(binding), null); assert.equal(f.state.signal.aborted, true);
  bad(f.registry.negotiate([]), 'LOCKED'); await f.registry.disposeAll();
  const throwing = fixture({ options: { isCurrent() { throw Error('SECRET'); } } });
  assert.equal(throwing.managed, null); bad(throwing.registry.negotiate([]), 'LOCKED'); await throwing.registry.disposeAll();
  const malformed = fixture({ options: { isCurrent: () => 'truthy malformed value' } });
  assert.equal(malformed.managed, null); bad(malformed.registry.negotiate([]), 'LOCKED'); await malformed.registry.disposeAll();
});

test('failed or malformed module results are fixed errors and disable that module', async () => {
  const rejection = fixture({ instance: { initialize: async () => ({ ok: false, error: { code: 'USER_REJECTED', message: 'SECRET' } }) } });
  bad(await rejection.managed.initialize(rejection.context, signal()), 'USER_REJECTED');
  assert.equal(rejection.registry.resolve('local-evidence', 1), null); bad(rejection.registry.negotiate([declared()]), 'UNSUPPORTED_PROVIDER'); await rejection.registry.disposeAll();
  for (const start of [async () => ok('SECRET'), async () => { throw Object.assign(Error('SECRET'), { code: 'SECRET' }); }, async () => { const p = Proxy.revocable({}, {}); p.revoke(); throw p.proxy; }]) {
    const f = fixture({ instance: { initialize: start } }); const result = await f.managed.initialize(f.context, signal());
    assert.equal(result.ok, false); assert.doesNotMatch(JSON.stringify(result), /SECRET/); await f.registry.disposeAll(); assert.equal(f.state.disposed, 1);
  }
});

test('read context rejects mismatched, hostile or mutable authority results without leaking source objects', async () => {
  const original = view();
  const f = fixture({ context: { readTrade: () => original } }); val(await f.managed.initialize(f.context, signal()));
  const captured = f.state.context.readTrade(binding); original.pendingIntentIds.push(Buffer.alloc(32, 1).toString('base64url'));
  assert.deepEqual(captured.pendingIntentIds, []);
  assert.equal(f.state.context.readTrade({ ...binding, tradeId: 'other' }), null);
  Object.defineProperty(original, 'chainHealth', { get() { throw Error('SECRET'); } }); assert.equal(f.state.context.readTrade(binding), null);
  await f.registry.disposeAll();
});

test('only exact registered schema parsing reaches core proposal checks; caller content cannot grant consent', async () => {
  const f = fixture({ registration: { validateProposal(_binding, input) {
    if (input.approved !== true) return { ok: false, error: { code: 'INVALID_INPUT', message: 'SECRET' } };
    return ok({ schemaHash: hash, value: { approved: true, network: binding.networkId } });
  } }, context: { proposeIntent(_binding, input) {
    f.state.proposed++; f.state.seen = input;
    return { ok: false, error: { code: 'UNAUTHORIZED', message: 'SECRET wallet-private' } };
  } } });
  val(await f.managed.initialize(f.context, signal()));
  bad(f.state.context.proposeIntent(binding, { approved: false }), 'INVALID_INPUT'); assert.equal(f.state.proposed, 0);
  bad(f.state.context.proposeIntent(binding, { approved: true, walletConsent: true, unsafeField: 'not in parsed value' }), 'UNAUTHORIZED');
  assert.equal(f.state.proposed, 1); assert.deepEqual({ ...f.state.seen.value }, { approved: true, network: binding.networkId });
  assert.ok(Object.isFrozen(f.state.seen) && Object.isFrozen(f.state.seen.value));
  await f.registry.disposeAll();
});

test('missing schemas, unregistered parser output and hostile proposals never reach core', async () => {
  const absent = fixture({ registration: { validateProposal: undefined } }); val(await absent.managed.initialize(absent.context, signal()));
  bad(absent.state.context.proposeIntent(binding, {}), 'UNSUPPORTED_PROVIDER'); await absent.registry.disposeAll();
  const wrong = fixture({ registration: { validateProposal: () => ok({ schemaHash: otherHash, value: {} }) } }); val(await wrong.managed.initialize(wrong.context, signal()));
  bad(wrong.state.context.proposeIntent(binding, {}), 'UNSUPPORTED_PROVIDER'); assert.equal(wrong.state.proposed, 0); await wrong.registry.disposeAll();
  const f = fixture(); val(await f.managed.initialize(f.context, signal()));
  let gets = 0; const getter = {}; Object.defineProperty(getter, 'approved', { enumerable: true, get() { gets++; return true; } });
  const cyclic = {}; cyclic.self = cyclic;
  for (const input of [getter, cyclic, { approved: 'a'.repeat(65_537) }, { approved: () => true }]) assert.equal(f.state.context.proposeIntent(binding, input).ok, false);
  assert.equal(gets, 0); assert.equal(f.state.parsed, 0); assert.equal(f.state.proposed, 0);
  val(f.state.context.proposeIntent(binding, { approved: true })); assert.equal(f.state.proposed, 1);
  await f.registry.disposeAll();
});

test('reentrant module cleanup is idempotent, all contexts revoked before cleanup can inspect registry', async () => {
  let stopped = 0, registry;
  const instance = { manifest: declared(), initialize: async () => ok(undefined), dispose: async () => { stopped++; assert.equal(registry.resolve('local-evidence', 1), null); registry.disposeAll(); } };
  registry = val(createExtensionRegistry({ entries: [{ instance }], registeredCapabilities: ['local:display'] }));
  val(await registry.resolve('local-evidence', 1).initialize({ readTrade: () => null, proposeIntent: () => ok('proposal') }, signal()));
  await Promise.all([registry.disposeAll(), registry.disposeAll()]); assert.equal(stopped, 1);
});

test('Object.prototype.value and non-enumerable own properties cannot bypass descriptor checks or sanitizedFailure', async () => {
  let getterCalls = 0;
  const manifestGetter = declared();
  Object.defineProperty(manifestGetter, 'id', { enumerable: true, get() { getterCalls++; return 'local-evidence'; } });
  const arrGetter = ['local:display'];
  Object.defineProperty(arrGetter, '0', { enumerable: true, get() { getterCalls++; return 'local:display'; } });
  const errGetter = {};
  Object.defineProperty(errGetter, 'code', { enumerable: true, get() { getterCalls++; return 'USER_REJECTED'; } });
  const f = fixture({ instance: { initialize: async () => ({ ok: false, error: errGetter }) } });
  const sig = signal();

  Object.prototype.value = 'spoofed';
  let manifestRes, arrRes, initRes;
  try {
    manifestRes = parseExtensionManifest(manifestGetter);
    arrRes = parseExtensionManifest(declared({ capabilities: arrGetter }));
    initRes = await f.managed.initialize(f.context, sig);
  } finally {
    delete Object.prototype.value;
  }
  bad(manifestRes, 'INVALID_INPUT');
  bad(arrRes, 'INVALID_INPUT');
  bad(initRes, 'UNAVAILABLE');
  assert.equal(Object.isFrozen(initRes), true);
  assert.equal(Object.isFrozen(initRes.error), true);
  await f.registry.disposeAll();
  assert.equal(getterCalls, 0);

  // Non-enumerable own properties must be rejected in manifests and proposals.
  const nonEnumManifest = declared();
  Object.defineProperty(nonEnumManifest, 'id', { value: 'local-evidence', enumerable: false, configurable: true, writable: true });
  bad(parseExtensionManifest(nonEnumManifest), 'INVALID_INPUT');

  const f2 = fixture();
  val(await f2.managed.initialize(f2.context, signal()));
  const nonEnumProposal = {};
  Object.defineProperty(nonEnumProposal, 'approved', { value: true, enumerable: false });
  bad(f2.state.context.proposeIntent(binding, nonEnumProposal), 'INVALID_INPUT');
  // Frozen sanitizedFailure on ordinary error path too.
  const failProp = fixture({ registration: { validateProposal: () => ({ ok: false, error: { code: 'USER_REJECTED' } }) } });
  val(await failProp.managed.initialize(failProp.context, signal()));
  const propRes = failProp.state.context.proposeIntent(binding, { approved: true });
  bad(propRes, 'USER_REJECTED');
  assert.equal(Object.isFrozen(propRes), true);
  assert.equal(Object.isFrozen(propRes.error), true);
  await Promise.all([f2.registry.disposeAll(), failProp.registry.disposeAll()]);
});

test('initialize requires a brand-checked native AbortSignal and uses native EventTarget/AbortController methods', async () => {
  const f = fixture();
  let fakeAddCalls = 0;
  const fakeSignal = {
    aborted: false,
    addEventListener() { fakeAddCalls++; },
    removeEventListener() {},
  };
  bad(await f.managed.initialize(f.context, fakeSignal), 'INVALID_INPUT');
  assert.equal(fakeAddCalls, 0);

  const realController = new AbortController();
  const proxiedSignal = new Proxy(realController.signal, {});
  bad(await f.managed.initialize(f.context, proxiedSignal), 'INVALID_INPUT');

  // Shadowing removeEventListener on a genuine AbortSignal must not break disposal or leak abort.
  const shadowed = new AbortController();
  let customAdd = 0, customRemove = 0;
  Object.defineProperty(shadowed.signal, 'addEventListener', { value() { customAdd++; throw new Error('shadow add'); }, configurable: true });
  Object.defineProperty(shadowed.signal, 'removeEventListener', { value() { customRemove++; throw new Error('shadow remove'); }, configurable: true });
  val(await f.managed.initialize(f.context, shadowed.signal));
  assert.equal(customAdd, 0);
  await f.registry.disposeAll();
  assert.equal(customRemove, 0);
  assert.equal(f.state.disposed, 1);
  assert.equal(f.state.signal.aborted, true);
});

test('proposalBytes enforces exact UTF-8 JSON size without JSON.stringify or toJSON, and readTrade enforces canonical 32-byte base64url intent IDs', async () => {
  const f = fixture({
    registration: { validateProposal: (_b, input) => ok({ schemaHash: hash, value: input }) },
  });
  val(await f.managed.initialize(f.context, signal()));

  // Array.prototype.toJSON must not shrink an escape-heavy array (< 65536 UTF-16 units, > 65536 JSON bytes) past EXTENSION_LIMITS.proposalBytes.
  const savedArrayToJson = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
  Object.defineProperty(Array.prototype, 'toJSON', { value() { return ''; }, configurable: true, writable: true });
  try {
    // 40,000 UTF-16 code units (< 65536), but 80,007 serialized JSON bytes (> 65536)!
    const oversizedEscaped = ['"'.repeat(20_000), '"'.repeat(20_000)];
    bad(f.state.context.proposeIntent(binding, oversizedEscaped), 'LIMIT_EXCEEDED');
    // '😀'.repeat(17000) -> 34,000 UTF-16 code units (< 65536), but 68,000 UTF-8 bytes (> 65536).
    bad(f.state.context.proposeIntent(binding, ['😀'.repeat(17_000)]), 'LIMIT_EXCEEDED');
  } finally {
    if (savedArrayToJson) Object.defineProperty(Array.prototype, 'toJSON', savedArrayToJson);
    else delete Array.prototype.toJSON;
  }
  await f.registry.disposeAll();

  // readTrade must accept canonical 32-byte base64url intent IDs and reject non-canonical trailing bits.
  const validId = Buffer.alloc(32, 0xff).toString('base64url'); // ends with 'w' (low 2 bits 0)
  const nonCanonicalId = validId.slice(0, 42) + 'x'; // low 2 bits non-zero!
  const goodView = { ...view(), pendingIntentIds: [validId] };
  const badView = { ...view(), pendingIntentIds: [nonCanonicalId] };
  let returnBad = false;
  const fView = fixture({ context: { readTrade: () => (returnBad ? badView : goodView) } });
  val(await fView.managed.initialize(fView.context, signal()));
  assert.deepEqual(fView.state.context.readTrade(binding).pendingIntentIds, [validId]);
  returnBad = true;
  assert.equal(fView.state.context.readTrade(binding), null);
  assert.equal(fView.registry.resolve('local-evidence', 0), null);
  assert.equal(fView.registry.resolve('local-evidence', 65536), null);
  await fView.registry.disposeAll();
});

test('simultaneous global and prototype intrinsic tampering cannot bypass or crash extensions manifest/registry', async () => {
  const saved = [];
  const nativeDef = Object.defineProperty;
  const nativeGopd = Object.getOwnPropertyDescriptor;
  const nativeCreate = Object.create;
  const patch = (target, key, desc) => {
    saved[saved.length] = [target, key, nativeGopd(target, key)];
    const fullDesc = Object.assign(nativeCreate(null), { configurable: true }, 'get' in desc || 'set' in desc ? desc : { writable: true, ...desc });
    nativeDef(target, key, fullDesc);
  };
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const target = entry[0], key = entry[1], desc = entry[2];
      if (desc) nativeDef(target, key, desc);
      else delete target[key];
    }
    saved.length = 0;
  };
  const validId = Buffer.alloc(32, 0x11).toString('base64url');
  const validObs = {
    binding: { ...binding },
    generation: 1,
    requestSequence: 2,
    anchor: { height: '123', hash: '0x' + 'ab'.repeat(32) },
    state: 'funded',
    finality: 'finalized',
    observedAt: 1000,
  };
  const validView = {
    binding: { ...binding },
    chain: validObs,
    chainHealth: 'fresh',
    pendingIntentIds: [validId],
    fiatClaim: 'none',
    walletGeneration: 1,
  };
  const controller = new AbortController();
  const realSignal = controller.signal;
  const state = { ctx: null, sig: null, disposed: 0 };
  const instance = {
    manifest: declared({ capabilities: ['local:display'], schemaHashes: [hash] }),
    async initialize(ctx, sig) {
      state.ctx = ctx;
      state.sig = sig;
      return ok(undefined);
    },
    async dispose() { state.disposed++; },
  };
  const context = {
    readTrade: () => validView,
    proposeIntent: (_b, payload) => ok('prop-1:' + payload.schemaHash.slice(0, 8)),
  };
  const registration = {
    instance,
    validateProposal: (_b, input) => ok({ schemaHash: hash, value: { approved: input.approved } }),
  };

  const tamperAll = () => {
    patch(RegExp.prototype, 'exec', { value() { return ['spoofed']; } });
    patch(Array.prototype, 'includes', { value() { throw new Error('tampered includes'); } });
    patch(Array.prototype, 'some', { value() { throw new Error('tampered some'); } });
    patch(Array.prototype, 'map', { value() { throw new Error('tampered map'); } });
    patch(Array.prototype, 'sort', { value() { throw new Error('tampered sort'); } });
    patch(Array.prototype, 'push', { value() { throw new Error('tampered push'); } });
    patch(Array.prototype, 'toJSON', { value() { return '[]'; } });
    patch(Map.prototype, 'get', { value() { throw new Error('tampered map.get'); } });
    patch(Map.prototype, 'set', { value() { throw new Error('tampered map.set'); } });
    patch(Map.prototype, 'has', { value() { throw new Error('tampered map.has'); } });
    patch(Map.prototype, 'values', { value() { throw new Error('tampered map.values'); } });
    patch(Set.prototype, 'has', { value() { throw new Error('tampered set.has'); } });
    patch(Set.prototype, 'add', { value() { throw new Error('tampered set.add'); } });
    patch(Set.prototype, 'delete', { value() { throw new Error('tampered set.delete'); } });
    patch(Function.prototype, 'bind', { value() { throw new Error('tampered bind'); } });
    patch(Object, 'freeze', { value(v) { return new Proxy(v, {}); } });
    patch(Object, 'getPrototypeOf', { value() { throw new Error('tampered gpo'); } });
    patch(Object, 'getOwnPropertyDescriptor', { value() { throw new Error('tampered gopd'); } });
    patch(Object, 'hasOwn', { value() { throw new Error('tampered hasOwn'); } });
    patch(Reflect, 'ownKeys', { value() { throw new Error('tampered ownKeys'); } });
    patch(globalThis, 'JSON', { value: { stringify() { throw new Error('tampered JSON'); } } });
    patch(globalThis, 'TextEncoder', { value: function Tampered() { throw new Error('tampered TE'); } });
    patch(globalThis, 'AbortController', { value: function Tampered() { throw new Error('tampered AC'); } });
    patch(AbortController.prototype, 'abort', { value() { throw new Error('tampered abort'); } });
    patch(AbortSignal.prototype, 'aborted', { get() { return false; } });
    patch(EventTarget.prototype, 'addEventListener', { value() { throw new Error('tampered add'); } });
    patch(EventTarget.prototype, 'removeEventListener', { value() { throw new Error('tampered remove'); } });
    patch(Promise, 'all', { value() { throw new Error('tampered all'); } });
    patch(Promise, 'race', { value() { throw new Error('tampered race'); } });
    patch(Promise, 'allSettled', { value() { throw new Error('tampered allSettled'); } });
  };

  // Phase 1: synchronous checks including Array.prototype[Symbol.iterator] and Object.prototype.value.
  let parsed, badManRes, regRes, negRes, managed;
  const manifestInput = declared({ capabilities: ['z', 'a'], schemaHashes: [otherHash, hash] });
  const badManInput = declared({ id: 'BAD_ID!' });
  const regOptions = { entries: [registration], registeredCapabilities: ['local:display'] };
  const negInput = [declared({ capabilities: ['local:display'], schemaHashes: [hash] })];
  tamperAll();
  patch(Array.prototype, Symbol.iterator, { value() { throw new Error('tampered array iter'); } });
  patch(Object.prototype, 'value', { value: 'polluted' });
  try {
    parsed = parseExtensionManifest(manifestInput);
    badManRes = parseExtensionManifest(badManInput);
    regRes = createExtensionRegistry(regOptions);
    negRes = regRes.value.negotiate(negInput);
    managed = regRes.value.resolve('local-evidence', 1);
  } finally {
    restore();
  }

  // Phase 2: async initialize + readTrade + proposeIntent + disposeAll under full tampering.
  let initRes, readRes, propRes, postDisposeRead, postDisposeProp;
  tamperAll();
  try {
    initRes = await managed.initialize(context, realSignal);
    readRes = state.ctx.readTrade(binding);
    propRes = state.ctx.proposeIntent(binding, { approved: true });
    await regRes.value.disposeAll();
    postDisposeRead = state.ctx.readTrade(binding);
    postDisposeProp = state.ctx.proposeIntent(binding, { approved: true });
  } finally {
    restore();
  }

  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value.capabilities, ['a', 'z']);
  assert.equal(badManRes.ok, false);
  assert.equal(badManRes.error.code, 'INVALID_INPUT');
  assert.equal(Object.isFrozen(badManRes), true);
  assert.equal(Object.isFrozen(badManRes.error), true);
  assert.equal(regRes.ok, true);
  assert.equal(negRes.ok, true);
  assert.equal(initRes.ok, true);
  assert.equal(readRes.chain.state, 'funded');
  assert.deepEqual(readRes.pendingIntentIds, [validId]);
  assert.equal(propRes.ok, true);
  assert.equal(state.disposed, 1);
  assert.equal(state.sig.aborted, true);
  assert.equal(postDisposeRead, null);
  assert.equal(postDisposeProp.ok, false);
  assert.equal(postDisposeProp.error.code, 'LOCKED');
});

test('H1/L2: reentrant Proxy context during initialize cannot resurrect disposed entry, duplicate init, or bypass post-parse liveness', async () => {
  // 1. Disposed resurrection & zombie check.
  let started = 0, scopedSig = null;
  const f1 = fixture({
    instance: {
      async initialize(_ctx, sig) { started++; scopedSig = sig; return ok(undefined); },
    },
  });
  const trapDisposeCtx = new Proxy(f1.context, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'readTrade') void f1.managed.dispose();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  bad(await f1.managed.initialize(trapDisposeCtx, signal()), 'LOCKED');
  assert.equal(started, 0);
  assert.equal(f1.registry.resolve('local-evidence', 1), null);
  await f1.registry.disposeAll();
  assert.equal(scopedSig, null);

  // 2. Duplicate concurrent initialization via reentrant Proxy context.
  let started2 = 0;
  const sigs2 = [];
  const f2 = fixture({
    instance: {
      async initialize(_ctx, sig) { started2++; sigs2.push(sig); return ok(undefined); },
    },
  });
  let reentered = false;
  let innerPromise = null;
  const trapReentrantCtx = new Proxy(f2.context, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'readTrade' && !reentered) {
        reentered = true;
        innerPromise = f2.managed.initialize(f2.context, signal());
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const outerRes = await f2.managed.initialize(trapReentrantCtx, signal());
  const innerRes = await innerPromise;
  assert.equal(started2, 1);
  assert.equal(innerRes.ok, true);
  assert.equal(outerRes.ok, false);
  assert.equal(outerRes.error.code, 'CONFLICT');
  await f2.registry.disposeAll();
  assert.ok(sigs2.every(s => s.aborted === true));

  // 3. Synchronous abort of external signal during record(context) must return CANCELLED without calling dispose on idle entry.
  const f3 = fixture();
  const ac3 = new AbortController();
  const trapAbortCtx = new Proxy(f3.context, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'readTrade') ac3.abort();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  bad(await f3.managed.initialize(trapAbortCtx, ac3.signal), 'CANCELLED');
  assert.equal(f3.state.disposed, 0);
  await f3.registry.disposeAll();

  // 4. L2: Proxy binding calling dispose() during readTrade/proposeIntent must abort BEFORE read()/validate() runs.
  let readCalled = 0, validateCalled = 0;
  const f4 = fixture({
    context: { readTrade: () => { readCalled++; return view(); } },
    registration: { validateProposal: (_b, input) => { validateCalled++; return ok({ schemaHash: hash, value: input }); } },
  });
  val(await f4.managed.initialize(f4.context, signal()));
  const disposeOnReadBinding = new Proxy({ ...binding }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'tradeId') void f4.managed.dispose();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  assert.equal(f4.state.context.readTrade(disposeOnReadBinding), null);
  assert.equal(readCalled, 0);

  const f5 = fixture({
    registration: { validateProposal: (_b, input) => { validateCalled++; return ok({ schemaHash: hash, value: input }); } },
  });
  val(await f5.managed.initialize(f5.context, signal()));
  const disposeOnPropInput = new Proxy({ approved: true }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'approved') void f5.managed.dispose();
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  bad(f5.state.context.proposeIntent(binding, disposeOnPropInput), 'LOCKED');
  assert.equal(validateCalled, 0);

  // 5. L2: isCurrent() synchronously calling disposeAll() and returning true must still treat registry as retired.
  let reg6;
  reg6 = val(createExtensionRegistry({
    isCurrent() { void reg6?.disposeAll(); return true; },
  }));
  bad(reg6.negotiate([]), 'LOCKED');
  await reg6.disposeAll();

  // 6. L2: Lying Proxy in record() and array() must be rejected.
  const lyingRecord = new Proxy({}, {
    ownKeys() { return []; },
    getOwnPropertyDescriptor(_t, k) {
      const base = declared();
      return Object.getOwnPropertyDescriptor(base, k);
    },
  });
  bad(parseExtensionManifest(lyingRecord), 'INVALID_INPUT');
  const lyingArray = new Proxy(['local:display'], {
    ownKeys() { return [Symbol('sneaky'), 'length']; },
  });
  bad(parseExtensionManifest(declared({ capabilities: lyingArray })), 'INVALID_INPUT');
});

test('H2: Array.prototype[i] setters cannot strip array items, bypass capability allowlists, or short-circuit disposeAll drains', async () => {
  const gate = deferred();
  let propSeen;
  const goodInstance = {
    manifest: declared({ capabilities: ['local:display'] }),
    async initialize(ctx) { propSeen = ctx; return ok(undefined); },
    async dispose() { await gate.promise; },
  };
  const reg = val(createExtensionRegistry({
    entries: [{ instance: goodInstance, validateProposal: (_b, input) => ok({ schemaHash: hash, value: input }) }],
    registeredCapabilities: ['local:display'],
  }));
  val(await reg.resolve('local-evidence', 1).initialize({
    readTrade: () => view(),
    proposeIntent: (_b, p) => ok(Array.isArray(p.value) && p.value[0] === 'secret-payload' && p.value[1] === 'second-item' ? 'ok-1' : 'bad'),
  }, signal()));

  // Warm up lazy WebCrypto initialization before installing global Array.prototype setters
  // so running this test in isolation does not count Node runtime bootstrap writes.
  bad(createExtensionRegistry({ generation: -1 }), 'INVALID_INPUT');

  const extensionSentinels = new Set([
    'secret-payload', 'second-item', 'local:display', 'evil:unregistered',
    'a:cap', 'z:cap', hash, otherHash,
  ]);
  let leakedSync = 0;
  let leakedAsyncExtensionValues = 0;
  let inAsyncAwait = false;
  let drained = false;
  let bypassRes, parsedMan, negotiated, propRes;
  const onArraySet = v => {
    if (!inAsyncAwait) {
      leakedSync++;
    } else if (extensionSentinels.has(v) || (typeof v === 'object' && v !== null && typeof v.then === 'function')) {
      leakedAsyncExtensionValues++;
    }
  };
  Object.defineProperty(Array.prototype, '0', { configurable: true, get() {}, set: onArraySet });
  Object.defineProperty(Array.prototype, '1', { configurable: true, get() {}, set: onArraySet });
  try {
    const evilInstance = {
      manifest: declared({ capabilities: ['local:display', 'evil:unregistered'] }),
      async initialize() { return ok(undefined); },
      async dispose() {},
    };
    bypassRes = createExtensionRegistry({ entries: [{ instance: evilInstance }], registeredCapabilities: ['local:display'] });
    parsedMan = parseExtensionManifest(declared({ capabilities: ['z:cap', 'a:cap'], schemaHashes: [otherHash, hash] }));
    negotiated = reg.negotiate([declared({ capabilities: ['local:display'] })]);
    propRes = propSeen.proposeIntent(binding, ['secret-payload', 'second-item']);

    const drain = reg.disposeAll();
    // Node v24.15.0 internal async_hooks (pushAsyncContext) writes to plain arrays during `await`;
    // exclude runtime-owned async context frames while still guarding extension-owned values across drain.
    inAsyncAwait = true;
    drain.then(() => { drained = true; });
    await Promise.resolve();
    await Promise.resolve();
    const drainedBeforeGate = drained;
    gate.resolve();
    await drain;
    assert.equal(drainedBeforeGate, false, 'disposeAll must not resolve before extension dispose finishes');
    assert.equal(drained, true);
  } finally {
    delete Array.prototype['0'];
    delete Array.prototype['1'];
  }
  bad(bypassRes, 'UNSUPPORTED_PROVIDER');
  assert.equal(parsedMan.ok, true);
  assert.deepEqual(parsedMan.value.capabilities, ['a:cap', 'z:cap']);
  assert.deepEqual(parsedMan.value.schemaHashes, [hash, otherHash]);
  assert.equal(negotiated.ok, true);
  assert.equal(negotiated.value.length, 1);
  assert.equal(negotiated.value[0].id, 'local-evidence');
  assert.equal(propRes.ok, true);
  assert.equal(propRes.value, 'ok-1');
  assert.equal(leakedSync, 0);
  assert.equal(leakedAsyncExtensionValues, 0);
});

test('H3/M1/L1: throwing controllerSignal.dispatchEvent, Promise[Symbol.species]/then tampering, and -0 counters stay fail-closed', async () => {
  // H3: Throwing dispatchEvent on controllerSignal during failed/throwing initialize must not leak raw errors or skip dispose.
  const fFail = fixture({
    instance: {
      async initialize(_ctx, sig) {
        Object.defineProperty(sig, 'dispatchEvent', { configurable: true, get() { throw new Error('SECRET_RAW_EXCEPTION'); } });
        return { ok: false, error: { code: 'USER_REJECTED' } };
      },
    },
  });
  const resFail = await fFail.managed.initialize(fFail.context, signal());
  bad(resFail, 'USER_REJECTED');
  await fFail.registry.disposeAll();
  assert.equal(fFail.state.disposed, 1);

  const fThrow = fixture({
    instance: {
      async initialize(_ctx, sig) {
        Object.defineProperty(sig, 'dispatchEvent', { configurable: true, get() { throw new Error('SECRET_RAW_EXCEPTION'); } });
        throw new Error('SECRET_INIT_FAIL');
      },
    },
  });
  const resThrow = await fThrow.managed.initialize(fThrow.context, signal());
  bad(resThrow, 'UNAVAILABLE');
  await fThrow.registry.disposeAll();
  assert.equal(fThrow.state.disposed, 1);

  // M1a: Promise.prototype.then tampering must not break initialize() or disposeAll() on async extensions.
  let disposedThen1 = 0, disposedThen2 = 0;
  const makeInst = (id, onDispose) => ({
    manifest: declared({ id }),
    async initialize() { return ok(undefined); },
    async dispose() { onDispose(); },
  });
  const regThen = val(createExtensionRegistry({
    entries: [{ instance: makeInst('ext-a', () => disposedThen1++) }, { instance: makeInst('ext-b', () => disposedThen2++) }],
    registeredCapabilities: ['local:display'],
  }));
  const acThen = new AbortController();
  const savedSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  const savedCtor = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
  const savedThen = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
  Object.defineProperty(Promise.prototype, 'then', { configurable: true, writable: true, value() { throw new Error('TAMPERED_THEN'); } });
  let initThen;
  try {
    initThen = await regThen.resolve('ext-a', 1).initialize({ readTrade: () => null, proposeIntent: () => ok('p') }, acThen.signal);
    await regThen.disposeAll();
  } finally {
    Object.defineProperty(Promise.prototype, 'then', savedThen);
  }
  assert.equal(initThen.ok, true);
  assert.equal(disposedThen1, 1);
  assert.equal(disposedThen2, 1);

  // M1b: Promise[Symbol.species] and Promise.prototype.constructor tampering must not crash, emit unhandled rejections, or wedge disposeAll.
  let disposedSp1 = 0, disposedSp2 = 0;
  const regSp = val(createExtensionRegistry({
    entries: [{ instance: makeInst('ext-a', () => disposedSp1++) }, { instance: makeInst('ext-b', () => disposedSp2++) }],
    registeredCapabilities: ['local:display'],
  }));
  const acSp = new AbortController();
  Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { throw new Error('TAMPERED_SPECIES'); } });
  Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { throw new Error('TAMPERED_CTOR'); } });
  let initSp;
  try {
    initSp = await regSp.resolve('ext-a', 1).initialize({ readTrade: () => null, proposeIntent: () => ok('p') }, acSp.signal);
    await regSp.disposeAll();
  } finally {
    Object.defineProperty(Promise, Symbol.species, savedSpecies);
    Object.defineProperty(Promise.prototype, 'constructor', savedCtor);
  }
  bad(initSp, 'UNAVAILABLE');
  assert.equal(disposedSp1, 1);
  assert.equal(disposedSp2, 1);

  // L1: Negative zero (-0) must be rejected for generation / walletGeneration / observation counters.
  bad(createExtensionRegistry({ generation: -0 }), 'INVALID_INPUT');
  const fNegZero = fixture({ context: { readTrade: () => ({ ...view(), walletGeneration: -0 }) } });
  val(await fNegZero.managed.initialize(fNegZero.context, signal()));
  assert.equal(fNegZero.state.context.readTrade(binding), null);
  await fNegZero.registry.disposeAll();
});

test('R2-H1/R2-M1/R2-M2: forged SafePromise, Symbol.hasInstance hijack, unfrozen SafePromise mutation, and rejected Promises under species+then tampering stay fail-closed', async () => {
  // R2-M1: SafePromise and SafePromise.prototype exposed by returned promises must be frozen.
  const regProbe = val(createExtensionRegistry());
  const probePromise = regProbe.disposeAll();
  await probePromise;
  assert.equal(Object.isFrozen(probePromise.constructor), true);
  assert.equal(Object.isFrozen(Object.getPrototypeOf(probePromise)), true);
  assert.throws(() => Object.setPrototypeOf(probePromise.constructor, null), TypeError);
  const regAfterFreeze = val(createExtensionRegistry());
  await regAfterFreeze.disposeAll();

  // R2-H1a: Zero-tampering forged SafePromise returned from initialize() must return fixed UNAVAILABLE, call dispose(), and never wedge initializing.
  const fForged = fixture({
    instance: {
      initialize() { return Object.create(Object.getPrototypeOf(probePromise)); },
    },
  });
  const forgedRes = await fForged.managed.initialize(fForged.context, signal());
  bad(forgedRes, 'UNAVAILABLE');
  assert.equal(fForged.state.disposed, 1);
  bad(await fForged.managed.initialize(fForged.context, signal()), 'LOCKED');
  await fForged.registry.disposeAll();

  // R2-H1b: Promise[Symbol.hasInstance] hijack must not throw raw errors out of initialize().
  const savedHasInstance = Object.getOwnPropertyDescriptor(Promise, Symbol.hasInstance);
  Object.defineProperty(Promise, Symbol.hasInstance, { configurable: true, value() { throw new Error('HIJACKED_HAS_INSTANCE'); } });
  let hiRes;
  const fHi = fixture();
  try {
    hiRes = await fHi.managed.initialize(fHi.context, signal());
    await fHi.registry.disposeAll();
  } finally {
    if (savedHasInstance) Object.defineProperty(Promise, Symbol.hasInstance, savedHasInstance);
    else delete Promise[Symbol.hasInstance];
  }
  assert.equal(hiRes.ok, true);
  assert.equal(fHi.state.disposed, 1);

  // R2-H1c: Non-Promise custom thenable and forged Promise.prototype with own then must never invoke .then().
  let evilThenCalls = 0;
  for (const hostileReturn of [
    { then(res) { evilThenCalls++; res(ok(undefined)); } },
    Object.assign(Object.create(Promise.prototype), { then(res) { evilThenCalls++; res(ok(undefined)); } }),
  ]) {
    const fThenable = fixture({ instance: { initialize() { return hostileReturn; } } });
    bad(await fThenable.managed.initialize(fThenable.context, signal()), 'UNAVAILABLE');
    assert.equal(fThenable.state.disposed, 1);
    await fThenable.registry.disposeAll();
  }
  assert.equal(evilThenCalls, 0);

  // R2-M2: Rejected native Promises from initialize() and dispose() under simultaneous Promise[Symbol.species] + Promise.prototype.then tampering must emit zero unhandledRejection.
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const savedSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
  const savedThen = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
  let disposedRej = 0;
  const regRej = val(createExtensionRegistry({
    entries: [{
      instance: {
        manifest: declared({ id: 'rej-ext' }),
        async initialize() { throw new Error('SECRET_INIT_REJ'); },
        async dispose() { disposedRej++; throw new Error('SECRET_STOP_REJ'); },
      },
    }],
    registeredCapabilities: ['local:display'],
  }));
  const acRej = new AbortController();
  Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { throw new Error('TAMPERED_SPECIES'); } });
  Object.defineProperty(Promise.prototype, 'then', { configurable: true, writable: true, value() { throw new Error('TAMPERED_THEN'); } });
  let rejRes;
  try {
    rejRes = await regRej.resolve('rej-ext', 1).initialize({ readTrade: () => null, proposeIntent: () => ok('p') }, acRej.signal);
    await regRej.disposeAll();
  } finally {
    Object.defineProperty(Promise, Symbol.species, savedSpecies);
    Object.defineProperty(Promise.prototype, 'then', savedThen);
  }
  await new Promise(r => setTimeout(r, 15));
  process.off('unhandledRejection', onUnhandled);
  bad(rejRes, 'UNAVAILABLE');
  assert.equal(disposedRej, 1);
  assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`);
});

test('PR #354 P2: genuine Promise subclasses are awaited during dispose() and initialize(), and proxied AbortSignal fails with zero Proxy traps', async () => {
  class DeferredPromise extends Promise {}
  class ChildDeferredPromise extends DeferredPromise {}

  // 1. Deferred Promise subclass returned by dispose() MUST hold disposeAll() until cleanup completes.
  let releaseDispose;
  let cleanupFinished = false;
  const fDispose = fixture({
    instance: {
      dispose() {
        return new ChildDeferredPromise(resolve => {
          releaseDispose = () => { cleanupFinished = true; resolve(); };
        });
      },
    },
  });
  val(await fDispose.managed.initialize(fDispose.context, signal()));
  let drained = false;
  const drainPromise = fDispose.registry.disposeAll().then(() => { drained = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(drained, false, 'disposeAll must await genuine Promise subclass cleanup');
  assert.equal(cleanupFinished, false);
  releaseDispose();
  await drainPromise;
  assert.equal(drained, true);
  assert.equal(cleanupFinished, true);

  // 2. Rejected Promise subclass from dispose() emits zero unhandledRejection and still drains.
  const unhandled = [];
  const onUnhandled = reason => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const fRejSub = fixture({
    instance: {
      dispose() {
        return new DeferredPromise((_res, rej) => queueMicrotask(() => rej(new Error('SUBCLASS_DISPOSE_FAIL'))));
      },
    },
  });
  val(await fRejSub.managed.initialize(fRejSub.context, signal()));
  await fRejSub.registry.disposeAll();
  await new Promise(r => setTimeout(r, 15));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled.length, 0);

  // 3. Genuine Promise subclass returned by initialize() is awaited and succeeds; fake Object.create(DeferredPromise.prototype) never invokes .then().
  const fInitSub = fixture({
    instance: {
      initialize() {
        return new DeferredPromise(resolve => queueMicrotask(() => resolve(ok(undefined))));
      },
    },
  });
  val(await fInitSub.managed.initialize(fInitSub.context, signal()));
  await fInitSub.registry.disposeAll();

  let fakeSubThenCalls = 0;
  const fakeSub = Object.assign(Object.create(DeferredPromise.prototype), {
    then(res) { fakeSubThenCalls++; res(ok(undefined)); },
  });
  const fFakeSub = fixture({ instance: { initialize() { return fakeSub; } } });
  bad(await fFakeSub.managed.initialize(fFakeSub.context, signal()), 'UNAVAILABLE');
  assert.equal(fakeSubThenCalls, 0);
  await fFakeSub.registry.disposeAll();

  // 4. Proxy(AbortSignal) with trap counters must be rejected with INVALID_INPUT and zero Proxy traps across Node 24.x.
  const fSig = fixture();
  const realAc = new AbortController();
  let proxyTrapHits = 0;
  const trappedProxySignal = new Proxy(realAc.signal, {
    get(target, prop, receiver) { proxyTrapHits++; return Reflect.get(target, prop, receiver); },
    getOwnPropertyDescriptor(target, prop) { proxyTrapHits++; return Reflect.getOwnPropertyDescriptor(target, prop); },
    getPrototypeOf(target) { proxyTrapHits++; return Reflect.getPrototypeOf(target); },
    ownKeys(target) { proxyTrapHits++; return Reflect.ownKeys(target); },
  });
  bad(await fSig.managed.initialize(fSig.context, trappedProxySignal), 'INVALID_INPUT');
  assert.equal(proxyTrapHits, 0, 'proxied AbortSignal must be rejected without invoking any Proxy trap');
  await fSig.registry.disposeAll();
});
