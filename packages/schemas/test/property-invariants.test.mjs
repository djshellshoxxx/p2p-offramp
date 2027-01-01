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

function assertAllObjectsNullProto(value, ctx, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertAllObjectsNullProto(value[i], `${ctx}[${i}]`, seen);
    return;
  }
  assert.equal(Object.getPrototypeOf(value), null, `${ctx}: expected null prototype on parsed object`);
  for (const key of Object.keys(value)) {
    assertAllObjectsNullProto(value[key], `${ctx}.${key}`, seen);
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
  const netCount = rng.nextInt(2, 4);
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
    const tokenCount = rng.nextInt(hasNative ? 1 : 2, 3);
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

    const depCount = rng.nextInt(1, 2);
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
  let subarrayCases = 0;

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
    // Recursive null-prototype check across all nested objects
    assertAllObjectsNullProto(parsed, `${tag}:null-proto`);

    // Non-zero byteOffset Uint8Array subarray parity
    const padBefore = rng.nextInt(1, 7);
    const padAfter = rng.nextInt(1, 7);
    const backing = new Uint8Array(padBefore + bytes.byteLength + padAfter);
    backing.fill(0xff);
    backing.set(bytes, padBefore);
    const view = backing.subarray(padBefore, padBefore + bytes.byteLength);
    const parsedSub = parseStrictJsonBytes(view, bytes.byteLength);
    assert.deepEqual(normalizeNullProto(parsedSub), JSON.parse(text), `${tag}: subarray byteOffset mismatch`);
    subarrayCases++;

    if (bytes.byteLength > 0) {
      assert.throws(
        () => parseStrictJsonBytes(bytes, bytes.byteLength - 1),
        err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
        `${tag}: exact maxBytes - 1 must refuse with LIMIT_EXCEEDED`,
      );
    }
  }
  assert.ok(objectCases > 0 && arrayCases > 0 && primitiveCases > 0 && subarrayCases === 160, `seed=0x${seed.toString(16)} tag=strict-json-coverage`);

  // Exact structural ceiling transitions: depth 6 vs 7, 32 vs 33 keys, 256 vs 257 items, 50_000 vs 50_001 nodes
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

  // Exact node ceiling: 1 outer array + 200 inner arrays + (199*250 + 49) zeros = 50,000 nodes vs +1 = 50,001
  const fullInner = `[${Array.from({ length: 250 }, () => '0').join(',')}]`;
  const last49 = `[${Array.from({ length: 49 }, () => '0').join(',')}]`;
  const last50 = `[${Array.from({ length: 50 }, () => '0').join(',')}]`;
  const nodes50000 = utf8.encode(`[${Array.from({ length: 199 }, () => fullInner).join(',')},${last49}]`);
  const nodes50001 = utf8.encode(`[${Array.from({ length: 199 }, () => fullInner).join(',')},${last50}]`);
  assert.equal(parseStrictJsonBytes(nodes50000, MAX_REGISTRY_BYTES).length, 200, `${tagLimits}: exact 50_000 nodes must succeed`);
  assert.throws(
    () => parseStrictJsonBytes(nodes50001, MAX_REGISTRY_BYTES),
    err => err instanceof ValidationError && err.code === 'INVALID_INPUT',
    `${tagLimits}: 50_001 nodes must refuse`,
  );

  // Explicit forbidden inputs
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

test('PBT: parseRegistryBytes preserves values, deep-freezes, is key-order invariant, and enforces every security/uniqueness/ceiling rule', () => {
  const seed = 0x5c3e1002;
  const rng = createPrng(seed);
  let evmCount = 0;
  let solanaCount = 0;
  let httpLocalCount = 0;
  let evmDeploymentsChecked = 0;
  let solDeploymentsChecked = 0;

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

    const expectBad = (mutated, label, code = 'INVALID_INPUT') => {
      assert.throws(
        () => parseRegistryBytes(utf8.encode(JSON.stringify(mutated))),
        err => err instanceof ValidationError && err.code === code,
        `${tag}: ${label} must refuse with ${code}`,
      );
    };

    expectBad({ ...reg, version: 2 }, 'version-2', 'UNSUPPORTED_VERSION');

    const first = reg.networks[0];
    // Duplicate network ID
    const dupNetId = { ...reg, networks: [...reg.networks, { ...first, chainIdentity: first.chain === 'evm' ? '999999991' : randomSolanaKey(rng) }] };
    if (dupNetId.networks[dupNetId.networks.length - 1].chain === 'solana') {
      dupNetId.networks[dupNetId.networks.length - 1].genesisHash = dupNetId.networks[dupNetId.networks.length - 1].chainIdentity;
    }
    expectBad(dupNetId, 'dup-net-id');

    // Duplicate chain:chainIdentity
    expectBad({ ...reg, networks: [...reg.networks, { ...first, id: `${first.id}-dup` }] }, 'dup-chain-identity');

    // HTTP policy: mainnet HTTP, testnet loopback HTTP, local non-loopback HTTP, query, bare '?', '#fragment', creds, non-canonical URL
    const httpMainnet = structuredClone(reg);
    httpMainnet.networks[0].environment = 'mainnet';
    httpMainnet.networks[0].endpoints[0].url = 'http://127.0.0.1:8545/v1';
    expectBad(httpMainnet, 'http-mainnet');

    const httpTestnet = structuredClone(reg);
    httpTestnet.networks[0].environment = 'testnet';
    httpTestnet.networks[0].endpoints[0].url = 'http://127.0.0.1:8545/v1';
    expectBad(httpTestnet, 'http-testnet-loopback');

    const httpLocalRemote = structuredClone(reg);
    httpLocalRemote.networks[0].environment = 'local';
    httpLocalRemote.networks[0].endpoints[0].url = 'http://rpc.example.invalid/v1';
    expectBad(httpLocalRemote, 'http-local-nonloopback');

    for (const [uLabel, uVal] of [
      ['query', 'https://rpc.example.invalid/v1?key=secret'],
      ['bare-query', 'https://rpc.example.invalid/v1?'],
      ['fragment', 'https://rpc.example.invalid/v1#frag'],
      ['creds', 'https://user:pass@rpc.example.invalid/v1'],
      ['non-canonical-case', 'https://RPC.EXAMPLE.INVALID/v1'],
    ]) {
      const m = structuredClone(reg);
      m.networks[0].endpoints[0].url = uVal;
      expectBad(m, `url-${uLabel}`);
    }

    // Empty endpoints & duplicate endpoint id / url
    const emptyEps = structuredClone(reg);
    emptyEps.networks[0].endpoints = [];
    expectBad(emptyEps, 'empty-endpoints');

    const dupEpId = structuredClone(reg);
    dupEpId.networks[0].endpoints = [
      { id: 'ep-same', url: 'https://rpc-a.example.invalid/v1' },
      { id: 'ep-same', url: 'https://rpc-b.example.invalid/v1' },
    ];
    expectBad(dupEpId, 'dup-endpoint-id');

    const dupEpUrl = structuredClone(reg);
    dupEpUrl.networks[0].endpoints = [
      { id: 'ep-a', url: 'https://rpc-same.example.invalid/v1' },
      { id: 'ep-b', url: 'https://rpc-same.example.invalid/v1' },
    ];
    expectBad(dupEpUrl, 'dup-endpoint-url');

    // Duplicate asset ID, duplicate asset address, two native assets, native with non-null address
    const twoNative = structuredClone(reg);
    twoNative.networks[0].assets = [
      { id: 'nat-a', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
      { id: 'nat-b', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
    ];
    twoNative.networks[0].deployments = [];
    expectBad(twoNative, 'two-native');

    const nonNullNative = structuredClone(reg);
    nonNullNative.networks[0].assets = [
      { id: 'nat-bad', kind: 'native', address: randomEvmAddress(rng), decimals: 18, transferPolicy: 'exact-transfer' },
    ];
    nonNullNative.networks[0].deployments = [];
    expectBad(nonNullNative, 'native-nonnull-addr');

    const dupAssetId = structuredClone(reg);
    const firstToken = dupAssetId.networks[0].assets.find(a => a.address !== null);
    dupAssetId.networks[0].assets.push({ ...firstToken, address: randomEvmAddress(rng) });
    expectBad(dupAssetId, 'dup-asset-id');

    const dupAssetAddr = structuredClone(reg);
    dupAssetAddr.networks[0].assets.push({ ...firstToken, id: 'tok-dup-addr' });
    expectBad(dupAssetAddr, 'dup-asset-address');

    // ID '..' traversal refusal
    const dotdot = structuredClone(reg);
    dotdot.releaseId = 'rel..bad';
    expectBad(dotdot, 'dotdot-id');

    // Chain-specific checks (EVM & Solana) including supportedAssetIds, cross-chain mismatches, dup deployment ID/addr
    const evmNet = reg.networks.find(n => n.chain === 'evm');
    assert.ok(evmNet, `${tag}: expected an EVM network`);
    const badEvmZero = structuredClone(reg);
    badEvmZero.networks.find(n => n.id === evmNet.id).assets.push({
      id: 'zero-erc20', kind: 'erc20', address: `0x${'0'.repeat(40)}`, decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(badEvmZero, 'zero-evm-token');

    const badEvmCase = structuredClone(reg);
    badEvmCase.networks.find(n => n.id === evmNet.id).assets.push({
      id: 'upper-erc20', kind: 'erc20', address: `0x${'A'.repeat(40)}`, decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(badEvmCase, 'upper-evm-token');

    const splOnEvm = structuredClone(reg);
    splOnEvm.networks.find(n => n.id === evmNet.id).assets.push({
      id: 'wrong-spl', kind: 'spl', address: randomSolanaKey(rng), decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(splOnEvm, 'spl-on-evm');

    // EVM deployment referential integrity & runtime checks
    evmDeploymentsChecked++;
    const upgEvm = structuredClone(reg);
    upgEvm.networks.find(n => n.id === evmNet.id).deployments[0].runtime.upgradeable = true;
    expectBad(upgEvm, 'upgradeable-evm');

    const solRuntimeOnEvm = structuredClone(reg);
    solRuntimeOnEvm.networks.find(n => n.id === evmNet.id).deployments[0].runtime = {
      kind: 'solana-program', programDataSha256: rng.hex(32), upgradeAuthority: null,
    };
    expectBad(solRuntimeOnEvm, 'sol-runtime-on-evm');

    const unknownSupp = structuredClone(reg);
    unknownSupp.networks.find(n => n.id === evmNet.id).deployments[0].supportedAssetIds = ['does-not-exist'];
    expectBad(unknownSupp, 'unknown-supported-asset');

    const emptySupp = structuredClone(reg);
    emptySupp.networks.find(n => n.id === evmNet.id).deployments[0].supportedAssetIds = [];
    expectBad(emptySupp, 'empty-supported-assets');

    const dupSupp = structuredClone(reg);
    const firstAssetId = evmNet.assets[0].id;
    dupSupp.networks.find(n => n.id === evmNet.id).deployments[0].supportedAssetIds = [firstAssetId, firstAssetId];
    expectBad(dupSupp, 'dup-supported-asset');

    const dupDepId = structuredClone(reg);
    const targetEvm = dupDepId.networks.find(n => n.id === evmNet.id);
    targetEvm.deployments.push({ ...targetEvm.deployments[0], address: randomEvmAddress(rng) });
    expectBad(dupDepId, 'dup-deployment-id');

    const dupDepAddr = structuredClone(reg);
    const targetEvm2 = dupDepAddr.networks.find(n => n.id === evmNet.id);
    targetEvm2.deployments.push({ ...targetEvm2.deployments[0], id: 'dep-dup-addr' });
    expectBad(dupDepAddr, 'dup-deployment-address');

    // Solana checks
    const solNet = reg.networks.find(n => n.chain === 'solana');
    assert.ok(solNet, `${tag}: expected a Solana network`);
    const mismatchSol = structuredClone(reg);
    const targetSol = mismatchSol.networks.find(n => n.id === solNet.id);
    let otherGenesis;
    do { otherGenesis = randomSolanaKey(rng); } while (otherGenesis === targetSol.chainIdentity);
    targetSol.genesisHash = otherGenesis;
    expectBad(mismatchSol, 'sol-chain-genesis-mismatch');

    const badSolCommitment = structuredClone(reg);
    badSolCommitment.networks.find(n => n.id === solNet.id).finality = { kind: 'solana-commitment', commitment: 'confirmed' };
    expectBad(badSolCommitment, 'sol-non-finalized-commitment');

    const erc20OnSol = structuredClone(reg);
    erc20OnSol.networks.find(n => n.id === solNet.id).assets.push({
      id: 'wrong-erc20', kind: 'erc20', address: randomEvmAddress(rng), decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(erc20OnSol, 'erc20-on-solana');

    const shortSolKey = structuredClone(reg);
    shortSolKey.networks.find(n => n.id === solNet.id).assets.push({
      id: 'short-spl', kind: 'spl', address: encodeBase58(Uint8Array.from({ length: 31 }, () => 1)), decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(shortSolKey, 'sol-31-byte-key');

    const longSolKey = structuredClone(reg);
    longSolKey.networks.find(n => n.id === solNet.id).assets.push({
      id: 'long-spl', kind: 'spl', address: encodeBase58(Uint8Array.from({ length: 33 }, () => 1)), decimals: 6, transferPolicy: 'exact-transfer',
    });
    expectBad(longSolKey, 'sol-33-byte-key');

    solDeploymentsChecked++;
    const badProto = structuredClone(reg);
    badProto.networks.find(n => n.id === solNet.id).deployments[0].protocolVersion = 2;
    expectBad(badProto, 'sol-dep-version-2', 'UNSUPPORTED_VERSION');

    const badAuth = structuredClone(reg);
    badAuth.networks.find(n => n.id === solNet.id).deployments[0].runtime.upgradeAuthority = randomSolanaKey(rng);
    expectBad(badAuth, 'sol-nonnull-upgrade-authority');

    const evmRuntimeOnSol = structuredClone(reg);
    evmRuntimeOnSol.networks.find(n => n.id === solNet.id).deployments[0].runtime = {
      kind: 'evm-code', keccak256: rng.hex(32), upgradeable: false,
    };
    expectBad(evmRuntimeOnSol, 'evm-runtime-on-sol');
  }

  assert.ok(evmCount > 0 && solanaCount > 0 && httpLocalCount > 0, `seed=0x${seed.toString(16)} tag=registry-coverage`);
  assert.equal(evmDeploymentsChecked, 40, `seed=0x${seed.toString(16)} tag=registry-cov-evm-deps`);
  assert.equal(solDeploymentsChecked, 40, `seed=0x${seed.toString(16)} tag=registry-cov-sol-deps`);

  // Exact list ceilings: BOTH exact MAX_* (must SUCCEED) AND MAX_* + 1 (must FAIL LIMIT_EXCEEDED)
  const baseReg = makeValidRegistry(rng);
  const netTemplate = baseReg.networks[0];

  const exactNets = {
    ...baseReg,
    networks: Array.from({ length: MAX_NETWORKS }, (_, k) => ({
      ...netTemplate, id: `n-${k}`, chainIdentity: String(k + 1), genesisHash: `0x${(k + 1).toString(16).padStart(64, '0')}`,
    })),
  };
  assert.equal(parseRegistryBytes(utf8.encode(JSON.stringify(exactNets))).networks.length, MAX_NETWORKS, `seed=0x${seed.toString(16)} tag=exact-max-networks`);
  const tooManyNets = { ...exactNets, networks: [...exactNets.networks, { ...netTemplate, id: 'n-over', chainIdentity: String(MAX_NETWORKS + 1) }] };
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(tooManyNets))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=over-max-networks`,
  );

  const exactEps = structuredClone(baseReg);
  exactEps.networks[0].endpoints = Array.from({ length: MAX_ENDPOINTS }, (_, k) => ({ id: `e-${k}`, url: `https://rpc-${k}.example.invalid/v1` }));
  assert.equal(parseRegistryBytes(utf8.encode(JSON.stringify(exactEps))).networks[0].endpoints.length, MAX_ENDPOINTS, `seed=0x${seed.toString(16)} tag=exact-max-endpoints`);
  exactEps.networks[0].endpoints.push({ id: 'e-over', url: 'https://rpc-over.example.invalid/v1' });
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(exactEps))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=over-max-endpoints`,
  );

  const exactAssets = structuredClone(baseReg);
  exactAssets.networks[0].assets = Array.from({ length: MAX_ASSETS }, (_, k) => ({
    id: `a-${k}`, kind: 'erc20', address: `0x${(k + 1).toString(16).padStart(40, '0')}`, decimals: 6, transferPolicy: 'exact-transfer',
  }));
  exactAssets.networks[0].deployments = [];
  assert.equal(parseRegistryBytes(utf8.encode(JSON.stringify(exactAssets))).networks[0].assets.length, MAX_ASSETS, `seed=0x${seed.toString(16)} tag=exact-max-assets`);
  exactAssets.networks[0].assets.push({
    id: 'a-over', kind: 'erc20', address: `0x${(MAX_ASSETS + 1).toString(16).padStart(40, '0')}`, decimals: 6, transferPolicy: 'exact-transfer',
  });
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(exactAssets))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=over-max-assets`,
  );

  const exactDeps = structuredClone(baseReg);
  exactDeps.networks[0].deployments = Array.from({ length: MAX_DEPLOYMENTS }, (_, k) => ({
    id: `d-${k}`, address: `0x${(k + 1).toString(16).padStart(40, '0')}`, protocolVersion: 1,
    artifactSha256: rng.hex(32), runtime: { kind: 'evm-code', keccak256: rng.hex(32), upgradeable: false },
    supportedAssetIds: [exactDeps.networks[0].assets[0].id],
  }));
  assert.equal(parseRegistryBytes(utf8.encode(JSON.stringify(exactDeps))).networks[0].deployments.length, MAX_DEPLOYMENTS, `seed=0x${seed.toString(16)} tag=exact-max-deployments`);
  exactDeps.networks[0].deployments.push({
    id: 'd-over', address: `0x${(MAX_DEPLOYMENTS + 1).toString(16).padStart(40, '0')}`, protocolVersion: 1,
    artifactSha256: rng.hex(32), runtime: { kind: 'evm-code', keccak256: rng.hex(32), upgradeable: false },
    supportedAssetIds: [exactDeps.networks[0].assets[0].id],
  });
  assert.throws(
    () => parseRegistryBytes(utf8.encode(JSON.stringify(exactDeps))),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=over-max-deployments`,
  );

  // MAX_REGISTRY_BYTES + 1 refusal
  assert.throws(
    () => parseRegistryBytes(new Uint8Array(MAX_REGISTRY_BYTES + 1)),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=over-max-registry-bytes`,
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
    // Valid Object.create(null) plain record must also be accepted
    const nullProtoA = Object.assign(Object.create(null), rawA);
    assert.deepEqual(parseTradeBinding(nullProtoA), a, `${tag}: null-proto binding accepted`);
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

    // Observation & Envelope roundtrip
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

    // Hostile getter trap, non-plain prototype, and symbol key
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
    const customProto = Object.assign(Object.create({ inherited: 1 }), rawA);
    assert.throws(
      () => parseTradeBinding(customProto),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `${tag}: non-plain prototype must fail`,
    );
    const withSymbol = { ...rawA, [Symbol('extra')]: 'x' };
    assert.throws(
      () => parseTradeBinding(withSymbol),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `${tag}: symbol key must fail`,
    );
  }

  assert.equal(getterHits, 0, `seed=0x${seed.toString(16)} tag=core-getter-hits`);
  assert.ok(chainEnvelopes > 0 && walletEnvelopes > 0, `seed=0x${seed.toString(16)} tag=core-envelope-coverage`);

  // Exact field-length boundaries: 256 vs 257 on text/hash, 78 vs 79 + leading zero on height, ASCII & UTF-8 MAX_OBSERVATION_BYTES
  const b256 = { chain: 'evm', networkId: 'a'.repeat(256), deploymentId: 'b'.repeat(256), tradeId: 'c'.repeat(256) };
  assert.equal(parseTradeBinding(b256).networkId.length, 256, `seed=0x${seed.toString(16)} tag=text-256`);
  assert.throws(
    () => parseTradeBinding({ ...b256, networkId: 'a'.repeat(257) }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=text-257`,
  );
  const obs78 = makeChainObservation(rng, b256);
  obs78.anchor.height = `1${'0'.repeat(77)}`;
  obs78.anchor.hash = 'h'.repeat(256);
  assert.equal(parseChainObservation(obs78).anchor.height.length, 78, `seed=0x${seed.toString(16)} tag=height-78`);
  assert.equal(parseChainObservation(obs78).anchor.hash.length, 256, `seed=0x${seed.toString(16)} tag=hash-256`);
  assert.throws(
    () => parseChainObservation({ ...obs78, anchor: { ...obs78.anchor, height: `1${'0'.repeat(78)}` } }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=height-79`,
  );
  assert.throws(
    () => parseChainObservation({ ...obs78, anchor: { ...obs78.anchor, height: '01' } }),
    err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
    `seed=0x${seed.toString(16)} tag=height-leading-zero`,
  );
  assert.throws(
    () => parseChainObservation({ ...obs78, anchor: { ...obs78.anchor, hash: 'h'.repeat(257) } }),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=hash-257`,
  );
  assert.throws(
    () => parseObservationJson(' '.repeat(MAX_OBSERVATION_BYTES + 1)),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=obs-json-ascii-limit`,
  );
  // Multi-byte UTF-8 string whose UTF-16 length <= MAX_OBSERVATION_BYTES yet UTF-8 bytes > MAX_OBSERVATION_BYTES
  const multiByteOver = '\u20ac'.repeat(Math.floor(MAX_OBSERVATION_BYTES / 3) + 1);
  assert.ok(multiByteOver.length < MAX_OBSERVATION_BYTES, `seed=0x${seed.toString(16)} tag=obs-json-utf8-precheck-len`);
  assert.ok(utf8.encode(multiByteOver).byteLength > MAX_OBSERVATION_BYTES, `seed=0x${seed.toString(16)} tag=obs-json-utf8-precheck-bytes`);
  assert.throws(
    () => parseObservationJson(multiByteOver),
    err => err instanceof CoreSchemaError && err.code === 'LIMIT_EXCEEDED',
    `seed=0x${seed.toString(16)} tag=obs-json-utf8-limit`,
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

  // RelayOrderHint field-boundary refusals
  const baseObserved = {
    orderId: 'aa'.repeat(32),
    maker: 'bb'.repeat(32),
    advertisement: { eventId: 'cc'.repeat(32), revision: 1, expiresAtSeconds: '999999999999' },
    reason: 'observed',
  };
  assert.equal(parseRelayOrderHint(baseObserved).advertisement.expiresAtSeconds, '999999999999', `seed=0x${seed.toString(16)} tag=hint-12-digit-exp`);
  const badHints = [
    ['rev-0', { ...baseObserved, advertisement: { ...baseObserved.advertisement, revision: 0 } }],
    ['exp-0', { ...baseObserved, advertisement: { ...baseObserved.advertisement, expiresAtSeconds: '0' } }],
    ['exp-lead0', { ...baseObserved, advertisement: { ...baseObserved.advertisement, expiresAtSeconds: '01' } }],
    ['exp-13digits', { ...baseObserved, advertisement: { ...baseObserved.advertisement, expiresAtSeconds: '1000000000000' } }],
    ['upper-orderId', { ...baseObserved, orderId: 'AA'.repeat(32) }],
    ['upper-maker', { ...baseObserved, maker: 'BB'.repeat(32) }],
    ['upper-eventId', { ...baseObserved, advertisement: { ...baseObserved.advertisement, eventId: 'CC'.repeat(32) } }],
  ];
  for (const [label, bad] of badHints) {
    assert.throws(
      () => parseRelayOrderHint(bad),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `seed=0x${seed.toString(16)} tag=hint-bad-${label}`,
    );
  }

  // Sparse, decorated, and Array-subclass rejections on parseJournalPendingHint
  const oneId = encodeBase64url(Uint8Array.from({ length: 32 }, (_, k) => k));
  class SubArray extends Array {}
  const subArr = new SubArray(oneId);
  const decoratedArr = Object.assign([oneId], { extra: 'x' });
  const sparseArr = new Array(2);
  sparseArr[0] = oneId;
  for (const [label, badArr] of [['sparse', sparseArr], ['decorated', decoratedArr], ['subclass', subArr]]) {
    assert.throws(
      () => parseJournalPendingHint({ pendingIntentIds: badArr, revision: 1 }),
      err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT',
      `seed=0x${seed.toString(16)} tag=journal-bad-arr-${label}`,
    );
  }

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
