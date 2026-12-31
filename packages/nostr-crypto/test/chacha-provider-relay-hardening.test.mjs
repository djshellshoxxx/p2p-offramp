import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chacha20 } from '../src/chacha20.ts';
import { createLocalNobleNostrProvider } from '../src/provider.ts';
import { createRelayEventCrypto } from '../src/relay-event-crypto.ts';
import { DEFAULT_EVENT_LIMITS } from '../src/event.ts';

const CHACHA_URL = new URL('../src/chacha20.ts', import.meta.url).href;
const PROVIDER_URL = new URL('../src/provider.ts', import.meta.url).href;
const RELAY_CRYPTO_URL = new URL('../src/relay-event-crypto.ts', import.meta.url).href;

const SECRET_HEX = '0000000000000000000000000000000000000000000000000000000000000003';
const OTHER_HEX = '0000000000000000000000000000000000000000000000000000000000000005';
const hexBytes = hex => new Uint8Array(Buffer.from(hex, 'hex'));
const toHex = bytes => Buffer.from(bytes).toString('hex');
const template = {
  kind: 30078,
  created_at: 1_700_000_000,
  tags: [['d', 'p2p-offramp:v1:' + 'a'.repeat(64)], ['t', 'p2p-offramp-ad-v1']],
  content: '{"v":1}',
};

const code = expected => error => {
  assert.equal(error?.name, 'NostrCryptoError', String(error));
  assert.equal(error.code, expected);
  assert.equal(error.message, 'Nostr cryptographic operation failed.');
  return true;
};

function makeDetached(length) {
  const ab = new ArrayBuffer(Math.max(length, 8));
  const view = new Uint8Array(ab, 0, length);
  structuredClone(ab, { transfer: [ab] });
  return view;
}

function makeOobResizable(length) {
  const rab = new ArrayBuffer(length + 8, { maxByteLength: length + 16 });
  const view = new Uint8Array(rab, 4, length);
  rab.resize(2);
  return view;
}

class LyingUint8Array extends Uint8Array {
  #fakeLen;
  constructor(actualLength, fakeLength) {
    super(actualLength);
    this.#fakeLen = fakeLength;
  }
  get byteLength() {
    return this.#fakeLen;
  }
}

function runSubprocess(script) {
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('chacha20 rejects SharedArrayBuffer, detached, OOB resizable buffers, lying subclasses, and exact 32-bit counter overflow boundaries', () => {
  const key = new Uint8Array(32).fill(7);
  const nonce = new Uint8Array(12).fill(9);
  const data = new Uint8Array(16).fill(1);

  const sabKey = new Uint8Array(new SharedArrayBuffer(32));
  const sabNonce = new Uint8Array(new SharedArrayBuffer(12));
  const sabData = new Uint8Array(new SharedArrayBuffer(16));

  assert.throws(() => chacha20(sabKey, nonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, sabNonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, nonce, sabData), code('INVALID_INPUT'));

  assert.throws(() => chacha20(makeDetached(32), nonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, makeDetached(12), data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, nonce, makeDetached(16)), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, nonce, makeDetached(0)), code('INVALID_INPUT'));

  assert.throws(() => chacha20(makeOobResizable(32), nonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, makeOobResizable(12), data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, nonce, makeOobResizable(16)), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, nonce, makeOobResizable(0)), code('INVALID_INPUT'));

  assert.throws(() => chacha20(new LyingUint8Array(0, 32), nonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(key, new LyingUint8Array(0, 12), data), code('INVALID_INPUT'));
  // Lying subclass under-reporting data.byteLength (actual 65B, reported 1B) must still trigger LIMIT_EXCEEDED at 0xfffffffe
  assert.throws(() => chacha20(key, nonce, new LyingUint8Array(65, 1), 0xffff_fffe), code('LIMIT_EXCEEDED'));
  assert.throws(() => chacha20(new Int8Array(32), nonce, data), code('INVALID_INPUT'));
  assert.throws(() => chacha20(new DataView(new ArrayBuffer(32)), nonce, data), code('INVALID_INPUT'));

  // Exact @noble/ciphers MAX_COUNTER = 0xffffffff non-wrap policy must always fail LIMIT_EXCEEDED
  assert.throws(() => chacha20(key, nonce, new Uint8Array(0), 0x1_0000_0000), code('LIMIT_EXCEEDED'));
  assert.throws(() => chacha20(key, nonce, new Uint8Array(0), 0xffff_ffff), code('LIMIT_EXCEEDED'));
  assert.throws(() => chacha20(key, nonce, new Uint8Array(1), 0xffff_ffff), code('LIMIT_EXCEEDED'));
  assert.throws(() => chacha20(key, nonce, new Uint8Array(64), 0xffff_ffff), code('LIMIT_EXCEEDED'));
  assert.throws(() => chacha20(key, nonce, new Uint8Array(65), 0xffff_fffe), code('LIMIT_EXCEEDED'));
  for (const badCounter of [-0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '0', null]) {
    assert.throws(() => chacha20(key, nonce, data, badCounter), code('LIMIT_EXCEEDED'), String(badCounter));
  }

  // Valid maximum counter boundary (0xfffffffe with 0B and 64B) and Node Buffer input still succeed
  assert.equal(chacha20(key, nonce, new Uint8Array(0), 0xffff_fffe).byteLength, 0);
  assert.equal(chacha20(key, nonce, new Uint8Array(64), 0xffff_fffe).byteLength, 64);
  const fromBuf = chacha20(key, nonce, Buffer.from(data), 1);
  assert.equal(toHex(fromBuf), toHex(chacha20(key, nonce, data, 1)));
});

test('chacha20 resists Math.ceil, Number.isSafeInteger, Object.is, and Uint8Array.prototype tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { chacha20 } from ${JSON.stringify(CHACHA_URL)};

    const key = Uint8Array.from({ length: 32 }, (_, i) => i);
    const nonce = new Uint8Array(Buffer.from('000000000000004a00000000', 'hex'));
    const plaintext = new Uint8Array(Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it."));
    const expected = '6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0bf91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d807ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab77937365af90bbf74a35be6b40b8eedf2785e42874d';

    const origCeil = Math.ceil;
    const origIsSafe = Number.isSafeInteger;
    const origObjectIs = Object.is;
    const origSlice = Uint8Array.prototype.slice;

    Math.ceil = () => 0;
    Number.isSafeInteger = () => true;
    Object.is = () => false;
    Uint8Array.prototype.slice = () => { throw new Error('slice'); };

    try {
      const out = chacha20(key, nonce, plaintext, 1);
      assert.equal(Buffer.from(out).toString('hex'), expected);

      assert.throws(() => chacha20(key, nonce, new Uint8Array(65), 0xffff_fffe), e => e?.code === 'LIMIT_EXCEEDED');
      assert.throws(() => chacha20(key, nonce, new Uint8Array(0), 0xffff_ffff), e => e?.code === 'LIMIT_EXCEEDED');
      assert.throws(() => chacha20(key, nonce, new Uint8Array(1), -0), e => e?.code === 'LIMIT_EXCEEDED');
      assert.throws(() => chacha20(key, nonce, new Uint8Array(1), 1.5), e => e?.code === 'LIMIT_EXCEEDED');
    } finally {
      Math.ceil = origCeil;
      Number.isSafeInteger = origIsSafe;
      Object.is = origObjectIs;
      Uint8Array.prototype.slice = origSlice;
    }
  `);
});

test('provider rejects SharedArrayBuffer, detached, OOB resizable buffers, lying subclasses, and malformed peer keys across all methods', async () => {
  const provider = createLocalNobleNostrProvider();
  const secret = hexBytes(SECRET_HEX);
  const msg = new Uint8Array(32).fill(0x22);
  const pubHex = await provider.publicKey(secret);
  const pubBytes = hexBytes(pubHex);
  const sig = await provider.signSchnorr(msg, secret);
  assert.equal(await provider.verifySchnorr(sig, msg, pubBytes), true);

  // Populate SAB views with genuine valid bytes (non-tautological: base provider would accept all of these!)
  const makeSabCopy = bytes => {
    const view = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
    view.set(bytes);
    return view;
  };
  const sabSecret = makeSabCopy(secret);
  const sabMsg = makeSabCopy(msg);
  const sabPub = makeSabCopy(pubBytes);
  const sabSig = makeSabCopy(sig);

  await assert.rejects(provider.publicKey(sabSecret), e => e?.name === 'IdentityError' && e.code === 'INVALID_IDENTITY');
  await assert.rejects(provider.signSchnorr(sabMsg, secret), code('INVALID_INPUT'));
  await assert.rejects(provider.signSchnorr(msg, sabSecret), code('INVALID_INPUT'));
  await assert.rejects(provider.conversationKey(sabSecret, pubHex), code('INVALID_INPUT'));
  assert.equal(await provider.verifySchnorr(sabSig, msg, pubBytes), false);
  assert.equal(await provider.verifySchnorr(sig, sabMsg, pubBytes), false);
  assert.equal(await provider.verifySchnorr(sig, msg, sabPub), false);

  const bad32 = [
    makeDetached(32),
    makeOobResizable(32),
    new LyingUint8Array(0, 32),
    new Int8Array(32),
    new DataView(new ArrayBuffer(32)),
  ];
  const bad64 = [
    makeDetached(64),
    makeOobResizable(64),
    new LyingUint8Array(0, 64),
    new Int8Array(64),
  ];

  for (const b of bad32) {
    await assert.rejects(provider.publicKey(b), e => e?.name === 'IdentityError' && e.code === 'INVALID_IDENTITY');
    await assert.rejects(provider.signSchnorr(b, secret), code('INVALID_INPUT'));
    await assert.rejects(provider.signSchnorr(msg, b), code('INVALID_INPUT'));
    await assert.rejects(provider.conversationKey(b, pubHex), code('INVALID_INPUT'));
    assert.equal(await provider.verifySchnorr(sig, b, pubBytes), false);
    assert.equal(await provider.verifySchnorr(sig, msg, b), false);
  }
  for (const b of bad64) {
    assert.equal(await provider.verifySchnorr(b, msg, pubBytes), false);
  }

  // Own-property slice/fill traps on caller buffers must never be invoked by provider methods
  const trappedSecret = hexBytes(SECRET_HEX);
  Object.defineProperty(trappedSecret, 'slice', { get() { throw new Error('trapped slice'); } });
  Object.defineProperty(trappedSecret, 'fill', { get() { throw new Error('trapped fill'); } });
  assert.equal(await provider.publicKey(trappedSecret), pubHex);
  const sig2 = await provider.signSchnorr(msg, trappedSecret);
  assert.equal(await provider.verifySchnorr(sig2, msg, pubBytes), true);
  assert.equal((await provider.conversationKey(trappedSecret, pubHex)).byteLength, 32);

  // Revoked Proxy and malformed peerPublicKey must never leak raw exceptions
  const revoked = Proxy.revocable(new Uint8Array(32), {});
  revoked.revoke();
  assert.equal(await provider.verifySchnorr(revoked.proxy, msg, pubBytes), false);
  await assert.rejects(provider.signSchnorr(revoked.proxy, secret), code('INVALID_INPUT'));
  await assert.rejects(provider.conversationKey(secret, pubHex.toUpperCase()), code('INVALID_INPUT'));
  await assert.rejects(provider.conversationKey(secret, 'g'.repeat(64)), code('INVALID_INPUT'));
  await assert.rejects(provider.conversationKey(secret, 123), code('INVALID_INPUT'));
});

test('provider resists Object.freeze, ArrayBuffer.isView, String.prototype.charCodeAt, and crypto.getRandomValues replacement, and loads cleanly without crypto', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};

    const secret = new Uint8Array(Buffer.from(${JSON.stringify(SECRET_HEX)}, 'hex'));
    const msg = new Uint8Array(32).fill(0x44);

    const origFreeze = Object.freeze;
    const origIsView = ArrayBuffer.isView;
    const origCharCodeAt = String.prototype.charCodeAt;
    const origRegExpTest = RegExp.prototype.test;
    const origCrypto = globalThis.crypto;
    const origGrv = origCrypto.getRandomValues;
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const grvDesc = Object.getOwnPropertyDescriptor(origCrypto, 'getRandomValues');

    // Sabotage origCrypto.getRandomValues AND reject 32-byte requests on globalThis.crypto (only allowing 16B @noble/curves mulCTBlinded):
    // non-tautologically proves provider.ts's 32B aux randomness uses its captured cryptoGetRandomValues directly.
    Object.freeze = x => x;
    ArrayBuffer.isView = () => { throw new Error('tampered ArrayBuffer.isView'); };
    Object.defineProperty(origCrypto, 'getRandomValues', {
      value() { throw new Error('tampered origCrypto.getRandomValues'); },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues(buf) {
          if (buf.byteLength === 32) throw new Error('32-byte aux must not hit globalThis.crypto');
          return origGrv.call(origCrypto, buf);
        },
      },
      writable: true,
      configurable: true,
    });

    try {
      const provider = createLocalNobleNostrProvider();
      assert.equal(Object.isFrozen(provider), true);
      const pubHex = await provider.publicKey(secret);
      const sig = await provider.signSchnorr(msg, secret);
      assert.equal(sig.byteLength, 64);
      assert.equal(await provider.verifySchnorr(sig, msg, new Uint8Array(Buffer.from(pubHex, 'hex'))), true);
      // Non-view objects must STILL be rejected without crashing despite ArrayBuffer.isView throwing
      assert.equal(await provider.verifySchnorr({}, msg, new Uint8Array(Buffer.from(pubHex, 'hex'))), false);
      await assert.rejects(provider.signSchnorr({}, secret), e => e?.name === 'NostrCryptoError' && e.code === 'INVALID_INPUT');
      const ck = await provider.conversationKey(secret, pubHex);
      assert.equal(ck.byteLength, 32);
      // Uppercase hex must STILL be refused even when BOTH String.prototype.charCodeAt AND RegExp.prototype.test are tampered
      String.prototype.charCodeAt = () => 97;
      RegExp.prototype.test = () => true;
      await assert.rejects(provider.conversationKey(secret, pubHex.toUpperCase()), e => e?.name === 'NostrCryptoError' && e.code === 'INVALID_INPUT');
    } finally {
      Object.freeze = origFreeze;
      ArrayBuffer.isView = origIsView;
      String.prototype.charCodeAt = origCharCodeAt;
      RegExp.prototype.test = origRegExpTest;
      if (grvDesc) Object.defineProperty(origCrypto, 'getRandomValues', grvDesc);
      else delete origCrypto.getRandomValues;
      if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
    }
  `);

  // Minimal-VM / missing-crypto import resilience check (signSchnorr fails UNSUPPORTED_PROVIDER when crypto absent)
  runSubprocess(`
    import assert from 'node:assert/strict';
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, writable: true, configurable: true });
    try {
      const { createLocalNobleNostrProvider } = await import(${JSON.stringify(PROVIDER_URL)});
      const provider = createLocalNobleNostrProvider();
      const secret = new Uint8Array(Buffer.from(${JSON.stringify(SECRET_HEX)}, 'hex'));
      const msg = new Uint8Array(32).fill(0x55);
      await assert.rejects(provider.signSchnorr(msg, secret), e => e?.name === 'NostrCryptoError' && e.code === 'UNSUPPORTED_PROVIDER');
    } finally {
      if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
    }
  `);
});

test('createRelayEventCrypto validates provider/secretKey/pubkey/limits, blocks TOCTOU method swap and buffer corruption, and handles post-dispose rejection', async () => {
  const base = createLocalNobleNostrProvider();
  const secret = hexBytes(SECRET_HEX);
  const otherSecret = hexBytes(OTHER_HEX);
  const validPub = await base.publicKey(secret);

  // 1. Invalid or incomplete provider -> UNSUPPORTED_PROVIDER
  for (const badProvider of [
    null, undefined, 'provider', [], {},
    { ...base, publicKey: undefined },
    { ...base, signSchnorr: undefined },
    { ...base, verifySchnorr: undefined },
    new Proxy({}, { get() { throw new Error('hostile'); } }),
  ]) {
    await assert.rejects(createRelayEventCrypto(badProvider, secret), code('UNSUPPORTED_PROVIDER'));
  }

  // 2. Hostile or invalid secretKey (valid-bytes SAB, detached, OOB, lying subclass, all-zero, >= n) rejected BEFORE calling provider.publicKey
  let pkCalls = 0;
  const spyProvider = Object.freeze({
    ...base,
    async publicKey(k) { pkCalls++; return base.publicKey(k); },
  });
  const sabValidSecret = new Uint8Array(new SharedArrayBuffer(32));
  sabValidSecret.set(secret);
  for (const badKey of [
    sabValidSecret,
    makeDetached(32),
    makeOobResizable(32),
    new LyingUint8Array(0, 32),
    new Uint8Array(32),
    hexBytes('ff'.repeat(32)),
  ]) {
    await assert.rejects(createRelayEventCrypto(spyProvider, badKey), code('INVALID_INPUT'));
  }
  assert.equal(pkCalls, 0, 'invalid secret keys must fail before invoking provider.publicKey');

  // 3. Buggy provider.publicKey that zeros or detaches the key buffer passed to it must NOT corrupt held key
  const mutatingPkProvider = Object.freeze({
    ...base,
    async publicKey(k) {
      const pub = await base.publicKey(k);
      k.fill(0);
      structuredClone(k.buffer, { transfer: [k.buffer] });
      return pub;
    },
  });
  const isolated = await createRelayEventCrypto(mutatingPkProvider, secret);
  const signed = await isolated.signEvent(template);
  assert.equal(signed.pubkey, validPub);
  assert.equal(isolated.verifyEvent(signed), true);
  isolated.dispose();

  // 4. Malformed pubkey returned by provider.publicKey -> INTEGRITY_FAILURE
  for (const badPub of [validPub.toUpperCase(), 'zz'.repeat(32), '', 'short', 123, null]) {
    const badPubProvider = Object.freeze({ ...base, async publicKey() { return badPub; } });
    await assert.rejects(createRelayEventCrypto(badPubProvider, secret), code('INTEGRITY_FAILURE'));
  }

  // 5. TOCTOU provider method swap blocked: getter returning honest methods once then malicious methods later cannot hijack signEvent
  let signReads = 0;
  const toctouProvider = {
    id: base.id,
    generate: base.generate,
    publicKey: base.publicKey,
    verifySchnorr: base.verifySchnorr,
    conversationKey: base.conversationKey,
    get signSchnorr() {
      signReads++;
      if (signReads === 1) return base.signSchnorr;
      return async (msg) => base.signSchnorr(msg, otherSecret);
    },
  };
  const pinned = await createRelayEventCrypto(toctouProvider, secret);
  assert.equal(signReads, 1, 'signSchnorr must be snapshotted exactly once at creation');
  const pinnedEv = await pinned.signEvent(template);
  assert.equal(pinnedEv.pubkey, validPub);
  assert.equal(pinned.verifyEvent(pinnedEv), true);
  assert.equal(signReads, 1, 'signEvent must reuse snapshotted provider method');
  pinned.dispose();

  // 6. Limits validation and snapshot immutability
  const badLimits = [
    null, [],
    { ...DEFAULT_EVENT_LIMITS, extra: 1 },
    { ...DEFAULT_EVENT_LIMITS, maxContentBytes: -1 },
    { ...DEFAULT_EVENT_LIMITS, maxContentBytes: -0 },
    { ...DEFAULT_EVENT_LIMITS, maxTags: Number.NaN },
    { ...DEFAULT_EVENT_LIMITS, maxJsonBytes: 1.5 },
    { ...DEFAULT_EVENT_LIMITS, allowedKinds: 'not-array' },
    { ...DEFAULT_EVENT_LIMITS, allowedKinds: [30078, -1] },
    { ...DEFAULT_EVENT_LIMITS, allowedKinds: [30078, 65536] },
    { ...DEFAULT_EVENT_LIMITS, allowedKinds: [30078, -0] },
    (() => { const a = [30078]; delete a[0]; return { ...DEFAULT_EVENT_LIMITS, allowedKinds: a }; })(),
    Object.defineProperty({ ...DEFAULT_EVENT_LIMITS }, 'maxContentBytes', { get: () => 100, enumerable: true }),
  ];
  for (const lim of badLimits) {
    await assert.rejects(createRelayEventCrypto(base, secret, lim), code('INVALID_INPUT'));
  }

  const mutableLimits = { ...DEFAULT_EVENT_LIMITS, maxContentBytes: 16, allowedKinds: [30078] };
  const snapCrypto = await createRelayEventCrypto(base, secret, mutableLimits);
  // Mutate caller's limits and allowedKinds after creation
  mutableLimits.maxContentBytes = 10_000;
  mutableLimits.allowedKinds.push(1);
  await assert.rejects(snapCrypto.signEvent({ ...template, content: 'x'.repeat(20) }), code('LIMIT_EXCEEDED'));
  await assert.rejects(snapCrypto.signEvent({ ...template, kind: 1, content: 'hi' }), code('INVALID_INPUT'));
  snapCrypto.dispose();

  // 7. In-flight signEvent whose provider rejects and detaches buffer AFTER signSchnorr starts and dispose() runs still fails UNAUTHORIZED cleanly
  let rejectSign;
  let markSignStarted;
  const signStarted = new Promise(resolve => { markSignStarted = resolve; });
  const gate = new Promise((_, reject) => { rejectSign = reject; });
  const slowRejecting = Object.freeze({
    ...base,
    async signSchnorr(_msg, k) {
      markSignStarted();
      structuredClone(k.buffer, { transfer: [k.buffer] });
      await gate;
      return new Uint8Array(64);
    },
  });
  const slowCrypto = await createRelayEventCrypto(slowRejecting, secret);
  const inflight = slowCrypto.signEvent(template);
  await signStarted;
  slowCrypto.dispose();
  rejectSign(new Error('provider exploded'));
  await assert.rejects(inflight, code('UNAUTHORIZED'));
});

test('createRelayEventCrypto resists Uint8Array.prototype.{slice,fill}, Number.prototype.toString, and Object.freeze tampering', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    import { createLocalNobleNostrProvider } from ${JSON.stringify(PROVIDER_URL)};
    import { createRelayEventCrypto } from ${JSON.stringify(RELAY_CRYPTO_URL)};
    import { DEFAULT_EVENT_LIMITS } from ${JSON.stringify(new URL('../src/event.ts', import.meta.url).href)};

    const realProvider = createLocalNobleNostrProvider();
    const secret = new Uint8Array(Buffer.from(${JSON.stringify(SECRET_HEX)}, 'hex'));
    const template = { kind: 30078, created_at: 1_700_000_000, tags: [['d', 'test']], content: '{}' };
    const prebuilt = await (await createRelayEventCrypto(realProvider, secret)).signEvent(template);
    const sigBytes = new Uint8Array(Buffer.from(prebuilt.sig, 'hex'));

    const origSlice = Uint8Array.prototype.slice;
    const origFill = Uint8Array.prototype.fill;
    const origFreeze = Object.freeze;
    const origNumToStr = Number.prototype.toString;

    let pkCall = 0;
    const mockProvider = {
      id: realProvider.id,
      generate: realProvider.generate,
      conversationKey: realProvider.conversationKey,
      async publicKey() {
        pkCall++;
        // On call 2 (inside signEvent, after copyOwned32 & boundProvider.publicKey copied key), restore slice for untouched event.ts/sha256
        if (pkCall === 2) Uint8Array.prototype.slice = origSlice;
        return prebuilt.pubkey;
      },
      async signSchnorr() { return sigBytes; },
      async verifySchnorr() {
        // Re-sabotage fill right before signEvent's finally { safeZero(working); }
        Uint8Array.prototype.fill = () => { throw new Error('fill'); };
        return true;
      },
    };

    Uint8Array.prototype.slice = () => { throw new Error('slice'); };
    Uint8Array.prototype.fill = () => { throw new Error('fill'); };
    Object.freeze = x => x;
    Number.prototype.toString = () => 'tampered';

    const crypto = await createRelayEventCrypto(mockProvider, secret, { ...DEFAULT_EVENT_LIMITS, allowedKinds: [30078] });
    assert.equal(Object.isFrozen(crypto), true);

    // Keep Uint8Array.prototype.slice sabotaged across signEvent entry (copyOwned32 + boundProvider.publicKey)
    Number.prototype.toString = origNumToStr;
    Uint8Array.prototype.fill = origFill;
    const ev = await crypto.signEvent(template);
    assert.equal(ev.pubkey, prebuilt.pubkey);
    assert.equal(ev.sig, prebuilt.sig);

    // Uint8Array.prototype.fill is still sabotaged from verifySchnorr; dispose() must still succeed cleanly
    crypto.dispose();
    Uint8Array.prototype.fill = origFill;
    Uint8Array.prototype.slice = origSlice;
    Object.freeze = origFreeze;

    assert.equal(crypto.verifyEvent(ev), true);
    await assert.rejects(crypto.signEvent(template), e => e?.name === 'NostrCryptoError' && e.code === 'UNAUTHORIZED');
  `);
});

test('audit remediation (HIGH-1, MEDIUM-1..4): relay-event-crypto enforces strict boolean verifySchnorr, halts post-dispose dispatch, blocks Proxy error-code forgery, isolates allowedKinds, and snapshots 64B signatures', async () => {
  const { NostrCryptoError } = await import('../src/bytes.ts');
  const base = createLocalNobleNostrProvider();
  const secret = hexBytes(SECRET_HEX);
  const otherSecret = hexBytes(OTHER_HEX);

  // HIGH-1: truthy non-boolean verifySchnorr return values must NEVER pass self-verification
  for (const truthy of ['false', 1, { ok: false }, []]) {
    const badVerify = Object.freeze({
      ...base,
      async signSchnorr(msg) { return base.signSchnorr(msg, otherSecret); },
      async verifySchnorr() { return truthy; },
    });
    const c = await createRelayEventCrypto(badVerify, secret);
    await assert.rejects(c.signEvent(template), code('INTEGRITY_FAILURE'));
    c.dispose();
  }

  // MEDIUM-1: synchronous dispose() before publicKey resolves must prevent signSchnorr from ever being invoked
  let signCalledAfterDispose = false;
  let disposedFlag = false;
  const spy = Object.freeze({
    ...base,
    async signSchnorr(msg, k) {
      if (disposedFlag) signCalledAfterDispose = true;
      return base.signSchnorr(msg, k);
    },
  });
  const c1 = await createRelayEventCrypto(spy, secret);
  const pending = c1.signEvent(template);
  c1.dispose();
  disposedFlag = true;
  await assert.rejects(pending, code('UNAUTHORIZED'));
  assert.equal(signCalledAfterDispose, false, 'provider.signSchnorr must not be called after dispose()');

  // MEDIUM-2: hostile Proxy limits / allowedKinds cannot forge NostrCryptoError codes
  const hostileLimits = new Proxy({}, { ownKeys() { throw new NostrCryptoError('UNAUTHORIZED'); } });
  await assert.rejects(createRelayEventCrypto(base, secret, hostileLimits), code('INVALID_INPUT'));
  const hostileKinds = new Proxy([], { ownKeys() { throw new NostrCryptoError('INTEGRITY_FAILURE'); } });
  await assert.rejects(createRelayEventCrypto(base, secret, { ...DEFAULT_EVENT_LIMITS, allowedKinds: hostileKinds }), code('INVALID_INPUT'));

  // MEDIUM-3: Object.prototype.allowedKinds pollution must not affect default-limits RelayEventCrypto instances
  const c3 = await createRelayEventCrypto(base, secret);
  const ev3 = await c3.signEvent(template);
  assert.equal(c3.verifyEvent(ev3), true);
  Object.defineProperty(Object.prototype, 'allowedKinds', { value: [1], writable: true, configurable: true });
  try {
    assert.equal(c3.verifyEvent(ev3), true);
    const ev3b = await c3.signEvent(template);
    assert.equal(c3.verifyEvent(ev3b), true);
  } finally {
    delete Object.prototype.allowedKinds;
    c3.dispose();
  }

  // MEDIUM-4: provider.signSchnorr returning SAB-backed Uint8Array or plain Array must be rejected
  const sabSigProvider = Object.freeze({
    ...base,
    async signSchnorr(msg, k) {
      const s = new Uint8Array(new SharedArrayBuffer(64));
      s.set(await base.signSchnorr(msg, k));
      return s;
    },
  });
  const c4a = await createRelayEventCrypto(sabSigProvider, secret);
  await assert.rejects(c4a.signEvent(template), code('INVALID_INPUT'));
  c4a.dispose();

  const arraySigProvider = Object.freeze({
    ...base,
    async signSchnorr(msg, k) {
      return Array.from(await base.signSchnorr(msg, k));
    },
  });
  const c4b = await createRelayEventCrypto(arraySigProvider, secret);
  await assert.rejects(c4b.signEvent(template), code('INVALID_INPUT'));
  c4b.dispose();
});

test('audit remediation (LOW-1): provider.ts zeroes aux buffer if crypto.getRandomValues writes partial bytes and throws or returns another object', () => {
  runSubprocess(`
    import assert from 'node:assert/strict';
    const origCrypto = globalThis.crypto;
    const origGrv = origCrypto.getRandomValues;
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    let mode = 'throw';
    let capturedBuf;
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues(buf) {
          if (buf.byteLength !== 32) return origGrv.call(origCrypto, buf);
          buf.fill(0xab);
          capturedBuf = buf;
          if (mode === 'throw') throw new Error('rng fail');
          return new Uint8Array(32);
        },
      },
      writable: true,
      configurable: true,
    });
    try {
      const { createLocalNobleNostrProvider } = await import(${JSON.stringify(PROVIDER_URL)});
      const provider = createLocalNobleNostrProvider();
      const secret = new Uint8Array(Buffer.from(${JSON.stringify(SECRET_HEX)}, 'hex'));
      const msg = new Uint8Array(32).fill(0x77);

      mode = 'throw';
      await assert.rejects(provider.signSchnorr(msg, secret), e => e?.name === 'NostrCryptoError' && e.code === 'UNSUPPORTED_PROVIDER');
      assert.ok(capturedBuf instanceof Uint8Array);
      assert.equal(capturedBuf.every(b => b === 0), true, 'aux buffer must be wiped when getRandomValues throws');

      mode = 'wrong-return';
      capturedBuf = undefined;
      await assert.rejects(provider.signSchnorr(msg, secret), e => e?.name === 'NostrCryptoError' && e.code === 'UNSUPPORTED_PROVIDER');
      assert.ok(capturedBuf instanceof Uint8Array);
      assert.equal(capturedBuf.every(b => b === 0), true, 'aux buffer must be wiped when getRandomValues returns a different object');
    } finally {
      if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
    }
  `);
});
