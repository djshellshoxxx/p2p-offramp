import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionTransportPolicy,
  MAX_TRANSPORT_PERMITS,
  MAX_TRANSPORT_OBSERVERS,
  MAX_UNSETTLED_TRANSPORT_OPERATIONS,
} from '../index.ts';
import { TransportValidationError } from '../../schemas/index.ts';

function createPrng(seed) {
  let state = seed >>> 0;
  return {
    nextU32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0);
    },
    nextInt(min, max) {
      return min + (this.nextU32() % (max - min + 1));
    },
    pick(arr) {
      return arr[this.nextU32() % arr.length];
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

const APP_CHANNELS = ['rpc', 'relay', 'map', 'proof', 'update'];
const ALL_CHANNELS = [...APP_CHANNELS, 'wallet'];
const COVERAGES = ['direct', 'verified-private', 'unknown', 'unsupported'];
const MODES = ['ordinary', 'strict'];
const METHODS = ['read', 'publish'];

/**
 * Configurable in-memory TrustedTransportRegistry for exhaustive and stateful PBT.
 * Tracks issued/disposed grants so tests can prove zero leaked grant handles.
 */
function createMockRegistry(initialConfigs) {
  const configs = new Map();
  for (const [ch, cfg] of Object.entries(initialConfigs)) {
    configs.set(ch, { ...cfg });
  }
  const listeners = new Set();
  const activeGrants = new Set();
  let grantDisposes = 0;
  let grantHook = null;
  let inspectHook = null;
  let subscribeHook = null;

  return {
    configs,
    get activeGrantCount() { return activeGrants.size; },
    get grantDisposes() { return grantDisposes; },
    setGrantHook(fn) { grantHook = fn; },
    setInspectHook(fn) { inspectHook = fn; },
    setSubscribeHook(fn) { subscribeHook = fn; },
    configFor(ch) { return configs.get(ch); },
    triggerRegistryChange() {
      for (const fn of [...listeners]) fn();
    },
    inspect(channel) {
      if (inspectHook) return inspectHook(channel);
      const cfg = configs.get(channel);
      if (!cfg) return { channel, coverage: 'unknown', adapterId: 'unregistered', expiresAt: null };
      const hasExpiry = cfg.coverage === 'direct' || cfg.coverage === 'verified-private';
      return {
        channel,
        coverage: cfg.coverage,
        adapterId: cfg.adapterId,
        expiresAt: hasExpiry ? cfg.expiresAt : null,
      };
    },
    capture(binding, owner) {
      const cfg = configs.get(binding.channel);
      if (!cfg || binding.endpointId !== cfg.endpointId || !cfg.methods.includes(binding.method)) {
        return null;
      }
      let live = true;
      const grantListeners = new Set();
      const hasExpiry = cfg.coverage === 'direct' || cfg.coverage === 'verified-private';
      const snap = {
        version: 1,
        request: { channel: binding.channel, endpointId: binding.endpointId, method: binding.method },
        endpoint: {
          id: cfg.endpointId,
          channel: binding.channel,
          url: cfg.url,
          adapterId: cfg.adapterId,
          methods: [...cfg.methods],
        },
        evidence: {
          channel: binding.channel,
          coverage: cfg.coverage,
          adapterId: cfg.adapterId,
          expiresAt: hasExpiry ? cfg.expiresAt : null,
        },
        directConsent: cfg.directConsent,
      };
      const grant = {
        owner,
        snapshot() { return snap; },
        current(context) { return live && context === owner; },
        subscribeInvalidation(fn) {
          grantListeners.add(fn);
          return () => grantListeners.delete(fn);
        },
        dispose() {
          if (live) {
            live = false;
            grantDisposes++;
            activeGrants.delete(grant);
          }
          grantListeners.clear();
        },
        revokeGrant() {
          live = false;
          for (const fn of [...grantListeners]) fn();
        },
      };
      activeGrants.add(grant);
      return grantHook ? grantHook(grant, snap) : grant;
    },
    subscribeInvalidation(listener) {
      if (subscribeHook) return subscribeHook(listener);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function defaultChannelConfigs(expiresAt = 10_000) {
  return {
    rpc: { endpointId: 'rpc-ep', url: 'https://rpc.example.invalid/api', adapterId: 'adapter-rpc', methods: ['read', 'publish'], coverage: 'direct', directConsent: true, expiresAt },
    relay: { endpointId: 'relay-ep', url: 'wss://relay.example.invalid/ws', adapterId: 'adapter-relay', methods: ['read', 'publish'], coverage: 'verified-private', directConsent: true, expiresAt },
    map: { endpointId: 'map-ep', url: 'https://map.example.invalid/tiles', adapterId: 'adapter-map', methods: ['read'], coverage: 'direct', directConsent: true, expiresAt },
    proof: { endpointId: 'proof-ep', url: 'https://proof.example.invalid/verify', adapterId: 'adapter-proof', methods: ['read', 'publish'], coverage: 'verified-private', directConsent: true, expiresAt },
    update: { endpointId: 'update-ep', url: 'https://update.example.invalid/manifest', adapterId: 'adapter-update', methods: ['read'], coverage: 'direct', directConsent: true, expiresAt },
  };
}

/**
 * Independent policy decision oracle from G05 specification (zero SUT calls).
 */
function expectedAuthorizeDecision(mode, coverage, directConsent, methodAllowed, expired) {
  if (!methodAllowed) return 'INVALID_ENDPOINT';
  if (coverage === 'unsupported') return 'ROUTE_UNAVAILABLE';
  if (coverage === 'unknown') return 'POLICY_BLOCKED';
  if (mode === 'strict' && coverage !== 'verified-private') return 'POLICY_BLOCKED';
  if (coverage === 'direct' && !directConsent) return 'POLICY_BLOCKED';
  if (expired) return 'ROUTE_UNAVAILABLE';
  return 'ALLOW';
}

test('PBT: SessionTransportPolicy exhaustive mode x coverage x consent x channel x method matrix and expectedURL canonicalization/binding', async () => {
  const seed = 0x70500001;
  let now = 1000;
  let allowCount = 0;
  let refuseCount = 0;

  // Exhaustive matrix: 2 modes x 4 coverages x 2 consents x 5 channels x 2 methods = 160 + 32 wallet = 192 cases
  for (const mode of MODES) {
    for (const coverage of COVERAGES) {
      for (const directConsent of [false, true]) {
        const cfgs = defaultChannelConfigs(now + 5000);
        for (const ch of APP_CHANNELS) {
          cfgs[ch].coverage = coverage;
          cfgs[ch].directConsent = directConsent;
        }
        const reg = createMockRegistry(cfgs);
        const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
        try {
          broker.setMode(mode);
          for (const ch of APP_CHANNELS) {
            for (const method of METHODS) {
              const tag = `seed=0x${seed.toString(16)} tag=matrix-${mode}-${coverage}-${directConsent}-${ch}-${method}`;
              const methodAllowed = cfgs[ch].methods.includes(method);
              const want = expectedAuthorizeDecision(mode, coverage, directConsent, methodAllowed, false);
              const res = broker.authorize({ channel: ch, endpointId: `${ch}-ep`, method });
              if (want === 'ALLOW') {
                assert.equal(isObject(res), true, `${tag}: expected permit object, got ${String(res)}`);
                assert.equal(Object.isFrozen(res), true, `${tag}: permit frozen`);
                assert.equal(res.endpointId, `${ch}-ep`, `${tag}: permit endpointId`);
                assert.equal(res.generation, broker.generation, `${tag}: permit generation`);
                assert.equal(broker.isCurrent(res), true, `${tag}: permit isCurrent`);

                // Capture with case-variant canonical expectedURL succeeds; single-shot scope.run enforces one-use
                const expectedURL = cfgs[ch].url.replace(/^https:\/\//, 'HTTPS://').replace(/^wss:\/\//, 'WSS://').replace('.invalid', '.INVALID');
                const cap = broker.capture(res, { expectedURL });
                assert.equal(isObject(cap), true, `${tag}: capture with canonical URL succeeds`);
                assert.equal(cap.current(), true, `${tag}: scope.current() true before use`);
                assert.equal(cap.signal.aborted, false, `${tag}: scope.signal not aborted`);
                assert.equal(broker.capture(res), 'CANCELLED', `${tag}: permit single-capture enforced`);
                const run1 = await cap.run(async () => `${ch}:${method}`);
                assert.deepEqual(run1, { ok: true, value: `${ch}:${method}` }, `${tag}: first run succeeds`);
                const run2 = await cap.run(async () => 'second');
                assert.deepEqual(run2, { ok: false, error: 'CANCELLED' }, `${tag}: single-shot run enforced`);
                cap.dispose();
                assert.equal(cap.current(), false, `${tag}: scope.current() false after dispose`);
                assert.equal(cap.signal.aborted, true, `${tag}: scope.signal aborted after dispose`);
                allowCount++;
              } else {
                assert.equal(res, want, `${tag}: exact refusal code`);
                refuseCount++;
              }
            }
          }
          // Wallet channel is NEVER authorizable as an app request
          for (const method of METHODS) {
            const wTag = `seed=0x${seed.toString(16)} tag=matrix-wallet-${mode}-${coverage}-${directConsent}-${method}`;
            assert.equal(broker.authorize({ channel: 'wallet', endpointId: 'wallet-ep', method }), 'INVALID_ENDPOINT', `${wTag}: wallet always refused`);
          }
        } finally {
          broker.dispose();
        }
        assert.equal(reg.activeGrantCount, 0, `seed=0x${seed.toString(16)} tag=matrix-grants-drained-${mode}-${coverage}-${directConsent}`);
      }
    }
  }
  assert.equal(allowCount, 40, `seed=0x${seed.toString(16)} tag=matrix-allow-count`);
  assert.equal(refuseCount, 120, `seed=0x${seed.toString(16)} tag=matrix-refuse-count`);

  // Destination expectedURL security invariants: default-port canonicalization, exact 2048 vs 2049, scheme/credential/fragment/control/backslash/space/getter/undefined refusals
  const exactPathLen = 2048 - 'https://rpc.example.invalid/'.length;
  const exact2048Url = `https://rpc.example.invalid/${'a'.repeat(exactPathLen)}`;
  const over2049Url = `${exact2048Url}b`;
  const cfgsUrl = defaultChannelConfigs(now + 50_000);
  cfgsUrl.rpc.url = exact2048Url;
  const regUrl = createMockRegistry(cfgsUrl);
  const brokerUrl = new SessionTransportPolicy({ trustedRegistry: regUrl, now: () => now });
  try {
    // Exact 2048 URL succeeds
    const p2048 = brokerUrl.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
    assert.equal(isObject(p2048), true, `seed=0x${seed.toString(16)} tag=url-2048-auth`);
    const s2048 = brokerUrl.capture(p2048, { expectedURL: exact2048Url });
    assert.equal(isObject(s2048), true, `seed=0x${seed.toString(16)} tag=url-2048-cap`);
    s2048.dispose();

    // Default-port canonicalization (:443 on https and wss)
    regUrl.configFor('rpc').url = 'https://rpc.example.invalid/api';
    const pPort = brokerUrl.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
    assert.equal(isObject(pPort), true, `seed=0x${seed.toString(16)} tag=url-port443-auth`);
    const sPort = brokerUrl.capture(pPort, { expectedURL: 'HTTPS://RPC.EXAMPLE.INVALID:443/api' });
    assert.equal(isObject(sPort), true, `seed=0x${seed.toString(16)} tag=url-port443-cap`);
    sPort.dispose();

    let urlGetterHits = 0;
    const urlRefusalCases = [
      ['rpc', 'mismatch', { expectedURL: 'https://evil.example.invalid/api' }],
      ['rpc', 'plain-http', { expectedURL: 'http://rpc.example.invalid/api' }],
      ['relay', 'plain-ws', { expectedURL: 'ws://relay.example.invalid/ws' }],
      ['rpc', 'creds', { expectedURL: 'https://user:pass@rpc.example.invalid/api' }],
      ['rpc', 'fragment', { expectedURL: 'https://rpc.example.invalid/api#frag' }],
      ['rpc', 'backslash', { expectedURL: 'https://rpc.example.invalid\\api' }],
      ['rpc', 'space', { expectedURL: 'https://rpc.example.invalid/a b' }],
      ['rpc', 'control', { expectedURL: 'https://rpc.example.invalid/api\r\n' }],
      ['rpc', 'over-2049', { expectedURL: over2049Url }],
      ['rpc', 'own-undefined', { expectedURL: undefined }],
      ['rpc', 'empty', { expectedURL: '' }],
      ['rpc', 'getter', Object.defineProperty({}, 'expectedURL', { get() { urlGetterHits++; return 'https://rpc.example.invalid/api'; }, enumerable: true })],
      ['rpc', 'inherited', Object.create({ expectedURL: 'https://rpc.example.invalid/api' })],
    ];
    for (const [ch, label, opts] of urlRefusalCases) {
      const p = brokerUrl.authorize({ channel: ch, endpointId: `${ch}-ep`, method: 'read' });
      assert.equal(isObject(p), true, `seed=0x${seed.toString(16)} tag=url-auth-${label}`);
      const c = brokerUrl.capture(p, opts);
      assert.equal(c, 'INVALID_ENDPOINT', `seed=0x${seed.toString(16)} tag=url-refuse-${label}`);
      assert.equal(brokerUrl.isCurrent(p), false, `seed=0x${seed.toString(16)} tag=url-dropped-${label}`);
    }
    assert.equal(urlGetterHits, 0, `seed=0x${seed.toString(16)} tag=url-getter-zero`);
    assert.equal(regUrl.activeGrantCount, 0, `seed=0x${seed.toString(16)} tag=url-grants-disposed`);

    // Forged / cloned permit & cross-broker permit must fail isCurrent & capture
    const realPermit = brokerUrl.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
    assert.equal(isObject(realPermit), true, `seed=0x${seed.toString(16)} tag=permit-real`);
    assert.equal(brokerUrl.isCurrent({ ...realPermit }), false, `seed=0x${seed.toString(16)} tag=permit-clone-not-current`);
    assert.equal(brokerUrl.capture({ ...realPermit }), 'CANCELLED', `seed=0x${seed.toString(16)} tag=permit-clone-cancelled`);

    const otherBroker = new SessionTransportPolicy({ trustedRegistry: createMockRegistry(defaultChannelConfigs(now + 50_000)), now: () => now });
    try {
      assert.equal(otherBroker.isCurrent(realPermit), false, `seed=0x${seed.toString(16)} tag=permit-cross-broker-not-current`);
      assert.equal(otherBroker.capture(realPermit), 'CANCELLED', `seed=0x${seed.toString(16)} tag=permit-cross-broker-cancelled`);
    } finally {
      otherBroker.dispose();
    }
  } finally {
    brokerUrl.dispose();
  }
});

test('PBT: SessionTransportPolicy multi-seed PRNG stateful lifecycle campaign (generations, expiry, revoke, limits, observers, rollback)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // Include 0x70500087 explicitly (reproducer seed for prior inspect-expiry model bug)
    const seeds = [0x70500002, 0x70500003, 0x70500004, 0x70500087];
    const seedsLabel = `seeds=[${seeds.map(s => `0x${s.toString(16)}`).join(',')}]`;

    let authOkHits = 0;
    let authBlockedAdapterHits = 0;
    let authExpiredHits = 0;
    let modeSwitchHits = 0;
    let modeNoopHits = 0;
    let invalidateHits = 0;
    let revokeAdapterHits = 0;
    let regChangeResetHits = 0;
    let expiryBoundaryRevokedHits = 0;
    let runOkHits = 0;
    let runFailBlocksAdapterHits = 0;
    let permitLimitHits = 0;
    let observerLimitHits = 0;
    let clockRollbackDisposedHits = 0;

    for (const seed of seeds) {
      const rng = createPrng(seed);
      let now = 10_000;
      const reg = createMockRegistry(defaultChannelConfigs(now + 5000));
      const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });

      let modelMode = 'ordinary';
      let modelGen = 0;
      const blockedAdapters = new Set();
      const livePermits = [];
      let observerCount = 0;
      const unsub = broker.subscribeInvalidation(() => { observerCount++; });

      const retireAllModel = () => {
        modelGen++;
        for (const item of livePermits) {
          assert.equal(broker.isCurrent(item.permit), false, `seed=0x${seed.toString(16)} tag=tp-retired-permit`);
          if (item.scope) {
            assert.equal(item.scope.current(), false, `seed=0x${seed.toString(16)} tag=tp-retired-scope`);
            assert.equal(item.scope.signal.aborted, true, `seed=0x${seed.toString(16)} tag=tp-retired-signal`);
          }
        }
        livePermits.length = 0;
      };

      const reconcileExpiry = () => {
        if (livePermits.some(lp => now >= lp.expiresAt)) {
          retireAllModel();
          expiryBoundaryRevokedHits++;
        }
      };

      try {
        for (let step = 0; step < 65; step++) {
          const tag = `seed=0x${seed.toString(16)} tag=tp-step-${step}`;
          const roll = rng.nextInt(0, 99);
          const ch = rng.pick(APP_CHANNELS);
          const cfg = reg.configFor(ch);

          if (roll < 34) {
            cfg.coverage = rng.pick(['verified-private', 'verified-private', 'direct', 'unknown', 'unsupported']);
            cfg.directConsent = rng.nextInt(0, 3) > 0;
            cfg.expiresAt = now + rng.pick([0, 500, 2000, 10_000, 10_000]);
            const res = broker.authorize({ channel: ch, endpointId: `${ch}-ep`, method: rng.pick(cfg.methods) });
            reconcileExpiry();

            if (blockedAdapters.has(cfg.adapterId)) {
              assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: blocked adapter -> ROUTE_UNAVAILABLE`);
              authBlockedAdapterHits++;
            } else if (cfg.coverage === 'unsupported') {
              assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: unsupported -> ROUTE_UNAVAILABLE`);
            } else if (cfg.coverage === 'unknown' || (modelMode === 'strict' && cfg.coverage !== 'verified-private') || (cfg.coverage === 'direct' && !cfg.directConsent)) {
              assert.equal(res, 'POLICY_BLOCKED', `${tag}: policy blocked`);
            } else if (now >= cfg.expiresAt) {
              assert.equal(res, 'ROUTE_UNAVAILABLE', `${tag}: already-expired evidence -> ROUTE_UNAVAILABLE`);
              authExpiredHits++;
            } else {
              assert.equal(isObject(res), true, `${tag}: authorize succeeds`);
              assert.equal(res.generation, modelGen, `${tag}: permit generation matches model`);
              livePermits.push({ permit: res, scope: null, channel: ch, adapterId: cfg.adapterId, expiresAt: cfg.expiresAt, captured: false, used: false });
              authOkHits++;
            }
          } else if (roll < 62 && livePermits.some(lp => !lp.captured)) {
            const uncaptured = livePermits.filter(lp => !lp.captured);
            const item = rng.pick(uncaptured);
            const cap = broker.capture(item.permit);
            if (livePermits.some(lp => now >= lp.expiresAt)) {
              assert.equal(cap, 'CANCELLED', `${tag}: expired permit capture cancelled`);
              retireAllModel();
              expiryBoundaryRevokedHits++;
            } else {
              assert.equal(isObject(cap), true, `${tag}: capture succeeds`);
              item.captured = true;
              item.scope = cap;
              const shouldThrow = rng.nextInt(0, 3) === 0;
              if (shouldThrow) {
                const runRes = await cap.run(async () => { throw new Error('SECRET_IO_FAIL'); });
                assert.deepEqual(runRes, { ok: false, error: 'ROUTE_UNAVAILABLE' }, `${tag}: failing op sanitized`);
                blockedAdapters.add(item.adapterId);
                retireAllModel();
                runFailBlocksAdapterHits++;
              } else {
                const runRes = await cap.run(async () => step);
                assert.deepEqual(runRes, { ok: true, value: step }, `${tag}: op succeeds`);
                item.used = true;
                runOkHits++;
              }
            }
          } else if (roll < 70) {
            const targetMode = rng.pick(MODES);
            const prevGen = modelGen;
            assert.equal(broker.setMode(targetMode), undefined, `${tag}: setMode succeeds`);
            if (targetMode !== modelMode) {
              modelMode = targetMode;
              retireAllModel();
              modeSwitchHits++;
            } else {
              assert.equal(broker.generation, prevGen, `${tag}: no-op setMode preserves generation`);
              modeNoopHits++;
            }
            assert.equal(broker.mode, modelMode, `${tag}: mode matches`);
          } else if (roll < 78) {
            assert.equal(broker.invalidate(), undefined, `${tag}: invalidate succeeds`);
            retireAllModel();
            invalidateHits++;
          } else if (roll < 85) {
            const adapter = `adapter-${ch}`;
            assert.equal(broker.revoke(adapter), undefined, `${tag}: revoke succeeds`);
            blockedAdapters.add(adapter);
            retireAllModel();
            revokeAdapterHits++;
          } else if (roll < 92) {
            reg.triggerRegistryChange();
            blockedAdapters.clear();
            retireAllModel();
            regChangeResetHits++;
          } else {
            const earliest = livePermits.reduce((min, lp) => Math.min(min, lp.expiresAt), Infinity);
            if (earliest !== Infinity && rng.nextInt(0, 1) === 0) {
              now = earliest;
              assert.equal(broker.isCurrent(livePermits[0].permit), false, `${tag}: permit expired at exact expiresAt`);
              retireAllModel();
              expiryBoundaryRevokedHits++;
            } else {
              now += rng.nextInt(1, 200);
            }
          }

          // Inspect triggers broker.#expire() if clock crossed any active permit's expiresAt
          const ev = broker.inspect(ch);
          reconcileExpiry();
          assert.equal(broker.generation, modelGen, `${tag}: generation parity`);
          assert.equal(ev.generation, modelGen, `${tag}: inspect generation matches modelGen`);
          assert.equal(broker.mode, modelMode, `${tag}: mode parity`);
          if (blockedAdapters.has(cfg.adapterId) && cfg.coverage !== 'unsupported') {
            assert.equal(ev.coverage, 'unknown', `${tag}: blocked adapter reports coverage=unknown`);
          }
        }

        // Microtask batch observer notification check
        await Promise.resolve();
        assert.ok(observerCount > 0, `seed=0x${seed.toString(16)} tag=tp-observer-notified`);
        unsub();

        // Exact MAX_TRANSPORT_PERMITS (64 pass vs 65th LIMIT_EXCEEDED)
        reg.triggerRegistryChange();
        blockedAdapters.clear();
        const cfgRpc = reg.configFor('rpc');
        cfgRpc.coverage = 'verified-private';
        cfgRpc.expiresAt = now + 100_000;
        const issuedPermits = [];
        for (let k = 0; k < MAX_TRANSPORT_PERMITS; k++) {
          const p = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
          assert.equal(isObject(p), true, `seed=0x${seed.toString(16)} tag=tp-permit-${k}`);
          issuedPermits.push(p);
        }
        assert.equal(broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=tp-permit-65`);
        permitLimitHits++;

        // Exact MAX_TRANSPORT_OBSERVERS (64 pass, duplicate idempotent at cap, 65th RangeError)
        const unsubs = [];
        const firstObs = () => {};
        unsubs.push(broker.subscribeInvalidation(firstObs));
        for (let k = 1; k < MAX_TRANSPORT_OBSERVERS; k++) {
          unsubs.push(broker.subscribeInvalidation(() => {}));
        }
        // Duplicate listener at cap does not throw and keeps cap
        const dupUnsub = broker.subscribeInvalidation(firstObs);
        assert.equal(typeof dupUnsub, 'function', `seed=0x${seed.toString(16)} tag=tp-obs-dup-at-cap`);
        assert.throws(() => broker.subscribeInvalidation(() => {}), RangeError, `seed=0x${seed.toString(16)} tag=tp-obs-65`);
        for (const fn of unsubs) fn();
        observerLimitHits++;

        // Non-monotonic (backwards) clock permanently disposes the broker -> POLICY_BLOCKED
        now -= 1;
        assert.equal(broker.isCurrent(issuedPermits[0]), false, `seed=0x${seed.toString(16)} tag=tp-rollback-revokes`);
        assert.equal(broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'POLICY_BLOCKED', `seed=0x${seed.toString(16)} tag=tp-rollback-disposed`);
        assert.equal(broker.inspect('rpc').coverage, 'unsupported', `seed=0x${seed.toString(16)} tag=tp-disposed-inspect-unsupported`);
        clockRollbackDisposedHits++;
      } finally {
        broker.dispose();
      }
      assert.equal(reg.activeGrantCount, 0, `seed=0x${seed.toString(16)} tag=tp-grants-drained`);
    }

    assert.ok(authOkHits >= 20, `${seedsLabel} tag=cov-tp-auth-ok`);
    assert.ok(authBlockedAdapterHits >= 1, `${seedsLabel} tag=cov-tp-auth-blocked`);
    assert.ok(authExpiredHits >= 1, `${seedsLabel} tag=cov-tp-auth-expired`);
    assert.ok(modeSwitchHits >= 3, `${seedsLabel} tag=cov-tp-mode-switch`);
    assert.ok(modeNoopHits >= 3, `${seedsLabel} tag=cov-tp-mode-noop`);
    assert.ok(invalidateHits >= 3, `${seedsLabel} tag=cov-tp-invalidate`);
    assert.ok(revokeAdapterHits >= 3, `${seedsLabel} tag=cov-tp-revoke`);
    assert.ok(regChangeResetHits >= 3, `${seedsLabel} tag=cov-tp-reg-change`);
    assert.ok(expiryBoundaryRevokedHits >= 2, `${seedsLabel} tag=cov-tp-expiry-revoke`);
    assert.ok(runOkHits >= 4, `${seedsLabel} tag=cov-tp-run-ok`);
    assert.ok(runFailBlocksAdapterHits >= 1, `${seedsLabel} tag=cov-tp-run-fail`);
    assert.equal(permitLimitHits, seeds.length, `${seedsLabel} tag=cov-tp-permit-limit`);
    assert.equal(observerLimitHits, seeds.length, `${seedsLabel} tag=cov-tp-observer-limit`);
    assert.equal(clockRollbackDisposedHits, seeds.length, `${seedsLabel} tag=cov-tp-clock-rollback`);
  } finally {
    t.mock.timers.reset();
  }
});

test('PBT: SessionTransportPolicy concurrency caps, mid-flight cancellation, blocked-adapter cap, observer batching, and hostile registry/input guards', async t => {
  const tag = 'seed=0x70500999 tag=tp-caps-guards';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // 1. Default production constructor has empty fail-closed authority across all channels (including wallet)
    const emptyBroker = new SessionTransportPolicy();
    try {
      assert.equal(emptyBroker.mode, 'ordinary', `${tag}: default mode ordinary`);
      for (const ch of ALL_CHANNELS) {
        assert.equal(emptyBroker.inspect(ch).coverage, 'unknown', `${tag}: empty inspect ${ch} unknown`);
      }
      assert.equal(emptyBroker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'INVALID_ENDPOINT', `${tag}: empty authorize refused`);
      assert.throws(() => emptyBroker.inspect('invalid-channel'), TransportValidationError, `${tag}: invalid inspect channel throws`);
      assert.throws(() => emptyBroker.subscribeInvalidation('not-fn'), TypeError, `${tag}: non-fn observer throws TypeError`);
    } finally {
      emptyBroker.dispose();
    }

    // 2. Exact MAX_UNSETTLED_TRANSPORT_OPERATIONS (64 pass, 65th LIMIT_EXCEEDED even after cancellation, recovers on settlement)
    {
      let now = 1000;
      const reg = createMockRegistry(defaultChannelConfigs(now + 100_000));
      const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
      try {
        const gates = [];
        const tasks = [];
        for (let i = 0; i < MAX_UNSETTLED_TRANSPORT_OPERATIONS; i++) {
          const g = deferred();
          gates.push(g);
          const p = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
          assert.equal(isObject(p), true, `${tag}: unsettled-auth-${i}`);
          const s = broker.capture(p);
          assert.equal(isObject(s), true, `${tag}: unsettled-cap-${i}`);
          tasks.push(s.run(async () => g.promise));
          s.dispose(); // cancels in-flight op while promise remains unsettled
        }
        const results = await Promise.all(tasks);
        assert.ok(results.every(r => !r.ok && r.error === 'CANCELLED'), `${tag}: all cancelled ops return CANCELLED`);

        const p65 = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(isObject(p65), true, `${tag}: 65th auth allowed`);
        const s65 = broker.capture(p65);
        assert.equal(isObject(s65), true, `${tag}: 65th cap allowed`);
        let invoked65 = 0;
        const r65 = await s65.run(async () => ++invoked65);
        assert.deepEqual(r65, { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}: 65th unsettled refuses LIMIT_EXCEEDED`);
        assert.equal(invoked65, 0, `${tag}: 65th op never invoked`);
        s65.dispose();

        // Settle all 64 gates -> capacity recovers
        for (const g of gates) g.resolve('discarded');
        await Promise.resolve();
        await Promise.resolve();
        const pRec = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(isObject(pRec), true, `${tag}: recovered auth`);
        const sRec = broker.capture(pRec);
        assert.equal(isObject(sRec), true, `${tag}: recovered cap`);
        assert.deepEqual(await sRec.run(async () => 'ok'), { ok: true, value: 'ok' }, `${tag}: recovered run succeeds`);
        sRec.dispose();
      } finally {
        broker.dispose();
      }
      assert.equal(reg.activeGrantCount, 0, `${tag}: unsettled test drained grants`);
    }

    // 3. Mid-flight cancellation & capture options: signal (pre-aborted, mid-flight, non-AbortSignal), onRevoked (once, throwing isolation), scope.run(nonFn), mid-flight invalidation/setMode/revoke/expiry/dispose
    {
      let now = 1000;
      const reg = createMockRegistry(defaultChannelConfigs(now + 100_000));
      const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
      try {
        // Pre-aborted signal -> CANCELLED
        const preAc = new AbortController();
        preAc.abort();
        const pPre = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(isObject(pPre), true, `${tag}: pre-abort auth`);
        assert.equal(broker.capture(pPre, { signal: preAc.signal }), 'CANCELLED', `${tag}: pre-aborted capture cancelled`);

        // Non-AbortSignal -> POLICY_BLOCKED
        const pBadSig = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(isObject(pBadSig), true, `${tag}: bad-sig auth`);
        assert.equal(broker.capture(pBadSig, { signal: { aborted: false } }), 'POLICY_BLOCKED', `${tag}: non-AbortSignal POLICY_BLOCKED`);

        // scope.run(nonFunction) -> POLICY_BLOCKED
        const pNonFn = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        assert.equal(isObject(pNonFn), true, `${tag}: nonfn auth`);
        const sNonFn = broker.capture(pNonFn);
        assert.equal(isObject(sNonFn), true, `${tag}: nonfn cap`);
        assert.deepEqual(await sNonFn.run('not-a-fn'), { ok: false, error: 'POLICY_BLOCKED' }, `${tag}: non-fn run POLICY_BLOCKED`);
        sNonFn.dispose();

        // Mid-flight AbortSignal abort invokes onRevoked once, aborts scope.signal, suppresses late value
        const midAc = new AbortController();
        let revokedCalls = 0;
        const gate = deferred();
        const pMid = broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
        const sMid = broker.capture(pMid, { signal: midAc.signal, onRevoked: () => { revokedCalls++; } });
        assert.equal(isObject(sMid), true, `${tag}: mid-abort cap`);
        const running = sMid.run(() => gate.promise);
        midAc.abort();
        assert.equal(revokedCalls, 1, `${tag}: onRevoked fired once on abort`);
        assert.equal(sMid.signal.aborted, true, `${tag}: scope signal aborted`);
        assert.deepEqual(await running, { ok: false, error: 'CANCELLED' }, `${tag}: mid-abort returns CANCELLED`);
        gate.resolve('SECRET_LATE');
        await Promise.resolve();
        sMid.dispose();
        assert.equal(revokedCalls, 1, `${tag}: onRevoked not fired twice on dispose`);

        // Throwing onRevoked does not prevent sibling scope revocation; mid-flight invalidate/setMode/revoke/expiry/dispose all suppress late result & fire siblingRevoked === 1
        for (const label of ['invalidate', 'setMode', 'revoke', 'expiry', 'dispose']) {
          let localNow = 1000;
          const localReg = createMockRegistry(defaultChannelConfigs(localNow + 50_000));
          const localBroker = new SessionTransportPolicy({ trustedRegistry: localReg, now: () => localNow });
          try {
            let siblingRevoked = 0;
            const pThrow = localBroker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
            const pSib = localBroker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
            const sThrow = localBroker.capture(pThrow, { onRevoked: () => { throw new Error('SECRET_ONREVOKED'); } });
            const sSib = localBroker.capture(pSib, { onRevoked: () => { siblingRevoked++; } });
            assert.equal(isObject(sThrow) && isObject(sSib), true, `${tag}: mid-${label}-caps`);
            const g = deferred();
            const pending = sSib.run(() => g.promise);
            if (label === 'invalidate') localBroker.invalidate();
            else if (label === 'setMode') localBroker.setMode('strict');
            else if (label === 'revoke') localBroker.revoke('adapter-rpc');
            else if (label === 'expiry') localNow = localReg.configFor('rpc').expiresAt;
            else localBroker.dispose();
            g.resolve('SECRET_LATE_VALUE');
            const res = await pending;
            assert.deepEqual(res, { ok: false, error: 'CANCELLED' }, `${tag}: mid-${label} suppresses late result`);
            assert.equal(siblingRevoked, 1, `${tag}: mid-${label} isolated throwing onRevoked and revoked sibling once`);
            sThrow.dispose();
            sSib.dispose();
          } finally {
            localBroker.dispose();
          }
          assert.equal(localReg.activeGrantCount, 0, `${tag}: mid-${label} drained grants`);
        }
      } finally {
        broker.dispose();
      }
      assert.equal(reg.activeGrantCount, 0, `${tag}: mid-flight test drained grants`);
    }

    // 4. Microtask observer batching (exact pure coalescing === 1, exact reentrant bound 1/2, synchronous post-dispose subscribeInvalidation)
    {
      let now = 1000;
      const reg = createMockRegistry(defaultChannelConfigs(now + 100_000));
      const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
      try {
        // 4a. Pure coalescing without mutator: 3 synchronous transitions -> exact 1 microtask call, throwing observer isolated
        let coalescedCalls = 0;
        const uBad = broker.subscribeInvalidation(() => { throw new Error('SECRET_OBS_FAULT'); });
        const uGood = broker.subscribeInvalidation(() => { coalescedCalls++; });
        broker.invalidate();
        broker.invalidate();
        broker.setMode('strict');
        assert.equal(coalescedCalls, 0, `${tag}: observers run in microtask, not synchronously`);
        await Promise.resolve();
        assert.equal(coalescedCalls, 1, `${tag}: 3 synchronous transitions coalesce into exact 1 observer call`);
        uBad();
        uGood();

        // 4b. Bounded reentrant catch-up: one mutating observer fires once while stable observer sees exactly 2 passes
        let reentrantCalls = 0;
        let stableCalls = 0;
        const uRe = broker.subscribeInvalidation(() => {
          reentrantCalls++;
          broker.invalidate();
        });
        const uStable = broker.subscribeInvalidation(() => { stableCalls++; });
        broker.invalidate();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(reentrantCalls, 1, `${tag}: reentrant mutator capped at exact 1 pass`);
        assert.equal(stableCalls, 2, `${tag}: stable observer catches up cleanly in exact 2 passes`);
        uRe();
        uStable();

        // 4c. Pre-dispose observer notified + post-dispose subscribeInvalidation invokes synchronously once & returns safe no-op unsub
        let preDisposeNotified = 0;
        broker.subscribeInvalidation(() => { preDisposeNotified++; });
        broker.dispose();
        await Promise.resolve();
        assert.equal(preDisposeNotified, 1, `${tag}: dispose notifies pre-existing observers once`);

        let postDisposeSyncCalls = 0;
        const postUnsub = broker.subscribeInvalidation(() => { postDisposeSyncCalls++; });
        assert.equal(postDisposeSyncCalls, 1, `${tag}: post-dispose subscribeInvalidation invokes synchronously once`);
        assert.equal(typeof postUnsub, 'function', `${tag}: post-dispose subscribeInvalidation returns no-op unsub`);
        postUnsub();

        assert.equal(broker.setMode('ordinary'), 'POLICY_BLOCKED', `${tag}: post-dispose setMode POLICY_BLOCKED`);
        assert.equal(broker.invalidate(), 'POLICY_BLOCKED', `${tag}: post-dispose invalidate POLICY_BLOCKED`);
        assert.equal(broker.revoke('adapter-rpc'), 'POLICY_BLOCKED', `${tag}: post-dispose revoke POLICY_BLOCKED`);
      } finally {
        broker.dispose();
      }
    }

    // 5. Blocked-adapter cap (65 distinct adapter revocations permanently dispose broker -> POLICY_BLOCKED)
    {
      let now = 1000;
      const reg = createMockRegistry(defaultChannelConfigs(now + 100_000));
      const broker = new SessionTransportPolicy({ trustedRegistry: reg, now: () => now });
      try {
        for (let i = 0; i < 64; i++) {
          assert.equal(broker.revoke(`adapter-${i}`), undefined, `${tag}: revoke adapter-${i}`);
        }
        assert.equal(broker.revoke('adapter-64'), undefined, `${tag}: 65th distinct blocked adapter triggers disposal`);
        assert.equal(broker.revoke('adapter-65'), 'POLICY_BLOCKED', `${tag}: post-cap revoke refuses POLICY_BLOCKED`);
        assert.equal(broker.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'POLICY_BLOCKED', `${tag}: disposed after adapter cap`);
      } finally {
        broker.dispose();
      }
    }

    // 6. Hostile/faulty registry, grant, request, setMode, revoke inputs
    {
      let now = 1000;
      // Throwing constructor subscribeInvalidation fails closed (disposed)
      const regBadSub = createMockRegistry(defaultChannelConfigs(now + 100_000));
      regBadSub.setSubscribeHook(() => { throw new Error('SECRET_SUB_THROW'); });
      const bBadSub = new SessionTransportPolicy({ trustedRegistry: regBadSub, now: () => now });
      try {
        assert.equal(bBadSub.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }), 'POLICY_BLOCKED', `${tag}: throwing subscribeInvalidation disposes`);
      } finally {
        bBadSub.dispose();
      }

      // Hostile grants: wrong owner, current() === false, mismatched snapshot binding -> disposed cleanly
      for (const [label, hook, expectedCode] of [
        ['wrong-owner', g => ({ ...g, owner: {} }), 'ROUTE_UNAVAILABLE'],
        ['not-current', g => ({ ...g, current: () => false }), 'ROUTE_UNAVAILABLE'],
        ['mismatched-method', (g, snap) => { snap.request.method = 'publish'; return g; }, 'INVALID_ENDPOINT'],
        ['mismatched-endpoint', (g, snap) => { snap.endpoint.id = 'other-ep'; return g; }, 'INVALID_ENDPOINT'],
        ['mismatched-adapter', (g, snap) => { snap.evidence.adapterId = 'other-adapter'; return g; }, 'INVALID_ENDPOINT'],
        ['throwing-snapshot', g => ({ ...g, snapshot() { throw new Error('SECRET_SNAP'); } }), 'ROUTE_UNAVAILABLE'],
      ]) {
        const regG = createMockRegistry(defaultChannelConfigs(now + 100_000));
        regG.setGrantHook(hook);
        const bG = new SessionTransportPolicy({ trustedRegistry: regG, now: () => now });
        try {
          const res = bG.authorize({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' });
          assert.equal(res, expectedCode, `${tag}: hostile grant ${label}`);
          assert.equal(regG.grantDisposes >= 1, true, `${tag}: hostile grant ${label} disposed`);
        } finally {
          bG.dispose();
        }
      }

      // Faulty/reentrant registry.inspect() fails closed to unknown without infinite notification loop
      const regInsp = createMockRegistry(defaultChannelConfigs(now + 100_000));
      let inspectCalls = 0;
      regInsp.setInspectHook(() => {
        inspectCalls++;
        if (inspectCalls === 1) {
          regInsp.triggerRegistryChange();
          return { channel: 'rpc', coverage: 'verified-private', adapterId: 'adapter-rpc', expiresAt: now + 50_000 };
        }
        throw new Error('SECRET_INSPECT_FAULT');
      });
      const bInsp = new SessionTransportPolicy({ trustedRegistry: regInsp, now: () => now });
      try {
        assert.equal(bInsp.inspect('rpc').coverage, 'unknown', `${tag}: stale reentrant inspect -> unknown`);
        const genBeforeFault = bInsp.generation;
        assert.equal(bInsp.inspect('rpc').coverage, 'unsupported', `${tag}: throwing inspect -> unsupported`);
        assert.equal(bInsp.generation, genBeforeFault + 1, `${tag}: first throwing inspect transitions once`);
        assert.equal(bInsp.inspect('rpc').coverage, 'unsupported', `${tag}: repeat throwing inspect stays unsupported`);
        assert.equal(bInsp.generation, genBeforeFault + 1, `${tag}: repeat throwing inspect does not loop transitions`);
      } finally {
        bInsp.dispose();
      }

      // Hostile RequestPolicy, invalid setMode, invalid revoke
      const regReq = createMockRegistry(defaultChannelConfigs(now + 100_000));
      const bReq = new SessionTransportPolicy({ trustedRegistry: regReq, now: () => now });
      try {
        let reqGetterHits = 0;
        const reqGetter = Object.defineProperty({ channel: 'rpc', method: 'read' }, 'endpointId', { get() { reqGetterHits++; return 'rpc-ep'; }, enumerable: true });
        const reqProxy = new Proxy({ channel: 'rpc', endpointId: 'rpc-ep', method: 'read' }, { ownKeys() { throw new Error('SECRET_REQ_PROXY'); } });
        for (const [label, req] of [
          ['getter', reqGetter],
          ['proxy', reqProxy],
          ['extra-key', { channel: 'rpc', endpointId: 'rpc-ep', method: 'read', extra: 1 }],
          ['bad-method', { channel: 'rpc', endpointId: 'rpc-ep', method: 'delete' }],
        ]) {
          assert.equal(bReq.authorize(req), 'INVALID_ENDPOINT', `${tag}: hostile request ${label}`);
        }
        assert.equal(reqGetterHits, 0, `${tag}: hostile request zero getter hits`);
        assert.equal(bReq.setMode('invalid-mode'), 'POLICY_BLOCKED', `${tag}: invalid setMode`);
        assert.equal(bReq.revoke('bad id!'), 'INVALID_ENDPOINT', `${tag}: invalid revoke adapterId`);
        assert.equal(bReq.inspect('wallet').coverage, 'unknown', `${tag}: inspect wallet returns unknown`);
      } finally {
        bReq.dispose();
      }
    }
  } finally {
    t.mock.timers.reset();
  }
});
