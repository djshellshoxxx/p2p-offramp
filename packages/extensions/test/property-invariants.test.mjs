import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseExtensionManifest,
  createExtensionRegistry,
  EXTENSION_LIMITS,
} from '../index.ts';
import { encodeBase64url } from '../../schemas/index.ts';

const utf8 = new TextEncoder();

function makeIntentId(index) {
  const bytes = new Uint8Array(32);
  bytes[0] = (index >>> 24) & 0xff;
  bytes[1] = (index >>> 16) & 0xff;
  bytes[2] = (index >>> 8) & 0xff;
  bytes[3] = index & 0xff;
  return encodeBase64url(bytes);
}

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
    shuffle(arr) {
      const out = [...arr];
      for (let i = out.length - 1; i > 0; i--) {
        const j = this.nextU32() % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    hex(bytes) {
      let out = '';
      for (let i = 0; i < bytes; i++) out += this.nextInt(0, 255).toString(16).padStart(2, '0');
      return out;
    },
    id(minLen = 1, maxLen = 24) {
      const alpha = 'abcdefghijklmnopqrstuvwxyz0123456789-';
      const len = this.nextInt(minLen, maxLen);
      let out = '';
      for (let i = 0; i < len; i++) out += alpha[this.nextU32() % alpha.length];
      return out;
    },
    cap(minLen = 1, maxLen = 24) {
      const first = 'abcdefghijklmnopqrstuvwxyz0123456789';
      const rest = 'abcdefghijklmnopqrstuvwxyz0123456789._:-';
      const len = this.nextInt(minLen, maxLen);
      let out = first[this.nextU32() % first.length];
      for (let i = 1; i < len; i++) out += rest[this.nextU32() % rest.length];
      return out;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function assertDeepFrozen(value, tag, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
  if (seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${tag}: expected frozen object`);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) assertDeepFrozen(desc.value, tag, seen);
  }
}

function assertRefusal(res, expectedCode, tag, requireOuterFrozen = true) {
  assert.equal(res.ok, false, `${tag}: expected refusal`);
  assert.equal(res.error.code, expectedCode, `${tag}: expected code ${expectedCode}, got ${res.error.code}`);
  assert.equal(res.error.retryable, false, `${tag}: refusal must be non-retryable`);
  if (requireOuterFrozen) assertDeepFrozen(res, tag);
  else assertDeepFrozen(res.error, tag);
}

function makeManifest(rng, overrides = {}) {
  const capCount = rng.nextInt(0, 6);
  const caps = [];
  while (caps.length < capCount) {
    const c = rng.cap(3, 18);
    if (!caps.includes(c)) caps.push(c);
  }
  const hashCount = rng.nextInt(0, 6);
  const hashes = [];
  while (hashes.length < hashCount) {
    const h = rng.hex(32);
    if (!hashes.includes(h)) hashes.push(h);
  }
  return {
    format: 'p2p-offramp-extension',
    version: 1,
    id: rng.id(3, 20),
    protocolVersion: rng.nextInt(1, 65535),
    coreApiVersion: 1,
    capabilities: caps,
    schemaHashes: hashes,
    ...overrides,
  };
}

function makeTradeBinding(rng, overrides = {}) {
  const chain = rng.pick(['evm', 'solana']);
  return Object.freeze({
    chain,
    networkId: chain === 'evm' ? 'eip155:31337' : 'solana:localnet',
    deploymentId: chain === 'evm' ? `evm-escrow-${rng.hex(4)}` : `sol-escrow-${rng.hex(4)}`,
    tradeId: rng.hex(32),
    ...overrides,
  });
}

function makeChainObservation(rng, binding, overrides = {}) {
  return {
    binding: { ...binding },
    generation: rng.nextInt(0, 10),
    requestSequence: rng.nextInt(0, 100),
    anchor: { height: String(rng.nextInt(0, 1_000_000)), hash: rng.hex(32) },
    state: rng.pick(['absent', 'funded', 'released', 'refunded']),
    finality: rng.pick(['pending', 'confirmed', 'finalized']),
    observedAt: rng.nextInt(1_700_000_000, 1_800_000_000),
    ...overrides,
  };
}

function makeRandomProposal(rng, depth = 0) {
  if (depth >= 3) {
    const leafType = rng.nextInt(0, 3);
    if (leafType === 0) return null;
    if (leafType === 1) return rng.nextInt(0, 1) === 1;
    if (leafType === 2) return rng.nextInt(-10_000, 10_000);
    return rng.id(1, 16);
  }
  const kind = rng.nextInt(0, 4);
  if (kind <= 1) {
    const len = rng.nextInt(0, 3);
    return Array.from({ length: len }, () => makeRandomProposal(rng, depth + 1));
  }
  const obj = {};
  const keys = rng.nextInt(0, 3);
  for (let i = 0; i < keys; i++) {
    obj[`k${i}_${rng.id(1, 6)}`] = makeRandomProposal(rng, depth + 1);
  }
  return obj;
}

test('PBT: parseExtensionManifest canonicalization, permutation invariance, frozen idempotence, exact limits, and hostile reflection', () => {
  const seed = 0xe7010001;
  const rng = createPrng(seed);

  // 1. 120 randomized manifests: sorting canonicalization, permutation invariance, direct frozen idempotence, input detachment
  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=manifest-${i}`;
    const raw = makeManifest(rng);
    const parsed = parseExtensionManifest(raw);
    assert.equal(parsed.ok, true, `${tag}: valid manifest parses`);
    assertDeepFrozen(parsed, tag);

    const expectedCaps = [...raw.capabilities].sort();
    const expectedHashes = [...raw.schemaHashes].sort();
    assert.deepEqual(parsed.value.capabilities, expectedCaps, `${tag}: capabilities sorted lexicographically`);
    assert.deepEqual(parsed.value.schemaHashes, expectedHashes, `${tag}: schemaHashes sorted lexicographically`);

    // Direct frozen-object idempotence (L3)
    const reparsed = parseExtensionManifest(parsed.value);
    assert.equal(reparsed.ok, true, `${tag}: direct frozen reparse succeeds`);
    assert.deepEqual(reparsed.value, parsed.value, `${tag}: direct frozen idempotence`);

    // Permutation invariance
    const permuted = {
      ...raw,
      capabilities: rng.shuffle(raw.capabilities),
      schemaHashes: rng.shuffle(raw.schemaHashes),
    };
    const pPerm = parseExtensionManifest(permuted);
    assert.equal(pPerm.ok, true, `${tag}: permuted manifest parses`);
    assert.deepEqual(pPerm.value, parsed.value, `${tag}: permutation invariant output`);

    // Input detachment
    raw.capabilities.push('mutated-after-parse');
    assert.deepEqual(parsed.value.capabilities, expectedCaps, `${tag}: output detached from caller array`);
  }

  // 2. Null-prototype valid manifest passes
  const nullProtoManifest = Object.assign(Object.create(null), makeManifest(rng));
  const nullProtoParsed = parseExtensionManifest(nullProtoManifest);
  assert.equal(nullProtoParsed.ok, true, `seed=0x${seed.toString(16)} tag=manifest-null-proto-ok`);

  // 3. Exact boundaries: capabilities/schemaHashes 16 vs 17, id/capability 64 vs 65, protocolVersion 1/65535 vs 0/65536/1.5/NaN
  const caps16 = Array.from({ length: EXTENSION_LIMITS.capabilities }, (_, k) => `cap-${String(k).padStart(2, '0')}`);
  const hashes16 = Array.from({ length: EXTENSION_LIMITS.schemaHashes }, (_, k) => k.toString(16).padStart(64, '0'));
  assert.equal(parseExtensionManifest(makeManifest(rng, { capabilities: caps16, schemaHashes: hashes16, id: 'a'.repeat(64), protocolVersion: 1 })).ok, true, `seed=0x${seed.toString(16)} tag=manifest-exact-max-min-ver`);
  assert.equal(parseExtensionManifest(makeManifest(rng, { capabilities: [`a${'b'.repeat(63)}`], protocolVersion: 65535 })).ok, true, `seed=0x${seed.toString(16)} tag=manifest-exact-cap64-max-ver`);

  assertRefusal(parseExtensionManifest(makeManifest(rng, { capabilities: [...caps16, 'cap-over'] })), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=manifest-caps-17`);
  assertRefusal(parseExtensionManifest(makeManifest(rng, { schemaHashes: [...hashes16, 'f'.repeat(64)] })), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=manifest-hashes-17`);
  assertRefusal(parseExtensionManifest(makeManifest(rng, { version: 2 })), 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=manifest-v2`);
  assertRefusal(parseExtensionManifest(makeManifest(rng, { coreApiVersion: 2 })), 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=manifest-coreapi-2`);

  for (const [label, mut] of [
    ['id-65', { id: 'a'.repeat(65) }],
    ['id-upper', { id: 'BadId' }],
    ['cap-65', { capabilities: [`a${'b'.repeat(64)}`] }],
    ['cap-dup', { capabilities: ['dup', 'dup'] }],
    ['hash-dup', { schemaHashes: ['a'.repeat(64), 'a'.repeat(64)] }],
    ['hash-upper', { schemaHashes: ['A'.repeat(64)] }],
    ['ver-0', { protocolVersion: 0 }],
    ['ver-65536', { protocolVersion: 65536 }],
    ['ver-frac', { protocolVersion: 1.5 }],
    ['ver-nan', { protocolVersion: Number.NaN }],
    ['bad-format', { format: 'other-extension' }],
    ['extra-key', { extra: 1 }],
  ]) {
    assertRefusal(parseExtensionManifest(makeManifest(rng, mut)), 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=manifest-bad-${label}`);
  }

  // 4. Hostile reflection: getters on object & inside arrays, throwing Proxy, non-plain proto, missing/symbol/__proto__ keys, sparse/decorated arrays (0 getter hits)
  let getterHits = 0;
  const base = makeManifest(rng, { capabilities: ['cap-a'], schemaHashes: ['a'.repeat(64)] });
  const getterObj = Object.defineProperty({ ...base }, 'id', { get() { getterHits++; return 'ext-a'; }, enumerable: true });
  const getterCapArr = ['cap-a'];
  Object.defineProperty(getterCapArr, '0', { get() { getterHits++; return 'cap-a'; }, enumerable: true });
  const sparseArr = new Array(2);
  sparseArr[0] = 'cap-a';
  const decoratedArr = ['cap-a'];
  decoratedArr.extraProp = 'evil';
  const symObj = { ...base, [Symbol('s')]: 1 };
  const missingKey = { ...base };
  delete missingKey.schemaHashes;
  const protoKeyObj = JSON.parse(JSON.stringify(base).replace(/\}$/, ',"__proto__":{"p":1}}'));
  const nonPlain = Object.assign(Object.create({ inherited: 1 }), base);
  const throwingProxy = new Proxy(base, {
    ownKeys() { throw new Error('SECRET_OWNKEYS'); },
    get() { throw new Error('SECRET_GET'); },
  });

  for (const [label, hostile] of [
    ['getter-obj', getterObj],
    ['getter-arr', { ...base, capabilities: getterCapArr }],
    ['sparse-arr', { ...base, capabilities: sparseArr }],
    ['decorated-arr', { ...base, capabilities: decoratedArr }],
    ['symbol-key', symObj],
    ['missing-key', missingKey],
    ['proto-key', protoKeyObj],
    ['non-plain', nonPlain],
    ['throwing-proxy', throwingProxy],
  ]) {
    const res = parseExtensionManifest(hostile);
    assertRefusal(res, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=manifest-hostile-${label}`);
    assert.equal(JSON.stringify(res.error).includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=manifest-hostile-${label}-no-leak`);
  }
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=manifest-getter-zero`);
});

test('PBT: createExtensionRegistry multi-seed negotiation, lifecycle, proposal sandboxing, exact limits, concurrency, and retirement', async () => {
  const seeds = [0xe7020001, 0xe7020002];
  const seedsLabel = `seeds=[${seeds.map(s => `0x${s.toString(16)}`).join(',')}]`;

  let negotiateOkHits = 0;
  let negotiateOrderChecked = 0;
  let negotiateUnknownProviderHits = 0;
  let negotiateWrongVersionHits = 0;
  let negotiateSchemaDriftHits = 0;
  let negotiateDupIdHits = 0;
  let proposeOkHits = 0;
  let proposeLockedInitHits = 0;
  let proposeUnsupportedNoValidatorHits = 0;
  let proposeUndeclaredSchemaHits = 0;
  let proposeExactLimitHits = 0;
  let proposeIntegrityHits = 0;
  let readTradeValidChainHits = 0;
  let readTradeMismatchRefusedHits = 0;
  let readTradeDetachedHits = 0;
  let generationRetireHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    const allCaps = Array.from({ length: 12 }, (_, k) => `cap.${k}`);
    const moduleCount = 5;
    const manifests = [];
    for (let i = 0; i < moduleCount; i++) {
      manifests.push(makeManifest(rng, {
        id: `ext-${i}-${rng.id(2, 6)}`,
        protocolVersion: rng.nextInt(1, 50),
        capabilities: rng.shuffle(allCaps).slice(0, rng.nextInt(1, 4)),
        schemaHashes: [rng.hex(32), rng.hex(32)],
      }));
    }

    let currentGen = 1;
    const disposeCounts = new Map();
    const capturedContexts = new Map();
    const initFailIdx = moduleCount - 1;
    const noValidatorIdx = moduleCount - 2;
    const singleDisposeIdx = moduleCount - 3;

    const entries = manifests.map((m, idx) => ({
      instance: {
        manifest: m,
        async initialize(ctx, signal) {
          capturedContexts.set(m.id, { ctx, signal });
          if (idx === initFailIdx) {
            return { ok: false, error: { code: 'UNAVAILABLE', message: 'SECRET_INIT_DETAIL' } };
          }
          // Calling proposeIntent while phase === 'initializing' MUST fail LOCKED
          const b = makeTradeBinding(rng);
          const early = ctx.proposeIntent(b, { probe: true });
          assertRefusal(early, 'LOCKED', `seed=0x${seed.toString(16)} tag=ext-init-early-propose-${idx}`);
          proposeLockedInitHits++;
          return { ok: true, value: undefined };
        },
        async dispose() {
          disposeCounts.set(m.id, (disposeCounts.get(m.id) ?? 0) + 1);
        },
      },
      ...(idx === noValidatorIdx
        ? {}
        : {
            validateProposal: (_binding, input) => {
              if (input && typeof input === 'object' && input.__forceUndeclaredSchema === true) {
                return { ok: true, value: { schemaHash: '0'.repeat(64), value: input } };
              }
              if (input && typeof input === 'object' && input.__forceValidatorError === true) {
                return { ok: false, error: new Error('SECRET_VALIDATOR_FAIL') };
              }
              return { ok: true, value: { schemaHash: m.schemaHashes[0], value: input } };
            },
          }),
    }));

    const regRes = createExtensionRegistry({
      entries,
      registeredCapabilities: allCaps,
      generation: 1,
      isCurrent: g => g === currentGen,
    });
    assert.equal(regRes.ok, true, `seed=0x${seed.toString(16)} tag=ext-reg-create`);
    const reg = regRes.value;

    try {
      // 1. Randomized negotiation permutation invariance + lexicographical id sorting
      for (let i = 0; i < 20; i++) {
        const tag = `seed=0x${seed.toString(16)} tag=ext-neg-${i}`;
        const subset = rng.shuffle(manifests).slice(0, rng.nextInt(0, moduleCount));
        const shuffled = subset.map(m => ({
          ...m,
          capabilities: rng.shuffle(m.capabilities),
          schemaHashes: rng.shuffle(m.schemaHashes),
        }));
        const neg = reg.negotiate(shuffled);
        assert.equal(neg.ok, true, `${tag}: negotiate valid subset succeeds`);
        assertDeepFrozen(neg, tag);
        const ids = neg.value.map(x => x.id);
        const sortedIds = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        assert.deepEqual(ids, sortedIds, `${tag}: negotiated set sorted by id`);
        negotiateOkHits++;
        negotiateOrderChecked++;
      }

      // Negotiation refusals: duplicate id, unknown provider, wrong protocolVersion, schemaHashes drift
      assertRefusal(reg.negotiate([manifests[0], manifests[0]]), 'CONFLICT', `seed=0x${seed.toString(16)} tag=ext-neg-dup`);
      negotiateDupIdHits++;

      assertRefusal(reg.negotiate([makeManifest(rng, { id: 'unknown-ext', capabilities: [allCaps[0]] })]), 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=ext-neg-unknown`);
      negotiateUnknownProviderHits++;

      assertRefusal(reg.negotiate([{ ...manifests[0], protocolVersion: manifests[0].protocolVersion + 1 }]), 'UNSUPPORTED_VERSION', `seed=0x${seed.toString(16)} tag=ext-neg-wrong-ver`);
      negotiateWrongVersionHits++;

      assertRefusal(reg.negotiate([{ ...manifests[0], schemaHashes: [rng.hex(32)] }]), 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=ext-neg-schema-drift`);
      negotiateSchemaDriftHits++;

      // 2. Host ports with randomized bindings, non-null chain observations, and mutation checks
      const primaryBinding = makeTradeBinding(rng);
      const primaryChain = makeChainObservation(rng, primaryBinding);
      let nextHostReturn = { ok: true, value: 'intent-id-001' };
      let hostProposeCalls = 0;
      let lastHostPayload = null;
      const mutableView = {
        binding: { ...primaryBinding },
        chain: primaryChain,
        chainHealth: 'fresh',
        pendingIntentIds: [makeIntentId(1)],
        fiatClaim: 'none',
        walletGeneration: 1,
      };
      const hostContext = {
        readTrade(b) {
          if (b.tradeId === 'ff'.repeat(32)) {
            return { ...mutableView, binding: makeTradeBinding(rng, { tradeId: 'ee'.repeat(32) }) };
          }
          if (b.tradeId === 'dd'.repeat(32)) {
            return { ...mutableView, binding: b, chain: makeChainObservation(rng, makeTradeBinding(rng, { tradeId: 'cc'.repeat(32) })) };
          }
          if (b.tradeId === primaryBinding.tradeId) return mutableView;
          return {
            binding: b,
            chain: makeChainObservation(rng, b),
            chainHealth: 'fresh',
            pendingIntentIds: [],
            fiatClaim: 'none',
            walletGeneration: 0,
          };
        },
        proposeIntent(_b, payload) {
          hostProposeCalls++;
          lastHostPayload = payload;
          return nextHostReturn;
        },
      };

      // Failing initialization returns sanitized UNAVAILABLE, disposes once, and excludes module from resolve & negotiate
      const failFacade = reg.resolve(manifests[initFailIdx].id, manifests[initFailIdx].protocolVersion);
      assert.ok(failFacade !== null, `seed=0x${seed.toString(16)} tag=ext-fail-resolve`);
      const failInit = await failFacade.initialize(hostContext, new AbortController().signal);
      assertRefusal(failInit, 'UNAVAILABLE', `seed=0x${seed.toString(16)} tag=ext-fail-init`, false);
      assert.equal(JSON.stringify(failInit.error).includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=ext-fail-init-sanitized`);
      assert.equal(reg.resolve(manifests[initFailIdx].id, manifests[initFailIdx].protocolVersion), null, `seed=0x${seed.toString(16)} tag=ext-fail-excluded`);
      assertRefusal(reg.negotiate([manifests[initFailIdx]]), 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=ext-fail-neg-excluded`);

      // Ready module without validator -> UNSUPPORTED_PROVIDER on proposeIntent (zero host calls)
      const noValFacade = reg.resolve(manifests[noValidatorIdx].id, manifests[noValidatorIdx].protocolVersion);
      assert.ok(noValFacade !== null, `seed=0x${seed.toString(16)} tag=ext-noval-resolve`);
      const noValInit = await noValFacade.initialize(hostContext, new AbortController().signal);
      assert.equal(noValInit.ok, true, `seed=0x${seed.toString(16)} tag=ext-noval-init`);
      const hostCallsBeforeNoVal = hostProposeCalls;
      const noValRes = capturedContexts.get(manifests[noValidatorIdx].id).ctx.proposeIntent(primaryBinding, { ok: 1 });
      assertRefusal(noValRes, 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=ext-noval-propose`);
      assert.equal(hostProposeCalls, hostCallsBeforeNoVal, `seed=0x${seed.toString(16)} tag=ext-noval-zero-host-calls`);
      proposeUnsupportedNoValidatorHits++;

      // Primary ready module: randomized proposals + TradeView detachment + chain mismatch + exact snapshotProposal N vs N+1 limits
      const readyFacade = reg.resolve(manifests[0].id, manifests[0].protocolVersion);
      assert.ok(readyFacade !== null, `seed=0x${seed.toString(16)} tag=ext-ready-resolve`);
      const readyInit = await readyFacade.initialize(hostContext, new AbortController().signal);
      assert.equal(readyInit.ok, true, `seed=0x${seed.toString(16)} tag=ext-ready-init`);
      // Idempotent second initialize when already ready
      const readyInit2 = await readyFacade.initialize(hostContext, new AbortController().signal);
      assert.equal(readyInit2.ok, true, `seed=0x${seed.toString(16)} tag=ext-ready-init-idem`);

      const { ctx, signal: modSignal } = capturedContexts.get(manifests[0].id);
      assert.equal(modSignal.aborted, false, `seed=0x${seed.toString(16)} tag=ext-ready-signal-live`);

      // Valid TradeView with non-null chain + detachment check
      const tvOk = ctx.readTrade(primaryBinding);
      assert.ok(tvOk !== null, `seed=0x${seed.toString(16)} tag=ext-read-valid-chain`);
      assertDeepFrozen(tvOk, `seed=0x${seed.toString(16)} tag=ext-read-frozen`);
      assert.equal(tvOk.chain.anchor.hash, primaryChain.anchor.hash, `seed=0x${seed.toString(16)} tag=ext-read-chain-preserved`);
      mutableView.pendingIntentIds.push(makeIntentId(2));
      assert.equal(tvOk.pendingIntentIds.length, 1, `seed=0x${seed.toString(16)} tag=ext-read-detached`);
      mutableView.pendingIntentIds.pop();
      readTradeValidChainHits++;
      readTradeDetachedHits++;

      // Mismatched TradeView binding AND mismatched chain.binding both return null
      assert.equal(ctx.readTrade(makeTradeBinding(rng, { tradeId: 'ff'.repeat(32) })), null, `seed=0x${seed.toString(16)} tag=ext-read-binding-mismatch`);
      assert.equal(ctx.readTrade(makeTradeBinding(rng, { tradeId: 'dd'.repeat(32) })), null, `seed=0x${seed.toString(16)} tag=ext-read-chain-mismatch`);
      readTradeMismatchRefusedHits++;

      // 20 randomized proposals: verify frozen host payload, null prototype on object values, exact schemaHash, and caller-mutation detachment
      for (let p = 0; p < 20; p++) {
        const pTag = `seed=0x${seed.toString(16)} tag=ext-rand-prop-${p}`;
        const prop = p === 0 ? Object.assign(Object.create(null), { nullProto: true }) : makeRandomProposal(rng);
        nextHostReturn = { ok: true, value: `intent-${seed.toString(16)}-${p}` };
        const callsBefore = hostProposeCalls;
        lastHostPayload = null;
        const pRes = ctx.proposeIntent(primaryBinding, prop);
        assert.equal(pRes.ok, true, `${pTag}: randomized proposal succeeds`);
        assert.equal(pRes.value, `intent-${seed.toString(16)}-${p}`, `${pTag}: proposal returns core id`);
        assert.equal(hostProposeCalls, callsBefore + 1, `${pTag}: host proposeIntent invoked once`);
        assert.ok(lastHostPayload !== null, `${pTag}: host received payload`);
        assertDeepFrozen(lastHostPayload, `${pTag}: host payload deep-frozen`);
        assert.equal(lastHostPayload.schemaHash, manifests[0].schemaHashes[0], `${pTag}: host payload schemaHash matches`);
        if (prop !== null && typeof prop === 'object' && !Array.isArray(prop)) {
          assert.equal(Object.getPrototypeOf(lastHostPayload.value), null, `${pTag}: detached object payload has null prototype`);
          prop.mutatedAfterCall = 'evil';
          assert.equal(lastHostPayload.value.mutatedAfterCall, undefined, `${pTag}: host payload detached from caller mutation`);
        } else if (Array.isArray(prop)) {
          const origLen = prop.length;
          prop.push('mutated-after-call');
          assert.equal(lastHostPayload.value.length, origLen, `${pTag}: host array payload detached from caller mutation`);
        }
        proposeOkHits++;
      }

      // Undeclared schemaHash & sanitized validator error (zero host calls) + host error sanitization
      const callsBeforeUndec = hostProposeCalls;
      assertRefusal(ctx.proposeIntent(primaryBinding, { __forceUndeclaredSchema: true }), 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=ext-undeclared-schema`);
      assert.equal(hostProposeCalls, callsBeforeUndec, `seed=0x${seed.toString(16)} tag=ext-undeclared-zero-host-calls`);
      proposeUndeclaredSchemaHits++;

      const callsBeforeValErr = hostProposeCalls;
      const valErrRes = ctx.proposeIntent(primaryBinding, { __forceValidatorError: true });
      assertRefusal(valErrRes, 'UNAVAILABLE', `seed=0x${seed.toString(16)} tag=ext-validator-err`, false);
      assert.equal(JSON.stringify(valErrRes.error).includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=ext-validator-err-sanitized`);
      assert.equal(hostProposeCalls, callsBeforeValErr, `seed=0x${seed.toString(16)} tag=ext-validator-err-zero-host-calls`);

      nextHostReturn = { ok: false, error: new Error('SECRET_HOST_PROPOSE_FAIL') };
      const hostErrRes = ctx.proposeIntent(primaryBinding, { a: 1 });
      assertRefusal(hostErrRes, 'UNAVAILABLE', `seed=0x${seed.toString(16)} tag=ext-host-err`, false);
      assert.equal(JSON.stringify(hostErrRes.error).includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=ext-host-err-sanitized`);

      // Malformed CoreResult & invalid core return ID -> INTEGRITY_FAILURE
      for (const [label, badRet] of [
        ['bad-id-spaces', { ok: true, value: 'bad id with spaces!' }],
        ['empty-id', { ok: true, value: '' }],
        ['non-string-id', { ok: true, value: 42 }],
        ['malformed-result-shape', { ok: 'yes', value: 'id' }],
      ]) {
        nextHostReturn = badRet;
        assertRefusal(ctx.proposeIntent(primaryBinding, { a: 1 }), 'INTEGRITY_FAILURE', `seed=0x${seed.toString(16)} tag=ext-integrity-${label}`);
      }
      proposeIntegrityHits++;
      nextHostReturn = { ok: true, value: 'intent-exact-ok' };

      // Exact snapshotProposal N vs N+1 limits (and zero host calls on every refusal):
      // Depth: 16 nested arrays around leaf (leaf at depth 16) passes; 17 fails LIMIT_EXCEEDED
      let depth16 = 1;
      for (let d = 0; d < EXTENSION_LIMITS.proposalDepth; d++) depth16 = [depth16];
      assert.equal(ctx.proposeIntent(primaryBinding, depth16).ok, true, `seed=0x${seed.toString(16)} tag=ext-depth-16-pass`);
      const callsBeforeDepth17 = hostProposeCalls;
      assertRefusal(ctx.proposeIntent(primaryBinding, [depth16]), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=ext-depth-17-fail`);
      assert.equal(hostProposeCalls, callsBeforeDepth17, `seed=0x${seed.toString(16)} tag=ext-depth-17-zero-host-calls`);

      // Bytes (ASCII): {"a":"..."} overhead = 8 -> 65528 passes (exact 65536 bytes), 65529 fails (65537 bytes, catching manifest.ts:90!)
      const asciiExact = { a: 'x'.repeat(EXTENSION_LIMITS.proposalBytes - 8) };
      assert.equal(utf8.encode(JSON.stringify(asciiExact)).byteLength, EXTENSION_LIMITS.proposalBytes, `seed=0x${seed.toString(16)} tag=ext-bytes-ascii-len`);
      assert.equal(ctx.proposeIntent(primaryBinding, asciiExact).ok, true, `seed=0x${seed.toString(16)} tag=ext-bytes-ascii-65536-pass`);
      const callsBeforeAsciiOver = hostProposeCalls;
      assertRefusal(ctx.proposeIntent(primaryBinding, { a: 'x'.repeat(EXTENSION_LIMITS.proposalBytes - 7) }), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=ext-bytes-ascii-65537-fail`);
      assert.equal(hostProposeCalls, callsBeforeAsciiOver, `seed=0x${seed.toString(16)} tag=ext-bytes-ascii-zero-host-calls`);

      // Bytes (Multi-byte UTF-8 '€' = 1 UTF-16 unit, 3 UTF-8 bytes -> bypasses units check and catches manifest.ts:90!)
      const euroPass = { a: '€'.repeat(21_842) };
      const euroFail = { a: '€'.repeat(21_843) };
      assert.ok(utf8.encode(JSON.stringify(euroPass)).byteLength <= EXTENSION_LIMITS.proposalBytes, `seed=0x${seed.toString(16)} tag=ext-bytes-utf8-pass-len`);
      assert.ok(utf8.encode(JSON.stringify(euroFail)).byteLength > EXTENSION_LIMITS.proposalBytes, `seed=0x${seed.toString(16)} tag=ext-bytes-utf8-fail-len`);
      assert.equal(ctx.proposeIntent(primaryBinding, euroPass).ok, true, `seed=0x${seed.toString(16)} tag=ext-bytes-utf8-pass`);
      const callsBeforeEuroFail = hostProposeCalls;
      assertRefusal(ctx.proposeIntent(primaryBinding, euroFail), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=ext-bytes-utf8-fail`);
      assert.equal(hostProposeCalls, callsBeforeEuroFail, `seed=0x${seed.toString(16)} tag=ext-bytes-utf8-zero-host-calls`);

      // Node count: 4096 nodes (1 array + 4095 leaves) passes vs 4097 fails LIMIT_EXCEEDED
      assert.equal(ctx.proposeIntent(primaryBinding, Array(4095).fill(0)).ok, true, `seed=0x${seed.toString(16)} tag=ext-nodes-4096-pass`);
      const callsBeforeNodesOver = hostProposeCalls;
      assertRefusal(ctx.proposeIntent(primaryBinding, Array(4096).fill(0)), 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=ext-nodes-4097-fail`);
      assert.equal(hostProposeCalls, callsBeforeNodesOver, `seed=0x${seed.toString(16)} tag=ext-nodes-zero-host-calls`);
      proposeExactLimitHits++;

      // Non-JSON / hostile proposal values + getter trap + throwing Proxy -> INVALID_INPUT (0 getter hits, 0 host calls)
      let propGetterHits = 0;
      const getterProp = Object.defineProperty({}, 'secret', { get() { propGetterHits++; return 'SECRET'; }, enumerable: true });
      const throwingPropProxy = new Proxy({ a: 1 }, { ownKeys() { throw new Error('SECRET_PROP_PROXY'); }, get() { throw new Error('SECRET_PROP_PROXY'); } });
      const cyclic = {};
      cyclic.self = cyclic;
      const callsBeforeHostileProps = hostProposeCalls;
      for (const [label, badVal] of [
        ['nan', Number.NaN],
        ['inf', Number.POSITIVE_INFINITY],
        ['undef', undefined],
        ['bigint', 1n],
        ['fn', () => {}],
        ['date', new Date()],
        ['map', new Map()],
        ['cycle', cyclic],
        ['getter-trap', getterProp],
        ['throwing-proxy', throwingPropProxy],
      ]) {
        const res = ctx.proposeIntent(primaryBinding, badVal);
        assertRefusal(res, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=ext-bad-prop-${label}`);
        assert.equal(JSON.stringify(res.error).includes('SECRET'), false, `seed=0x${seed.toString(16)} tag=ext-bad-prop-${label}-no-leak`);
      }
      assert.equal(propGetterHits, 0, `seed=0x${seed.toString(16)} tag=ext-prop-getter-zero`);
      assert.equal(hostProposeCalls, callsBeforeHostileProps, `seed=0x${seed.toString(16)} tag=ext-bad-props-zero-host-calls`);

      // __proto__ becomes an inert own property on a null-prototype frozen object; Object.prototype stays unpolluted
      const protoProp = JSON.parse('{"__proto__":{"polluted":true}}');
      lastHostPayload = null;
      assert.equal(ctx.proposeIntent(primaryBinding, protoProp).ok, true, `seed=0x${seed.toString(16)} tag=ext-proto-prop-inert`);
      assert.equal(Object.getPrototypeOf(lastHostPayload.value), null, `seed=0x${seed.toString(16)} tag=ext-proto-prop-null-proto`);
      assert.equal(({}).polluted, undefined, `seed=0x${seed.toString(16)} tag=ext-object-proto-unpolluted`);

      // Single-module facade.dispose() isolates disposal to that module; peer ready module stays active!
      const singleFacade = reg.resolve(manifests[singleDisposeIdx].id, manifests[singleDisposeIdx].protocolVersion);
      assert.ok(singleFacade !== null, `seed=0x${seed.toString(16)} tag=ext-single-resolve`);
      assert.equal((await singleFacade.initialize(hostContext, new AbortController().signal)).ok, true, `seed=0x${seed.toString(16)} tag=ext-single-init`);
      await singleFacade.dispose();
      assert.equal(disposeCounts.get(manifests[singleDisposeIdx].id), 1, `seed=0x${seed.toString(16)} tag=ext-single-disposed-once`);
      assert.equal(reg.resolve(manifests[singleDisposeIdx].id, manifests[singleDisposeIdx].protocolVersion), null, `seed=0x${seed.toString(16)} tag=ext-single-removed`);
      assert.equal(ctx.proposeIntent(primaryBinding, { peerAlive: true }).ok, true, `seed=0x${seed.toString(16)} tag=ext-peer-still-alive`);

      // Generation retirement revokes live registry, aborts signal, disposes all remaining modules exactly once
      currentGen = 2;
      assert.equal(reg.resolve(manifests[0].id, manifests[0].protocolVersion), null, `seed=0x${seed.toString(16)} tag=ext-retire-resolve`);
      assertRefusal(reg.negotiate([manifests[0]]), 'LOCKED', `seed=0x${seed.toString(16)} tag=ext-retire-neg`);
      assertRefusal(ctx.proposeIntent(primaryBinding, { after: true }), 'LOCKED', `seed=0x${seed.toString(16)} tag=ext-retire-propose`);
      assert.equal(ctx.readTrade(primaryBinding), null, `seed=0x${seed.toString(16)} tag=ext-retire-read`);
      assert.equal(modSignal.aborted, true, `seed=0x${seed.toString(16)} tag=ext-retire-signal-aborted`);
      await reg.disposeAll();
      // Every single registered module must have been disposed EXACTLY ONCE (never 0, never >= 2)
      for (const m of manifests) {
        assert.equal(disposeCounts.get(m.id), 1, `seed=0x${seed.toString(16)} tag=ext-disposed-exactly-once-${m.id}`);
      }
      generationRetireHits++;
    } finally {
      await reg.disposeAll();
    }
  }

  // Dedicated exact caps, concurrency, AbortSignal, throwing/non-undefined init, multi-version registration, throwing isCurrent, pendingIntentIds cap
  {
    const tag = 'seed=0xe7029999 tag=ext-caps-lifecycle';
    const rng = createPrng(0xe7029999);
    const noopHost = {
      readTrade: () => null,
      proposeIntent: () => ({ ok: true, value: 'id-1' }),
    };

    // 1. Exact caps: registrations 64 vs 65, registeredCapabilities 256 vs 257, negotiate modules 16 vs 17
    const caps256 = Array.from({ length: 256 }, (_, k) => `c${k}`);
    const mkEntry = (id, ver = 1, cap = 'c0') => ({
      instance: {
        manifest: makeManifest(rng, { id, protocolVersion: ver, capabilities: [cap], schemaHashes: ['a'.repeat(64)] }),
        async initialize() { return { ok: true, value: undefined }; },
        async dispose() {},
      },
    });
    const entries64 = Array.from({ length: EXTENSION_LIMITS.registrations }, (_, k) => mkEntry(`reg-${k}`));
    const reg64 = createExtensionRegistry({ entries: entries64, registeredCapabilities: caps256 });
    assert.equal(reg64.ok, true, `${tag}: exact 64 registrations & 256 caps succeed`);
    try {
      const mods16 = entries64.slice(0, EXTENSION_LIMITS.modules).map(e => e.instance.manifest);
      const mods17 = entries64.slice(0, EXTENSION_LIMITS.modules + 1).map(e => e.instance.manifest);
      assert.equal(reg64.value.negotiate(mods16).ok, true, `${tag}: negotiate 16 modules succeeds`);
      assertRefusal(reg64.value.negotiate(mods17), 'LIMIT_EXCEEDED', `${tag}: negotiate 17 modules fails LIMIT_EXCEEDED`);
    } finally {
      await reg64.value.disposeAll();
    }

    assertRefusal(createExtensionRegistry({ entries: [...entries64, mkEntry('reg-65')], registeredCapabilities: caps256 }), 'LIMIT_EXCEEDED', `${tag}: 65 registrations fails LIMIT_EXCEEDED`);
    assertRefusal(createExtensionRegistry({ entries: [], registeredCapabilities: [...caps256, 'c256'] }), 'LIMIT_EXCEEDED', `${tag}: 257 registeredCapabilities fails LIMIT_EXCEEDED`);

    // 2. Duplicate (id, protocolVersion) -> CONFLICT vs same id with distinct protocolVersion -> ALLOWED
    const dupSameVer = createExtensionRegistry({ entries: [mkEntry('same-id', 1), mkEntry('same-id', 1)], registeredCapabilities: ['c0'] });
    assertRefusal(dupSameVer, 'CONFLICT', `${tag}: duplicate (id, protocolVersion) fails CONFLICT`);
    const sameIdDiffVer = createExtensionRegistry({ entries: [mkEntry('same-id', 1), mkEntry('same-id', 2)], registeredCapabilities: ['c0'] });
    assert.equal(sameIdDiffVer.ok, true, `${tag}: same id with distinct protocolVersion allowed`);
    await sameIdDiffVer.value.disposeAll();

    // 3. Concurrency (phase === 'initializing' -> CONFLICT), pre-aborted & mid-flight AbortSignal (CANCELLED), forged/throwing AbortSignal (INVALID_INPUT), throwing init (UNAVAILABLE), non-undefined init value (INTEGRITY_FAILURE), pendingIntentIds 1024 vs 1025 & duplicates
    const gate = deferred();
    const mConc = makeManifest(rng, { id: 'conc-ext', protocolVersion: 1, capabilities: ['c0'], schemaHashes: ['a'.repeat(64)] });
    const mAbort = makeManifest(rng, { id: 'abort-ext', protocolVersion: 1, capabilities: ['c0'], schemaHashes: ['a'.repeat(64)] });
    const mThrow = makeManifest(rng, { id: 'throw-ext', protocolVersion: 1, capabilities: ['c0'], schemaHashes: ['a'.repeat(64)] });
    const mBadVal = makeManifest(rng, { id: 'badval-ext', protocolVersion: 1, capabilities: ['c0'], schemaHashes: ['a'.repeat(64)] });
    const abortGate = deferred();
    let concCtx = null;

    const regLife = createExtensionRegistry({
      registeredCapabilities: ['c0'],
      entries: [
        { instance: { manifest: mConc, async initialize(c) { concCtx = c; await gate.promise; return { ok: true, value: undefined }; }, async dispose() {} } },
        { instance: { manifest: mAbort, async initialize() { await abortGate.promise; return { ok: true, value: undefined }; }, async dispose() {} } },
        { instance: { manifest: mThrow, async initialize() { throw new Error('SECRET_INIT_THROW'); }, async dispose() {} } },
        { instance: { manifest: mBadVal, async initialize() { return { ok: true, value: 'unexpected-non-undefined' }; }, async dispose() {} } },
      ],
    });
    assert.equal(regLife.ok, true, `${tag}: lifecycle reg create`);
    try {
      const fConc = regLife.value.resolve(mConc.id, 1);
      assert.ok(fConc !== null, `${tag}: fConc resolved`);
      // Pre-aborted & forged/throwing AbortSignal
      const preAc = new AbortController();
      preAc.abort();
      assertRefusal(await fConc.initialize(noopHost, preAc.signal), 'CANCELLED', `${tag}: pre-aborted init CANCELLED`);
      assertRefusal(await fConc.initialize(noopHost, {}), 'INVALID_INPUT', `${tag}: forged signal INVALID_INPUT`);
      assertRefusal(await fConc.initialize(noopHost, new Proxy(new AbortController().signal, { get() { throw new Error('SECRET_SIG'); } })), 'INVALID_INPUT', `${tag}: throwing proxy signal INVALID_INPUT`);

      // Concurrent initialize -> CONFLICT while first is initializing
      const p1 = fConc.initialize({
        readTrade(b) {
          if (b.tradeId === '11'.repeat(32)) return { binding: b, chain: null, chainHealth: 'fresh', pendingIntentIds: Array.from({ length: 1024 }, (_, k) => makeIntentId(k)), fiatClaim: 'none', walletGeneration: 0 };
          if (b.tradeId === '22'.repeat(32)) return { binding: b, chain: null, chainHealth: 'fresh', pendingIntentIds: Array.from({ length: 1025 }, (_, k) => makeIntentId(k)), fiatClaim: 'none', walletGeneration: 0 };
          return { binding: b, chain: null, chainHealth: 'fresh', pendingIntentIds: [makeIntentId(99), makeIntentId(99)], fiatClaim: 'none', walletGeneration: 0 };
        },
        proposeIntent: () => ({ ok: true, value: 'ok' }),
      }, new AbortController().signal);
      await Promise.resolve();
      assertRefusal(await fConc.initialize(noopHost, new AbortController().signal), 'CONFLICT', `${tag}: concurrent init CONFLICT`);
      gate.resolve();
      assert.equal((await p1).ok, true, `${tag}: first init succeeds`);

      // pendingIntentIds exact 1024 pass vs 1025 & duplicates fail (readTrade -> null)
      assert.ok(concCtx.readTrade(makeTradeBinding(rng, { tradeId: '11'.repeat(32) })) !== null, `${tag}: 1024 pendingIntentIds passes`);
      assert.equal(concCtx.readTrade(makeTradeBinding(rng, { tradeId: '22'.repeat(32) })), null, `${tag}: 1025 pendingIntentIds rejected`);
      assert.equal(concCtx.readTrade(makeTradeBinding(rng, { tradeId: '33'.repeat(32) })), null, `${tag}: duplicate pendingIntentIds rejected`);

      // Mid-flight AbortSignal -> CANCELLED + disposed
      const fAbort = regLife.value.resolve(mAbort.id, 1);
      assert.ok(fAbort !== null, `${tag}: fAbort resolved`);
      const midAc = new AbortController();
      const pAbort = fAbort.initialize(noopHost, midAc.signal);
      await Promise.resolve();
      midAc.abort();
      assertRefusal(await pAbort, 'CANCELLED', `${tag}: mid-flight abort CANCELLED`);
      abortGate.resolve();
      assert.equal(regLife.value.resolve(mAbort.id, 1), null, `${tag}: aborted module disposed`);

      // Throwing initialize -> UNAVAILABLE (no secret leak); non-undefined value -> INTEGRITY_FAILURE
      const fThrow = regLife.value.resolve(mThrow.id, 1);
      assert.ok(fThrow !== null, `${tag}: fThrow resolved`);
      const rThrow = await fThrow.initialize(noopHost, new AbortController().signal);
      assertRefusal(rThrow, 'UNAVAILABLE', `${tag}: throwing init UNAVAILABLE`);
      assert.equal(JSON.stringify(rThrow.error).includes('SECRET'), false, `${tag}: throwing init sanitized`);

      const fBadVal = regLife.value.resolve(mBadVal.id, 1);
      assert.ok(fBadVal !== null, `${tag}: fBadVal resolved`);
      assertRefusal(await fBadVal.initialize(noopHost, new AbortController().signal), 'INTEGRITY_FAILURE', `${tag}: non-undefined init value INTEGRITY_FAILURE`);
    } finally {
      await regLife.value.disposeAll();
    }

    // 4. Throwing / non-boolean isCurrent permanently retires registry -> LOCKED
    for (const [label, fn] of [['throws', () => { throw new Error('SECRET_CUR'); }], ['truthy-non-bool', () => 1]]) {
      const rIc = createExtensionRegistry({ entries: [mkEntry('ic-ext', 1)], registeredCapabilities: ['c0'], isCurrent: fn });
      assert.equal(rIc.ok, true, `${tag}: isCurrent-${label}-create`);
      try {
        assertRefusal(rIc.value.negotiate([]), 'LOCKED', `${tag}: isCurrent-${label}-locked`);
      } finally {
        await rIc.value.disposeAll();
      }
    }
  }

  assert.equal(negotiateOkHits, 40, `${seedsLabel} tag=cov-ext-neg-ok`);
  assert.equal(negotiateOrderChecked, 40, `${seedsLabel} tag=cov-ext-neg-order`);
  assert.equal(negotiateUnknownProviderHits, 2, `${seedsLabel} tag=cov-ext-neg-unknown`);
  assert.equal(negotiateWrongVersionHits, 2, `${seedsLabel} tag=cov-ext-neg-wrong-ver`);
  assert.equal(negotiateSchemaDriftHits, 2, `${seedsLabel} tag=cov-ext-neg-schema-drift`);
  assert.equal(negotiateDupIdHits, 2, `${seedsLabel} tag=cov-ext-neg-dup`);
  assert.equal(proposeOkHits, 40, `${seedsLabel} tag=cov-ext-propose-ok`);
  assert.ok(proposeLockedInitHits >= 6, `${seedsLabel} tag=cov-ext-propose-locked-init`);
  assert.equal(proposeUnsupportedNoValidatorHits, 2, `${seedsLabel} tag=cov-ext-propose-no-val`);
  assert.equal(proposeUndeclaredSchemaHits, 2, `${seedsLabel} tag=cov-ext-propose-undeclared`);
  assert.equal(proposeExactLimitHits, 2, `${seedsLabel} tag=cov-ext-propose-exact-limits`);
  assert.equal(proposeIntegrityHits, 2, `${seedsLabel} tag=cov-ext-propose-integrity`);
  assert.equal(readTradeValidChainHits, 2, `${seedsLabel} tag=cov-ext-read-chain`);
  assert.equal(readTradeMismatchRefusedHits, 2, `${seedsLabel} tag=cov-ext-read-mismatch`);
  assert.equal(readTradeDetachedHits, 2, `${seedsLabel} tag=cov-ext-read-detached`);
  assert.equal(generationRetireHits, 2, `${seedsLabel} tag=cov-ext-gen-retire`);
});
