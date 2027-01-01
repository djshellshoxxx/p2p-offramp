import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTENSION_LIMITS,
  createExtensionRegistry,
  parseExtensionManifest,
} from '../index.ts';
import { encodeBase64url } from '../../schemas/index.ts';

function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  const bytes = len => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = byteLen => Array.from(bytes(byteLen), b => b.toString(16).padStart(2, '0')).join('');
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { nextU32, nextInt, pick, bytes, hex, shuffle };
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

function makeManifest(rng, overrides = {}) {
  const capCount = rng.nextInt(0, 5);
  const caps = Array.from({ length: capCount }, (_, k) => `cap.${rng.nextInt(0, 99)}.v${k}`);
  const uniqueCaps = [...new Set(caps)];
  const hashCount = rng.nextInt(0, 4);
  const hashes = Array.from({ length: hashCount }, () => rng.hex(32));
  return {
    format: 'p2p-offramp-extension',
    version: 1,
    id: `ext-${rng.nextInt(1, 9999)}`,
    protocolVersion: rng.nextInt(1, 65_535),
    coreApiVersion: 1,
    capabilities: uniqueCaps,
    schemaHashes: [...new Set(hashes)],
    ...overrides,
  };
}

function makeTradeBinding(rng) {
  return {
    chain: rng.pick(['evm', 'solana']),
    networkId: `net-${rng.nextInt(1, 5)}`,
    deploymentId: `dep-${rng.nextInt(1, 5)}`,
    tradeId: rng.hex(32),
  };
}

test('PBT: parseExtensionManifest canonicalization, permutation invariance, exact limits, and hostile reflection', () => {
  const seed = 0xe7100001;
  const rng = createPrng(seed);
  let getterHits = 0;

  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=manifest-${i}`;
    const raw = makeManifest(rng);
    const parsed = parseExtensionManifest(raw);
    assert.equal(parsed.ok, true, `${tag}: valid manifest parses`);
    assertDeepFrozen(parsed, tag);

    // Permutation invariance + idempotence on capabilities & schemaHashes
    const permuted = {
      ...raw,
      capabilities: rng.shuffle(raw.capabilities),
      schemaHashes: rng.shuffle(raw.schemaHashes),
    };
    const parsedPerm = parseExtensionManifest(permuted);
    assert.equal(parsedPerm.ok, true, `${tag}: permuted parses`);
    assert.deepEqual(parsedPerm.value, parsed.value, `${tag}: permutation invariance`);
    const parsedIdem = parseExtensionManifest({ ...parsed.value, capabilities: [...parsed.value.capabilities], schemaHashes: [...parsed.value.schemaHashes] });
    assert.equal(parsedIdem.ok, true, `${tag}: idempotence parses`);
    assert.deepEqual(parsedIdem.value, parsed.value, `${tag}: idempotence`);

    // Strictly ascending default sort order
    for (let k = 1; k < parsed.value.capabilities.length; k++) {
      assert.equal(parsed.value.capabilities[k - 1] < parsed.value.capabilities[k], true, `${tag}: sorted capabilities`);
    }
    for (let k = 1; k < parsed.value.schemaHashes.length; k++) {
      assert.equal(parsed.value.schemaHashes[k - 1] < parsed.value.schemaHashes[k], true, `${tag}: sorted schemaHashes`);
    }

    // Duplicate capability or schemaHash refused
    if (raw.capabilities.length > 0) {
      const dupCap = parseExtensionManifest({ ...raw, capabilities: [...raw.capabilities, raw.capabilities[0]] });
      assert.equal(dupCap.ok, false, `${tag}: duplicate capability refuses`);
      assert.equal(dupCap.error.code, 'INVALID_INPUT', `${tag}: duplicate capability code`);
    }
    if (raw.schemaHashes.length > 0) {
      const dupHash = parseExtensionManifest({ ...raw, schemaHashes: [...raw.schemaHashes, raw.schemaHashes[0]] });
      assert.equal(dupHash.ok, false, `${tag}: duplicate schemaHash refuses`);
      assert.equal(dupHash.error.code, 'INVALID_INPUT', `${tag}: duplicate schemaHash code`);
    }

    // Hostile getter trap -> INVALID_INPUT, 0 getter hits
    const trapped = { ...raw };
    Object.defineProperty(trapped, 'id', {
      enumerable: true,
      get() {
        getterHits++;
        return raw.id;
      },
    });
    const trappedRes = parseExtensionManifest(trapped);
    assert.equal(trappedRes.ok, false, `${tag}: getter trap refuses`);
    assert.equal(trappedRes.error.code, 'INVALID_INPUT', `${tag}: getter trap code`);
  }
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=manifest-getter-hits`);

  // Exact ceiling tests: capabilities 16 vs 17, schemaHashes 16 vs 17, protocolVersion 1..65535, version/coreApiVersion
  const base = makeManifest(rng, { capabilities: [], schemaHashes: [] });
  const caps16 = Array.from({ length: EXTENSION_LIMITS.capabilities }, (_, k) => `cap-${k}`);
  const hashes16 = Array.from({ length: EXTENSION_LIMITS.schemaHashes }, (_, k) => k.toString(16).padStart(64, '0'));
  assert.equal(parseExtensionManifest({ ...base, capabilities: caps16, schemaHashes: hashes16 }).ok, true, `seed=0x${seed.toString(16)} tag=manifest-exact-16`);
  const cap17 = parseExtensionManifest({ ...base, capabilities: [...caps16, 'cap-over'] });
  assert.equal(cap17.ok, false, `seed=0x${seed.toString(16)} tag=manifest-cap-17`);
  assert.equal(cap17.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=manifest-cap-17-code`);
  const hash17 = parseExtensionManifest({ ...base, schemaHashes: [...hashes16, 'ff'.repeat(32)] });
  assert.equal(hash17.ok, false, `seed=0x${seed.toString(16)} tag=manifest-hash-17`);
  assert.equal(hash17.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=manifest-hash-17-code`);

  for (const [label, mut, code] of [
    ['ver-2', { version: 2 }, 'UNSUPPORTED_VERSION'],
    ['api-2', { coreApiVersion: 2 }, 'UNSUPPORTED_VERSION'],
    ['proto-0', { protocolVersion: 0 }, 'INVALID_INPUT'],
    ['proto-over', { protocolVersion: 65_536 }, 'INVALID_INPUT'],
    ['upper-id', { id: 'Ext-Upper' }, 'INVALID_INPUT'],
    ['upper-hash', { schemaHashes: ['AA'.repeat(32)] }, 'INVALID_INPUT'],
  ]) {
    const r = parseExtensionManifest({ ...base, ...mut });
    assert.equal(r.ok, false, `seed=0x${seed.toString(16)} tag=manifest-bad-${label}`);
    assert.equal(r.error.code, code, `seed=0x${seed.toString(16)} tag=manifest-bad-code-${label}`);
  }
});

test('PBT: createExtensionRegistry stateful negotiation, lifecycle, proposal sandboxing, and generation retirement', async () => {
  const seeds = [0xe7100002, 0xe7100003];
  let negotiatedOkHits = 0;
  let versionMismatchHits = 0;
  let providerMismatchHits = 0;
  let proposalAcceptedHits = 0;
  let proposalSchemaRefusedHits = 0;
  let proposalDepthLimitHits = 0;
  let proposalBytesLimitHits = 0;
  let proposalCycleRefusedHits = 0;
  let readTradeMismatchNullHits = 0;
  let generationRetiredHits = 0;
  let getterHits = 0;

  for (const seed of seeds) {
    const rng = createPrng(seed);
    const allCaps = Array.from({ length: 8 }, (_, k) => `cap.ext.${k}`);
    const modCount = 6;
    const manifests = Array.from({ length: modCount }, (_, k) => makeManifest(rng, {
      id: `mod-${k}`,
      protocolVersion: k + 1,
      capabilities: rng.shuffle(allCaps).slice(0, rng.nextInt(1, 3)),
      schemaHashes: [rng.hex(32), rng.hex(32)],
    }));

    // Registration validation: unregistered cap -> UNSUPPORTED_PROVIDER; dup instance or dup (id,version) -> CONFLICT
    const unregCapRes = createExtensionRegistry({
      registeredCapabilities: [],
      entries: [{ instance: { manifest: manifests[0], async initialize() { return { ok: true, value: undefined }; }, async dispose() {} } }],
    });
    assert.equal(unregCapRes.ok, false, `seed=0x${seed.toString(16)} tag=reg-unreg-cap`);
    assert.equal(unregCapRes.error.code, 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=reg-unreg-cap-code`);

    const dupInst = { manifest: manifests[0], async initialize() { return { ok: true, value: undefined }; }, async dispose() {} };
    const dupRegRes = createExtensionRegistry({
      registeredCapabilities: allCaps,
      entries: [{ instance: dupInst }, { instance: dupInst }],
    });
    assert.equal(dupRegRes.ok, false, `seed=0x${seed.toString(16)} tag=reg-dup-inst`);
    assert.equal(dupRegRes.error.code, 'CONFLICT', `seed=0x${seed.toString(16)} tag=reg-dup-inst-code`);

    // Create live registry with generation hook
    let isGenCurrent = true;
    const disposedIds = new Set();
    const capturedContexts = new Map();
    const initFailIdx = modCount - 1;
    const noValidatorIdx = modCount - 2;

    const entries = manifests.map((m, idx) => {
      const instance = {
        manifest: m,
        async initialize(ctx, _sig) {
          capturedContexts.set(m.id, ctx);
          if (idx === initFailIdx) return { ok: false, error: new Error('SECRET_INIT_ERROR') };
          // Attempting proposeIntent BEFORE initialize finishes (phase === 'initializing') MUST return LOCKED!
          const earlyProp = ctx.proposeIntent(makeTradeBinding(rng), { early: true });
          assert.equal(earlyProp.ok, false, `seed=0x${seed.toString(16)} tag=early-propose-${m.id}`);
          assert.equal(earlyProp.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=early-propose-code-${m.id}`);
          return { ok: true, value: undefined };
        },
        async dispose() {
          disposedIds.add(m.id);
        },
      };
      if (idx === noValidatorIdx) return { instance };
      return {
        instance,
        validateProposal(_binding, input) {
          const obj = input;
          const schemaHash = typeof obj?.schemaHash === 'string' ? obj.schemaHash : m.schemaHashes[0];
          return { ok: true, value: { schemaHash, value: obj } };
        },
      };
    });

    const regRes = createExtensionRegistry({
      registeredCapabilities: allCaps,
      entries,
      generation: 7,
      isCurrent: gen => gen === 7 && isGenCurrent,
    });
    assert.equal(regRes.ok, true, `seed=0x${seed.toString(16)} tag=reg-create`);
    const reg = regRes.value;
    assert.equal(reg.generation, 7, `seed=0x${seed.toString(16)} tag=reg-generation`);

    try {
      // 1. Randomized negotiate() permutation invariance & exact error codes
      for (let step = 0; step < 30; step++) {
        const tag = `seed=0x${seed.toString(16)} tag=neg-${step}`;
        const subset = rng.shuffle(manifests).slice(0, rng.nextInt(1, modCount));
        const n1 = reg.negotiate(subset);
        const n2 = reg.negotiate(rng.shuffle(subset));
        assert.equal(n1.ok, true, `${tag}: negotiate subset succeeds`);
        assert.equal(n2.ok, true, `${tag}: permuted negotiate succeeds`);
        assertDeepFrozen(n1, tag);
        assert.deepEqual(n2.value, n1.value, `${tag}: negotiation permutation invariance`);
        for (let k = 1; k < n1.value.length; k++) {
          assert.equal(n1.value[k - 1].id < n1.value[k].id, true, `${tag}: sorted by id`);
        }
        negotiatedOkHits++;

        // Same id wrong protocolVersion -> UNSUPPORTED_VERSION
        const wrongVer = reg.negotiate([{ ...subset[0], protocolVersion: subset[0].protocolVersion + 100 }]);
        assert.equal(wrongVer.ok, false, `${tag}: wrong protocolVersion refuses`);
        assert.equal(wrongVer.error.code, 'UNSUPPORTED_VERSION', `${tag}: UNSUPPORTED_VERSION code`);
        versionMismatchHits++;

        // Unknown id -> UNSUPPORTED_PROVIDER; capability drift -> UNSUPPORTED_PROVIDER; dup id -> CONFLICT
        const unknownId = reg.negotiate([{ ...subset[0], id: 'unknown-ext' }]);
        assert.equal(unknownId.ok, false, `${tag}: unknown id refuses`);
        assert.equal(unknownId.error.code, 'UNSUPPORTED_PROVIDER', `${tag}: unknown id code`);
        const capDrift = reg.negotiate([{ ...subset[0], capabilities: [] }]);
        assert.equal(capDrift.ok, false, `${tag}: capability drift refuses`);
        assert.equal(capDrift.error.code, 'UNSUPPORTED_PROVIDER', `${tag}: capability drift code`);
        const dupReq = reg.negotiate([subset[0], subset[0]]);
        assert.equal(dupReq.ok, false, `${tag}: dup id in negotiate refuses`);
        assert.equal(dupReq.error.code, 'CONFLICT', `${tag}: dup id CONFLICT`);
        providerMismatchHits++;
      }

      // 2. Initialize lifecycle: failing module becomes disabled & cannot negotiate/resolve; healthy modules become ready & idempotent
      const validBinding = makeTradeBinding(rng);
      const validIntentId = encodeBase64url(rng.bytes(32));
      let nextProposedId = 'prop-001';
      let returnBadBindingOnRead = false;
      const hostContext = {
        readTrade(b) {
          return {
            binding: returnBadBindingOnRead ? { ...b, tradeId: `${b.tradeId}-wrong` } : b,
            chain: null,
            chainHealth: 'fresh',
            pendingIntentIds: [validIntentId],
            fiatClaim: 'none',
            walletGeneration: 1,
          };
        },
        proposeIntent(_b, payload) {
          assertDeepFrozen(payload, `seed=0x${seed.toString(16)} tag=host-received-frozen`);
          return { ok: true, value: nextProposedId };
        },
      };

      const ac = new AbortController();
      const failFacade = reg.resolve(manifests[initFailIdx].id, manifests[initFailIdx].protocolVersion);
      assert.ok(failFacade, `seed=0x${seed.toString(16)} tag=resolve-fail-mod`);
      const failInit = await failFacade.initialize(hostContext, ac.signal);
      assert.equal(failInit.ok, false, `seed=0x${seed.toString(16)} tag=init-fail-mod`);
      assert.doesNotMatch(JSON.stringify(failInit), /SECRET_INIT_ERROR/, `seed=0x${seed.toString(16)} tag=init-fail-sanitized`);
      assert.equal(reg.resolve(manifests[initFailIdx].id, manifests[initFailIdx].protocolVersion), null, `seed=0x${seed.toString(16)} tag=disabled-unresolved`);
      assert.equal(reg.negotiate([manifests[initFailIdx]]).ok, false, `seed=0x${seed.toString(16)} tag=disabled-unnegotiable`);

      // Ready module + idempotent re-initialize + noValidator module
      const goodManifest = manifests[0];
      const goodFacade = reg.resolve(goodManifest.id, goodManifest.protocolVersion);
      assert.ok(goodFacade, `seed=0x${seed.toString(16)} tag=resolve-good`);
      assert.equal((await goodFacade.initialize(hostContext, ac.signal)).ok, true, `seed=0x${seed.toString(16)} tag=init-good`);
      assert.equal((await goodFacade.initialize(hostContext, ac.signal)).ok, true, `seed=0x${seed.toString(16)} tag=init-good-idempotent`);

      const noValManifest = manifests[noValidatorIdx];
      const noValFacade = reg.resolve(noValManifest.id, noValManifest.protocolVersion);
      assert.equal((await noValFacade.initialize(hostContext, ac.signal)).ok, true, `seed=0x${seed.toString(16)} tag=init-noval`);
      const noValProp = capturedContexts.get(noValManifest.id).proposeIntent(validBinding, { a: 1 });
      assert.equal(noValProp.ok, false, `seed=0x${seed.toString(16)} tag=noval-propose-refused`);
      assert.equal(noValProp.error.code, 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=noval-propose-code`);

      // 3. Scoped context readTrade & proposeIntent security boundaries
      const ctx = capturedContexts.get(goodManifest.id);
      const readOk = ctx.readTrade(validBinding);
      assert.ok(readOk, `seed=0x${seed.toString(16)} tag=read-trade-ok`);
      assertDeepFrozen(readOk, `seed=0x${seed.toString(16)} tag=read-trade-frozen`);
      returnBadBindingOnRead = true;
      assert.equal(ctx.readTrade(validBinding), null, `seed=0x${seed.toString(16)} tag=read-trade-binding-mismatch`);
      returnBadBindingOnRead = false;
      readTradeMismatchNullHits++;

      // Valid proposal succeeds & detaches frozen payload
      const propOk = ctx.proposeIntent(validBinding, { schemaHash: goodManifest.schemaHashes[0], note: 'hello' });
      assert.equal(propOk.ok, true, `seed=0x${seed.toString(16)} tag=prop-ok`);
      assert.equal(propOk.value, nextProposedId, `seed=0x${seed.toString(16)} tag=prop-id`);
      proposalAcceptedHits++;

      // Undeclared schemaHash -> UNSUPPORTED_PROVIDER
      const badSchema = ctx.proposeIntent(validBinding, { schemaHash: '00'.repeat(32) });
      assert.equal(badSchema.ok, false, `seed=0x${seed.toString(16)} tag=prop-bad-schema`);
      assert.equal(badSchema.error.code, 'UNSUPPORTED_PROVIDER', `seed=0x${seed.toString(16)} tag=prop-bad-schema-code`);
      proposalSchemaRefusedHits++;

      // Depth > EXTENSION_LIMITS.proposalDepth (16) -> LIMIT_EXCEEDED
      let deep = { leaf: 1 };
      for (let d = 0; d <= EXTENSION_LIMITS.proposalDepth; d++) deep = { nested: deep };
      const deepRes = ctx.proposeIntent(validBinding, deep);
      assert.equal(deepRes.ok, false, `seed=0x${seed.toString(16)} tag=prop-deep`);
      assert.equal(deepRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=prop-deep-code`);
      proposalDepthLimitHits++;

      // Bytes > EXTENSION_LIMITS.proposalBytes (65,536) -> LIMIT_EXCEEDED
      const bigRes = ctx.proposeIntent(validBinding, { big: 'x'.repeat(EXTENSION_LIMITS.proposalBytes + 1) });
      assert.equal(bigRes.ok, false, `seed=0x${seed.toString(16)} tag=prop-big`);
      assert.equal(bigRes.error.code, 'LIMIT_EXCEEDED', `seed=0x${seed.toString(16)} tag=prop-big-code`);
      proposalBytesLimitHits++;

      // Cyclic object & getter trap -> INVALID_INPUT (0 getter hits)
      const cyclic = { a: 1 };
      cyclic.self = cyclic;
      const cycRes = ctx.proposeIntent(validBinding, cyclic);
      assert.equal(cycRes.ok, false, `seed=0x${seed.toString(16)} tag=prop-cyclic`);
      assert.equal(cycRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=prop-cyclic-code`);
      proposalCycleRefusedHits++;

      const trappedProp = Object.defineProperty({}, 'x', {
        enumerable: true,
        get() {
          getterHits++;
          return 1;
        },
      });
      const trappedPropRes = ctx.proposeIntent(validBinding, trappedProp);
      assert.equal(trappedPropRes.ok, false, `seed=0x${seed.toString(16)} tag=prop-trapped`);
      assert.equal(trappedPropRes.error.code, 'INVALID_INPUT', `seed=0x${seed.toString(16)} tag=prop-trapped-code`);

      // Invalid core proposeIntent return ID -> INTEGRITY_FAILURE
      nextProposedId = 'invalid id with spaces!';
      const badCoreId = ctx.proposeIntent(validBinding, { schemaHash: goodManifest.schemaHashes[0] });
      assert.equal(badCoreId.ok, false, `seed=0x${seed.toString(16)} tag=prop-bad-core-id`);
      assert.equal(badCoreId.error.code, 'INTEGRITY_FAILURE', `seed=0x${seed.toString(16)} tag=prop-bad-core-id-code`);
      nextProposedId = 'prop-002';

      // 4. Generation retirement (isCurrent flips false): immediately locks negotiate/resolve/readTrade/proposeIntent & disposes all
      isGenCurrent = false;
      assert.equal(reg.resolve(goodManifest.id, goodManifest.protocolVersion), null, `seed=0x${seed.toString(16)} tag=retired-resolve`);
      const retiredNeg = reg.negotiate([goodManifest]);
      assert.equal(retiredNeg.ok, false, `seed=0x${seed.toString(16)} tag=retired-negotiate`);
      assert.equal(retiredNeg.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=retired-negotiate-code`);
      assert.equal(ctx.readTrade(validBinding), null, `seed=0x${seed.toString(16)} tag=retired-readTrade`);
      const retiredProp = ctx.proposeIntent(validBinding, { schemaHash: goodManifest.schemaHashes[0] });
      assert.equal(retiredProp.ok, false, `seed=0x${seed.toString(16)} tag=retired-propose`);
      assert.equal(retiredProp.error.code, 'LOCKED', `seed=0x${seed.toString(16)} tag=retired-propose-code`);
      await reg.disposeAll();
      for (const m of manifests) {
        assert.equal(disposedIds.has(m.id), true, `seed=0x${seed.toString(16)} tag=retired-disposed-${m.id}`);
      }
      generationRetiredHits++;
    } finally {
      await reg.disposeAll();
    }
  }

  assert.equal(getterHits, 0, `seed=0xe7100002 tag=cov-ext-getter-hits`);
  assert.equal(negotiatedOkHits, 60, `seed=0xe7100002 tag=cov-ext-neg-ok`);
  assert.equal(versionMismatchHits, 60, `seed=0xe7100002 tag=cov-ext-ver-mismatch`);
  assert.equal(providerMismatchHits, 60, `seed=0xe7100002 tag=cov-ext-prov-mismatch`);
  assert.equal(proposalAcceptedHits, 2, `seed=0xe7100002 tag=cov-ext-prop-ok`);
  assert.equal(proposalSchemaRefusedHits, 2, `seed=0xe7100002 tag=cov-ext-prop-schema`);
  assert.equal(proposalDepthLimitHits, 2, `seed=0xe7100002 tag=cov-ext-prop-depth`);
  assert.equal(proposalBytesLimitHits, 2, `seed=0xe7100002 tag=cov-ext-prop-bytes`);
  assert.equal(proposalCycleRefusedHits, 2, `seed=0xe7100002 tag=cov-ext-prop-cycle`);
  assert.equal(readTradeMismatchNullHits, 2, `seed=0xe7100002 tag=cov-ext-read-mismatch`);
  assert.equal(generationRetiredHits, 2, `seed=0xe7100002 tag=cov-ext-gen-retired`);
});
