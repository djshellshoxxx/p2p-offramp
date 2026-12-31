// Browser-only integration fixture. The public ad carries discovery metadata; private terms travel separately.
import { createAdEvent, createOrderBook, createRelayPool, AD_D_PREFIX, AD_KIND } from '../../packages/relay/index.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto, verifyEventSync } from '../../packages/nostr-crypto/index.ts';
import { loopbackRelayFixture, makeBroker } from '../../packages/relay/test/support/harness.mjs';

const nowSeconds = () => 1_690_000_000;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = Object.freeze(new Set(['127.0.0.1', 'localhost', '[::1]']));
const NativeURL = URL;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetProto = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const objFreeze = Object.freeze;
const reflectOwnKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const regexTest = RegExp.prototype.test;
const OBJ_PROTO = Object.prototype;

export function assertLoopbackRelayUrl(relayUrl) {
  if (typeof relayUrl !== 'string' || relayUrl.length === 0 || relayUrl.length > 256 || relayUrl.includes('\0')) {
    throw new Error('LOOPBACK_RELAY_URL_INVALID');
  }
  let parsed;
  try {
    parsed = new NativeURL(relayUrl);
  } catch {
    throw new Error('LOOPBACK_RELAY_URL_INVALID');
  }
  if (
    parsed.protocol !== 'ws:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('LOOPBACK_RELAY_URL_INVALID');
  }
  return relayUrl;
}

function clonePlainFields(fields) {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    throw new Error('PEER_OFFER_FIELDS_INVALID');
  }
  const proto = objGetProto(fields);
  if (proto !== OBJ_PROTO && proto !== null) {
    throw new Error('PEER_OFFER_FIELDS_INVALID');
  }
  const out = {};
  const keys = reflectOwnKeys(fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string') throw new Error('PEER_OFFER_FIELDS_INVALID');
    const desc = objGetOwnPropDesc(fields, key);
    if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) {
      throw new Error('PEER_OFFER_FIELDS_INVALID');
    }
    out[key] = desc.value;
  }
  return out;
}

function openPeer(verifier, relayUrl) {
  const safeUrl = assertLoopbackRelayUrl(relayUrl);
  const fixture = loopbackRelayFixture([{ wsUrl: safeUrl }]);
  const { broker } = makeBroker({
    endpoints: ['relay-a'], endpointURLs: fixture.endpointURLs, coverage: 'direct', mode: 'ordinary',
  });
  const pool = createRelayPool({ broker, relays: fixture.relays, connect: fixture.connect, verifier, nowSeconds });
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
    const event = await createAdEvent(signer, {
      app: 'p2p-offramp', v: 1, ...safeFields, maker: signer.pubkey, expiresAtSeconds: String(nowSeconds() + 600),
    }, nowSeconds());
    const ack = await peer.pool.publish(event);
    if (!ack.ok) throw new Error('Publish failed: ' + ack.error);
    return objFreeze({ author: signer.pubkey, eventId: event.id, acknowledgments: ack.value });
  } finally {
    try { peer?.close(); } catch { /* Ensure signer and secret key still wipe. */ }
    try { signer?.dispose(); } catch { /* Ensure secret key still wipes. */ }
    try { secretKey.fill(0); } catch { /* Best-effort zeroization. */ }
  }
}

export async function subscribeToOrder(orderId, relayUrl) {
  if (typeof orderId !== 'string' || !reflectApply(regexTest, HEX64_PATTERN, [orderId])) {
    throw new Error('PEER_OFFER_ORDER_ID_INVALID');
  }
  const safeUrl = assertLoopbackRelayUrl(relayUrl);
  // The buyer only verifies public signatures; it never receives the seller's signing key.
  const verifier = { verifyEvent(event) { try { verifyEventSync(event); return true; } catch { return false; } } };
  const peer = openPeer(verifier, safeUrl);
  const book = createOrderBook({ nowSeconds, verifier });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      timer = setTimeout(() => fail(new Error('No end-of-stored-events frame from fixture relay')), 10_000);
      try {
        const subscription = peer.pool.subscribe([
          { kinds: [AD_KIND], '#d': [AD_D_PREFIX + orderId], since: nowSeconds() - 60, limit: 10 },
        ], { onEvent: event => book.ingest(event), onEose: done });
        if (!subscription.ok) fail(new Error('Subscription failed: ' + subscription.error));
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
