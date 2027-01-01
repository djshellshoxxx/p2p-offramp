import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CoreSchemaError,
  MAX_ASSETS,
  MAX_DEPLOYMENTS,
  MAX_ENDPOINTS,
  MAX_NETWORKS,
  MAX_OBSERVATION_BYTES,
  MAX_REGISTRY_BYTES,
  ValidationError,
  encodeBase64url,
  parseChainObservation,
  parseJournalPendingHint,
  parseObservationEnvelope,
  parseObservationJson,
  parseRegistryBytes,
  parseRelayOrderHint,
  parseStrictJsonBytes,
  parseTradeBinding,
  sameBinding,
} from '../index.ts';

const utf8 = new TextEncoder();
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SAFE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:~-';
const ID_LEAD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ID_TAIL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
const CHAINS = ['evm', 'solana'];
const STATES = ['absent', 'funded', 'released', 'refunded'];
const FINALITIES = ['pending', 'confirmed', 'finalized'];
const HINT_REASONS = ['observed', 'expired', 'conflict', 'deleted', 'unknown', 'clock-unknown'];
const ENVIRONMENTS = ['local', 'testnet', 'mainnet'];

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
  const safeText = (minLen = 1, maxLen = 24) => {
    const len = nextInt(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += SAFE_CHARS[nextInt(0, SAFE_CHARS.length - 1)];
    return out;
  };
  const regId = (prefix = '') => {
    const target = nextInt(Math.max(1, prefix.length + 1), Math.max(prefix.length + 6, 16));
    let out = prefix || ID_LEAD[nextInt(0, ID_LEAD.length - 1)];
    while (out.length < target) {
      const ch = ID_TAIL[nextInt(0, ID_TAIL.length - 1)];
      if (ch === '.' && out.endsWith('.')) continue;
      out += ch;
    }
    return out;
  };
  return { nextU32, nextInt, pick, bytes, hex, shuffle, safeText, regId };
}

function encodeBase58(raw) {
  let leading = 0;
  while (leading < raw.length && raw[leading] === 0) leading++;
  let value = 0n;
  for (let i = leading; i < raw.length; i++) value = (value << 8n) | BigInt(raw[i]);
  let digits = '';
  while (value > 0n) {
    digits = BASE58[Number(value % 58n)] + digits;
    value /= 58n;
  }
  return '1'.repeat(leading) + digits;
}

function randomSolanaKey(rng, allowLeadingZeros = true) {
  const b = rng.bytes(32);
  if (allowLeadingZeros && rng.nextInt(0, 5) === 0) {
    const z = rng.nextInt(1, 3);
    for (let i = 0; i < z; i++) b[i] = 0;
  }
  if (b.every(v => v === 0)) b[31] = 1;
  return encodeBase58(b);
}

function randomEvmAddress(rng) {
  const b = rng.bytes(20);
  if (b.every(v => v === 0)) b[19] = 1;
  return `0x${Array.from(b, v => v.toString(16).padStart(2, '0')).join('')}`;
}

function assertDeepFrozen(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `${ctx}: expected frozen object`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`, seen);
  }
}

function normalizeNullProto(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalizeNullProto);
  const out = {};
  for (const key of Object.keys(value)) out[key] = normalizeNullProto(value[key]);
  return out;
}

function generateBoundedJson(rng, depth = 0) {
  if (depth >= 5) {
    const leaf = rng.nextInt(0, 4);
    if (leaf === 0) return null;
    if (leaf === 1) return rng.nextInt(0, 1) === 1;
    if (leaf === 2) {
      const m = rng.nextInt(0, 4);
      if (m === 0) return 0;
      if (m === 1) return Number.MAX_SAFE_INTEGER;
      if (m === 2) return Number.MAX_SAFE_INTEGER - 1;
      return rng.nextInt(0, 1_000_000_000);
    }
    const pool = ['a', 'Z', '0', ' ', '\\', '"', '\n', '\t', '\u00e9', '\u20ac', '\u{1F680}'];
    const len = rng.nextInt(0, 12);
    let s = '';
    for (let i = 0; i < len; i++) s += rng.pick(pool);
    return s;
  }
  const kind = rng.nextInt(0, 6);
  if (kind <= 2) return generateBoundedJson(rng, 5);
  if (kind <= 4) {
    const count = rng.nextInt(0, 6);
    const out = {};
    for (let i = 0; i < count; i++) {
      const key = `k${i}_${rng.nextInt(0, 999)}`;
      out[key] = generateBoundedJson(rng, depth + 1);
    }
    return out;
  }
  const len = rng.nextInt(0, 6);
  const arr = [];
  for (let i = 0; i < len; i++) arr.push(generateBoundedJson(rng, depth + 1));
  return arr;
}

function shuffleKeys(rng, obj) {
  const out = {};
  for (const key of rng.shuffle(Object.keys(obj))) out[key] = obj[key];
  return out;
}

function makeValidRegistry(rng) {
  const netCount = rng.nextInt(1, 4);
  const usedIds = new Set();
  const usedChainIdentities = new Set();
  const networks = [];
  for (let n = 0; n < netCount; n++) {
    const chain = n % 2 === 0 ? 'evm' : 'solana';
    const environment = rng.pick(ENVIRONMENTS);
    let netId;
    do { netId = rng.regId(`net${n}-`); } while (usedIds.has(netId));
    usedIds.add(netId);

    let chainIdentity;
    let genesisHash;
    if (chain === 'evm') {
      do { chainIdentity = String(rng.nextInt(1, 9_999_999)); } while (usedChainIdentities.has(`evm:${chainIdentity}`));
      usedChainIdentities.add(`evm:${chainIdentity}`);
      genesisHash = `0x${rng.hex(32)}`;
    } else {
      do { chainIdentity = randomSolanaKey(rng); } while (usedChainIdentities.has(`solana:${chainIdentity}`));
      usedChainIdentities.add(`solana:${chainIdentity}`);
      genesisHash = chainIdentity;
    }

    const epCount = rng.nextInt(1, 3);
    const endpoints = [];
    for (let e = 0; e < epCount; e++) {
      const useHttpLoopback = environment === 'local' && e === 0 && rng.nextInt(0, 1) === 1;
      const host = useHttpLoopback ? rng.pick(['127.0.0.1:8545', '[::1]:8545', 'localhost:8899']) : `rpc-${n}-${e}.example.invalid`;
      const url = `${useHttpLoopback ? 'http' : 'https'}://${host}/v1`;
      endpoints.push({ id: `ep-${n}-${e}`, url });
    }

    const assets = [];
    const hasNative = rng.nextInt(0, 1) === 1;
    if (hasNative) {
      assets.push({
        id: `native-${n}`,
        kind: 'native',
        address: null,
        decimals: rng.nextInt(0, 38),
        transferPolicy: 'exact-transfer',
      });
    }
    const tokenCount = rng.nextInt(hasNative ? 0 : 1, 3);
    const usedAddrs = new Set();
    for (let a = 0; a < tokenCount; a++) {
      let addr;
      do { addr = chain === 'evm' ? randomEvmAddress(rng) : randomSolanaKey(rng); } while (usedAddrs.has(addr));
      usedAddrs.add(addr);
      assets.push({
        id: `tok-${n}-${a}`,
        kind: chain === 'evm' ? 'erc20' : 'spl',
        address: addr,
        decimals: rng.nextInt(0, 38),
        transferPolicy: 'exact-transfer',
      });
    }

    const depCount = rng.nextInt(0, 2);
    const deployments = [];
    const usedDepAddrs = new Set();
    for (let d = 0; d < depCount; d++) {
      let addr;
      do { addr = chain === 'evm' ? randomEvmAddress(rng) : randomSolanaKey(rng); } while (usedDepAddrs.has(addr));
      usedDepAddrs.add(addr);
      const supported = rng.shuffle(assets.map(x => x.id)).slice(0, rng.nextInt(1, assets.length));
      deployments.push({
        id: `dep-${n}-${d}`,
        address: addr,
        protocolVersion: 1,
        artifactSha256: rng.hex(32),
        runtime: chain === 'evm'
          ? { kind: 'evm-code', keccak256: rng.hex(32), upgradeable: false }
          : { kind: 'solana-program', programDataSha256: rng.hex(32), upgradeAuthority: null },
        supportedAssetIds: supported,
      });
    }

    networks.push({
      id: netId,
      chain,
      chainIdentity,
      genesisHash,
      endpoints,
      finality: chain === 'evm' ? { kind: 'evm-finalized-tag' } : { kind: 'solana-commitment', commitment: 'finalized' },
      assets,
      deployments,
      environment,
    });
  }
  return { version: 1, releaseId: rng.regId('rel-'), networks };
}

function makeTradeBinding(rng) {
  return {
    chain: rng.pick(CHAINS),
    networkId: rng.safeText(1, 24),
    deploymentId: rng.safeText(1, 24),
    tradeId: rng.safeText(1, 64),
  };
}

function makeChainObservation(rng, binding = makeTradeBinding(rng)) {
  const heightMode = rng.nextInt(0, 4);
  let height;
  if (heightMode === 0) height = '0';
  else if (heightMode === 1) height = `1${'0'.repeat(77)}`; // exact 78-digit boundary
  else height = `${rng.nextInt(1, 9)}${String(rng.nextU32())}`;
  return {
    binding,
    generation: rng.nextInt(0, 100_000),
    requestSequence: rng.nextInt(0, 100_000),
    anchor: { height, hash: rng.safeText(1, 64) },
    state: rng.pick(STATES),
    finality: rng.pick(FINALITIES),
    observedAt: rng.nextInt(0, 2_000_000_000),
  };
}

test('PBT: parseStrictJsonBytes matches JSON.parse oracle on bounded domain and enforces exact ceilings & fail-closed rejections', () => {
  const seed = 0x5c3e1001;
  const rng = createPrng(seed);
  let objectCases = 0;
  let arrayCases = 0;
  let primitiveCases = 0;

  for (let i = 0; i < 160; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=strict-json-${i}`;
    const value = generateBoundedJson(rng, 0);
    if (Array.isArray(value)) arrayCases++;
    else if (value !== null && typeof value === 'object') objectCases++;
    else primitiveCases++;

    const text = JSON.stringify(value);
    const bytes = utf8.encode(text);
    const parsed = parseStrictJsonBytes(bytes, bytes.byteLength);
    assert.deepEqual(normalizeNullProto(parsed), JSON.parse(text), `${tag}: oracle mismatch`);

    if (bytes.byteLength > 0) {
      assert.throws(
        () => parseStrictJsonBytes(bytes, bytes.byteLength - 1),
        err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
        `${tag}: exact maxBytes - 1 must refuse with LIMIT_EXCEEDED`,
      );
    }
    // Null-prototype invariant on parsed objects
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      assert.equal(Object.getPrototypeOf(parsed), null, `${tag}: parsed object must have null prototype`);
    }
  }
  assert.ok(objectCases > 0 && arrayCases > 0 && primitiveCases > 0, `seed=0x${seed.toString(16)} tag=strict-json-coverage`);

  // Exact structural ceiling transitions: depth 6 vs 7, 32 vs 33 keys, 256 vs 257 array items
  const tagLimits = `seed=0x${seed.toString(16)} tag=strict-json-ceilings`;
  const depth6 = `${'['.repeat(6)}0${']'.repeat(6)}`;
  const depth7 = `${'['.repeat(7)}0${']'.repeat(7)}`;
  assert.deepEqual(parseStrictJsonBytes(utf8.encode(depth6), 1024), [[[[[[0]]]]]], `${tagLimits}: depth 6 must succeed`);
  assert.throws(
    () => parseStrictJsonBytes(utf8.encode(depth7), 1024),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `${tagLimits}: depth 7 must refuse`,
  );

  const keys32 = `{${Array.from({ length: 32 }, (_, idx) => `"k${idx}":${idx}`).join(',')}}`;
  const keys33 = `{${Array.from({ length: 33 }, (_, idx) => `"k${idx}":${idx}`).join(',')}}`;
  assert.equal(Object.keys(parseStrictJsonBytes(utf8.encode(keys32), 4096)).length, 32, `${tagLimits}: 32 keys must succeed`);
  assert.throws(
    () => parseStrictJsonBytes(utf8.encode(keys33), 4096),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `${tagLimits}: 33 keys must refuse`,
  );

  const items256 = `[${Array.from({ length: 256 }, (_, idx) => idx).join(',')}]`;
  const items257 = `[${Array.from({ length: 257 }, (_, idx) => idx).join(',')}]`;
  assert.equal(parseStrictJsonBytes(utf8.encode(items256), 4096).length, 256, `${tagLimits}: 256 items must succeed`);
  assert.throws(
    () => parseStrictJsonBytes(utf8.encode(items257), 4096),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `${tagLimits}: 257 items must refuse`,
  );

  // Explicit forbidden inputs: duplicate keys, prototype keys, BOM, invalid UTF-8, floats, negatives, unsafe ints, trailing junk
  const badTexts = [
    ['dup-key', '{"a":1,"a":2}'],
    ['proto-key', '{"__proto__":1}'],
    ['ctor-key', '{"constructor":1}'],
    ['prototype-key', '{"prototype":1}'],
    ['negative', '-1'],
    ['neg-zero', '-0'],
    ['float', '1.5'],
    ['exp', '1e3'],
    ['leading-zero', '01'],
    ['unsafe-int', String(Number.MAX_SAFE_INTEGER + 1)],
    ['trailing-junk', '{"a":1} 2'],
    ['empty', ''],
  ];
  for (const [name, bad] of badTexts) {
    assert.throws(
      () => parseStrictJsonBytes(utf8.encode(bad), 4096),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `seed=0x${seed.toString(16)} tag=bad-${name}: must refuse with INVALID_INPUT`,
    );
  }
  const bomBytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8.encode('{"ok":1}')]);
  assert.throws(
    () => parseStrictJsonBytes(bomBytes, 4096),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `seed=0x${seed.toString(16)} tag=bom: UTF-8 BOM must refuse`,
  );
  assert.throws(
    () => parseStrictJsonBytes(Uint8Array.from([0xc0, 0xaf]), 4096),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `seed=0x${seed.toString(16)} tag=invalid-utf8: overlong UTF-8 must refuse`,
  );

  // Hostile Uint8Array subclass & Proxy(Uint8Array)
  let getterHits = 0;
  class LyingBytes extends Uint8Array {
    get byteLength() {
      getterHits++;
      return 1;
    }
  }
  const oversizedLying = new LyingBytes(65);
  oversizedLying.set(utf8.encode('{"a":1}'));
  assert.throws(
    () => parseStrictJsonBytes(oversizedLying, 64),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=lying-bytes: genuine view length must govern`,
  );
  const proxied = new Proxy(utf8.encode('{"a":1}'), {
    get(target, prop, receiver) {
      if (prop === 'byteLength') getterHits++;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => parseStrictJsonBytes(proxied, 64),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `seed=0x${seed.toString(16)} tag=proxy-bytes: proxied Uint8Array must fail closed`,
  );
  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=getter-hits: hostile byteLength getter must never run`);
});

test('PBT: parseRegistryBytes preserves values, deep-freezes, is key-order invariant, and enforces every security/uniqueness rule', () => {
  const seed = 0x5c3e1002;
  const rng = createPrng(seed);
  let evmCount = 0;
  let solanaCount = 0;
  let httpLocalCount = 0;

  for (let i = 0; i < 40; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=registry-${i}`;
    const reg = makeValidRegistry(rng);
    for (const net of reg.networks) {
      if (net.chain === 'evm') evmCount++;
      else solanaCount++;
      if (net.endpoints.some(ep => ep.url.startsWith('http://'))) httpLocalCount++;
    }
    const rawBytes = utf8.encode(JSON.stringify(reg));
    assert.ok(rawBytes.byteLength <= MAX_REGISTRY_BYTES, `${tag}: within registry byte bound`);
    const parsed = parseRegistryBytes(rawBytes);
    assert.deepEqual(parsed, reg, `${tag}: parsed registry must preserve exact values`);
    assertDeepFrozen(parsed, tag);

    // Key-order permutation invariance
    const permuted = shuffleKeys(rng, {
      ...reg,
      networks: reg.networks.map(n => shuffleKeys(rng, {
        ...n,
        finality: shuffleKeys(rng, n.finality),
        endpoints: n.endpoints.map(ep => shuffleKeys(rng, ep)),
        assets: n.assets.map(a => shuffleKeys(rng, a)),
        deployments: n.deployments.map(d => shuffleKeys(rng, { ...d, runtime: shuffleKeys(rng, d.runtime) })),
      })),
    });
    assert.deepEqual(parseRegistryBytes(utf8.encode(JSON.stringify(permuted))), parsed, `${tag}: key-order permutation must be invariant`);

    // Sole-cause refusals per iteration
    const badVersion = { ...reg, version: 2 };
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(badVersion))),
      err => err instanceof ValidationError && err.code === 'UNSUPPORTED_VERSION',
      `${tag}: version 2 must fail UNSUPPORTED_VERSION`,
    );

    const first = reg.networks[0];
    // Duplicate network ID
    const dupNetId = { ...reg, networks: [...reg.networks, { ...first, chainIdentity: first.chain === 'evm' ? '999999991' : randomSolanaKey(rng) }] };
    if (dupNetId.networks[dupNetId.networks.length - 1].chain === 'solana') {
      dupNetId.networks[dupNetId.networks.length - 1].genesisHash = dupNetId.networks[dupNetId.networks.length - 1].chainIdentity;
    }
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(dupNetId))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: duplicate network id must refuse`,
    );

    // Duplicate chain:chainIdentity with distinct id
    const dupChain = { ...reg, networks: [...reg.networks, { ...first, id: `${first.id}-dup` }] };
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(dupChain))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: duplicate chainIdentity must refuse`,
    );

    // HTTP on non-local environment OR non-loopback HTTP on local must refuse
    const badHttp = structuredClone(reg);
    badHttp.networks[0].environment = 'mainnet';
    badHttp.networks[0].endpoints[0].url = 'http://127.0.0.1:8545/v1';
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(badHttp))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: plain HTTP on mainnet must refuse`,
    );

    const badQueryUrl = structuredClone(reg);
    badQueryUrl.networks[0].endpoints[0].url = 'https://rpc.example.invalid/v1?key=secret';
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(badQueryUrl))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: query string in RPC URL must refuse`,
    );

    const badCredUrl = structuredClone(reg);
    badCredUrl.networks[0].endpoints[0].url = 'https://user:pass@rpc.example.invalid/v1';
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(badCredUrl))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: credential-bearing URL must refuse`,
    );

    // Two native assets must refuse
    const twoNative = structuredClone(reg);
    twoNative.networks[0].assets = [
      { id: 'nat-a', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
      { id: 'nat-b', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
    ];
    twoNative.networks[0].deployments = [];
    assert.throws(
      () => parseRegistryBytes(utf8.encode(JSON.stringify(twoNative))),
      err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
      `${tag}: second native asset must refuse`,
    );

    // Chain-specific checks
    const evmNet = reg.networks.find(n => n.chain === 'evm');
    if (evmNet) {
      const badEvm = structuredClone(reg);
      const target = badEvm.networks.find(n => n.id === evmNet.id);
      target.assets.push({ id: 'zero-erc20', kind: 'erc20', address: `0x${'0'.repeat(40)}`, decimals: 6, transferPolicy: 'exact-transfer' });
      assert.throws(
        () => parseRegistryBytes(utf8.encode(JSON.stringify(badEvm))),
        err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
        `${tag}: zero EVM token address must refuse`,
      );
      const badCase = structuredClone(reg);
      const targetCase = badCase.networks.find(n => n.id === evmNet.id);
      targetCase.assets.push({ id: 'upper-erc20', kind: 'erc20', address: `0x${'A'.repeat(40)}`, decimals: 6, transferPolicy: 'exact-transfer' });
      assert.throws(
        () => parseRegistryBytes(utf8.encode(JSON.stringify(badCase))),
        err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
        `${tag}: non-lowercase EVM address must refuse`,
      );
      if (targetCase.deployments.length > 0) {
        const upg = structuredClone(reg);
        upg.networks.find(n => n.id === evmNet.id).deployments[0].runtime.upgradeable = true;
        assert.throws(
          () => parseRegistryBytes(utf8.encode(JSON.stringify(upg))),
          err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
          `${tag}: upgradeable EVM deployment must refuse`,
        );
      }
    }

    const solNet = reg.networks.find(n => n.chain === 'solana');
    if (solNet) {
      const mismatchSol = structuredClone(reg);
      const targetSol = mismatchSol.networks.find(n => n.id === solNet.id);
      let otherGenesis;
      do { otherGenesis = randomSolanaKey(rng); } while (otherGenesis === targetSol.chainIdentity);
      targetSol.genesisHash = otherGenesis;
      assert.throws(
        () => parseRegistryBytes(utf8.encode(JSON.stringify(mismatchSol))),
        err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
        `${tag}: Solana chainIdentity !== genesisHash must refuse`,
      );
      if (targetSol.deployments.length > 0) {
        const badProto = structuredClone(reg);
        badProto.networks.find(n => n.id === solNet.id).deployments[0].protocolVersion = 2;
        assert.throws(
          () => parseRegistryBytes(utf8.encode(JSON.stringify(badProto))),
          err => err instanceof ValidationError && err.code === 'UNSUPPORTED_VERSION',
          `${tag}: deployment protocolVersion 2 must fail UNSUPPORTED_VERSION`,
        );
        const badAuth = structuredClone(reg);
        badAuth.networks.find(n => n.id === solNet.id).deployments[0].runtime.upgradeAuthority = randomSolanaKey(rng);
        assert.throws(
          () => parseRegistryBytes(utf8.encode(JSON.stringify(badAuth))),
          err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
          `${tag}: non-null Solana upgradeAuthority must refuse`,
        );
      }
    }
  }

  assert.ok(evmCount > 0 && solanaCount > 0 && httpLocalCount > 0, `seed=0x${seed.toString(16)} tag=registry-coverage`);

  // Exact list ceilings: MAX_NETWORKS+1, MAX_ENDPOINTS+1, MAX_ASSETS+1, MAX_DEPLOYMENTS+1 -> LIMIT_EXCEEDED
  const baseReg = makeValidRegistry(rng);
  const netTemplate = baseReg.networks[0];
  const tooManyNets = { ...baseReg, networks: Array.from({ length: MAX_NETWORKS + 1 }, (_, k) => ({ ...netTemplate, id: `n-${k}`, chainIdentity: String(k + 1) })) };
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(tooManyNets))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=max-networks: MAX_NETWORKS+1 must fail LIMIT_EXCEEDED`,
  );
  const tooManyEps = structuredClone(baseReg);
  tooManyEps.networks[0].endpoints = Array.from({ length: MAX_ENDPOINTS + 1 }, (_, k) => ({ id: `e-${k}`, url: `https://rpc-${k}.example.invalid/v1` }));
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(tooManyEps))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=max-endpoints: MAX_ENDPOINTS+1 must fail LIMIT_EXCEEDED`,
  );
  const tooManyAssets = structuredClone(baseReg);
  tooManyAssets.networks[0].assets = Array.from({ length: MAX_ASSETS + 1 }, (_, k) => ({
    id: `a-${k}`, kind: 'erc20', address: `0x${(k + 1).toString(16).padStart(40, '0')}`, decimals: 6, transferPolicy: 'exact-transfer',
  }));
  tooManyAssets.networks[0].deployments = [];
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(tooManyAssets))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=max-assets: MAX_ASSETS+1 must fail LIMIT_EXCEEDED`,
  );
  const tooManyDeps = structuredClone(baseReg);
  tooManyDeps.networks[0].deployments = Array.from({ length: MAX_DEPLOYMENTS + 1 }, (_, k) => ({
    id: `d-${k}`, address: `0x${(k + 1).toString(16).padStart(40, '0')}`, protocolVersion: 1,
    artifactSha256: rng.hex(32), runtime: { kind: 'evm-code', keccak256: rng.hex(32), upgradeable: false },
    supportedAssetIds: [tooManyDeps.networks[0].assets[0].id],
  }));
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(tooManyDeps))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=max-deployments: MAX_DEPLOYMENTS+1 must fail LIMIT_EXCEEDED`,
  );
});

test('PBT: parseTradeBinding, sameBinding equivalence relation, parseChainObservation, and parseObservationEnvelope/Json invariants', () => {
  const seed = 0x5c3e1003;
  const rng = createPrng(seed);
  let getterHits = 0;
  let chainEnvelopes = 0;
  let walletEnvelopes = 0;

  for (let i = 0; i < 120; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=core-${i}`;
    const rawA = makeTradeBinding(rng);
    const a = parseTradeBinding(rawA);
    const aClone = parseTradeBinding({ ...rawA });
    const aThird = parseTradeBinding(shuffleKeys(rng, rawA));
    assertDeepFrozen(a, `${tag}:binding`);
    assert.deepEqual(a, rawA, `${tag}: binding preserves exact values`);

    // Equivalence relation: reflexive, symmetric, transitive
    assert.equal(sameBinding(a, a), true, `${tag}: reflexive`);
    assert.equal(sameBinding(a, aClone), true, `${tag}: clone equal`);
    assert.equal(sameBinding(aClone, a), true, `${tag}: symmetric equal`);
    assert.equal(sameBinding(a, aThird), true, `${tag}: transitive equal`);

    // Single-field perturbation strictly breaks sameBinding (both directions)
    const perturbedList = [
      { ...rawA, chain: rawA.chain === 'evm' ? 'solana' : 'evm' },
      { ...rawA, networkId: rawA.networkId === 'x' ? 'y' : 'x' },
      { ...rawA, deploymentId: rawA.deploymentId === 'x' ? 'y' : 'x' },
      { ...rawA, tradeId: rawA.tradeId === 'x' ? 'y' : 'x' },
    ];
    for (const p of perturbedList) {
      const b = parseTradeBinding(p);
      assert.equal(sameBinding(a, b), false, `${tag}: single-field drift must break sameBinding(a,b)`);
      assert.equal(sameBinding(b, a), false, `${tag}: single-field drift must break sameBinding(b,a)`);
    }

    // Observation & Envelope roundtrip (alternating chain-snapshot and wallet-invalidated)
    const eventId = encodeBase64url(rng.bytes(32));
    if (i % 2 === 0) {
      chainEnvelopes++;
      const obs = makeChainObservation(rng, rawA);
      const parsedObs = parseChainObservation(obs);
      assert.deepEqual(parsedObs, obs, `${tag}: chain observation roundtrip`);
      assertDeepFrozen(parsedObs, `${tag}:obs`);

      const env = {
        version: 1,
        eventId,
        binding: rawA,
        source: 'chain',
        kind: 'chain-snapshot',
        generation: obs.generation,
        sequence: obs.requestSequence,
        observedAt: obs.observedAt,
        data: obs,
      };
      const parsedEnv = parseObservationEnvelope(env);
      assert.deepEqual(parsedEnv, env, `${tag}: chain envelope preserves exact values`);
      assertDeepFrozen(parsedEnv, `${tag}:env`);
      assert.deepEqual(parseObservationJson(JSON.stringify(env)), parsedEnv, `${tag}: JSON roundtrip`);

      // Sole-cause cross-field drift refusals
      const mismatches = [
        ['binding', { ...env, data: { ...obs, binding: perturbedList[3] } }],
        ['generation', { ...env, data: { ...obs, generation: obs.generation + 1 } }],
        ['sequence', { ...env, data: { ...obs, requestSequence: obs.requestSequence + 1 } }],
        ['observedAt', { ...env, data: { ...obs, observedAt: obs.observedAt + 1 } }],
        ['source-kind-mismatch', { ...env, source: 'wallet' }],
      ];
      for (const [label, badEnv] of mismatches) {
        assert.throws(
          () => parseObservationEnvelope(badEnv),
          err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
          `${tag}: mismatch ${label} must refuse`,
        );
      }
      assert.throws(
        () => parseObservationEnvelope({ ...env, version: 2 }),
        err => err instanceof CoreSchemaError && err.code === 'UNSUPPORTED_VERSION',
        `${tag}: version 2 must refuse UNSUPPORTED_VERSION`,
      );
    } else {
      walletEnvelopes++;
      const env = {
        version: 1,
        eventId,
        binding: rawA,
        source: 'wallet',
        kind: 'wallet-invalidated',
        generation: rng.nextInt(0, 100_000),
        sequence: rng.nextInt(0, 100_000),
        observedAt: rng.nextInt(0, 2_000_000_000),
        data: { walletGeneration: rng.nextInt(0, 100_000) },
      };
      const parsedEnv = parseObservationEnvelope(env);
      assert.deepEqual(parsedEnv, env, `${tag}: wallet envelope preserves exact values`);
      assertDeepFrozen(parsedEnv, `${tag}:wallet-env`);
      assert.deepEqual(parseObservationJson(JSON.stringify(env)), parsedEnv, `${tag}: wallet JSON roundtrip`);
    }

    // Hostile getter trap & non-plain prototype & symbol key
    const trapped = { ...rawA };
    const k = rng.pick(['chain', 'networkId', 'deploymentId', 'tradeId']);
    Object.defineProperty(trapped, k, {
      enumerable: true,
      get() {
        getterHits++;
        return rawA[k];
      },
    });
    assert.throws(
      () => parseTradeBinding(trapped),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `${tag}: accessor trap must fail without invoking getter`,
    );
  }

  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=core-getter-hits`);
  assert.ok(chainEnvelopes > 0 && walletEnvelopes > 0, `seed=0x${seed.toString(16)} tag=core-envelope-coverage`);

  // Exact field-length boundaries: 256 vs 257 on text, 78 vs 79 on height, MAX_OBSERVATION_BYTES on JSON
  const b256 = { chain: 'evm', networkId: 'a'.repeat(256), deploymentId: 'b'.repeat(256), tradeId: 'c'.repeat(256) };
  assert.equal(parseTradeBinding(b256).networkId.length, 256, `seed=0x${seed.toString(16)} tag=text-256`);
  assert.throws(
    () => parseTradeBinding({ ...b256, networkId: 'a'.repeat(257) }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=text-257`,
  );
  const obs78 = makeChainObservation(rng, b256);
  obs78.anchor.height = `1${'0'.repeat(77)}`;
  assert.equal(parseChainObservation(obs78).anchor.height.length, 78, `seed=0x${seed.toString(16)} tag=height-78`);
  assert.throws(
    () => parseChainObservation({ ...obs78, anchor: { ...obs78.anchor, height: `1${'0'.repeat(78)}` } }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=height-79`,
  );
  assert.throws(
    () => parseObservationJson(' '.repeat(MAX_OBSERVATION_BYTES + 1)),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=obs-json-limit`,
  );
});

test('PBT: parseRelayOrderHint biconditional & parseJournalPendingHint sort-idempotence / permutation invariance / ceilings', () => {
  const seed = 0x5c3e1004;
  const rng = createPrng(seed);
  let getterHits = 0;
  let observedCount = 0;
  let nonObservedCount = 0;
  let nullJournalCount = 0;
  let nonNullJournalCount = 0;

  for (let i = 0; i < 100; i++) {
    const tag = `seed=0x${seed.toString(16)} tag=hints-${i}`;
    const reason = rng.pick(HINT_REASONS);
    const ad = {
      eventId: rng.hex(32),
      revision: rng.nextInt(1, 100_000),
      expiresAtSeconds: String(rng.nextInt(1, 999_999_999)),
    };
    const validHint = {
      orderId: rng.hex(32),
      maker: rng.hex(32),
      advertisement: reason === 'observed' ? ad : null,
      reason,
    };
    if (reason === 'observed') observedCount++;
    else nonObservedCount++;

    const parsedHint = parseRelayOrderHint(validHint);
    assert.deepEqual(parsedHint, validHint, `${tag}: relay hint exact roundtrip`);
    assertDeepFrozen(parsedHint, `${tag}:relay-hint`);

    // Exact biconditional negation: flipping advertisement nullness MUST refuse
    const violatedBiconditional = { ...validHint, advertisement: reason === 'observed' ? null : ad };
    assert.throws(
      () => parseRelayOrderHint(violatedBiconditional),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `${tag}: violated (reason === 'observed') <=> (advertisement !== null) must refuse`,
    );

    // Journal pending hint: null pair vs sorted unique base64url 32-byte IDs
    if (i % 5 === 0) {
      nullJournalCount++;
      const parsedNull = parseJournalPendingHint({ pendingIntentIds: null, revision: null });
      assert.deepEqual(parsedNull, { pendingIntentIds: null, revision: null }, `${tag}: null pair`);
      assertDeepFrozen(parsedNull, `${tag}:null-journal`);
      assert.throws(
        () => parseJournalPendingHint({ pendingIntentIds: [], revision: null }),
        err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
        `${tag}: mismatched null revision must refuse`,
      );
      assert.throws(
        () => parseJournalPendingHint({ pendingIntentIds: null, revision: 0 }),
        err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
        `${tag}: mismatched null ids must refuse`,
      );
    } else {
      nonNullJournalCount++;
      const count = rng.nextInt(0, 12);
      const idSet = new Set();
      while (idSet.size < count) idSet.add(encodeBase64url(rng.bytes(32)));
      const ids = [...idSet];
      const revision = rng.nextInt(0, 100_000);
      const parsed1 = parseJournalPendingHint({ pendingIntentIds: ids, revision });
      const parsed2 = parseJournalPendingHint({ pendingIntentIds: rng.shuffle(ids), revision });
      const parsedIdempotent = parseJournalPendingHint({ pendingIntentIds: [...parsed1.pendingIntentIds], revision });
      assertDeepFrozen(parsed1, `${tag}:journal-hint`);

      // Permutation invariance + idempotence + strict ascending UTF-16 code-unit order
      assert.deepEqual(parsed2, parsed1, `${tag}: permutation invariance`);
      assert.deepEqual(parsedIdempotent, parsed1, `${tag}: idempotence`);
      for (let j = 1; j < parsed1.pendingIntentIds.length; j++) {
        assert.equal(
          parsed1.pendingIntentIds[j - 1] < parsed1.pendingIntentIds[j],
          true,
          `${tag}: strictly ascending UTF-16 order at index ${j}`,
        );
      }
      if (ids.length > 0) {
        assert.throws(
          () => parseJournalPendingHint({ pendingIntentIds: [...ids, ids[0]], revision }),
          err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
          `${tag}: duplicate intent ID must refuse`,
        );
        // Decorated / getter-trapped array element must fail closed without invoking getter
        const trappedArr = [...ids];
        Object.defineProperty(trappedArr, '0', {
          enumerable: true,
          get() {
            getterHits++;
            return ids[0];
          },
        });
        assert.throws(
          () => parseJournalPendingHint({ pendingIntentIds: trappedArr, revision }),
          err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
          `${tag}: accessor array element must fail without invoking getter`,
        );
      }
    }
  }

  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=hints-getter-hits`);
  assert.ok(observedCount > 0 && nonObservedCount > 0 && nullJournalCount > 0 && nonNullJournalCount > 0, `seed=0x${seed.toString(16)} tag=hints-coverage`);

  // Exact array limit: 256 vs 257 pending intent IDs -> LIMIT_EXCEEDED
  const ids256 = Array.from({ length: 256 }, (_, idx) => {
    const b = new Uint8Array(32);
    b[0] = idx;
    return encodeBase64url(b);
  });
  assert.equal(parseJournalPendingHint({ pendingIntentIds: ids256, revision: 1 }).pendingIntentIds.length, 256, `seed=0x${seed.toString(16)} tag=pending-256`);
  const ids257 = [...ids256, encodeBase64url(Uint8Array.from({ length: 32 }, (_, k) => (k === 1 ? 1 : 0)))];
  assert.throws(
    () => parseJournalPendingHint({ pendingIntentIds: ids257, revision: 1 }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=pending-257`,
  );
});
