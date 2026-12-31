// Browser-only integration fixture. The public ad carries discovery metadata; private terms travel separately.
import { createAdEvent, createOrderBook, createRelayPool, AD_D_PREFIX, AD_KIND } from '../../packages/relay/index.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto, verifyEventSync } from '../../packages/nostr-crypto/index.ts';
import { loopbackRelayFixture, makeBroker } from '../../packages/relay/test/support/harness.mjs';

const nowSeconds = () => 1_690_000_000;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f\\@]/;
const CANONICAL_LOOPBACK_WS_PATTERN = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/?$/i;

const NativeURL = URL;
const NativeError = Error;
const NativeNumber = Number;
const NativeString = String;
const isSafeInteger = Number.isSafeInteger;
const OBJ_PROTO = Object.prototype;
const objCreate = Object.create;
const objDefineProperty = Object.defineProperty;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetProto = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const objFreeze = Object.freeze;
const arrayIsArray = Array.isArray;
const reflectOwnKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const regexTest = RegExp.prototype.test;
const regexExec = RegExp.prototype.exec;

const RESERVED_FIELDS = (() => {
  const table = objCreate(null);
  for (const key of ['__proto__', 'constructor', 'prototype', 'app', 'v', 'maker', 'expiresAtSeconds']) {
    table[key] = true;
  }
  return objFreeze(table);
})();

export function assertLoopbackRelayUrl(relayUrl) {
  if (
    typeof relayUrl !== 'string' ||
    relayUrl.length === 0 ||
    relayUrl.length > 256 ||
    reflectApply(regexTest, UNSAFE_URL_CHARS, [relayUrl])
  ) {
    throw new NativeError('LOOPBACK_RELAY_URL_INVALID');
  }
  const match = reflectApply(regexExec, CANONICAL_LOOPBACK_WS_PATTERN, [relayUrl]);
  if (!match) {
    throw new NativeError('LOOPBACK_RELAY_URL_INVALID');
  }
  const portNum = NativeNumber(match[2]);
  if (!isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new NativeError('LOOPBACK_RELAY_URL_INVALID');
  }
  let parsed;
  try {
    parsed = new NativeURL(relayUrl);
  } catch {
    throw new NativeError('LOOPBACK_RELAY_URL_INVALID');
  }
  const host = parsed.hostname;
  const expectedPort = portNum === 80 ? '' : NativeString(portNum);
  if (
    parsed.protocol !== 'ws:' ||
    (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') ||
    parsed.port !== expectedPort ||
    parsed.pathname !== '/' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new NativeError('LOOPBACK_RELAY_URL_INVALID');
  }
  return parsed.href;
}

function clonePlainFields(fields) {
  if (typeof fields !== 'object' || fields === null) {
    throw new NativeError('PEER_OFFER_FIELDS_INVALID');
  }
  try {
    if (arrayIsArray(fields)) throw new NativeError('PEER_OFFER_FIELDS_INVALID');
    const proto = objGetProto(fields);
    if (proto !== OBJ_PROTO && proto !== null) {
      throw new NativeError('PEER_OFFER_FIELDS_INVALID');
    }
    const out = objCreate(null);
    const keys = reflectOwnKeys(fields);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (typeof key !== 'string' || objHasOwn(RESERVED_FIELDS, key)) {
        throw new NativeError('PEER_OFFER_FIELDS_INVALID');
      }
      const desc = objGetOwnPropDesc(fields, key);
      if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) {
        throw new NativeError('PEER_OFFER_FIELDS_INVALID');
      }
      const outDesc = objCreate(null);
      outDesc.value = desc.value;
      outDesc.enumerable = true;
      outDesc.writable = true;
      outDesc.configurable = true;
      objDefineProperty(out, key, outDesc);
    }
    return out;
  } catch (error) {
    if (error instanceof NativeError && error.message === 'PEER_OFFER_FIELDS_INVALID') throw error;
    throw new NativeError('PEER_OFFER_FIELDS_INVALID');
  }
}

function openPeer(verifier, relayUrl) {
  const safeUrl = assertLoopbackRelayUrl(relayUrl);
  const fixture = loopbackRelayFixture([{ wsUrl: safeUrl }]);
  const { broker } = makeBroker({
    endpoints: ['relay-a'], endpointURLs: fixture.endpointURLs, coverage: 'direct', mode: 'ordinary',
  });
  let pool;
  try {
    pool = createRelayPool({ broker, relays: fixture.relays, connect: fixture.connect, verifier, nowSeconds });
  } catch (error) {
    try { broker.dispose(); } catch { /* Ensure broker does not leak. */ }
    throw error;
  }
  let closed = false;
  return objFreeze({
    pool,
    close() {
      if (closed) return;
      closed = true;
      try { pool.close(); } catch { /* Ensure broker still disposes. */ }
      try { broker.dispose(); } catch { /* Ignore cleanup errors. */ }
    },
  });
}

export async function publishOffer(fields, relayUrl) {
  const safeFields = clonePlainFields(fields);
  const safeUrl = assertLoopbackRelayUrl(relayUrl);
  const provider = createLocalNobleNostrProvider();
  const { secretKey } = await provider.generate();
  let signer;
  let peer;
  try {
    signer = await createRelayEventCrypto(provider, secretKey);
    peer = openPeer(signer, safeUrl);
    const payload = {
      ...safeFields,
      app: 'p2p-offramp',
      v: 1,
      maker: signer.pubkey,
      expiresAtSeconds: String(nowSeconds() + 600),
    };
    const event = await createAdEvent(signer, payload, nowSeconds());
    const ack = await peer.pool.publish(event);
    if (!ack.ok) throw new NativeError('Publish failed: ' + ack.error);
    return objFreeze({ author: signer.pubkey, eventId: event.id, acknowledgments: ack.value });
  } finally {
    try { peer?.close(); } catch { /* Ensure signer and secret key still wipe. */ }
    try { signer?.dispose(); } catch { /* Ensure secret key still wipes. */ }
    try { secretKey.fill(0); } catch { /* Best-effort zeroization. */ }
  }
}

export async function subscribeToOrder(orderId, relayUrl) {
  if (typeof orderId !== 'string' || !reflectApply(regexTest, HEX64_PATTERN, [orderId])) {
    throw new NativeError('PEER_OFFER_ORDER_ID_INVALID');
  }
  const safeUrl = assertLoopbackRelayUrl(relayUrl);
  // The buyer only verifies public signatures; it never receives the seller's signing key.
  const verifier = { verifyEvent(event) { try { verifyEventSync(event); return true; } catch { return false; } } };
  const peer = openPeer(verifier, safeUrl);
  let timer;
  try {
    const book = createOrderBook({ nowSeconds, verifier });
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      timer = setTimeout(() => fail(new NativeError('No end-of-stored-events frame from fixture relay')), 10_000);
      try {
        const subscription = peer.pool.subscribe([
          { kinds: [AD_KIND], '#d': [AD_D_PREFIX + orderId], since: nowSeconds() - 60, limit: 10 },
        ], { onEvent: event => book.ingest(event), onEose: done });
        if (!subscription.ok) fail(new NativeError('Subscription failed: ' + subscription.error));
      } catch (err) {
        fail(err);
      }
    });
    return objFreeze({ offers: () => book.list(), close: () => peer.close() });
  } catch (error) {
    peer.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
