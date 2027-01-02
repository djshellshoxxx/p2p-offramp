import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { decodeBase64url, encodeBase64url } from '../../../packages/schemas/index.ts';
import { SessionTransportPolicy } from '../../../packages/transport/src/policy.ts';
import { EncryptedVaultService, VaultStorageError } from '../../../packages/storage/src/vault-service.ts';
import { EncryptedBackupService } from '../../../packages/storage/src/backup-service.ts';
import {
  createGiftWrap,
  createLocalNobleNostrProvider,
  createRelayEventCrypto,
  createSeal,
  createTradeChat,
  createUnsignedEvent,
  signEvent,
  tradeConversationId,
} from '../../../packages/nostr-crypto/index.ts';
import {
  createRelayPool,
  DEFAULT_TIMING,
  POOL_LIMITS,
  webSocketConnector,
} from '../../../packages/relay/src/pool.ts';
import { FRAME_LIMITS } from '../../../packages/relay/src/nip01.ts';
import { encodeMessage } from '../../../packages/messaging/src/envelope.ts';
import {
  createDurableTradeChat,
  DEFAULT_HISTORY_MESSAGES,
  HISTORY_FORMAT,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_MESSAGES,
} from '../../../packages/messaging/src/durable-chat.ts';

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;
const PASS = 'synthetic-relay-chat-pbt-pass-2027!';
const TRADE_ID = 'ab'.repeat(32);
const BINDING = Object.freeze({
  chain: 'evm',
  networkId: 'local-evm',
  deploymentId: 'escrow-local-v1',
  tradeId: TRADE_ID,
});
const FAST_TIMING = Object.freeze({
  backoffCeilingsMs: [2, 2, 2, 2, 2, 2],
  stableMs: 1_000,
  connectTimeoutMs: 25,
  publishTimeoutMs: 25,
});

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function deferred() {
  let resolve;
  const promise = new Promise(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i++) await null;
}

function keyPairFromInt(n) {
  const secretKey = new Uint8Array(32);
  secretKey[30] = (n >> 8) & 0xff;
  secretKey[31] = n & 0xff;
  if (secretKey[30] === 0 && secretKey[31] === 0) secretKey[31] = 1;
  const publicKey = Buffer.from(schnorr.getPublicKey(secretKey)).toString('hex');
  return Object.freeze({ secretKey, publicKey });
}

function makeFastVaultProvider(seed) {
  const rng = mulberry32(seed);
  return {
    getRandomValues(target) {
      target.set(randBytes(rng, target.byteLength));
      return target;
    },
    subtle: {
      importKey: (format, keyData, alg, extractable, usages) =>
        webcrypto.subtle.importKey(format, keyData, alg, extractable, usages),
      deriveKey: (alg, baseKey, derived, extractable, usages) =>
        webcrypto.subtle.deriveKey({ ...alg, iterations: 10 }, baseKey, derived, extractable, usages),
      encrypt: (alg, key, data) => webcrypto.subtle.encrypt(alg, key, data),
      decrypt: (alg, key, data) => webcrypto.subtle.decrypt(alg, key, data),
      digest: (alg, data) => webcrypto.subtle.digest(alg, data),
    },
  };
}

function makeMemoryVaultStore() {
  const rows = new Map();
  const calls = { add: 0, cas: 0 };
  const hooks = { beforeCas: null, afterCas: null };
  const store = {
    subscribeInvalidation: () => () => {},
    async get(id) {
      const row = rows.get(id);
      return row === undefined ? undefined : structuredClone(row);
    },
    async listProfileIds() {
      return Object.freeze({ profileIds: Object.freeze([...rows.keys()]), truncated: false });
    },
    async add(envelope, options) {
      options?.assertCurrent?.();
      if (rows.has(envelope.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(envelope.profileId, structuredClone(envelope));
      calls.add++;
    },
    async compareAndSwap(expected, next, options) {
      if (hooks.beforeCas) await hooks.beforeCas(expected, next, options);
      options?.assertCurrent?.();
      const current = rows.get(expected.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new VaultStorageError('CONFLICT');
      }
      rows.set(next.profileId, structuredClone(next));
      calls.cas++;
      if (hooks.afterCas) await hooks.afterCas(expected, next, options);
    },
    async addWithSource(source, next, options) {
      options?.assertCurrent?.();
      const current = rows.get(source.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(source)) {
        throw new VaultStorageError('CONFLICT');
      }
      if (rows.has(next.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(next.profileId, structuredClone(next));
    },
    close() {},
  };
  return { store, rows, calls, hooks };
}

function makeBroker({
  endpoints = ['relay-a', 'relay-b', 'relay-c', 'relay-d', 'relay-e'],
  endpointURLs = {},
  coverage = 'verified-private',
  mode = 'strict',
  empty = false,
} = {}) {
  const urls = new Map(endpoints.map(id => [id, endpointURLs[id] ?? `wss://${id}.fixture.invalid/`]));
  const listeners = new Set();
  const registry = {
    coverage,
    consent: true,
    inspect(channel) {
      return {
        channel,
        coverage: registry.coverage,
        adapterId: 'fixture-adapter',
        expiresAt: registry.coverage === 'unknown' || registry.coverage === 'unsupported' ? null : 1e15,
      };
    },
    capture(binding, owner) {
      if (!urls.has(binding.endpointId) || binding.channel !== 'relay') return null;
      let live = true;
      const grantListeners = new Set();
      const data = {
        version: 1,
        request: { ...binding },
        endpoint: {
          id: binding.endpointId,
          channel: 'relay',
          url: urls.get(binding.endpointId),
          adapterId: 'fixture-adapter',
          methods: ['read', 'publish'],
        },
        evidence: registry.inspect('relay'),
        directConsent: registry.consent,
      };
      return {
        owner,
        snapshot: () => data,
        current: o => live && o === owner,
        subscribeInvalidation: l => {
          grantListeners.add(l);
          return () => grantListeners.delete(l);
        },
        dispose: () => {
          live = false;
        },
      };
    },
    subscribeInvalidation(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const broker = empty ? new SessionTransportPolicy() : new SessionTransportPolicy({ trustedRegistry: registry });
  broker.setMode(mode);
  const relays = endpoints.map(id => Object.freeze({ endpointId: id, url: urls.get(id) }));
  return { broker, registry, relays };
}

function makeMemorySockets({ autoOpen = true, autoCloseOnClose = true } = {}) {
  const sockets = [];
  const attempts = [];
  const onConnectHooks = [];
  const connector = (url, signal) => {
    attempts.push({ url, aborted: signal.aborted });
    const sock = {
      url,
      signal,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      sent: [],
      closeCalls: 0,
      closed: false,
      sendThrow: null,
      send(text) {
        if (sock.sendThrow) throw sock.sendThrow;
        sock.sent.push(text);
      },
      close() {
        sock.closeCalls++;
        if (autoCloseOnClose && !sock.closed) {
          sock.closed = true;
          sock.onclose?.({});
        }
      },
      emitOpen() {
        sock.onopen?.({});
      },
      emitMessage(data) {
        sock.onmessage?.({ data });
      },
      emitClose() {
        if (!sock.closed) {
          sock.closed = true;
          sock.onclose?.({});
        }
      },
      emitError() {
        sock.onerror?.({});
      },
    };
    sockets.push(sock);
    const hook = onConnectHooks.shift();
    if (hook) {
      hook(sock);
    } else if (autoOpen) {
      (async () => {
        await null;
        if (!sock.closed) sock.emitOpen();
      })();
    }
    return sock;
  };
  return { sockets, attempts, onConnectHooks, connector };
}

function makeWaiter() {
  const waiters = [];
  let latest = [];
  const onStatus = snap => {
    latest = snap;
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(snap)) {
        const w = waiters.splice(i, 1)[0];
        w.d.resolve(snap);
      }
    }
  };
  const waitFor = pred => {
    if (pred(latest)) return (async () => latest)();
    const d = deferred();
    waiters.push({ pred, d });
    return d.promise;
  };
  return { onStatus, waitFor, getLatest: () => latest };
}

function makeDummyEvent(idByte, { pubkey = '11'.repeat(32), createdAt = NOW_SEC, kind = 1, tags = [], content = 'hi' } = {}) {
  return Object.freeze({
    id: idByte.toString(16).padStart(64, '0'),
    pubkey,
    created_at: createdAt,
    kind,
    tags: Object.freeze(tags.map(t => Object.freeze([...t]))),
    content,
    sig: '22'.repeat(64),
  });
}

function makeEnvelopeBytes(sender, recipient, overrides = {}) {
  const res = encodeMessage({
    format: 'p2p-offramp-message',
    version: 1,
    binding: BINDING,
    termsHash: TRADE_ID,
    messageId: '01'.repeat(16),
    sender: sender.publicKey,
    recipient: recipient.publicKey,
    kind: 'text',
    createdAt: 100,
    body: 'fixture private note',
    ...overrides,
  });
  assert.equal(res.ok, true, 'seed=0x82000000 tag=init: encodeMessage fixture succeeds');
  return res.value;
}

const NOSTR_PROVIDER = createLocalNobleNostrProvider();

// ============================================================================
// TEST 1: pool.ts Part 1 — Constants, webSocketConnector, Constructor, Filters, Handlers, URL & G05 Broker
// ============================================================================
test('PBT: createRelayPool constants, constructor, filter/handler validation, URL pinning & G05 broker enforcement', async () => {
  const seed = 0x82000001;
  const tag = `seed=0x${seed.toString(16)} tag=relay-pool-policy`;

  // 1. Exact constants & webSocketConnector!
  assert.deepEqual(
    POOL_LIMITS,
    {
      maxCandidates: 16,
      maxRelays: 4,
      maxSubscriptionsPerRelay: 4,
      maxFiltersPerSubscription: 2,
      maxFilterLimit: 100,
      maxHistorySeconds: 86_400,
      maxGiftWrapHistorySeconds: 259_200,
      eventsPerMinute: 120,
      burst: 20,
      overloadWindowMs: 10_000,
      overloadWindowsToDisconnect: 3,
      maxEventsPerSubscription: 1000,
      maxDedupIds: 4096,
      maxPublishInFlight: 32,
      banPenalty: 10,
      maxReconnects: 6,
    },
    `${tag}: POOL_LIMITS exact`,
  );
  assert.equal(Object.isFrozen(POOL_LIMITS), true, `${tag}: POOL_LIMITS frozen`);
  assert.deepEqual(
    DEFAULT_TIMING,
    {
      backoffCeilingsMs: [1000, 2000, 4000, 8000, 16_000, 30_000],
      stableMs: 60_000,
      connectTimeoutMs: 10_000,
      publishTimeoutMs: 10_000,
    },
    `${tag}: DEFAULT_TIMING exact`,
  );
  assert.equal(Object.isFrozen(DEFAULT_TIMING), true, `${tag}: DEFAULT_TIMING frozen`);

  // webSocketConnector invokes platform WebSocket with exact URL (restored in try/finally)!
  const origWS = globalThis.WebSocket;
  const wsSeenUrls = [];
  globalThis.WebSocket = class FakeGlobalWS {
    constructor(url) {
      wsSeenUrls.push(url);
      this.url = url;
    }
    send() {}
    close() {}
  };
  try {
    const wsObj = webSocketConnector('wss://connector.fixture.invalid/', new AbortController().signal);
    assert.deepEqual(wsSeenUrls, ['wss://connector.fixture.invalid/'], `${tag}: webSocketConnector constructs WebSocket with exact URL`);
    assert.equal(wsObj.url, 'wss://connector.fixture.invalid/', `${tag}: webSocketConnector returns constructed socket`);
  } finally {
    globalThis.WebSocket = origWS;
  }

  // 2. Constructor bounds, duplicate endpoints, defensive cfg clone, observer fault isolation, maxRelays clamp!
  const baseBroker = makeBroker().broker;
  const okVerifier = { verifyEvent: () => true };
  assert.throws(
    () =>
      createRelayPool({
        broker: baseBroker,
        relays: Array.from({ length: 17 }, (_, i) => ({ endpointId: `r${i}`, url: `wss://r${i}.fixture.invalid/` })),
        verifier: okVerifier,
      }),
    err => err instanceof RangeError && err.message === 'too many relays',
    `${tag}: >16 candidates throws RangeError('too many relays')`,
  );
  assert.throws(
    () =>
      createRelayPool({
        broker: baseBroker,
        relays: [
          { endpointId: 'dup', url: 'wss://a.fixture.invalid/' },
          { endpointId: 'dup', url: 'wss://b.fixture.invalid/' },
        ],
        verifier: okVerifier,
      }),
    err => err instanceof RangeError && err.message === 'duplicate relay',
    `${tag}: duplicate endpointId throws RangeError('duplicate relay')`,
  );

  // Exact 16 candidates allowed & maxRelays: 99 clamped to 4!
  const ids16 = Array.from({ length: 16 }, (_, i) => `r${i}`);
  const b16 = makeBroker({ endpoints: ids16 });
  const net16 = makeMemorySockets();
  const w16 = makeWaiter();
  const pool16 = createRelayPool({
    broker: b16.broker,
    relays: b16.relays,
    verifier: okVerifier,
    connect: net16.connector,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
    maxRelays: 99,
    onStatus: s => {
      w16.onStatus(s);
      throw new Error('observer-fault-must-be-isolated');
    },
  });
  try {
    assert.equal(Object.isFrozen(pool16), true, `${tag}: pool is frozen`);
    const initSt = pool16.status();
    assert.equal(initSt.length === 16 && initSt.every(s => Object.isFrozen(s) && s.state === 'idle'), true, `${tag}: initial status has 16 frozen idle entries`);
    const sub16 = pool16.subscribe([{ kinds: [1], since: NOW_SEC - 60, limit: 10 }], { onEvent() {} });
    assert.equal(sub16.ok, true, `${tag}: subscribe succeeds on 16-candidate pool`);
    await w16.waitFor(st => st.filter(x => x.state === 'open').length === 4);
    await flushMicrotasks();
    assert.equal(net16.attempts.length, 4, `${tag}: maxRelays=99 clamped to POOL_LIMITS.maxRelays (4)`);
  } finally {
    pool16.close();
  }

  // maxRelays: 0 clamped to 1 & defensive cfg.url clone!
  const bClamp = makeBroker({ endpoints: ['relay-a', 'relay-b'] });
  const netClamp = makeMemorySockets();
  const wClamp = makeWaiter();
  const mutableCfg = [{ endpointId: 'relay-a', url: 'wss://relay-a.fixture.invalid/' }, { endpointId: 'relay-b', url: 'wss://relay-b.fixture.invalid/' }];
  const poolClamp = createRelayPool({
    broker: bClamp.broker,
    relays: mutableCfg,
    verifier: okVerifier,
    connect: netClamp.connector,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
    maxRelays: 0,
    onStatus: wClamp.onStatus,
  });
  try {
    mutableCfg[0].url = 'http://evil.invalid/';
    assert.equal(poolClamp.subscribe([{ kinds: [1], since: NOW_SEC - 60, limit: 10 }], { onEvent() {} }).ok, true, `${tag}: subscribe on clamped pool`);
    await wClamp.waitFor(st => st.filter(x => x.state === 'open').length === 1);
    await flushMicrotasks();
    assert.equal(netClamp.attempts.length === 1 && netClamp.attempts[0].url === 'wss://relay-a.fixture.invalid/', true, `${tag}: maxRelays=0 clamps to 1 & defensive cfg clone preserves original URL`);
  } finally {
    poolClamp.close();
  }

  // 3. Complete normalize(filters) & handlerDescriptor matrix!
  const validFilter = (over = {}) => ({ kinds: [1], since: NOW_SEC - 100, limit: 10, ...over });
  const noopHandlers = { onEvent() {} };
  const poolNorm = createRelayPool({
    broker: baseBroker,
    relays: [],
    verifier: okVerifier,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
  });
  try {
    class SubFilter {}
    let filterGetterHits = 0;
    const getterFilter = { kinds: [1], since: NOW_SEC - 100 };
    Object.defineProperty(getterFilter, 'limit', { enumerable: true, get() { filterGetterHits++; return 10; } });
    const nonEnumFilter = { kinds: [1], since: NOW_SEC - 100 };
    Object.defineProperty(nonEnumFilter, 'limit', { value: 10, enumerable: false });

    const goodHex = 'aa'.repeat(32);
    for (const [label, badFilters] of [
      ['empty-filters', []],
      ['3-filters', [validFilter(), validFilter(), validFilter()]],
      ['null-filter', [null]],
      ['array-filter', [[]]],
      ['sub-proto-filter', [Object.assign(new SubFilter(), validFilter())]],
      ['unknown-key', [validFilter({ extra: 1 })]],
      ['getter-prop', [getterFilter]],
      ['non-enum-prop', [nonEnumFilter]],
      ['empty-kinds', [validFilter({ kinds: [] })]],
      ['9-kinds', [validFilter({ kinds: [0, 1, 2, 3, 4, 5, 6, 7, 8] })]],
      ['neg-kind', [validFilter({ kinds: [-1] })]],
      ['over-65535-kind', [validFilter({ kinds: [65_536] })]],
      ['float-kind', [validFilter({ kinds: [1.5] })]],
      ['limit-0', [validFilter({ limit: 0 })]],
      ['limit-101', [validFilter({ limit: 101 })]],
      ['limit-float', [validFilter({ limit: 1.5 })]],
      ['since-neg', [validFilter({ since: -1 })]],
      ['since-float', [validFilter({ since: 1.5 })]],
      ['history-too-old-normal', [validFilter({ since: NOW_SEC - 86_401 })]],
      ['history-too-old-giftwrap', [validFilter({ kinds: [1059], since: NOW_SEC - 259_201 })]],
      ['history-too-old-mixed-1059-and-1', [validFilter({ kinds: [1059, 1], since: NOW_SEC - 86_401 })]],
      ['empty-authors', [validFilter({ authors: [] })]],
      ['17-authors', [validFilter({ authors: Array.from({ length: 17 }, () => goodHex) })]],
      ['uppercase-author', [validFilter({ authors: ['AA'.repeat(32)] })]],
      ['bad-p-tag', [validFilter({ '#p': ['not-hex'] })]],
      ['oversized-d-tag', [validFilter({ '#d': ['x'.repeat(FRAME_LIMITS.maxTagItemBytes + 1)] })]],
      ['non-string-t-tag', [validFilter({ '#t': [123] })]],
    ]) {
      assert.deepEqual(poolNorm.subscribe(badFilters, noopHandlers), { ok: false, error: 'INVALID_FILTER' }, `${tag}: subscribe rejects bad filter (${label})`);
    }
    assert.equal(filterGetterHits, 0, `${tag}: normalize never invokes filter accessor getter`);

    // Hostile handlers & prototype chain depth (16 allowed, 17 refused, Object.prototype ignored)!
    let evGetterHits = 0;
    const getterHandler = {};
    Object.defineProperty(getterHandler, 'onEvent', { enumerable: true, get() { evGetterHits++; return () => {}; } });
    let eoseGetterHits = 0;
    const eoseGetterHandler = { onEvent() {} };
    Object.defineProperty(eoseGetterHandler, 'onEose', { enumerable: true, get() { eoseGetterHits++; return () => {}; } });

    // Chain of exact depth 16 vs 17!
    let proto16 = { onEvent() {} };
    for (let i = 1; i < 16; i++) proto16 = Object.create(proto16);
    const proto17 = Object.create(proto16);

    for (const [label, badH] of [
      ['null', null],
      ['array', []],
      ['missing-onEvent', {}],
      ['non-fn-onEvent', { onEvent: 42 }],
      ['non-fn-onEose', { onEvent() {}, onEose: 'bad' }],
      ['getter-onEvent', getterHandler],
      ['getter-onEose', eoseGetterHandler],
      ['proto-depth-17', proto17],
    ]) {
      assert.deepEqual(poolNorm.subscribe([validFilter()], badH), { ok: false, error: 'INVALID_FILTER' }, `${tag}: subscribe rejects bad handlers (${label})`);
    }
    assert.equal(evGetterHits === 0 && eoseGetterHits === 0, true, `${tag}: handlerDescriptor never invokes getters`);

    // Exact valid boundaries: 2 filters, null-proto filter, kinds [0, 65535], exact history edges (86400 & 259200), 16 authors/tags, depth-16 handler, class-instance method, max 4 subs -> 5th LIMIT_EXCEEDED!
    const nullProtoF = Object.assign(Object.create(null), {
      kinds: [0, 65_535],
      since: NOW_SEC - 86_400,
      limit: 100,
      authors: Array.from({ length: 16 }, () => goodHex),
      '#d': ['tag-ok'],
      '#t': ['t1'],
      '#k': ['1'],
      '#a': ['30078:aa:id'],
      '#p': [goodHex],
    });
    const giftWrapEdgeF = { kinds: [1059], since: NOW_SEC - 259_200, limit: 1 };
    const s1 = poolNorm.subscribe([nullProtoF, giftWrapEdgeF], proto16);
    assert.equal(s1.ok && Object.isFrozen(s1.value) && s1.value.id === 's1', true, `${tag}: exact boundary filters + depth-16 handler accepted as s1`);
    assert.equal(poolNorm.subscribe([validFilter()], { onEvent() {}, onEose: undefined }).ok, true, `${tag}: onEose: undefined accepted (s2)`);
    assert.equal(poolNorm.subscribe([validFilter()], noopHandlers).ok, true, `${tag}: s3 accepted`);
    assert.equal(poolNorm.subscribe([validFilter()], noopHandlers).ok, true, `${tag}: s4 accepted`);
    assert.deepEqual(poolNorm.subscribe([validFilter()], noopHandlers), { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}: 5th subscription refused LIMIT_EXCEEDED`);
  } finally {
    poolNorm.close();
  }
  assert.deepEqual(poolNorm.subscribe([validFilter()], noopHandlers), { ok: false, error: 'CLOSED' }, `${tag}: closed pool subscribe returns CLOSED`);
  assert.deepEqual(await poolNorm.publish(makeDummyEvent(1)), { ok: false, error: 'CLOSED' }, `${tag}: closed pool publish returns CLOSED`);
  poolNorm.close(); // idempotent close!

  // Invalid / null / throwing / pool-closing nowSeconds callbacks!
  for (const badWall of [-1, 1.5, '100']) {
    const pBadWall = createRelayPool({ broker: baseBroker, relays: [], verifier: okVerifier, nowSeconds: () => badWall });
    try {
      assert.deepEqual(pBadWall.subscribe([validFilter()], noopHandlers), { ok: false, error: 'INVALID_FILTER' }, `${tag}: invalid nowSeconds (${String(badWall)}) -> INVALID_FILTER`);
    } finally {
      pBadWall.close();
    }
  }
  const pNullWall = createRelayPool({ broker: baseBroker, relays: [], verifier: okVerifier, nowSeconds: () => null });
  try {
    assert.equal(pNullWall.subscribe([validFilter({ since: 0 })], noopHandlers).ok, true, `${tag}: null nowSeconds permits since=0`);
  } finally {
    pNullWall.close();
  }
  const pThrowWall = createRelayPool({ broker: baseBroker, relays: [], verifier: okVerifier, nowSeconds: () => { throw new Error('clock-boom'); } });
  try {
    assert.deepEqual(pThrowWall.subscribe([validFilter()], noopHandlers), { ok: false, error: 'INVALID_FILTER' }, `${tag}: throwing nowSeconds -> INVALID_FILTER`);
  } finally {
    pThrowWall.close();
  }
  let pCloseInWall = null;
  pCloseInWall = createRelayPool({
    broker: baseBroker,
    relays: [],
    verifier: okVerifier,
    nowSeconds: () => {
      pCloseInWall.close();
      return NOW_SEC;
    },
  });
  assert.deepEqual(pCloseInWall.subscribe([validFilter()], noopHandlers), { ok: false, error: 'CLOSED' }, `${tag}: closing pool inside nowSeconds -> CLOSED`);

  // 4. URL validation matrix & G05 broker strict/direct/revocation/capture-throw/retry enforcement!
  const badUrlList = [
    ['non-string', 123],
    ['over-2048', `wss://${'a'.repeat(2045)}/`],
    ['http-scheme', 'http://relay.fixture.invalid/'],
    ['ws-scheme', 'ws://relay.fixture.invalid/'],
    ['space', 'wss://relay.fixture.invalid/ a'],
    ['backslash', 'wss://relay.fixture.invalid\\a'],
    ['fragment', 'wss://relay.fixture.invalid/#frag'],
    ['username', 'wss://user@relay.fixture.invalid/'],
    ['password', 'wss://:pass@relay.fixture.invalid/'],
    ['at-authority', 'wss://@relay.fixture.invalid/'],
    ['malformed', 'wss://[bad/'],
  ];
  for (const [label, badUrl] of badUrlList) {
    const netBad = makeMemorySockets();
    const wBad = makeWaiter();
    const bBad = makeBroker({ endpoints: ['r-bad'], endpointURLs: { 'r-bad': 'wss://ok.fixture.invalid/' } });
    const pBad = createRelayPool({
      broker: bBad.broker,
      relays: [{ endpointId: 'r-bad', url: badUrl }],
      verifier: okVerifier,
      connect: netBad.connector,
      nowSeconds: () => NOW_SEC,
      timing: FAST_TIMING,
      onStatus: wBad.onStatus,
    });
    try {
      pBad.subscribe([validFilter()], noopHandlers);
      const st = await wBad.waitFor(s => s[0]?.state === 'blocked');
      assert.equal(st[0].reason === 'INVALID_ENDPOINT' && netBad.attempts.length === 0, true, `${tag}: invalid URL (${label}) -> blocked/INVALID_ENDPOINT with 0 connects`);
    } finally {
      pBad.close();
    }
  }

  // Strict mode with direct coverage -> POLICY_BLOCKED (0 connects), then switching to ordinary + retry() connects, then switching back to strict revokes live socket -> blocked!
  const bPolicy = makeBroker({ endpoints: ['relay-a', 'relay-unlisted'], coverage: 'direct', mode: 'strict' });
  const netPolicy = makeMemorySockets();
  const wPolicy = makeWaiter();
  const pPolicy = createRelayPool({
    broker: bPolicy.broker,
    relays: [
      { endpointId: 'relay-a', url: 'wss://relay-a.fixture.invalid/' },
      { endpointId: 'relay-unlisted', url: 'wss://relay-unlisted.fixture.invalid/' },
    ],
    verifier: okVerifier,
    connect: netPolicy.connector,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
    onStatus: wPolicy.onStatus,
  });
  try {
    // Unlist relay-unlisted from broker by using a broker that only knows relay-a!
    pPolicy.subscribe([validFilter()], noopHandlers);
    await wPolicy.waitFor(st => st.every(x => x.state === 'blocked'));
    assert.equal(netPolicy.attempts.length, 0, `${tag}: strict + direct makes 0 connects`);
    bPolicy.broker.setMode('ordinary');
    pPolicy.retry('unknown-endpoint'); // no-op
    pPolicy.retry('relay-a');
    await wPolicy.waitFor(st => st[0].state === 'open');
    assert.equal(netPolicy.attempts.length, 1, `${tag}: retry() after mode=ordinary opens relay-a`);
    bPolicy.broker.setMode('strict');
    await wPolicy.waitFor(st => st[0].state === 'blocked');
    assert.equal(netPolicy.sockets[0].closed, true, `${tag}: switching to strict revokes & closes open socket`);
  } finally {
    pPolicy.close();
  }

  // Broker capture throwing -> ROUTE_UNAVAILABLE -> backoff!
  const throwCapBroker = {
    authorize: () => ({ id: 'p1' }),
    capture: () => { throw new Error('broker-crash'); },
  };
  const wCap = makeWaiter();
  const pCap = createRelayPool({
    broker: throwCapBroker,
    relays: [{ endpointId: 'relay-a', url: 'wss://relay-a.fixture.invalid/' }],
    verifier: okVerifier,
    connect: makeMemorySockets().connector,
    nowSeconds: () => NOW_SEC,
    timing: { ...FAST_TIMING, backoffCeilingsMs: [60_000] },
    random: () => 0.5,
    onStatus: wCap.onStatus,
  });
  try {
    pCap.subscribe([validFilter()], noopHandlers);
    const st = await wCap.waitFor(s => s[0]?.state === 'backoff');
    assert.equal(st[0].reason === 'ROUTE_UNAVAILABLE' && st[0].failures === 1, true, `${tag}: broker.capture throw maps to ROUTE_UNAVAILABLE backoff`);
  } finally {
    pCap.close();
  }
});

// ============================================================================
// TEST 2: pool.ts Part 2 — onFrame, Penalties & Ban, Token Bucket/Overload, Dedupe LRU, Sub Lifecycle & Backoff
// ============================================================================
test('PBT: createRelayPool onFrame penalties/ban, token bucket & overload, dedupe LRU, sub caps & backoff recovery', async () => {
  const seed = 0x82000002;
  const tag = `seed=0x${seed.toString(16)} tag=relay-pool-frames`;

  // 1. Penalties, ban threshold (10), standby failover, NOTICE/AUTH/COUNT ignored, maxEventsPerSubscription (1000), & handler/verifier isolation!
  const b1 = makeBroker({ endpoints: ['r1', 'r2', 'r3'] });
  const net1 = makeMemorySockets();
  const w1 = makeWaiter();
  let nowMs = 10_000;
  let verifyImpl = () => true;
  let verifyCalls = 0;
  const pool1 = createRelayPool({
    broker: b1.broker,
    relays: b1.relays,
    verifier: {
      verifyEvent(ev) {
        verifyCalls++;
        return verifyImpl(ev);
      },
    },
    connect: net1.connector,
    clock: () => nowMs,
    random: () => 0,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
    maxRelays: 2,
    onStatus: w1.onStatus,
  });
  try {
    const received1 = [];
    const eoses1 = [];
    class ClassHandler {
      constructor() {
        this.prefix = 'cls';
      }
      onEvent(ev, relayId) {
        received1.push(`${this.prefix}:${ev.id}:${relayId}`);
        if (ev.content === 'throw-handler') throw new Error('handler-boom');
      }
      onEose(relayId) {
        eoses1.push(`${this.prefix}:${relayId}`);
        if (relayId === 'r2') throw new Error('eose-boom');
      }
    }
    const subA = pool1.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 10 }], new ClassHandler()).value;
    const subB = pool1.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 10 }], { onEvent(ev) { received1.push(`subB:${ev.id}`); } }).value;
    await w1.waitFor(st => st[0].state === 'open' && st[1].state === 'open');
    const sock1 = net1.sockets[0];
    const sock2 = net1.sockets[1];

    // Valid event delivered to subA (preserving `this`) & deduped across r1/r2 BEFORE verifyEvent!
    const ev1 = makeDummyEvent(1, { content: 'throw-handler' });
    sock1.emitMessage(JSON.stringify(['EVENT', subA.id, ev1]));
    const callsAfterFirst = verifyCalls;
    sock2.emitMessage(JSON.stringify(['EVENT', subA.id, ev1])); // duplicate on r2!
    assert.equal(verifyCalls, callsAfterFirst, `${tag}: duplicate event on r2 deduped BEFORE verifyEvent`);
    assert.deepEqual(received1, [`cls:${ev1.id}:r1`], `${tag}: class-method onEvent preserves this & isolates handler throw`);

    // Same event ID for distinct subscription subB IS delivered independently!
    sock1.emitMessage(JSON.stringify(['EVENT', subB.id, ev1]));
    assert.equal(received1.includes(`subB:${ev1.id}`), true, `${tag}: dedupe is per-(subId, eventId)`);

    // EOSE (including throwing onEose on r2), NOTICE, AUTH, COUNT -> 0 penalty!
    sock1.emitMessage(JSON.stringify(['EOSE', subA.id]));
    sock2.emitMessage(JSON.stringify(['EOSE', subA.id]));
    sock1.emitMessage(JSON.stringify(['NOTICE', 'relay hello']));
    sock1.emitMessage(JSON.stringify(['AUTH', 'challenge']));
    sock1.emitMessage(JSON.stringify(['COUNT', subA.id, { count: 1 }]));
    assert.deepEqual(eoses1, ['cls:r1', 'cls:r2'], `${tag}: EOSE delivered & handler throw isolated`);
    assert.equal(pool1.status()[0].penalty === 0 && pool1.status()[1].penalty === 0, true, `${tag}: NOTICE/AUTH/COUNT & handler throws incur 0 penalty`);

    // Exact penalty weights on r1: binary (+3) -> unexpected OK (+2 -> 5) -> invalid sig (+4 -> 9, still open!) -> malformed (+3 -> 12 >= 10 -> BANNED + promotes r3)!
    sock1.emitMessage(new Uint8Array([1, 2, 3]));
    assert.equal(pool1.status()[0].penalty === 3 && pool1.status()[0].state === 'open', true, `${tag}: binary frame adds penalty +3`);
    sock1.emitMessage(JSON.stringify(['OK', ev1.id, true, '']));
    assert.equal(pool1.status()[0].penalty === 5 && pool1.status()[0].state === 'open', true, `${tag}: unexpected OK adds penalty +2 (total 5)`);
    verifyImpl = () => { throw new Error('verify-boom'); };
    sock1.emitMessage(JSON.stringify(['EVENT', subA.id, makeDummyEvent(2)]));
    verifyImpl = () => true;
    assert.equal(pool1.status()[0].penalty === 9 && pool1.status()[0].state === 'open', true, `${tag}: throwing verifier adds penalty +4 (total 9 < 10)`);
    sock1.emitMessage('{bad-json');
    await w1.waitFor(st => st[0].state === 'banned' && st[2].state === 'open');
    assert.equal(pool1.status()[0].reason === 'malformed' && pool1.status()[0].penalty === 12, true, `${tag}: penalty >= 10 bans r1 and promotes standby r3`);
    pool1.retry('r1');
    assert.equal(pool1.status()[0].state, 'banned', `${tag}: retry() NEVER clears banned state`);

    // Oversized frame (> 65536 bytes) instantly bans r3 (+10)!
    const sock3 = net1.sockets[2];
    sock3.emitMessage('x'.repeat(FRAME_LIMITS.maxFrameBytes + 1));
    assert.equal(pool1.status()[2].state === 'banned' && pool1.status()[2].reason === 'oversized-frame', true, `${tag}: oversized frame instantly bans relay (+10)`);

    // Wrong subscription on EVENT/EOSE/CLOSED (+3 each) & outside-filter (+3) on r2!
    sock2.emitMessage(JSON.stringify(['EVENT', 's99', makeDummyEvent(3)]));
    assert.equal(pool1.status()[1].penalty, 3, `${tag}: wrong-subscription EVENT adds +3`);
    sock2.emitMessage(JSON.stringify(['EOSE', 's99']));
    assert.equal(pool1.status()[1].penalty, 6, `${tag}: wrong-subscription EOSE adds +3`);
    sock2.emitMessage(JSON.stringify(['EVENT', subA.id, makeDummyEvent(4, { kind: 99 })]));
    assert.equal(pool1.status()[1].penalty, 9, `${tag}: outside-filter EVENT adds +3 (total 9)`);
    // Legitimate CLOSED on subB marks subB closed on r2 (0 penalty, ignores later events & EOSE on subB), while unsolicited CLOSED on s99 bans r2 (+3 -> 12)!
    sock2.emitMessage(JSON.stringify(['CLOSED', subB.id, 'done']));
    assert.equal(pool1.status()[1].penalty, 9, `${tag}: valid CLOSED on active subB incurs 0 penalty`);
    const recvBeforeClosed = received1.length;
    sock2.emitMessage(JSON.stringify(['EVENT', subB.id, makeDummyEvent(5)]));
    assert.equal(received1.length, recvBeforeClosed, `${tag}: events after CLOSED on subB are dropped silently`);
    sock2.emitMessage(JSON.stringify(['CLOSED', 's99', 'unsolicited']));
    assert.equal(pool1.status()[1].state === 'banned' && pool1.status()[1].reason === 'wrong-subscription', true, `${tag}: unsolicited CLOSED adds +3 and bans at >=10`);

    subA.close();
    subB.close();
  } finally {
    pool1.close();
  }

  // 2. Token bucket burst (20), refill rate (120/min = 1/500ms), overload disconnect (3 consecutive windows) & non-consecutive window reset!
  const bRate = makeBroker({ endpoints: ['r1'] });
  const netRate = makeMemorySockets();
  const wRate = makeWaiter();
  let rClock = 0;
  const deliveredRate = [];
  const poolRate = createRelayPool({
    broker: bRate.broker,
    relays: bRate.relays,
    verifier: { verifyEvent: () => true },
    connect: netRate.connector,
    clock: () => rClock,
    random: () => 0.5,
    nowSeconds: () => NOW_SEC,
    timing: { ...FAST_TIMING, backoffCeilingsMs: [60_000] },
    onStatus: wRate.onStatus,
  });
  try {
    const sub = poolRate.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent(ev) { deliveredRate.push(ev.id); } }).value;
    await wRate.waitFor(st => st[0].state === 'open');
    const sock = netRate.sockets[0];
    // Window 0 (t=0): exact burst=20 pass, 21st dropped!
    for (let i = 1; i <= 21; i++) sock.emitMessage(JSON.stringify(['EVENT', sub.id, makeDummyEvent(i)]));
    assert.equal(deliveredRate.length, 20, `${tag}: exact burst=20 delivered at t=0; 21st dropped`);
    // Advance 500ms -> refills exact 1 token!
    rClock += 500;
    sock.emitMessage(JSON.stringify(['EVENT', sub.id, makeDummyEvent(22)]));
    sock.emitMessage(JSON.stringify(['EVENT', sub.id, makeDummyEvent(23)]));
    assert.equal(deliveredRate.length, 21, `${tag}: +500ms refills exact 1 token (120 events/min)`);
    // Skip a window (jump from window 0 to window 2 -> t=20_000) -> resets overloadedWindows to 0!
    rClock = 20_000;
    for (let i = 100; i < 121; i++) sock.emitMessage(JSON.stringify(['EVENT', sub.id, makeDummyEvent(i)])); // burst 20 + 1 drop in window 2
    assert.equal(poolRate.status()[0].state, 'open', `${tag}: window 2 drop keeps relay open`);
    // Consecutive windows 3, 4, 5 with drops -> overloadedWindows reaches 3 in window 5 -> disconnects with 'overload'!
    for (const t of [30_000, 40_000, 50_000]) {
      rClock = t;
      for (let i = 0; i < 21; i++) sock.emitMessage(JSON.stringify(['EVENT', sub.id, makeDummyEvent(t + i)]));
    }
    assert.equal(poolRate.status()[0].state === 'backoff' && poolRate.status()[0].reason === 'overload', true, `${tag}: 3 consecutive overloaded windows disconnect relay with 'overload'`);
  } finally {
    poolRate.close();
  }

  // 3. maxEventsPerSubscription (1000 -> CLOSE sent on 1001st), maxDedupIds (exact 4096 boundary + 4097 FIFO eviction), sub close frees only own dedupe & re-entrant verifyEvent close!
  const bCap = makeBroker({ endpoints: ['r1', 'r2'] });
  const netCap = makeMemorySockets();
  const wCap = makeWaiter();
  let cClock = 0;
  let verifySubClose = null;
  const deliveredCap = [];
  const poolCap = createRelayPool({
    broker: bCap.broker,
    relays: bCap.relays,
    verifier: {
      verifyEvent(ev) {
        if (verifySubClose && ev.content === 'close-during-verify') {
          verifySubClose();
          return false;
        }
        return true;
      },
    },
    connect: netCap.connector,
    clock: () => cClock,
    nowSeconds: () => NOW_SEC,
    timing: FAST_TIMING,
    maxRelays: 2,
    onStatus: wCap.onStatus,
  });
  try {
    const sKeep = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent(ev) { deliveredCap.push(`keep:${ev.id}`); } }).value;
    const sCap = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent(ev) { deliveredCap.push(`cap:${ev.id}`); } }).value;
    const sReent = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent(ev) { deliveredCap.push(`reent:${ev.id}`); } }).value;
    await wCap.waitFor(st => st[0].state === 'open' && st[1].state === 'open');
    const sock1 = netCap.sockets[0];
    const sock2 = netCap.sockets[1];

    // Re-entrant verifyEvent closing sReent must neither deliver nor penalize (even though verifyEvent returned false)!
    verifySubClose = () => sReent.close();
    sock1.emitMessage(JSON.stringify(['EVENT', sReent.id, makeDummyEvent(999_999, { content: 'close-during-verify' })]));
    verifySubClose = null;
    assert.equal(poolCap.status()[0].penalty === 0 && !deliveredCap.some(x => x.startsWith('reent:')), true, `${tag}: closing sub inside verifyEvent suppresses delivery & penalty`);

    // Deliver 1000 events to sCap on r1 (advancing clock each time so token bucket never drops), then 1001st sends CLOSE!
    const sentBefore1001 = sock1.sent.length;
    for (let i = 1; i <= POOL_LIMITS.maxEventsPerSubscription; i++) {
      cClock += 1000;
      sock1.emitMessage(JSON.stringify(['EVENT', sCap.id, makeDummyEvent(i)]));
    }
    assert.equal(deliveredCap.filter(x => x.startsWith('cap:')).length, 1000, `${tag}: exact 1000 events delivered to sCap`);
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sCap.id, makeDummyEvent(1001)]));
    assert.equal(sock1.sent.length === sentBefore1001 + 1 && sock1.sent[sock1.sent.length - 1] === JSON.stringify(['CLOSE', sCap.id]), true, `${tag}: 1001st event sends CLOSE for sCap`);
    assert.equal(deliveredCap.filter(x => x.startsWith('cap:')).length, 1000, `${tag}: 1001st event not delivered`);

    // Deliver evShared (oldest) & evSecond (2nd oldest) to sKeep, then close sCap (must free sCap's 1000 dedupe entries without freeing sKeep's)!
    const evShared = makeDummyEvent(5000);
    const evSecond = makeDummyEvent(5001);
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evShared]));
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evSecond]));
    sCap.close();
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evShared])); // still deduped on sKeep!
    assert.equal(deliveredCap.filter(x => x === `keep:${evShared.id}`).length, 1, `${tag}: closing sCap preserves sKeep dedupe entries`);

    // Fill exact 4096 total pool-wide dedupe entries (2 on sKeep + 4094 across 3 subs x 2 relays, staying <=4 subs & <=1000 events/sub/relay)!
    const sb0 = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent() {} }).value;
    const sb1 = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent() {} }).value;
    const sb2 = poolCap.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 100 }], { onEvent() {} }).value;
    let nextId = 10_000;
    for (const sb of [sb0, sb1]) {
      for (const sk of [sock1, sock2]) {
        for (let j = 0; j < POOL_LIMITS.maxEventsPerSubscription; j++) {
          cClock += 1000;
          sk.emitMessage(JSON.stringify(['EVENT', sb.id, makeDummyEvent(nextId++)]));
        }
      }
    }
    // Currently seenIds.size === 4002; insert 94 more to hit exact POOL_LIMITS.maxDedupIds (4096)!
    for (let j = 0; j < 94; j++) {
      cClock += 1000;
      sock1.emitMessage(JSON.stringify(['EVENT', sb2.id, makeDummyEvent(nextId++)]));
    }
    // At exact 4096, evShared MUST still be deduped (not evicted yet)!
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evShared]));
    assert.equal(deliveredCap.filter(x => x === `keep:${evShared.id}`).length, 1, `${tag}: at exact maxDedupIds=4096, oldest entry evShared is NOT evicted`);
    // Insert 4097th distinct ID -> FIFO-evicts oldest (evShared), while 2nd-oldest (evSecond) remains deduped!
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sb2.id, makeDummyEvent(nextId++)]));
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evSecond]));
    assert.equal(deliveredCap.filter(x => x === `keep:${evSecond.id}`).length, 1, `${tag}: 4097th ID keeps 2nd-oldest evSecond deduped`);
    cClock += 1000;
    sock1.emitMessage(JSON.stringify(['EVENT', sKeep.id, evShared]));
    assert.equal(deliveredCap.filter(x => x === `keep:${evShared.id}`).length, 2, `${tag}: 4097th ID FIFO-evicts oldest entry evShared`);

    sb0.close();
    sb1.close();
    sb2.close();
    sKeep.close();
  } finally {
    poolCap.close();
  }

  // Dedicated clean test: closing last sub idles active relays & resets failures, AND connectTimeout + maxReconnects (6 -> failed on 7th) + stableMs reset!
  const bBackoff = makeBroker({ endpoints: ['r1', 'r2'] });
  const netBackoff = makeMemorySockets({ autoOpen: false });
  const wBackoff = makeWaiter();
  let bClock = 0;
  const poolBackoff = createRelayPool({
    broker: bBackoff.broker,
    relays: bBackoff.relays,
    verifier: { verifyEvent: () => true },
    connect: netBackoff.connector,
    clock: () => bClock,
    random: () => 0,
    nowSeconds: () => NOW_SEC,
    timing: { backoffCeilingsMs: [1, 1], stableMs: 500, connectTimeoutMs: 10, publishTimeoutMs: 10 },
    maxRelays: 1,
    onStatus: wBackoff.onStatus,
  });
  try {
    const sub = poolBackoff.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 10 }], { onEvent() {} }).value;
    // Let r1 hit connectTimeout 7 times (> maxReconnects = 6) -> transitions to 'failed' and fails over to r2!
    await wBackoff.waitFor(st => st[0].state === 'failed' && st[1].state === 'connecting');
    assert.equal(poolBackoff.status()[0].failures, POOL_LIMITS.maxReconnects + 1, `${tag}: 7th consecutive failure marks r1 'failed' and promotes r2`);
    // Open r2, advance clock >= stableMs (500), close r2 -> failures resets to 0 then increments to 1 (not 2)!
    const r2Sock = netBackoff.sockets[netBackoff.sockets.length - 1];
    r2Sock.emitOpen();
    await wBackoff.waitFor(st => st[1].state === 'open');
    bClock += 500;
    r2Sock.emitClose();
    await wBackoff.waitFor(st => st[1].state === 'backoff');
    assert.equal(poolBackoff.status()[1].failures, 1, `${tag}: stable open duration >= stableMs resets failures before incrementing`);
    // Explicit retry() on 'failed' r1 resets failures to 0 and restarts!
    sub.close();
    assert.equal(poolBackoff.status()[1].state === 'idle' && poolBackoff.status()[1].failures === 0, true, `${tag}: closing last subscription idles active relays & resets failures`);
    poolBackoff.retry('r1');
    assert.equal(poolBackoff.status()[0].state === 'idle' && poolBackoff.status()[0].failures === 0, true, `${tag}: retry() resets failed relay to idle with 0 failures`);
  } finally {
    poolBackoff.close();
  }
});

// ============================================================================
// TEST 3: pool.ts Part 3 — publish() Validation, Physical Socket Budget, OK/Rejected/Timeout/Abort/Close/Revoke
// ============================================================================
test('PBT: createRelayPool publish validation, shared socket budget & multi-relay ACK/rejected/unknown outcomes', async () => {
  const seed = 0x82000003;
  const tag = `seed=0x${seed.toString(16)} tag=relay-pool-publish`;

  const evOk = makeDummyEvent(0x55, { content: 'publish-payload' });
  const evOther = makeDummyEvent(0x56, { content: 'other-id' });
  const bPub = makeBroker({ endpoints: ['r1', 'r2', 'r3'] });
  const netPub = makeMemorySockets({ autoOpen: false });
  const wPub = makeWaiter();
  let verifyPub = () => true;
  let closeInVerify = false;
  let poolPub = null;
  poolPub = createRelayPool({
    broker: bPub.broker,
    relays: bPub.relays,
    verifier: {
      verifyEvent(ev) {
        if (closeInVerify) {
          poolPub.close();
          return true;
        }
        return verifyPub(ev);
      },
    },
    connect: netPub.connector,
    nowSeconds: () => NOW_SEC,
    timing: { ...FAST_TIMING, publishTimeoutMs: 30 },
    maxRelays: 3,
    onStatus: wPub.onStatus,
  });
  try {
    // 1. Input & pre-abort validation (0 sockets opened)!
    assert.deepEqual(await poolPub.publish({ bad: true }), { ok: false, error: 'INVALID_FILTER' }, `${tag}: publish rejects malformed event`);
    verifyPub = () => false;
    assert.deepEqual(await poolPub.publish(evOk), { ok: false, error: 'INVALID_FILTER' }, `${tag}: publish rejects invalid signature`);
    verifyPub = () => { throw new Error('verify-err'); };
    assert.deepEqual(await poolPub.publish(evOk), { ok: false, error: 'INVALID_FILTER' }, `${tag}: publish rejects throwing verifier`);
    verifyPub = () => true;
    const preAb = new AbortController();
    preAb.abort();
    assert.deepEqual(await poolPub.publish(evOk, preAb.signal), { ok: false, error: 'INVALID_FILTER' }, `${tag}: publish rejects pre-aborted signal`);
    assert.equal(netPub.attempts.length, 0, `${tag}: invalid publish attempts open 0 sockets`);

    // 2. Multi-relay publish outcomes: r1 accepted (after ignoring unrelated OK & binary), r2 rejected, r3 timeout -> unknown!
    const pMulti = poolPub.publish(evOk);
    await flushMicrotasks();
    assert.equal(netPub.sockets.length, 3, `${tag}: publish opens 1 socket per non-banned target up to maxRelays`);
    const [s1, s2, s3] = netPub.sockets;
    s1.emitOpen();
    s2.emitOpen();
    s3.emitOpen();
    await flushMicrotasks();
    assert.equal(s1.sent[0], JSON.stringify(['EVENT', evOk]), `${tag}: publish sends exact NIP-01 EVENT frame`);
    // Ignored frames before real OK on s1!
    s1.emitMessage(new Uint8Array([9]));
    s1.emitMessage(JSON.stringify(['OK', evOther.id, false, 'wrong-event-id']));
    s1.emitMessage(JSON.stringify(['OK', evOk.id, true, 'ok']));
    s2.emitMessage(JSON.stringify(['OK', evOk.id, false, 'blocked']));
    // s3 stays silent until publishTimeoutMs expires -> 'unknown'!
    const resMulti = await pMulti;
    assert.equal(resMulti.ok && Object.isFrozen(resMulti.value), true, `${tag}: publish result array is frozen`);
    assert.deepEqual(
      resMulti.value,
      [
        { eventId: evOk.id, relayId: 'r1', status: 'accepted' },
        { eventId: evOk.id, relayId: 'r2', status: 'rejected' },
        { eventId: evOk.id, relayId: 'r3', status: 'unknown' },
      ],
      `${tag}: publish distinguishes accepted, rejected & timeout unknown accurately`,
    );

    // 3. Shared physical socket budget: half-closed read sockets (onclose not yet fired) count against maxRelays -> publish returns LIMIT_EXCEEDED with 0 new sockets!
    const netBudget = makeMemorySockets({ autoOpen: true, autoCloseOnClose: false });
    const wBudget = makeWaiter();
    const bBudget = makeBroker({ endpoints: ['r1', 'r2'] });
    const poolBudget = createRelayPool({
      broker: bBudget.broker,
      relays: bBudget.relays,
      verifier: { verifyEvent: () => true },
      connect: netBudget.connector,
      nowSeconds: () => NOW_SEC,
      timing: FAST_TIMING,
      maxRelays: 2,
      onStatus: wBudget.onStatus,
    });
    try {
      const subB = poolBudget.subscribe([{ kinds: [1], since: NOW_SEC - 100, limit: 10 }], { onEvent() {} }).value;
      await wBudget.waitFor(st => st.every(x => x.state === 'open'));
      const attemptsBeforePub = netBudget.attempts.length;
      assert.deepEqual(await poolBudget.publish(evOk), { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}: publish refused LIMIT_EXCEEDED when read sockets occupy maxRelays`);
      assert.equal(netBudget.attempts.length, attemptsBeforePub, `${tag}: LIMIT_EXCEEDED opens 0 publish sockets`);
      // Close sub -> sockets still half-closed (autoCloseOnClose: false) -> STILL LIMIT_EXCEEDED!
      subB.close();
      assert.deepEqual(await poolBudget.publish(evOk), { ok: false, error: 'LIMIT_EXCEEDED' }, `${tag}: half-closed sockets still reserve physical slots until native onclose`);
      // Emit native close on both -> releases slots -> publish succeeds!
      netBudget.sockets.forEach(s => s.emitClose());
      const pAfterClose = poolBudget.publish(evOk);
      await flushMicrotasks();
      const pubSocks = netBudget.sockets.slice(2);
      assert.equal(pubSocks.length, 2, `${tag}: publish opens 2 sockets once physical slots freed`);
      // Test sendThrow on pubSocks[0] -> 'unknown' & external abort on pubSocks[1] -> 'unknown'!
      pubSocks[0].emitError();
      pubSocks[1].emitMessage(JSON.stringify(['OK', evOk.id, true, '']));
      const rAfter = await pAfterClose;
      assert.deepEqual(rAfter.value.map(x => x.status), ['unknown', 'accepted'], `${tag}: socket error maps to unknown while healthy relay accepts`);
    } finally {
      poolBudget.close();
    }

    // 4. Mid-flight external AbortSignal & mid-flight broker revocation during publish -> 'unknown'!
    const bRevPub = makeBroker({ endpoints: ['r1'], coverage: 'direct', mode: 'ordinary' });
    const netRevPub = makeMemorySockets({ autoOpen: false });
    const poolRevPub = createRelayPool({
      broker: bRevPub.broker,
      relays: bRevPub.relays,
      verifier: { verifyEvent: () => true },
      connect: netRevPub.connector,
      nowSeconds: () => NOW_SEC,
      timing: { ...FAST_TIMING, publishTimeoutMs: 5_000 },
    });
    try {
      const ab = new AbortController();
      const pAb = poolRevPub.publish(evOk, ab.signal);
      await flushMicrotasks();
      netRevPub.sockets[0].emitOpen();
      await flushMicrotasks();
      ab.abort();
      assert.equal((await pAb).value[0].status, 'unknown', `${tag}: mid-flight signal abort resolves publish to unknown`);

      const pRev = poolRevPub.publish(evOk);
      await flushMicrotasks();
      netRevPub.sockets[1].emitOpen();
      await flushMicrotasks();
      bRevPub.broker.setMode('strict');
      assert.equal((await pRev).value[0].status, 'unknown', `${tag}: mid-flight broker revocation resolves publish to unknown`);
    } finally {
      poolRevPub.close();
    }

    // 5. Closing pool synchronously inside verifier during publish -> CLOSED!
    closeInVerify = true;
    assert.deepEqual(await poolPub.publish(evOk), { ok: false, error: 'CLOSED' }, `${tag}: closing pool inside publish verifier returns CLOSED`);
  } finally {
    poolPub.close();
  }
});

// ============================================================================
// TEST 4: durable-chat.ts Part 1 — Constants, Constructor, Vault Error Mapping, list() Auth & scan() Corruption Matrix
// ============================================================================
test('PBT: createDurableTradeChat constants, constructor, vault error mapping, list() identity & scan() corruption invariants', async () => {
  const seed = 0x82000004;
  const tag = `seed=0x${seed.toString(16)} tag=durable-chat-scan`;

  const alice = keyPairFromInt(101);
  const bob = keyPairFromInt(102);
  const participants = Object.freeze([alice.publicKey, bob.publicKey]);
  const expectedConvId = tradeConversationId(BINDING, participants);

  // 1. Constants exact!
  assert.equal(
    HISTORY_FORMAT === 'p2p-offramp-chat-history' &&
      DEFAULT_HISTORY_MESSAGES === 64 &&
      MAX_HISTORY_MESSAGES === 256 &&
      MAX_HISTORY_BYTES === 2_097_152,
    true,
    `${tag}: durable-chat constants exact`,
  );

  // 2. Constructor validation & VaultErrorCode -> CoreErrorCode mapping!
  const fakeSess = { sessionId: 's'.repeat(43), profileId: 'a'.repeat(32), revision: 0 };
  const okVaultStub = {
    captureSession: () => ({ ok: true, value: { current: () => fakeSess, dispose() {} } }),
    list: async () => ({ ok: true, value: [] }),
    read: async () => ({ ok: true, value: null }),
    commit: async () => ({ ok: true, value: 0 }),
  };
  for (const [label, patch, expectedCode] of [
    ['bad-binding', { binding: { ...BINDING, tradeId: 'bad' } }, 'INVALID_INPUT'],
    ['bad-participants', { participants: [alice.publicKey, alice.publicKey] }, 'INVALID_INPUT'],
    ['self-not-participant', { selfPublicKey: keyPairFromInt(199).publicKey }, 'UNAUTHORIZED'],
    ['maxMessages-0', { maxMessages: 0 }, 'INVALID_INPUT'],
    ['maxMessages-257', { maxMessages: MAX_HISTORY_MESSAGES + 1 }, 'INVALID_INPUT'],
    ['maxMessages-float', { maxMessages: 1.5 }, 'INVALID_INPUT'],
    ['maxBytes-0', { maxHistoryBytes: 0 }, 'INVALID_INPUT'],
    ['maxBytes-over', { maxHistoryBytes: MAX_HISTORY_BYTES + 1 }, 'INVALID_INPUT'],
    ['maxBytes-float', { maxHistoryBytes: 1.5 }, 'INVALID_INPUT'],
  ]) {
    const res = createDurableTradeChat({
      vault: okVaultStub,
      session: fakeSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
      nowMs: () => NOW_MS,
      ...patch,
    });
    assert.equal(res.ok === false && res.error.code === expectedCode, true, `${tag}: constructor rejects ${label} -> ${expectedCode}`);
  }

  for (const [vaultCode, expectedCode] of [
    ['LOCKED', 'LOCKED'],
    ['CANCELLED', 'CANCELLED'],
    ['CONFLICT', 'CONFLICT'],
    ['LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
    ['INVALID_INPUT', 'INVALID_INPUT'],
    ['QUOTA_EXCEEDED', 'LIMIT_EXCEEDED'],
    ['REKEY_REQUIRED', 'LIMIT_EXCEEDED'],
    ['STORAGE_UNAVAILABLE', 'UNAVAILABLE'],
  ]) {
    const capFail = createDurableTradeChat({
      vault: {
        ...okVaultStub,
        captureSession: () => ({ ok: false, error: { code: vaultCode, retryable: false, message: 'x' } }),
      },
      session: fakeSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
    });
    assert.equal(capFail.ok === false && capFail.error.code === expectedCode && capFail.error.retryable === false, true, `${tag}: captureSession ${vaultCode} -> non-retryable ${expectedCode}`);

    const listFailChat = createDurableTradeChat({
      vault: {
        ...okVaultStub,
        list: async () => ({ ok: false, error: { code: vaultCode, retryable: false, message: 'x' } }),
      },
      session: fakeSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
    }).value;
    try {
      const lr = await listFailChat.list(alice.secretKey);
      assert.equal(lr.ok === false && lr.error.code === expectedCode && lr.error.retryable === false, true, `${tag}: vault.list ${vaultCode} -> non-retryable ${expectedCode}`);
    } finally {
      listFailChat.close();
    }
  }

  // 3. list() empty history requires bound identity secret!
  const chatEmpty = createDurableTradeChat({
    vault: okVaultStub,
    session: fakeSess,
    provider: NOSTR_PROVIDER,
    binding: BINDING,
    participants,
    selfPublicKey: alice.publicKey,
    now: () => NOW_SEC,
  }).value;
  try {
    assert.equal(Object.isFrozen(chatEmpty) && chatEmpty.conversationId === expectedConvId, true, `${tag}: frozen service with exact conversationId`);
    assert.equal((await chatEmpty.list(bob.secretKey)).error.code, 'UNAUTHORIZED', `${tag}: wrong messaging identity secret refused UNAUTHORIZED on empty history`);
    assert.equal((await chatEmpty.list(new Uint8Array(31))).error.code, 'INVALID_INPUT', `${tag}: 31-byte secret -> INVALID_INPUT`);
    assert.equal((await chatEmpty.list(new Uint8Array(33))).error.code, 'LIMIT_EXCEEDED', `${tag}: 33-byte secret -> LIMIT_EXCEEDED`);
    assert.equal((await chatEmpty.list('not-bytes')).error.code, 'INVALID_INPUT', `${tag}: non-Uint8Array secret -> INVALID_INPUT`);
    const v0 = (await chatEmpty.list(alice.secretKey)).value;
    assert.equal(
      Object.isFrozen(v0) && Object.isFrozen(v0.messages) &&
        v0.provenance === 'native-reauthenticated-local-history' && v0.economicAuthority === false &&
        v0.messages.length === 0 && v0.skippedRecords === 0,
      true,
      `${tag}: valid empty list() returns frozen HistoryView`,
    );
  } finally {
    chatEmpty.close();
  }

  // 4. Complete scan() & history() skippedRecords, ordering & corruption matrix!
  const nativeAlice = createTradeChat({ binding: BINDING, participants, selfPublicKey: alice.publicKey, provider: NOSTR_PROVIDER, now: () => NOW_SEC }).value;
  let wrap1;
  let wrap2;
  let wrapDupMsgId;
  let wrapWrongBinding;
  try {
    const m1 = makeEnvelopeBytes(alice, bob, { messageId: '11'.repeat(16), body: 'msg-one' });
    const m2 = makeEnvelopeBytes(alice, bob, { messageId: '22'.repeat(16), body: 'msg-two' });
    wrap1 = (await nativeAlice.send(DEC.decode(m1), alice.secretKey)).value.selfWrap;
    wrap2 = (await nativeAlice.send(DEC.decode(m2), alice.secretKey)).value.selfWrap;
    wrapDupMsgId = (await nativeAlice.send(DEC.decode(m1), alice.secretKey)).value.selfWrap;

    // Craft a wrap with valid NIP-17 seal/rumor for Alice/Bob whose inner TextMessageV1 carries a DIFFERENT binding tradeId!
    const badBindMsg = encodeMessage({
      format: 'p2p-offramp-message',
      version: 1,
      binding: { ...BINDING, tradeId: 'cd'.repeat(32) },
      termsHash: 'cd'.repeat(32),
      messageId: '33'.repeat(16),
      sender: alice.publicKey,
      recipient: bob.publicKey,
      kind: 'text',
      createdAt: 100,
      body: 'wrong-trade',
    }).value;
    const rumorBad = createUnsignedEvent(alice.publicKey, {
      kind: 14,
      created_at: NOW_SEC,
      tags: [['p', bob.publicKey], ['trade', BINDING.tradeId], ['conversation', expectedConvId]],
      content: DEC.decode(badBindMsg),
    });
    wrapWrongBinding = await createGiftWrap(
      await createSeal(rumorBad, alice.secretKey, alice.publicKey, NOSTR_PROVIDER, NOW_SEC),
      alice.publicKey,
      NOSTR_PROVIDER,
      NOW_SEC,
    );
  } finally {
    nativeAlice.close();
  }

  const mkChatRec = (idHex, obj, overrides = {}) => ({
    id: idHex,
    kind: 'chat',
    schemaVersion: 1,
    payload: encodeBase64url(ENC.encode(JSON.stringify(obj))),
    ...overrides,
  });
  const histDoc = (seq, wrap, overrides = {}) => ({
    format: HISTORY_FORMAT,
    version: 1,
    conversationId: expectedConvId,
    receivedSequence: seq,
    receivedAt: NOW_MS + seq,
    wrap,
    ...overrides,
  });
  const runScanWith = async (records, opts = {}) => {
    const stub = {
      ...okVaultStub,
      list: async () => ({ ok: true, value: records }),
    };
    const c = createDurableTradeChat({
      vault: stub,
      session: fakeSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
      ...opts,
    }).value;
    try {
      return await c.list(alice.secretKey);
    } finally {
      c.close();
    }
  };

  // Out-of-order [seq 2, seq 1] + 2 skipped records (foreign format + different conversationId) -> sorted [1, 2] with skippedRecords === 2!
  const okScan = await runScanWith([
    mkChatRec('02'.repeat(16), histDoc(2, wrap2)),
    mkChatRec('f1'.repeat(16), { format: 'other-chat-format', v: 1 }),
    mkChatRec('f2'.repeat(16), histDoc(1, wrap1, { conversationId: '99'.repeat(32) })),
    mkChatRec('01'.repeat(16), histDoc(1, wrap1)),
  ]);
  assert.equal(
    okScan.ok === true &&
      okScan.value.skippedRecords === 2 &&
      okScan.value.messages.map(m => m.receivedSequence).join(',') === '1,2' &&
      okScan.value.messages.map(m => m.message.body).join(',') === 'msg-one,msg-two',
    true,
    `${tag}: scan sorts by receivedSequence and counts foreign format & foreign conversationId in skippedRecords`,
  );

  // Corruption matrix!
  const tamperedWrap = { ...wrap1, sig: '00'.repeat(64) };
  for (const [label, recs, expectedCode, extraOpts = {}] of [
    ['wrong-kind', [mkChatRec('01'.repeat(16), histDoc(1, wrap1), { kind: 'trade' })], 'INTEGRITY_FAILURE'],
    ['bad-id-upper', [mkChatRec('AA'.repeat(16), histDoc(1, wrap1))], 'INTEGRITY_FAILURE'],
    ['schema-v2', [mkChatRec('01'.repeat(16), histDoc(1, wrap1), { schemaVersion: 2 })], 'UNSUPPORTED_VERSION'],
    ['bad-json', [{ id: '01'.repeat(16), kind: 'chat', schemaVersion: 1, payload: encodeBase64url(ENC.encode('{bad')) }], 'INTEGRITY_FAILURE'],
    ['array-json', [mkChatRec('01'.repeat(16), [1, 2, 3])], 'INTEGRITY_FAILURE'],
    ['doc-version-2', [mkChatRec('01'.repeat(16), histDoc(1, wrap1, { version: 2 }))], 'UNSUPPORTED_VERSION'],
    ['extra-key', [mkChatRec('01'.repeat(16), histDoc(1, wrap1, { extra: 1 }))], 'INTEGRITY_FAILURE'],
    ['bad-convId', [mkChatRec('01'.repeat(16), histDoc(1, wrap1, { conversationId: 'BAD' }))], 'INTEGRITY_FAILURE'],
    ['seq-0', [mkChatRec('01'.repeat(16), histDoc(0, wrap1))], 'INTEGRITY_FAILURE'],
    ['receivedAt-neg', [mkChatRec('01'.repeat(16), histDoc(1, wrap1, { receivedAt: -1 }))], 'INTEGRITY_FAILURE'],
    ['seq-gap', [mkChatRec('01'.repeat(16), histDoc(1, wrap1)), mkChatRec('02'.repeat(16), histDoc(3, wrap2))], 'INTEGRITY_FAILURE'],
    ['dup-recordId', [mkChatRec('01'.repeat(16), histDoc(1, wrap1)), mkChatRec('01'.repeat(16), histDoc(2, wrap2))], 'INTEGRITY_FAILURE'],
    ['over-maxMessages', [mkChatRec('01'.repeat(16), histDoc(1, wrap1)), mkChatRec('02'.repeat(16), histDoc(2, wrap2))], 'LIMIT_EXCEEDED', { maxMessages: 1 }],
    ['over-maxHistoryBytes', [mkChatRec('01'.repeat(16), histDoc(1, wrap1))], 'LIMIT_EXCEEDED', { maxHistoryBytes: 100 }],
    ['tampered-wrap-sig', [mkChatRec('01'.repeat(16), histDoc(1, tamperedWrap))], 'INVALID_INPUT'],
    ['wrong-inner-binding', [mkChatRec('01'.repeat(16), histDoc(1, wrapWrongBinding))], 'UNAUTHORIZED'],
    ['dup-sender-messageId', [mkChatRec('01'.repeat(16), histDoc(1, wrap1)), mkChatRec('02'.repeat(16), histDoc(2, wrapDupMsgId))], 'INTEGRITY_FAILURE'],
  ]) {
    const r = await runScanWith(recs, extraOpts);
    assert.equal(r.ok === false && r.error.code === expectedCode, true, `${tag}: scan/history rejects ${label} -> ${expectedCode} (got ${r.ok ? 'ok' : r.error.code})`);
  }
});

// ============================================================================
// TEST 5: durable-chat.ts Part 2 — Real NIP-17 send/receive, Idempotency, Conflict, Caps, Zeroization, Abort, Concurrency & Restore
// ============================================================================
test('PBT: createDurableTradeChat live NIP-17 send/receive, dedup, conflict, caps, zeroization, concurrency, abort & backup restore', async () => {
  const seed = 0x82000005;
  const tag = `seed=0x${seed.toString(16)} tag=durable-chat-lifecycle`;

  const alice = keyPairFromInt(201);
  const bob = keyPairFromInt(202);
  const participants = Object.freeze([alice.publicKey, bob.publicKey]);

  const mem = makeMemoryVaultStore();
  const fp = makeFastVaultProvider(seed);
  let aliceVault = null;
  let bobVault = null;
  let aliceChat = null;
  let bobChat = null;
  let backupSvc = null;
  let restoredVault = null;
  let restoredChat = null;
  try {
    aliceVault = new EncryptedVaultService(mem.store, fp, { lifecycle: false });
    bobVault = new EncryptedVaultService(mem.store, fp, { lifecycle: false });
    const aSess = (await aliceVault.create(PASS)).value;
    const bSess = (await bobVault.create(PASS)).value;

    // Spy provider recording key copies passed into publicKey/signSchnorr to prove internal zeroization while caller secret stays intact!
    const observedKeys = [];
    const spyProvider = {
      ...NOSTR_PROVIDER,
      publicKey: key => {
        observedKeys.push(key);
        return NOSTR_PROVIDER.publicKey(key);
      },
      signSchnorr: (msg, key) => {
        observedKeys.push(key);
        return NOSTR_PROVIDER.signSchnorr(msg, key);
      },
      conversationKey: (key, peer) => {
        observedKeys.push(key);
        return NOSTR_PROVIDER.conversationKey(key, peer);
      },
    };

    let currentNowMs = NOW_MS;
    aliceChat = createDurableTradeChat({
      vault: aliceVault,
      session: aSess,
      provider: spyProvider,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
      nowMs: () => currentNowMs,
      maxMessages: 2,
    }).value;
    bobChat = createDurableTradeChat({
      vault: bobVault,
      session: bSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: bob.publicKey,
      now: () => NOW_SEC,
      nowMs: () => currentNowMs,
    }).value;

    // 1. Bidirectional NIP-17 send & receive, idempotent duplicates (0 CAS writes) & key copy zeroization!
    const aliceSecretBefore = alice.secretKey.slice();
    const env1 = makeEnvelopeBytes(alice, bob, { messageId: 'aa'.repeat(16), body: 'SECRET_NOTE_ONE' });
    const s1 = (await aliceChat.send(env1, alice.secretKey)).value;
    assert.equal(Object.isFrozen(s1) && s1.receivedSequence === 1 && s1.duplicate === false, true, `${tag}: alice send 1 persisted`);
    assert.deepEqual(alice.secretKey, aliceSecretBefore, `${tag}: caller secretKey never mutated`);
    assert.equal(observedKeys.length > 0 && observedKeys.every(k => k.every(b => b === 0)), true, `${tag}: internal key copies zeroed after send`);

    const r1 = (await bobChat.receive(s1.recipientWrap, bob.secretKey)).value;
    assert.equal(Object.isFrozen(r1) && r1.receivedSequence === 1 && r1.duplicate === false, true, `${tag}: bob receive 1 persisted`);

    const casBeforeDup = mem.calls.cas;
    const dupRecv = (await bobChat.receive(s1.recipientWrap, bob.secretKey)).value;
    assert.equal(dupRecv.duplicate === true && dupRecv.recordId === r1.recordId && dupRecv.receivedSequence === 1 && mem.calls.cas === casBeforeDup, true, `${tag}: duplicate receive makes 0 CAS writes`);

    const dupSend = (await aliceChat.send(env1, alice.secretKey)).value;
    assert.equal(dupSend.duplicate === true && dupSend.recordId === s1.recordId && dupSend.receivedSequence === 1 && mem.calls.cas === casBeforeDup && Boolean(dupSend.recipientWrap.id), true, `${tag}: duplicate send makes 0 CAS writes & still returns wraps`);

    // 2. Content conflict for same (sender, messageId) on BOTH send AND receive -> CONFLICT (0 writes)!
    const env1Conflict = makeEnvelopeBytes(alice, bob, { messageId: 'aa'.repeat(16), body: 'CHANGED_BODY' });
    assert.equal((await aliceChat.send(env1Conflict, alice.secretKey)).error.code, 'CONFLICT', `${tag}: conflicting send with same messageId -> CONFLICT`);
    const nativeAliceTmp = createTradeChat({ binding: BINDING, participants, selfPublicKey: alice.publicKey, provider: NOSTR_PROVIDER, now: () => NOW_SEC }).value;
    try {
      const conflictWrap = (await nativeAliceTmp.send(DEC.decode(env1Conflict), alice.secretKey)).value.recipientWrap;
      assert.equal((await bobChat.receive(conflictWrap, bob.secretKey)).error.code, 'CONFLICT', `${tag}: conflicting receive with same (sender, messageId) -> CONFLICT`);
    } finally {
      nativeAliceTmp.close();
    }
    assert.equal(mem.calls.cas, casBeforeDup, `${tag}: conflicts perform 0 CAS writes`);

    // 3. Opposite sender (Bob) CAN independently use the exact same messageId 'aa'.repeat(16)!
    const bobReplyEnv = makeEnvelopeBytes(bob, alice, { messageId: 'aa'.repeat(16), body: 'BOB_REPLY_SAME_ID' });
    const bSent = (await bobChat.send(bobReplyEnv, bob.secretKey)).value;
    const aRecvBob = (await aliceChat.receive(bSent.recipientWrap, alice.secretKey)).value;
    assert.equal(aRecvBob.receivedSequence === 2 && aRecvBob.duplicate === false, true, `${tag}: opposite sender reuses messageId cleanly`);

    const aHist = (await aliceChat.list(alice.secretKey)).value;
    assert.deepEqual(aHist.messages.map(m => m.direction), ['outbound', 'inbound'], `${tag}: directions accurate (outbound then inbound)`);

    // 4. Exact maxMessages (2) cap on aliceChat: NEW message refused LIMIT_EXCEEDED, while duplicate retry of env1 STILL succeeds!
    const env3 = makeEnvelopeBytes(alice, bob, { messageId: 'bb'.repeat(16), body: 'third-over-cap' });
    assert.equal((await aliceChat.send(env3, alice.secretKey)).error.code, 'LIMIT_EXCEEDED', `${tag}: 3rd new send blocked by maxMessages=2 preflight`);
    assert.equal((await aliceChat.send(env1, alice.secretKey)).value.duplicate, true, `${tag}: duplicate retry still succeeds at maxMessages=2 cap`);

    // 5. Invalid nowMs (-1), crypto.getRandomValues failure -> UNAVAILABLE (+ 16-byte buffer zeroed!), pre-aborted & mid-flight abort, overlapping active -> CONFLICT!
    currentNowMs = -1;
    const bobEnv2 = makeEnvelopeBytes(bob, alice, { messageId: 'cc'.repeat(16), body: 'bad-clock' });
    assert.equal((await bobChat.send(bobEnv2, bob.secretKey)).error.code, 'INVALID_INPUT', `${tag}: negative nowMs -> INVALID_INPUT`);
    currentNowMs = NOW_MS;

    const aliceEnvRng = makeEnvelopeBytes(alice, bob, { messageId: 'dd'.repeat(16), body: 'rng-fail-probe' });
    let rngWrap;
    const nativeRngTmp = createTradeChat({ binding: BINDING, participants, selfPublicKey: alice.publicKey, provider: NOSTR_PROVIDER, now: () => NOW_SEC }).value;
    try {
      rngWrap = (await nativeRngTmp.send(DEC.decode(aliceEnvRng), alice.secretKey)).value.recipientWrap;
    } finally {
      nativeRngTmp.close();
    }
    const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const origGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    let rngProbeBuf = null;
    let rngThrowArmed = false;
    const bobRngChat = createDurableTradeChat({
      vault: bobVault,
      session: bSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: bob.publicKey,
      now: () => NOW_SEC,
      nowMs: () => {
        rngThrowArmed = true;
        return NOW_MS;
      },
    }).value;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        getRandomValues(arr) {
          if (rngThrowArmed) {
            rngThrowArmed = false;
            rngProbeBuf = arr;
            arr.fill(0x5a);
            throw new Error('rng-down');
          }
          return origGetRandomValues(arr);
        },
      },
    });
    try {
      const rngFail = await bobRngChat.receive(rngWrap, bob.secretKey);
      assert.equal(rngFail.ok === false && rngFail.error.code === 'UNAVAILABLE', true, `${tag}: throwing getRandomValues in randomId -> UNAVAILABLE`);
      assert.equal(rngProbeBuf !== null && rngProbeBuf.length === 16 && rngProbeBuf.every(b => b === 0), true, `${tag}: randomId finally zeroes 16-byte buffer even on throw`);
    } finally {
      Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
      bobRngChat.close();
    }

    const preAb = new AbortController();
    preAb.abort();
    assert.equal((await bobChat.list(bob.secretKey, preAb.signal)).error.code, 'CANCELLED', `${tag}: pre-aborted list -> CANCELLED`);
    assert.equal((await bobChat.receive({ bad: true }, bob.secretKey)).error.code, 'INVALID_INPUT', `${tag}: malformed wrap on receive -> INVALID_INPUT`);
    assert.equal((await bobChat.send(new Uint8Array([1, 2]), bob.secretKey)).error.code, 'INVALID_INPUT', `${tag}: malformed bytes on send -> INVALID_INPUT`);

    // Overlapping call (active lock) + mid-flight AbortSignal!
    const casEntered = deferred();
    const casRelease = deferred();
    mem.hooks.beforeCas = async () => {
      casEntered.resolve();
      await casRelease.promise;
    };
    const midAb = new AbortController();
    const pSlowSend = bobChat.send(bobEnv2, bob.secretKey, midAb.signal);
    await casEntered.promise;
    assert.equal((await bobChat.list(bob.secretKey)).error.code, 'CONFLICT', `${tag}: overlapping list during active send -> CONFLICT`);
    assert.equal((await bobChat.send(bobEnv2, bob.secretKey)).error.code, 'CONFLICT', `${tag}: overlapping send during active send -> CONFLICT`);
    assert.equal((await bobChat.receive(s1.recipientWrap, bob.secretKey)).error.code, 'CONFLICT', `${tag}: overlapping receive during active send -> CONFLICT`);
    midAb.abort();
    mem.hooks.beforeCas = null;
    casRelease.resolve();
    assert.equal((await pSlowSend).error.code, 'CANCELLED', `${tag}: mid-flight AbortSignal returns CANCELLED`);

    // 6. Fresh-key EncryptedBackupService restore preserves durable dedup & re-authentication without mutating source!
    const srcEnvBefore = JSON.stringify(await mem.store.get(bSess.profileId));
    backupSvc = new EncryptedBackupService(mem.store, fp);
    const exp = await backupSvc.exportWithStatus(bSess.profileId);
    const rest = await backupSvc.restore(exp.bytes, PASS, 'fresh-restore-pass-2027!');
    restoredVault = new EncryptedVaultService(mem.store, fp, { lifecycle: false });
    const rSess = (await restoredVault.unlock(rest.newProfileId, 'fresh-restore-pass-2027!')).value;
    restoredChat = createDurableTradeChat({
      vault: restoredVault,
      session: rSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: bob.publicKey,
      now: () => NOW_SEC,
      nowMs: () => NOW_MS,
    }).value;
    assert.equal((await restoredChat.list(alice.secretKey)).error.code, 'UNAUTHORIZED', `${tag}: restored chat still refuses wrong messaging key`);
    const replayOnRestored = (await restoredChat.receive(s1.recipientWrap, bob.secretKey)).value;
    assert.equal(replayOnRestored.duplicate === true && replayOnRestored.recordId === r1.recordId, true, `${tag}: fresh-key restored vault retains durable dedup`);
    assert.equal(JSON.stringify(await mem.store.get(bSess.profileId)), srcEnvBefore, `${tag}: source ciphertext never mutated by restore`);

    // 7. Vault lock (onRevoke) & close() permanently lock chat!
    bobVault.lock(bSess.sessionId);
    assert.equal((await bobChat.list(bob.secretKey)).error.code, 'LOCKED', `${tag}: vault.lock revokes chat lease -> LOCKED`);
    assert.equal((await bobChat.send(bobEnv2, bob.secretKey)).error.code, 'LOCKED', `${tag}: locked chat send -> LOCKED`);
    assert.equal((await bobChat.receive(s1.recipientWrap, bob.secretKey)).error.code, 'LOCKED', `${tag}: locked chat receive -> LOCKED`);
  } finally {
    restoredChat?.close();
    restoredVault?.dispose();
    backupSvc?.dispose();
    bobChat?.close();
    aliceChat?.close();
    bobVault?.dispose();
    aliceVault?.dispose();
  }
});

// ============================================================================
// TEST 6: Seeded 6-Round Cross-Module Integration (DurableTradeChat <-> RelayPool Gift-Wrap Transport & Zero-Leakage)
// ============================================================================
test('PBT: seeded 6-round cross-module integration across createDurableTradeChat & createRelayPool with wire & vault zero-leakage', async () => {
  const seed = 0x82000006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=relay-chat-e2e`;

  const alice = keyPairFromInt(301);
  const bob = keyPairFromInt(302);
  const participants = Object.freeze([alice.publicKey, bob.publicKey]);

  const mem = makeMemoryVaultStore();
  const fp = makeFastVaultProvider(seed);
  let vault = null;
  let aliceChat = null;
  let bobChat = null;
  let alicePool = null;
  let bobPool = null;
  let aliceCrypto = null;
  let bobCrypto = null;
  try {
    vault = new EncryptedVaultService(mem.store, fp, { lifecycle: false });
    const aSess = (await vault.create(PASS)).value;
    const bSess = (await vault.create(PASS)).value;
    aliceCrypto = await createRelayEventCrypto(NOSTR_PROVIDER, alice.secretKey);
    bobCrypto = await createRelayEventCrypto(NOSTR_PROVIDER, bob.secretKey);

    // Two logical relays bridged by an in-memory relay bus!
    const wireLog = [];
    const bobNet = makeMemorySockets({ autoOpen: true });
    const aliceNet = makeMemorySockets({ autoOpen: true });
    const bAlice = makeBroker({ endpoints: ['relay-a', 'relay-b'] });
    const bBob = makeBroker({ endpoints: ['relay-a', 'relay-b'] });
    const wBob = makeWaiter();

    alicePool = createRelayPool({
      broker: bAlice.broker,
      relays: bAlice.relays,
      verifier: aliceCrypto,
      connect: aliceNet.connector,
      nowSeconds: () => NOW_SEC,
      timing: FAST_TIMING,
    });
    bobPool = createRelayPool({
      broker: bBob.broker,
      relays: bBob.relays,
      verifier: bobCrypto,
      connect: bobNet.connector,
      nowSeconds: () => NOW_SEC,
      timing: FAST_TIMING,
      onStatus: wBob.onStatus,
    });
    aliceChat = createDurableTradeChat({
      vault,
      session: aSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: alice.publicKey,
      now: () => NOW_SEC,
      nowMs: () => NOW_MS,
    }).value;
    bobChat = createDurableTradeChat({
      vault,
      session: bSess,
      provider: NOSTR_PROVIDER,
      binding: BINDING,
      participants,
      selfPublicKey: bob.publicKey,
      now: () => NOW_SEC,
      nowMs: () => NOW_MS,
    }).value;

    const deliveredToBob = [];
    const subBob = bobPool.subscribe(
      [{ kinds: [1059], '#p': [bob.publicKey], since: NOW_SEC - 259_200, limit: 50 }],
      { onEvent(ev, relayId) { deliveredToBob.push({ ev, relayId }); } },
    );
    assert.equal(subBob.ok, true, `${tag}: bob subscribes to kind 1059 gift-wrap filter with 3-day window`);
    await wBob.waitFor(st => st.every(x => x.state === 'open'));

    const allSecrets = [];
    for (let round = 0; round < 6; round++) {
      const rTag = `${tag} round=${round}`;
      const secretBody = `PRIVATE_TRADE_SECRET_R${round}_${Math.floor(rng() * 1e9)}`;
      allSecrets.push(secretBody);
      const msgId = (round + 1).toString(16).padStart(32, '0');
      const env = makeEnvelopeBytes(alice, bob, { messageId: msgId, body: secretBody, createdAt: NOW_SEC + round });

      // 1. Alice sends durable NIP-17 chat & publishes recipientWrap over G05-authorized RelayPool!
      const sent = (await aliceChat.send(env, alice.secretKey)).value;
      const pubPromise = alicePool.publish(sent.recipientWrap);
      await flushMicrotasks();
      const roundPubSocks = aliceNet.sockets.slice(-2);
      assert.equal(roundPubSocks.length, 2, `${rTag}: publish opened 2 relay sockets`);
      for (const ps of roundPubSocks) {
        const frame = ps.sent[0];
        wireLog.push(frame);
        ps.emitMessage(JSON.stringify(['OK', sent.recipientWrap.id, true, 'ok']));
      }
      const pubRes = await pubPromise;
      assert.equal(pubRes.ok && pubRes.value.every(x => x.status === 'accepted'), true, `${rTag}: both relays accepted gift wrap`);

      // 2. Both relays broadcast the exact same gift wrap to Bob -> Bob's pool MUST dedupe & deliver ONCE!
      const beforeDeliv = deliveredToBob.length;
      const wireFrame = JSON.stringify(['EVENT', subBob.value.id, sent.recipientWrap]);
      wireLog.push(wireFrame);
      bobNet.sockets[0].emitMessage(wireFrame);
      bobNet.sockets[1].emitMessage(wireFrame);
      assert.equal(deliveredToBob.length, beforeDeliv + 1, `${rTag}: Bob's RelayPool dedupes identical gift wrap across 2 relays`);

      // 3. Bob's DurableTradeChat re-authenticates & persists!
      const recv = (await bobChat.receive(deliveredToBob[beforeDeliv].ev, bob.secretKey)).value;
      assert.equal(recv.receivedSequence === round + 1 && recv.duplicate === false, true, `${rTag}: Bob persisted authenticated message #${round + 1}`);
    }

    // Verify full reconstructed history + wire sender privacy + zero plaintext/stored-representation leakage in vault!
    const bobHist = (await bobChat.list(bob.secretKey)).value;
    assert.deepEqual(bobHist.messages.map(m => m.message.body), allSecrets, `${tag}: Bob's re-authenticated history matches all 6 sent secrets in exact receipt order`);

    const wireText = wireLog.join('\n');
    const rawVaultJson = JSON.stringify([...mem.rows.values()]);
    const bobRows = (await vault.list(bSess.sessionId, 'chat')).value;
    assert.equal(bobRows.length, 6, `${tag}: Bob's vault holds 6 encrypted chat history records`);
    const clearPrefixB64 = encodeBase64url(ENC.encode('PRIVATE_TRAD'));
    assert.equal(
      allSecrets.some(s => wireText.includes(s) || rawVaultJson.includes(s)) ||
        wireText.includes(alice.publicKey) ||
        rawVaultJson.includes(clearPrefixB64) ||
        rawVaultJson.includes(HISTORY_FORMAT) ||
        rawVaultJson.includes(PASS) ||
        bobRows.some(
          row =>
            rawVaultJson.includes(row.payload) ||
            rawVaultJson.includes(row.id) ||
            allSecrets.some(s => DEC.decode(decodeBase64url(row.payload, 1, 262_144)).includes(s)),
        ),
      false,
      `${tag}: zero plaintext, sender pubkey, base64url payloads, record IDs, history format, or passphrase leaked on wire or in persisted vault`,
    );

    // Also verify real signed NIP-01 publish with signEvent!
    const signedEv = await signEvent(
      { kind: 1, created_at: NOW_SEC, tags: [], content: 'real-bip340-signed' },
      alice.secretKey,
      NOSTR_PROVIDER,
    );
    const pSigned = alicePool.publish(signedEv);
    await flushMicrotasks();
    for (const ps of aliceNet.sockets.slice(-2)) ps.emitMessage(JSON.stringify(['OK', signedEv.id, true, 'ok']));
    assert.equal((await pSigned).value.every(x => x.status === 'accepted'), true, `${tag}: real BIP-340 signed NIP-01 event published & accepted`);
  } finally {
    bobPool?.close();
    alicePool?.close();
    bobChat?.close();
    aliceChat?.close();
    bobCrypto?.dispose();
    aliceCrypto?.dispose();
    vault?.dispose();
  }
});
