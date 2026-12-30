import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createPrivacyViewReader } from '../src/privacy-view.ts';
import { createObservationDispatcher } from '../src/observation-dispatcher.ts';
import { buildTradeDraftDocument, draftDefaultsFromReviewed } from '../src/trade-draft.ts';
import { RegistryService } from '../src/registry.ts';
import { reviewTermsBytes } from '../src/terms-review.ts';
import { encodeCapabilities, encodePrivateAgreement } from '../src/trade-terms.ts';

const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const nativeSetProto = Set.prototype;
const nativeMap = Map;
const nativeMapHas = Map.prototype.has;
const nativeMapSet = Map.prototype.set;
const nativeMapGet = Map.prototype.get;
const nativeReflectApply = Reflect.apply;
const nativeObjectCreate = Object.create;
const nativeObjectKeys = Object.keys;

function nullDesc(fields) {
  const d = nativeObjectCreate(null);
  const keys = nativeObjectKeys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    d[key] = fields[key];
  }
  return d;
}

function setSavedSlot(arr, index, value) {
  const d = nativeObjectCreate(null);
  d.value = value;
  d.writable = true;
  d.enumerable = true;
  d.configurable = true;
  nativeDefineProperty(arr, index, d);
}

function applyPatches(patches) {
  const saved = [];
  let savedLen = 0;
  const seen = new nativeMap();
  try {
    for (let i = 0; i < patches.length; i++) {
      const entry = patches[i];
      const target = entry[0];
      const prop = entry[1];
      const desc = entry[2];
      let propMap = nativeReflectApply(nativeMapGet, seen, [target]);
      if (!propMap) {
        propMap = new nativeMap();
        nativeReflectApply(nativeMapSet, seen, [target, propMap]);
      }
      if (!nativeReflectApply(nativeMapHas, propMap, [prop])) {
        const orig = nativeGetOwnPropertyDescriptor(target, prop);
        nativeReflectApply(nativeMapSet, propMap, [prop, true]);
        const record = nativeObjectCreate(null);
        record.target = target;
        record.prop = prop;
        record.orig = orig;
        setSavedSlot(saved, savedLen++, record);
      }
      nativeDefineProperty(target, prop, nullDesc(desc));
    }
  } catch (err) {
    for (let i = savedLen - 1; i >= 0; i--) {
      const rec = saved[i];
      if (rec.orig === undefined) delete rec.target[rec.prop];
      else nativeDefineProperty(rec.target, rec.prop, rec.orig);
    }
    throw err;
  }
  return () => {
    for (let i = savedLen - 1; i >= 0; i--) {
      const rec = saved[i];
      if (rec.orig === undefined) {
        delete rec.target[rec.prop];
      } else {
        nativeDefineProperty(rec.target, rec.prop, rec.orig);
      }
    }
  };
}

function withPatches(patches, fn) {
  const restore = applyPatches(patches);
  try {
    return fn();
  } finally {
    restore();
  }
}

async function withPatchesAsync(patches, fn) {
  await new Promise((resolve) => setImmediate(resolve));
  const restore = applyPatches(patches);
  try {
    return await fn();
  } finally {
    restore();
  }
}

const registryBytes = new Uint8Array(await readFile(new URL('./fixtures/local-evm-scenario/registry.json', import.meta.url)));
const registry = new RegistryService();
assert.equal((await registry.load(registryBytes, createHash('sha256').update(registryBytes).digest('hex'))).ok, true);

test('privacy-view.ts rejects -0, Object.prototype.value smuggling, non-enumerable/inherited fields, Proxy containers, and resists intrinsic tampering', () => {
  const validEndpoint = () => ({
    channel: 'rpc',
    id: 'node-a',
    configuredUrl: 'https://NODE.example:443/path?token=SECRET',
    connectionUrl: 'ws://127.0.0.1:8545/private',
  });
  const validEndpointSnap = (over = {}) => ({
    version: 1,
    generation: 0,
    observedAt: 100,
    expiresAt: 200,
    endpoints: [validEndpoint()],
    ...over,
  });
  const validObsSnap = (over = {}) => ({
    version: 1,
    generation: 0,
    vault: { state: 'unlocked', observedAt: 100, expiresAt: 200 },
    messaging: { state: 'authenticated-encryption', observedAt: 100, expiresAt: 200 },
    proof: { state: 'available', observedAt: 100, expiresAt: 200 },
    ...over,
  });

  // 1. -0 rejected everywhere (expectedScope, monotonicNow, generation, observedAt, expiresAt, and 0 -> -0 scope drift)
  {
    const reader = createPrivacyViewReader({ monotonicNow: () => 100 });
    assert.equal(reader.buildPrivacyView('ordinary', -0).ok, false);
    assert.equal(reader.buildPrivacyView('ordinary', -0).error.code, 'INVALID_INPUT');

    const negClockReader = createPrivacyViewReader({ monotonicNow: () => -0 });
    const negClockRes = negClockReader.buildPrivacyView('ordinary');
    assert.equal(negClockRes.ok, false);
    assert.equal(negClockRes.error.code, 'INVALID_INPUT');

    // raw.generation = -0 when port.generation = 0 must NOT match 0
    const obsNegGen = createPrivacyViewReader({
      observations: { generation: 0, read: () => validObsSnap({ generation: -0 }) },
      monotonicNow: () => 100,
    }).buildPrivacyView('ordinary');
    assert.equal(obsNegGen.ok, true);
    assert.equal(obsNegGen.value.vault.reason, 'invalid-observation');

    const obsNegTime = createPrivacyViewReader({
      observations: { generation: 0, read: () => validObsSnap({ vault: { state: 'unlocked', observedAt: -0, expiresAt: 200 } }) },
      monotonicNow: () => 100,
    }).buildPrivacyView('ordinary');
    assert.equal(obsNegTime.ok, true);
    assert.equal(obsNegTime.value.vault.reason, 'invalid-observation');

    const transportNegGen = createPrivacyViewReader({
      transport: {
        generation: 0,
        mode: 'ordinary',
        inspect: (channel) => ({ channel, coverage: 'verified-private', adapterId: 'a1', generation: -0 }),
      },
      monotonicNow: () => 100,
    }).buildPrivacyView('ordinary');
    assert.equal(transportNegGen.ok, true);
    assert.equal(transportNegGen.value.routes.every((r) => r.state === 'unknown' && r.reason === 'invalid-observation'), true);

    const endpointNegGen = createPrivacyViewReader({
      endpoints: { generation: 0, read: () => validEndpointSnap({ generation: -0 }) },
      monotonicNow: () => 100,
    }).buildPrivacyView(null);
    assert.equal(endpointNegGen.ok, true);
    assert.equal(endpointNegGen.value.endpointDetails.reason, 'invalid-observation');

    // 0 -> -0 port generation drift across callback must invalidate scope
    const driftObs = { generation: 0, read() { driftObs.generation = -0; return validObsSnap({ generation: 0 }); } };
    const driftRes = createPrivacyViewReader({ observations: driftObs, monotonicNow: () => 100 }).buildPrivacyView(null);
    assert.equal(driftRes.ok, true);
    assert.equal(driftRes.value.vault.state, 'unknown');
    assert.equal(driftRes.value.vault.reason, 'invalid-observation');

    const driftTransport = {
      generation: 0,
      mode: 'ordinary',
      inspect(channel) {
        driftTransport.generation = -0;
        return { channel, coverage: 'verified-private', adapterId: 'a1', generation: 0 };
      },
    };
    const driftTransportRes = createPrivacyViewReader({ transport: driftTransport, monotonicNow: () => 100 }).buildPrivacyView('ordinary');
    assert.equal(driftTransportRes.ok, true);
    assert.equal(driftTransportRes.value.routes.every((r) => r.state === 'unknown' && r.reason === 'scope-changed'), true);
  }

  // 2. Object.prototype.value smuggling on getter array element & getter snapshot fields, plus Object.prototype.enumerable
  {
    let getterHits = 0;
    const getterEndpoints = [];
    Object.defineProperty(getterEndpoints, '0', {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return validEndpoint(); },
    });

    const getterVault = { observedAt: 100, expiresAt: 200 };
    Object.defineProperty(getterVault, 'state', {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return 'unlocked'; },
    });

    const nonEnumObs = {};
    for (const [k, v] of Object.entries(validObsSnap())) {
      Object.defineProperty(nonEnumObs, k, { enumerable: false, configurable: true, value: v });
    }

    withPatches(
      [
        [Object.prototype, 'value', { configurable: true, writable: true, value: validEndpoint() }],
        [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
      ],
      () => {
        const epRes = createPrivacyViewReader({
          endpoints: { generation: 0, read: () => validEndpointSnap({ endpoints: getterEndpoints }) },
          monotonicNow: () => 100,
        }).buildPrivacyView(null);
        assert.equal(epRes.ok, true);
        assert.equal(epRes.value.endpointDetails.reason, 'invalid-observation');
        assert.deepEqual(epRes.value.endpointDetails.endpoints, []);

        const nonEnumRes = createPrivacyViewReader({
          observations: { generation: 0, read: () => nonEnumObs },
          monotonicNow: () => 100,
        }).buildPrivacyView(null);
        assert.equal(nonEnumRes.ok, true);
        assert.equal(nonEnumRes.value.vault.state, 'unknown');
      },
    );

    withPatches(
      [[Object.prototype, 'value', { configurable: true, writable: true, value: 'unlocked' }]],
      () => {
        const vaultRes = createPrivacyViewReader({
          observations: { generation: 0, read: () => validObsSnap({ vault: getterVault }) },
          monotonicNow: () => 100,
        }).buildPrivacyView(null);
        assert.equal(vaultRes.ok, true);
        assert.equal(vaultRes.value.vault.state, 'unknown');
        assert.equal(vaultRes.value.vault.reason, 'invalid-observation');
      },
    );
    assert.equal(getterHits, 0);
  }

  // 3. Inherited Object.prototype.{transport,observations,endpoints,monotonicNow} ignored; malformed options fail closed
  {
    let optGetterHits = 0;
    const hostileOpts = {};
    Object.defineProperty(hostileOpts, 'monotonicNow', {
      enumerable: true,
      configurable: true,
      get() { optGetterHits++; return () => 100; },
    });
    assert.equal(createPrivacyViewReader(hostileOpts).buildPrivacyView(null).error.code, 'INVALID_INPUT');
    assert.equal(createPrivacyViewReader(null).buildPrivacyView(null).error.code, 'INVALID_INPUT');
    assert.equal(optGetterHits, 0);

    withPatches(
      [
        [Object.prototype, 'transport', {
          configurable: true,
          writable: true,
          value: { generation: 0, mode: 'ordinary', inspect: (channel) => ({ channel, coverage: 'verified-private', adapterId: 'a1', generation: 0 }) },
        }],
        [Object.prototype, 'monotonicNow', { configurable: true, writable: true, value: () => 999999 }],
      ],
      () => {
        const res = createPrivacyViewReader({ monotonicNow: () => 100 }).buildPrivacyView('ordinary');
        assert.equal(res.ok, true);
        assert.equal(res.value.routes.every((r) => r.state === 'unknown' && r.reason === 'not-observed'), true);
      },
    );
  }

  // 4. Proxy wrapping endpoints array fails closed with 0 traps
  {
    let proxyTraps = 0;
    const epProxy = new Proxy(
      [validEndpoint()],
      new Proxy({}, { get(_, trap) { return (...args) => { proxyTraps++; return Reflect[trap](...args); }; } }),
    );
    const res = createPrivacyViewReader({
      endpoints: { generation: 0, read: () => validEndpointSnap({ endpoints: epProxy }) },
      monotonicNow: () => 100,
    }).buildPrivacyView(null);
    assert.equal(res.ok, true);
    assert.equal(res.value.endpointDetails.reason, 'invalid-observation');
    assert.equal(proxyTraps, 0);
  }

  // 5. Full throwing + non-throwing intrinsic tampering on happy path AND error paths
  {
    const boom = () => { throw new Error('tampered intrinsic'); };
    const perfProto = Object.getPrototypeOf(performance);
    const res = withPatches(
      [
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: true, forged: true }) }],
        [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
        [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
        [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
        [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
        [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
        [Array.prototype, 'map', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
        [Array.prototype, '0', { configurable: true, set: boom, get: () => 'polluted' }],
        [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
        [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
        [String.prototype, 'slice', { configurable: true, writable: true, value: boom }],
        [String.prototype, 'indexOf', { configurable: true, writable: true, value: boom }],
        [String.prototype, 'split', { configurable: true, writable: true, value: boom }],
        [String.prototype, 'includes', { configurable: true, writable: true, value: boom }],
        [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
        [Math, 'floor', { configurable: true, writable: true, value: boom }],
        [perfProto, 'now', { configurable: true, writable: true, value: boom }],
        [globalThis, 'URL', { configurable: true, writable: true, value: boom }],
        [URL.prototype, 'username', { configurable: true, get: boom }],
        [URL.prototype, 'password', { configurable: true, get: boom }],
        [URL.prototype, 'hostname', { configurable: true, get: boom }],
        [URL.prototype, 'protocol', { configurable: true, get: boom }],
        [URL.prototype, 'origin', { configurable: true, get: boom }],
      ],
      () => {
        const reader = createPrivacyViewReader({
          observations: { generation: 0, read: () => validObsSnap() },
          transport: {
            generation: 0,
            mode: 'ordinary',
            inspect: (channel) => ({ channel, coverage: channel === 'relay' ? 'verified-private' : 'direct', adapterId: 'adapter-1', generation: 0 }),
          },
          endpoints: { generation: 0, read: () => validEndpointSnap() },
          monotonicNow: () => 100,
        });
        const okView = reader.buildPrivacyView('strict', 0);
        const badPolicy = reader.buildPrivacyView('anonymous');
        const badVersion = createPrivacyViewReader({
          observations: { generation: 0, read: () => validObsSnap({ version: 2 }) },
          monotonicNow: () => 100,
        }).buildPrivacyView(null);
        const defaultClockView = createPrivacyViewReader().buildPrivacyView(null);
        reader.dispose();
        const cancelled = reader.buildPrivacyView('ordinary');
        return { okView, badPolicy, badVersion, defaultClockView, cancelled };
      },
    );

    assert.equal(res.okView.ok, true);
    assert.equal(Object.isFrozen(res.okView), true);
    assert.equal(Object.isFrozen(res.okView.value), true);
    assert.equal(res.okView.value.vault.state, 'unlocked');
    assert.equal(res.okView.value.endpointDetails.endpoints.length, 1);
    assert.equal(res.okView.value.endpointDetails.endpoints[0].configuredOrigin, 'https://node.example');
    assert.equal(res.okView.value.endpointDetails.endpoints[0].connectionOrigin, 'ws://127.0.0.1:8545');
    assert.equal(res.okView.value.routes.find((r) => r.channel === 'relay').state, 'verified-private');
    assert.equal(res.okView.value.routes.find((r) => r.channel === 'wallet').state, 'blocked');

    assert.equal(res.defaultClockView.ok, true);
    assert.equal(res.badPolicy.ok, false);
    assert.equal(res.badPolicy.error.code, 'INVALID_INPUT');
    assert.equal(res.badPolicy.error.action, 'edit-input');
    assert.equal(res.badPolicy.error.retryable, false);
    assert.equal(Object.isFrozen(res.badPolicy), true);
    assert.equal(Object.isFrozen(res.badPolicy.error), true);

    assert.equal(res.badVersion.ok, false);
    assert.equal(res.badVersion.error.code, 'UNSUPPORTED_VERSION');
    assert.equal(res.badVersion.error.action, 'export');
    assert.equal(Object.isFrozen(res.badVersion.error), true);

    assert.equal(res.cancelled.ok, false);
    assert.equal(res.cancelled.error.code, 'CANCELLED');
    assert.equal(res.cancelled.error.action, 'none');
    assert.equal(Object.isFrozen(res.cancelled.error), true);
    assert.match(res.badPolicy.error.correlationId, /^[0-9a-f]{32}$/);

    // 6. globalThis.Number throwing or returning out-of-range index must NOT throw or corrupt fallback correlationId
    for (const badNumber of [boom, () => 999]) {
      const numErr = withPatches(
        [
          [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: true, forged: true }) }],
          [globalThis, 'Number', { configurable: true, writable: true, value: badNumber }],
        ],
        () => createPrivacyViewReader({ monotonicNow: () => 100 }).buildPrivacyView('anonymous'),
      );
      assert.equal(numErr.ok, false);
      assert.equal(numErr.error.code, 'INVALID_INPUT');
      assert.match(numErr.error.correlationId, /^[0-9a-f]{32}$/);
      assert.equal(Object.isFrozen(numErr), true);
      assert.equal(Object.isFrozen(numErr.error), true);
    }
  }
});

test('observation-dispatcher.ts rejects -0, Object.prototype.value smuggling, non-canonical base64url trailing bits, malformed options, and resists intrinsic tampering', async () => {
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-v1', tradeId: 'trade-1' };
  const orderId = 'a'.repeat(64);
  const maker = 'b'.repeat(64);
  const makeRelay = (over = {}) => ({
    orderId,
    maker,
    advertisement: { eventId: 'c'.repeat(64), revision: 1, expiresAtSeconds: '1800001800' },
    reason: 'observed',
    ...over,
  });

  // 1. Malformed options / getters / inherited Object.prototype.now
  {
    assert.throws(() => createObservationDispatcher(null));
    let getterHits = 0;
    const hostileOpts = { binding, orderId, maker, connect: () => () => {} };
    Object.defineProperty(hostileOpts, 'now', {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return () => 1000; },
    });
    assert.throws(() => createObservationDispatcher(hostileOpts));
    assert.equal(getterHits, 0);

    let inheritedNowHits = 0;
    withPatches(
      [[Object.prototype, 'now', { configurable: true, writable: true, value: () => { inheritedNowHits++; return 1000; } }]],
      () => {
        const obs = createObservationDispatcher({ binding, orderId, maker, connect: () => () => {} });
        try {
          assert.equal(obs.inspect().retired, false);
        } finally {
          obs.dispose();
        }
      },
    );
    assert.equal(inheritedNowHits, 0);
  }

  // 2. -0 clock retires dispatcher; -0 journal revision and Object.prototype.value smuggling rejected; non-canonical base64url trailing bits rejected
  {
    let pub;
    let clock = 1800000000000;
    const obs = createObservationDispatcher({
      binding,
      orderId,
      maker,
      now: () => clock,
      connect: (p) => { pub = p; return () => {}; },
    });
    try {
      // -0 revision rejected
      assert.equal(pub.journal({ pendingIntentIds: [], revision: -0 }), false);
      // Non-canonical base64url 32-byte ID with nonzero bottom 2 padding bits ('B' = 1 => (1 & 3) !== 0) rejected
      const badTrailing = 'A'.repeat(42) + 'B';
      assert.equal(pub.journal({ pendingIntentIds: [badTrailing], revision: 1 }), false);
      // Valid canonical 32-byte base64url IDs accepted
      const validId1 = 'A'.repeat(43);
      const validId2 = 'B' + 'A'.repeat(42);

      // Getter element with type-valid Object.prototype.value must NOT smuggle
      let getterHits = 0;
      const getterIds = [];
      Object.defineProperty(getterIds, '0', {
        enumerable: true,
        configurable: true,
        get() { getterHits++; return validId1; },
      });
      const getterRelay = { orderId, maker, advertisement: { eventId: 'c'.repeat(64), revision: 1, expiresAtSeconds: '1800001800' } };
      Object.defineProperty(getterRelay, 'reason', {
        enumerable: true,
        configurable: true,
        get() { getterHits++; return 'observed'; },
      });

      withPatches(
        [
          [Object.prototype, 'value', { configurable: true, writable: true, value: validId1 }],
          [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
        ],
        () => {
          assert.equal(pub.journal({ pendingIntentIds: getterIds, revision: 1 }), false);
        },
      );
      withPatches(
        [[Object.prototype, 'value', { configurable: true, writable: true, value: 'observed' }]],
        () => {
          assert.equal(pub.relay(getterRelay), false);
        },
      );
      assert.equal(getterHits, 0);

      // Huge 12-digit expiresAtSeconds clamps cleanly to now + 30_000 via BigInt without float loss
      assert.equal(pub.relay(makeRelay({ advertisement: { eventId: 'c'.repeat(64), revision: 1, expiresAtSeconds: '999999999999' } })), true);
      assert.equal(obs.inspect().relay.expiresAt, clock + 30_000);

      // Valid journal IDs sorted in UTF-16 code-unit order
      assert.equal(pub.journal({ pendingIntentIds: [validId2, validId1], revision: 2 }), true);
      assert.deepEqual(obs.inspect().journal.value.pendingIntentIds, [validId1, validId2]);
    } finally {
      obs.dispose();
    }

    // Fresh dispatcher starting at lastTime === -Infinity must reject -0 on its very first clock sample (discriminating against -0 < lastTime)
    let negPub;
    const negObs = createObservationDispatcher({
      binding,
      orderId,
      maker,
      now: () => -0,
      connect: (p) => { negPub = p; return () => {}; },
    });
    try {
      assert.equal(negPub.current(), false);
      assert.equal(negObs.inspect().retired, true);
    } finally {
      negObs.dispose();
    }
  }

  // 3. Full throwing + non-throwing intrinsic tampering across publish, sort, microtask notification, expiry, and dispose
  {
    const boom = () => { throw new Error('tampered intrinsic'); };
    const idA = Buffer.alloc(32, 1).toString('base64url');
    const idB = Buffer.alloc(32, 2).toString('base64url');
    const expectedSorted = [idA, idB].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let now = 1800000000000;

    // Synchronous publish + sort + inspect + dispose under Array.prototype.{push,0} + full intrinsic tampering
    withPatches(
      [
        [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
        [Array.prototype, '0', { configurable: true, set: boom, get: () => 'polluted' }],
        [Array.prototype, 'sort', { configurable: true, writable: true, value: boom }],
        [Array.prototype, Symbol.iterator, { configurable: true, writable: true, value: boom }],
        [nativeSetProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
        [globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }],
        [globalThis, 'clearTimeout', { configurable: true, writable: true, value: boom }],
        [globalThis, 'queueMicrotask', { configurable: true, writable: true, value: boom }],
      ],
      () => {
        let syncPub;
        const syncObs = createObservationDispatcher({
          binding,
          orderId,
          maker,
          now: () => now,
          connect: (p) => { syncPub = p; return () => {}; },
        });
        try {
          assert.equal(syncPub.relay(makeRelay()), true);
          assert.equal(syncPub.journal({ pendingIntentIds: [expectedSorted[1], expectedSorted[0]], revision: 1 }), true);
          const s = syncObs.inspect();
          assert.equal(Object.isFrozen(s), true);
          assert.deepEqual(s.journal.value.pendingIntentIds, expectedSorted);
        } finally {
          syncObs.dispose();
        }
      },
    );

    let pub;
    let notified = 0;
    let closed = 0;
    const out = await withPatchesAsync(
      [
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
        [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
        [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
        [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
        [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
        [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
        [Array.prototype, 'filter', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'sort', { configurable: true, writable: true, value: boom }],
        [Array.prototype, Symbol.iterator, { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'delete', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'clear', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'forEach', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, Symbol.iterator, { configurable: true, writable: true, value: boom }],
        [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
        [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
        [Math, 'min', { configurable: true, writable: true, value: boom }],
        [Math, 'max', { configurable: true, writable: true, value: boom }],
        [globalThis, 'setTimeout', { configurable: true, writable: true, value: boom }],
        [globalThis, 'clearTimeout', { configurable: true, writable: true, value: boom }],
        [globalThis, 'queueMicrotask', { configurable: true, writable: true, value: boom }],
      ],
      async () => {
        const obs = createObservationDispatcher({
          binding,
          orderId,
          maker,
          now: () => now,
          connect: (p) => { pub = p; return () => { closed++; }; },
        });
        try {
          obs.subscribe(() => { notified++; });
          const relayOk = pub.relay(makeRelay());
          const journalOk = pub.journal({ pendingIntentIds: [expectedSorted[1], expectedSorted[0]], revision: 3 });
          const snap1 = obs.inspect();
          await Promise.resolve();
          await Promise.resolve();
          now += 30_000;
          const snap2 = obs.inspect();
          obs.dispose();
          const snap3 = obs.inspect();
          return { relayOk, journalOk, snap1, snap2, snap3 };
        } finally {
          obs.dispose();
        }
      },
    );

    assert.equal(out.relayOk, true);
    assert.equal(out.journalOk, true);
    assert.equal(Object.isFrozen(out.snap1), true);
    assert.equal(Object.isFrozen(out.snap1.relay), true);
    assert.equal(Object.isFrozen(out.snap1.journal), true);
    assert.deepEqual(out.snap1.journal.value.pendingIntentIds, expectedSorted);
    assert.ok(notified >= 1);
    assert.equal(out.snap2.relay, null);
    assert.equal(out.snap2.journal, null);
    assert.equal(out.snap3.retired, true);
    assert.equal(closed, 1);
  }
});

test('trade-draft.ts defends draftDefaultsFromReviewed and buildTradeDraftDocument against getters, -0, forged/Proxy AbortSignals, spoofed TypedArray/ArrayBuffer, toJSON/JSON.stringify hijacking, and intrinsic tampering', async () => {
  const now = 1700000000n;
  const makeInput = (over = {}) => ({
    networkId: 'local-evm',
    deploymentId: 'escrow-local-v1',
    assetId: 'native',
    amountBaseUnits: '123456789',
    fiatCurrency: 'USD',
    fiatMinorUnits: '100',
    fiatScale: 2,
    seller: `0x${'12'.repeat(20)}`,
    buyer: `0x${'34'.repeat(20)}`,
    paymentInstructions: 'Private draft note',
    acceptBeforeSeconds: String(now + 600n),
    escrowExpirySeconds: String(now + 7200n),
    ...over,
  });
  const nativeFill = nativeTypedArrayProto.fill;
  let seq = 0;
  const makeOpts = (over = {}) => ({
    nowSeconds: () => now,
    isCurrent: () => true,
    randomBytes: (len) => {
      const buf = new Uint8Array(len);
      nativeReflectApply(nativeFill, buf, [(++seq % 250) + 1]);
      return buf;
    },
    ...over,
  });

  // 1. draftDefaultsFromReviewed rejects getters, inherited Object.prototype fields, and -0 fiatScale
  {
    const built = await buildTradeDraftDocument(registry, makeInput(), makeOpts());
    assert.equal(built.ok, true);
    const reviewed = await reviewTermsBytes(registry, built.bytes);
    assert.equal(reviewed.ok, true);

    let getterHits = 0;
    const getterReview = {
      ...reviewed.value,
      agreement: {
        fiatCurrency: 'USD',
        fiatMinorUnits: '100',
        fiatScale: 2,
      },
    };
    Object.defineProperty(getterReview.agreement, 'fiatCurrency', {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return 'USD'; },
    });
    withPatches(
      [[Object.prototype, 'value', { configurable: true, writable: true, value: 'USD' }]],
      () => { assert.throws(() => draftDefaultsFromReviewed(getterReview)); },
    );
    assert.equal(getterHits, 0);

    const negZeroReview = {
      ...reviewed.value,
      agreement: { ...reviewed.value.agreement, fiatScale: -0 },
    };
    assert.throws(() => draftDefaultsFromReviewed(negZeroReview));
  }

  // 2. Forged/Proxy/tampered AbortSignals in options.signal fail closed with 0 traps/hooks/getters; shadowed own aborted=false cannot bypass abort
  {
    let calls = 0;
    const countingNow = () => { calls++; return now; };
    const realSig = new AbortController().signal;
    const forgedSig = Object.create(AbortSignal.prototype);
    for (const sym of Object.getOwnPropertySymbols(realSig)) {
      const d = Object.getOwnPropertyDescriptor(realSig, sym);
      if (d) Object.defineProperty(forgedSig, sym, d);
    }

    let proxyTrapHits = 0;
    const sigProxy = new Proxy(
      new AbortController().signal,
      new Proxy({}, { get(_, trap) { return (...args) => { proxyTrapHits++; return Reflect[trap](...args); }; } }),
    );

    const protoSyms = [
      ...Object.getOwnPropertySymbols(AbortSignal.prototype),
      ...Object.getOwnPropertySymbols(EventTarget.prototype),
    ];
    const targetProtoSym = protoSyms.find((s) => String(s).includes('kNewListener')) ?? protoSyms[0];
    const hookSig = new AbortController().signal;
    let hookHits = 0;
    if (targetProtoSym) {
      Object.defineProperty(hookSig, targetProtoSym, { configurable: true, writable: true, value() { hookHits++; } });
    }

    const getterSymSig = new AbortController().signal;
    let symGetterHits = 0;
    const ownRealSyms = Object.getOwnPropertySymbols(getterSymSig);
    const targetOwnSym = ownRealSyms.find((s) => String(s).includes('kAborted')) ?? ownRealSyms[0];
    if (targetOwnSym) {
      Object.defineProperty(getterSymSig, targetOwnSym, { configurable: true, get() { symGetterHits++; return false; } });
    }

    for (const badSig of [
      null,
      {},
      forgedSig,
      sigProxy,
      ...(targetProtoSym ? [hookSig] : []),
      ...(targetOwnSym ? [getterSymSig] : []),
    ]) {
      const r = await buildTradeDraftDocument(registry, makeInput(), makeOpts({ signal: badSig, nowSeconds: countingNow }));
      assert.equal(r.ok, false);
      assert.equal(r.code, 'UNAVAILABLE');
    }
    assert.equal(calls, 0);
    assert.equal(proxyTrapHits, 0);
    assert.equal(hookHits, 0);
    assert.equal(symGetterHits, 0);

    // Genuine aborted signal with shadowed own `aborted: false` getter must STILL fail closed without invoking own getter
    const abortedCtl = new AbortController();
    abortedCtl.abort();
    let shadowedAbortedHits = 0;
    Object.defineProperty(abortedCtl.signal, 'aborted', {
      configurable: true,
      get() { shadowedAbortedHits++; return false; },
    });
    const abortedRes = await buildTradeDraftDocument(registry, makeInput(), makeOpts({ signal: abortedCtl.signal }));
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.code, 'UNAVAILABLE');
    assert.equal(shadowedAbortedHits, 0);
  }

  // 3. Spoofed TypedArray / detached Uint8Array / shrunk Resizable ArrayBuffer / spoofed SharedArrayBuffer / detached ArrayBuffer rejected
  {
    const spoofedInt8 = Object.setPrototypeOf(new Int8Array(32).fill(7), Uint8Array.prototype);
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ randomBytes: () => spoofedInt8 }))).ok, false);

    const spoofedClamped = Object.setPrototypeOf(new Uint8ClampedArray(32).fill(7), Uint8Array.prototype);
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ randomBytes: () => spoofedClamped }))).ok, false);

    const detachedU8 = new Uint8Array(32).fill(7);
    structuredClone(detachedU8.buffer, { transfer: [detachedU8.buffer] });
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ randomBytes: () => detachedU8 }))).ok, false);

    const rab = new ArrayBuffer(64, { maxByteLength: 64 });
    const oobView = new Uint8Array(rab, 32, 32);
    rab.resize(16);
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ randomBytes: () => oobView }))).ok, false);

    const spoofedSab = Object.setPrototypeOf(new SharedArrayBuffer(32), ArrayBuffer.prototype);
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ sha256: async () => spoofedSab }))).ok, false);

    const forgedAb = Object.create(ArrayBuffer.prototype);
    Object.defineProperty(forgedAb, 'byteLength', { value: 32 });
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ sha256: async () => forgedAb }))).ok, false);

    const detachedAb = new ArrayBuffer(32);
    structuredClone(detachedAb, { transfer: [detachedAb] });
    assert.equal((await buildTradeDraftDocument(registry, makeInput(), makeOpts({ sha256: async () => detachedAb }))).ok, false);
  }

  // 4. Input getter smuggling under Object.prototype.value and -0 fiatScale rejected
  {
    let inputGetterHits = 0;
    const hostileInput = makeInput();
    delete hostileInput.fiatCurrency;
    Object.defineProperty(hostileInput, 'fiatCurrency', {
      enumerable: true,
      configurable: true,
      get() { inputGetterHits++; return 'USD'; },
    });
    await withPatchesAsync(
      [[Object.prototype, 'value', { configurable: true, writable: true, value: 'USD' }]],
      async () => {
        const res = await buildTradeDraftDocument(registry, hostileInput, makeOpts());
        assert.equal(res.ok, false);
        assert.equal(res.code, 'INVALID_TERMS');
      },
    );
    assert.equal(inputGetterHits, 0);

    const negScale = await buildTradeDraftDocument(registry, makeInput({ fiatScale: -0 }), makeOpts());
    assert.equal(negScale.ok, false);
    assert.equal(negScale.code, 'INVALID_TERMS');
  }

  // 5. Registry TOCTOU pin resists JSON.stringify tampering; hostile Proxy rejection triggers 0 traps under poisoned Symbol.hasInstance;
  //    output JSON resists Object.prototype.toJSON / Array.prototype.toJSON & full intrinsic tampering, and zeroizes owned buffers when TypedArray.fill is poisoned!
  {
    const boom = () => { throw new Error('tampered intrinsic'); };
    let ownedBuffers = [];
    let flipRegistry = false;
    const net0 = registry.network('local-evm');
    const dep0 = registry.deployment('local-evm', 'escrow-local-v1');
    const flippingLookup = {
      network: (id) => (id === 'local-evm' ? (flipRegistry ? { ...net0, chainIdentity: '999999' } : net0) : null),
      deployment: (n, d) => (n === 'local-evm' && d === 'escrow-local-v1' ? dep0 : null),
    };

    // TOCTOU pin must still catch chainIdentity drift even when JSON.stringify always returns 'same'
    const toctouRes = await withPatchesAsync(
      [[JSON, 'stringify', { configurable: true, writable: true, value: () => 'same' }]],
      () => buildTradeDraftDocument(flippingLookup, makeInput(), makeOpts({
        sha256: async (bytes) => {
          ownedBuffers.push(bytes);
          flipRegistry = true;
          return crypto.subtle.digest('SHA-256', bytes);
        },
      })),
    );
    assert.equal(toctouRes.ok, false);
    assert.equal(toctouRes.code, 'UNAVAILABLE');
    assert.equal(ownedBuffers.length > 0 && ownedBuffers.every((b) => b.every((x) => x === 0)), true);

    // Hostile Proxy rejection under poisoned Uint8Array/ArrayBuffer Symbol.hasInstance triggers 0 traps
    let rejTraps = 0;
    const hostileRej = new Proxy({}, new Proxy({}, { get(_, trap) { return (...args) => { rejTraps++; return Reflect[trap](...args); }; } }));
    const rejRes = await withPatchesAsync(
      [
        [Uint8Array, Symbol.hasInstance, { configurable: true, writable: true, value: boom }],
        [ArrayBuffer, Symbol.hasInstance, { configurable: true, writable: true, value: boom }],
      ],
      () => buildTradeDraftDocument(registry, makeInput(), makeOpts({ sha256: async () => { throw hostileRej; } })),
    );
    assert.equal(rejRes.ok, false);
    assert.equal(rejRes.code, 'UNAVAILABLE');
    assert.equal(rejTraps, 0);

    // Full happy path + buffer wipe under complete intrinsic tampering + Object.prototype.toJSON + Array.prototype.toJSON
    const staticLookup = {
      network: (id) => (id === 'local-evm' ? net0 : null),
      deployment: (n, d) => (n === 'local-evm' && d === 'escrow-local-v1' ? dep0 : null),
    };
    const capturedOwned = [];
    const tamperedBuild = await withPatchesAsync(
      [
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ ok: false, forged: true }) }],
        [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
        [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
        [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
        [Object.prototype, 'toJSON', { configurable: true, writable: true, value: () => 'HIJACKED_OBJ' }],
        [Array.prototype, 'toJSON', { configurable: true, writable: true, value: () => 'HIJACKED_ARR' }],
        [Array, 'from', { configurable: true, writable: true, value: boom }],
        [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
        [Array.prototype, 'find', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
        [Array.prototype, 'join', { configurable: true, writable: true, value: boom }],
        [JSON, 'stringify', { configurable: true, writable: true, value: () => '"HIJACKED"' }],
        [globalThis, 'TextEncoder', { configurable: true, writable: true, value: boom }],
        [TextEncoder.prototype, 'encode', { configurable: true, writable: true, value: boom }],
        [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
        [Number.prototype, 'toString', { configurable: true, writable: true, value: boom }],
        [BigInt.prototype, 'toString', { configurable: true, writable: true, value: boom }],
        [String.prototype, 'padStart', { configurable: true, writable: true, value: boom }],
        [nativeTypedArrayProto, 'set', { configurable: true, writable: true, value: boom }],
        [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
        [nativeTypedArrayProto, 'buffer', { configurable: true, get: boom }],
        [nativeTypedArrayProto, 'byteLength', { configurable: true, get: boom }],
        [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
        [nativeSetProto, 'delete', { configurable: true, writable: true, value: boom }],
        [Uint8Array, Symbol.hasInstance, { configurable: true, writable: true, value: boom }],
        [ArrayBuffer, Symbol.hasInstance, { configurable: true, writable: true, value: boom }],
      ],
      async () => {
        const res = await buildTradeDraftDocument(staticLookup, makeInput(), makeOpts({
          sha256: async (data) => {
            capturedOwned.push(data);
            return crypto.subtle.digest('SHA-256', data);
          },
        }));
        return res;
      },
    );

    assert.equal(tamperedBuild.ok, true);
    assert.equal(Object.isFrozen(tamperedBuild), true);
    assert.equal(capturedOwned.length, 2);
    assert.equal(capturedOwned.every((b) => b.every((x) => x === 0)), true, 'owned hash buffers must be zeroized even when TypedArray.prototype.fill is poisoned');

    // Resulting draft bytes MUST pass canonical reviewTermsBytes AND match encodePrivateAgreement/encodeCapabilities byte-for-byte!
    const parsed = JSON.parse(new TextDecoder().decode(tamperedBuild.bytes));
    assert.equal(parsed.terms.privateAgreementHash, createHash('sha256').update(encodePrivateAgreement(parsed.privateAgreement)).digest('hex'));
    assert.equal(parsed.terms.capabilitiesHash, createHash('sha256').update(encodeCapabilities([])).digest('hex'));
    const reviewed = await reviewTermsBytes(registry, tamperedBuild.bytes);
    assert.equal(reviewed.ok, true, JSON.stringify(reviewed));

    // draftDefaultsFromReviewed must also survive intrinsic tampering
    const safeDefaults = withPatches(
      [
        [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
        [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
        [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      ],
      () => draftDefaultsFromReviewed(reviewed.value),
    );
    assert.equal(Object.isFrozen(safeDefaults), true);
    assert.equal(safeDefaults.networkId, 'local-evm');
    assert.equal(safeDefaults.fiatCurrency, 'USD');
    assert.equal(safeDefaults.fiatScale, 2);

    // 6. Default production crypto path (omitting randomBytes and sha256) must resist post-load Crypto/SubtleCrypto/globalThis.crypto tampering
    let cryptoTamperHits = 0;
    const cryptoProto = Object.getPrototypeOf(crypto);
    const subtleProto = Object.getPrototypeOf(crypto.subtle);
    const defaultCryptoBuild = await withPatchesAsync(
      [
        [cryptoProto, 'getRandomValues', { configurable: true, writable: true, value(buf) { cryptoTamperHits++; buf.fill(0x55); return buf; } }],
        [subtleProto, 'digest', { configurable: true, writable: true, value: async () => { cryptoTamperHits++; return new ArrayBuffer(32); } }],
        [globalThis, 'crypto', { configurable: true, writable: true, value: null }],
      ],
      () => buildTradeDraftDocument(staticLookup, makeInput(), { nowSeconds: () => now, isCurrent: () => true }),
    );
    assert.equal(cryptoTamperHits, 0, 'default crypto/subtle path must use module-load captured intrinsics');
    assert.equal(defaultCryptoBuild.ok, true);
    const defaultParsed = JSON.parse(new TextDecoder().decode(defaultCryptoBuild.bytes));
    assert.notEqual(defaultParsed.terms.privateAgreementHash, '0'.repeat(64));
    assert.equal(defaultParsed.terms.privateAgreementHash, createHash('sha256').update(encodePrivateAgreement(defaultParsed.privateAgreement)).digest('hex'));
    assert.equal(defaultParsed.terms.capabilitiesHash, createHash('sha256').update(encodeCapabilities([])).digest('hex'));
    const defaultReviewed = await reviewTermsBytes(registry, defaultCryptoBuild.bytes);
    assert.equal(defaultReviewed.ok, true, JSON.stringify(defaultReviewed));
  }
});
