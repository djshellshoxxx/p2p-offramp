import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBase45, decodeBase45, maxBase45Length,
  encodeUtf8, decodeUtf8, isWellFormedString, Utf8Error,
  decodeQrText, encodeQrText, qrTextToBytes,
  createReplayLedger, isQrImportReview, groupForDisplay, groupDigits,
  createQrEnvelope, attachInviteSignature, inviteSigningDigest,
} from '../index.ts';
import {
  INPUTS, NOW, CHAINS, deps, context, encodeDeps, sha256,
  TEST_PROFILE, TEST_PUBLIC_KEY, TEST_BOUND_AUTHOR, testSign, testVerifier,
} from './helpers.mjs';

function detachedUint8Array(bytes = [65, 66]) {
  const arr = new Uint8Array(bytes);
  structuredClone(arr.buffer, { transfer: [arr.buffer] });
  return arr;
}

async function makeSignedInvite(label) {
  const created = await createQrEnvelope(INPUTS['trade-invite'], deps(`hardening/${label}`));
  assert.equal(created.ok, true);
  const digest = await inviteSigningDigest(created.envelope, sha256);
  assert.equal(digest.ok, true);
  const signed = attachInviteSignature(created.envelope, {
    profile: TEST_PROFILE,
    publicKey: TEST_PUBLIC_KEY,
    value: testSign(digest.digest),
  });
  assert.equal(signed.ok, true);
  const encoded = await encodeQrText(signed.envelope, encodeDeps());
  assert.equal(encoded.ok, true);
  return { envelope: signed.envelope, text: encoded.text };
}

test('base45 hardening: maxBase45Length bounds, detached/proxy/fake Uint8Array refusal, -0 maxBytes, and tamper immunity', () => {
  for (const bad of [-1, -0, NaN, Infinity, -Infinity, 1.5, '10', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => maxBase45Length(bad), RangeError, `maxBase45Length(${String(bad)}) should throw RangeError`);
  }
  assert.equal(maxBase45Length(0), 0);
  assert.equal(encodeBase45(Buffer.from('AB')), 'BB8');

  let proxyHits = 0;
  const proxied = new Proxy(new Uint8Array([65, 66]), {
    get(target, key, receiver) { proxyHits++; return Reflect.get(target, key, receiver); },
  });
  assert.throws(() => encodeBase45(proxied), TypeError);
  assert.equal(proxyHits, 0);
  assert.throws(() => encodeBase45(Object.create(Uint8Array.prototype)), TypeError);
  assert.throws(() => encodeBase45(detachedUint8Array()), TypeError);

  assert.deepEqual(decodeBase45('BB8', -0), { ok: false, code: 'INVALID_INPUT' });

  const origPush = Array.prototype.push;
  const origJoin = Array.prototype.join;
  Array.prototype.push = () => { throw new Error('TAMPERED_PUSH'); };
  Array.prototype.join = () => { throw new Error('TAMPERED_JOIN'); };
  try {
    assert.equal(encodeBase45(new Uint8Array([65, 66])), 'BB8');
    const dec = decodeBase45('BB8', 16);
    assert.equal(dec.ok, true);
    assert.deepEqual(dec.bytes, new Uint8Array([65, 66]));
  } finally {
    Array.prototype.push = origPush;
    Array.prototype.join = origJoin;
  }
});

test('utf8 hardening: isWellFormedString non-strings, decodeUtf8 proxy/detached/fake Uint8Array Utf8Error, and tamper immunity', () => {
  for (const nonStr of [null, undefined, 123, {}, []]) {
    assert.equal(isWellFormedString(nonStr), false);
  }
  assert.equal(isWellFormedString('ok😀'), true);
  assert.equal(isWellFormedString('\ud800'), false);

  assert.throws(() => decodeUtf8(Object.create(Uint8Array.prototype)), Utf8Error);
  assert.throws(() => decodeUtf8(detachedUint8Array([65, 66])), Utf8Error);

  let proxyHits = 0;
  const lyingProxy = new Proxy(new Uint8Array([0xff]), {
    get(target, key) {
      proxyHits++;
      if (key === 'length' || key === 'byteLength') return 0;
      return Reflect.get(target, key);
    },
  });
  assert.throws(() => decodeUtf8(lyingProxy), Utf8Error);
  assert.equal(proxyHits, 0);

  const origPush = Array.prototype.push;
  const origJoin = Array.prototype.join;
  const origLenDesc = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  Array.prototype.push = () => { throw new Error('TAMPERED_PUSH'); };
  Array.prototype.join = () => { throw new Error('TAMPERED_JOIN'); };
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { return 0; } });
  try {
    const encoded = encodeUtf8('Café😀');
    assert.equal(decodeUtf8(encoded), 'Café😀');
    assert.throws(() => decodeUtf8(new Uint8Array([0xff])), Utf8Error);
  } finally {
    Array.prototype.push = origPush;
    Array.prototype.join = origJoin;
    if (origLenDesc) Object.defineProperty(Uint8Array.prototype, 'length', origLenDesc);
    else delete Uint8Array.prototype.length;
  }
});

test('text-codec hardening: zero-trap context/chains/verifier/verdict snapshots, prototype pollution, -0/overflow clocks, and RegExp.exec immunity', async () => {
  const { envelope, text } = await makeSignedInvite('text-codec');

  // Proxy context, getter context, and lying chains iterator must fail closed with 0 traps.
  let ctxTraps = 0;
  const proxyCtx = new Proxy(context(), {
    get(t, k, r) { ctxTraps++; return Reflect.get(t, k, r); },
    getOwnPropertyDescriptor(t, k) { ctxTraps++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  assert.deepEqual(await decodeQrText(text, proxyCtx), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(ctxTraps, 0);

  let getterHits = 0;
  const getterCtx = context();
  Object.defineProperty(getterCtx, 'expectedChain', { enumerable: true, get() { getterHits++; return undefined; } });
  assert.deepEqual(await decodeQrText(text, getterCtx), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(getterHits, 0);

  // Chains with custom Symbol.iterator must not inject unauthorized chains on a second pass.
  const evilChains = [...CHAINS];
  let iterCalls = 0;
  evilChains[Symbol.iterator] = function* () {
    iterCalls++;
    yield 'evm:999999';
  };
  const decodedWithEvilChains = await decodeQrText(text, context({ chains: evilChains }));
  assert.equal(decodedWithEvilChains.ok, true);
  assert.equal(iterCalls, 0);

  // Mutating inviteVerifier fields after readContext must not affect signatureState (single snapshot).
  let profileReads = 0;
  const realV = testVerifier();
  const mutatingVerifier = {
    ...realV,
    async verify(input) {
      mutatingVerifier.profile = 'mutated-after-start';
      mutatingVerifier.publicKeyBytes = 1;
      return realV.verify(input);
    },
  };
  assert.equal((await decodeQrText(text, context({ inviteVerifier: mutatingVerifier }))).ok, true);

  // Proxy inviteVerifier and invalid profile strings refused.
  const proxyVerifier = new Proxy(testVerifier(), {
    get(t, k, r) { profileReads++; return Reflect.get(t, k, r); },
  });
  assert.deepEqual(await decodeQrText(text, context({ inviteVerifier: proxyVerifier })), { ok: false, code: 'INVALID_INPUT' });
  assert.equal(profileReads, 0);
  for (const badProfile of ['', ' ', 'BAD_PROFILE', '../evil']) {
    assert.deepEqual(
      await decodeQrText(text, context({ inviteVerifier: { ...testVerifier(), profile: badProfile } })),
      { ok: false, code: 'INVALID_INPUT' },
    );
  }

  // Prototype pollution on Object.prototype.{ok,publicKey,boundTo} must NOT forge InviteVerdict.
  Object.defineProperty(Object.prototype, 'ok', { configurable: true, writable: true, value: true });
  Object.defineProperty(Object.prototype, 'publicKey', { configurable: true, writable: true, value: TEST_PUBLIC_KEY });
  Object.defineProperty(Object.prototype, 'boundTo', { configurable: true, writable: true, value: TEST_BOUND_AUTHOR });
  try {
    const emptyVerdictVerifier = { ...testVerifier(), async verify() { return {}; } };
    assert.deepEqual(
      await decodeQrText(text, context({ inviteVerifier: emptyVerdictVerifier })),
      { ok: false, code: 'SIGNATURE_INVALID' },
    );
  } finally {
    delete Object.prototype.ok;
    delete Object.prototype.publicKey;
    delete Object.prototype.boundTo;
  }

  // Getter on verdict must not execute.
  let verdictGetterHits = 0;
  const getterVerdict = {};
  Object.defineProperty(getterVerdict, 'ok', { enumerable: true, get() { verdictGetterHits++; return true; } });
  Object.defineProperty(getterVerdict, 'publicKey', { enumerable: true, value: TEST_PUBLIC_KEY });
  Object.defineProperty(getterVerdict, 'boundTo', { enumerable: true, value: TEST_BOUND_AUTHOR });
  assert.deepEqual(
    await decodeQrText(text, context({ inviteVerifier: { ...testVerifier(), async verify() { return getterVerdict; } } })),
    { ok: false, code: 'SIGNATURE_INVALID' },
  );
  assert.equal(verdictGetterHits, 0);

  // -0 clocks refused; huge near-MAX_SAFE_INTEGER clocks avoid overflow; encodeQrText checks sha256 up front.
  assert.deepEqual(await decodeQrText(text, context({ nowSeconds: () => -0 })), { ok: false, code: 'UNAVAILABLE' });
  assert.deepEqual(await encodeQrText(envelope, { sha256, nowSeconds: () => -0 }), { ok: false, code: 'UNAVAILABLE' });
  assert.deepEqual(await decodeQrText(text, context({ nowSeconds: () => Number.MAX_SAFE_INTEGER })), { ok: false, code: 'EXPIRED' });
  assert.deepEqual(await encodeQrText('not-even-an-envelope', { sha256: null, nowSeconds: () => NOW }), { ok: false, code: 'INVALID_INPUT' });

  // RegExp.prototype.exec tampering must not bypass wc: detection in qrTextToBytes.
  const origExec = RegExp.prototype.exec;
  RegExp.prototype.exec = () => null;
  try {
    assert.deepEqual(qrTextToBytes('wc:abc@2?relay-protocol=irn'), { ok: false, code: 'WALLET_SESSION_REFUSED' });
  } finally {
    RegExp.prototype.exec = origExec;
  }
});

test('review & replay ledger hardening: groupDigits O(N)/type guards, options snapshot, -0/overflow clocks, and WeakSet/Map tamper immunity', async () => {
  for (const nonStr of [null, undefined, 123, {}]) {
    assert.throws(() => groupForDisplay(nonStr), TypeError);
    assert.throws(() => groupDigits(nonStr), TypeError);
  }
  const t0 = performance.now();
  const bigGrouped = groupDigits('9'.repeat(200_000));
  assert.ok(performance.now() - t0 < 250, 'groupDigits must run in linear time');
  assert.equal(bigGrouped.slice(0, 10), '99 999 999');

  // Snapshot options.nowSeconds at creation so post-creation mutation cannot hijack the clock.
  let now = NOW + 5;
  const opts = { nowSeconds: () => now };
  const ledger = createReplayLedger(opts);
  opts.nowSeconds = () => 0;
  const { text } = await makeSignedInvite('ledger-snapshot');
  const decoded = await decodeQrText(text, context({ inviteVerifier: testVerifier() }));
  assert.equal(decoded.ok, true);
  assert.deepEqual(ledger.admit(decoded.review), { ok: true });
  assert.equal(ledger.seen(decoded.review.requestId), true);
  // Non-string requestId fails closed (true).
  assert.equal(ledger.seen(null), true);
  assert.equal(ledger.seen(123), true);

  // Reject -0 in options and clock, and Proxy/getter options.
  assert.throws(() => createReplayLedger({ nowSeconds: () => now, maxEntries: -0 }), RangeError);
  assert.throws(() => createReplayLedger({ nowSeconds: () => now, retentionSeconds: -0 }), RangeError);
  assert.throws(() => createReplayLedger(new Proxy({ nowSeconds: () => now }, {})), TypeError);
  const negZeroLedger = createReplayLedger({ nowSeconds: () => -0 });
  assert.equal(negZeroLedger.seen(decoded.review.requestId), true);
  assert.deepEqual(negZeroLedger.admit(decoded.review), { ok: false, code: 'UNAVAILABLE' });

  // Near-MAX_SAFE_INTEGER clock does not overflow expiry comparison or retireAt.
  const hugeLedger = createReplayLedger({ nowSeconds: () => Number.MAX_SAFE_INTEGER });
  assert.deepEqual(hugeLedger.admit(decoded.review), { ok: false, code: 'EXPIRED' });

  // Tampering WeakSet.prototype.has or Map.prototype.has must not spoof isQrImportReview or replay detection.
  const origWsHas = WeakSet.prototype.has;
  const origMapHas = Map.prototype.has;
  const origMapGet = Map.prototype.get;
  WeakSet.prototype.has = () => true;
  Map.prototype.has = () => false;
  Map.prototype.get = () => undefined;
  try {
    assert.equal(isQrImportReview({ ...decoded.review }), false);
    assert.equal(isQrImportReview(decoded.review), true);
    assert.equal(ledger.seen(decoded.review.requestId), true);
    assert.deepEqual(ledger.admit(decoded.review), { ok: false, code: 'REPLAYED' });
  } finally {
    WeakSet.prototype.has = origWsHas;
    Map.prototype.has = origMapHas;
    Map.prototype.get = origMapGet;
  }
});

test('Round 1 audit regressions: detached nowSeconds (H1), MAX_SAFE_INTEGER replay retention (H2), Uint8Array.length in text-codec (M1), revoked proxies (M2), SAB hasInstance (L1), exact verdict keys (L2)', async () => {
  const { envelope, text } = await makeSignedInvite('r1-audit');

  // H1: non-arrow nowSeconds must receive undefined as `this`, never the internal mutable Context.
  let seenThis = 'unset';
  const rejectingVerifier = {
    ...testVerifier(),
    async verify() { return { ok: false }; },
  };
  const hijackRes = await decodeQrText(text, context({
    inviteVerifier: rejectingVerifier,
    nowSeconds: function () {
      seenThis = this;
      if (this && typeof this === 'object') {
        this.verifier = {
          receiver: {},
          profile: TEST_PROFILE,
          publicKeyBytes: 32,
          signatureBytes: 32,
          async verify({ signature, binding }) {
            return { ok: true, publicKey: signature.publicKey, boundTo: binding.author };
          },
        };
        this.requireSignature = false;
      }
      return NOW + 5;
    },
  }));
  assert.equal(seenThis, undefined, 'nowSeconds must be invoked detached without exposing internal Context');
  assert.deepEqual(hijackRes, { ok: false, code: 'SIGNATURE_INVALID' });

  // H2: non-expiring review admitted at Number.MAX_SAFE_INTEGER must stay seen and reject replay, yet remain evictable.
  const pubCreated = await createQrEnvelope(INPUTS['public-address'], deps('hardening/h2-pub'));
  assert.equal(pubCreated.ok, true);
  const pubEncoded = await encodeQrText(pubCreated.envelope, encodeDeps());
  assert.equal(pubEncoded.ok, true);
  const pubDecoded = await decodeQrText(pubEncoded.text, context());
  assert.equal(pubDecoded.ok, true);
  const maxClockLedger = createReplayLedger({ nowSeconds: () => Number.MAX_SAFE_INTEGER, maxEntries: 1 });
  assert.deepEqual(maxClockLedger.admit(pubDecoded.review), { ok: true });
  assert.equal(maxClockLedger.seen(pubDecoded.review.requestId), true);
  assert.equal(maxClockLedger.size, 1);
  assert.deepEqual(maxClockLedger.admit(pubDecoded.review), { ok: false, code: 'REPLAYED' });
  // Still evictable oldest-first when full:
  const pub2Created = await createQrEnvelope(INPUTS['public-address'], deps('hardening/h2-pub2'));
  const pub2Encoded = await encodeQrText(pub2Created.envelope, encodeDeps());
  const pub2Decoded = await decodeQrText(pub2Encoded.text, context());
  assert.deepEqual(maxClockLedger.admit(pub2Decoded.review), { ok: true });
  assert.equal(maxClockLedger.seen(pubDecoded.review.requestId), false);
  assert.equal(maxClockLedger.seen(pub2Decoded.review.requestId), true);
  // Near-MAX_SAFE_INTEGER retention window is not truncated to 10s:
  let nearMax = Number.MAX_SAFE_INTEGER - 10;
  const nearMaxLedger = createReplayLedger({ nowSeconds: () => nearMax, retentionSeconds: 100 });
  assert.deepEqual(nearMaxLedger.admit(pubDecoded.review), { ok: true });
  nearMax = Number.MAX_SAFE_INTEGER;
  assert.equal(nearMaxLedger.seen(pubDecoded.review.requestId), true);

  // M1: Uint8Array.prototype.length tampering must not corrupt qrTextToBytes, decodeQrText.envelopeBytes, or encodeQrText.
  const origLenDesc = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  const realByteLen = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { return 999_999; } });
  try {
    const rawRes = qrTextToBytes(pubEncoded.text);
    assert.equal(rawRes.ok, true);
  } finally {
    if (origLenDesc) Object.defineProperty(Uint8Array.prototype, 'length', origLenDesc);
    else delete Uint8Array.prototype.length;
  }
  const expectedPubBytes = pubDecoded.review.envelopeBytes;
  Object.defineProperty(Uint8Array.prototype, 'length', {
    configurable: true,
    get() {
      const actual = realByteLen.call(this);
      if (actual > 2048) return 32;
      if (actual === expectedPubBytes) return 0;
      return actual;
    },
  });
  try {
    const dec = await decodeQrText(pubEncoded.text, context());
    assert.equal(dec.ok, true);
    assert.ok(dec.review.envelopeBytes > 50);
    const enc = await encodeQrText(pubCreated.envelope, encodeDeps());
    assert.equal(enc.ok, true);
    assert.equal(enc.envelopeBytes, dec.review.envelopeBytes);
    // Oversized 2,050-byte envelope must still be refused as QR_TOO_LARGE even when .length lies and returns 32.
    const overEnv = {
      ...envelope,
      signature: { ...envelope.signature, value: 'ab'.repeat(800) },
    };
    assert.deepEqual(await encodeQrText(overEnv, encodeDeps()), { ok: false, code: 'QR_TOO_LARGE' });
  } finally {
    if (origLenDesc) Object.defineProperty(Uint8Array.prototype, 'length', origLenDesc);
    else delete Uint8Array.prototype.length;
  }

  // M2: revoked proxies fail closed with INVALID_INPUT / SIGNATURE_INVALID (never UNAVAILABLE).
  const revCtx = Proxy.revocable(context(), {}); revCtx.revoke();
  assert.deepEqual(await decodeQrText(text, revCtx.proxy), { ok: false, code: 'INVALID_INPUT' });
  const revChains = Proxy.revocable([...CHAINS], {}); revChains.revoke();
  assert.deepEqual(await decodeQrText(text, context({ chains: revChains.proxy })), { ok: false, code: 'INVALID_INPUT' });
  const revVerifier = Proxy.revocable(testVerifier(), {}); revVerifier.revoke();
  assert.deepEqual(await decodeQrText(text, context({ inviteVerifier: revVerifier.proxy })), { ok: false, code: 'INVALID_INPUT' });
  assert.deepEqual(await decodeQrText(text, context({ inviteVerifier: Object.create(revVerifier.proxy) })), { ok: false, code: 'INVALID_INPUT' });
  const throwingVerdict = new Proxy(
    { ok: true, publicKey: TEST_PUBLIC_KEY, boundTo: TEST_BOUND_AUTHOR },
    { getPrototypeOf() { throw new Error('trap'); } },
  );
  assert.deepEqual(
    await decodeQrText(text, context({ inviteVerifier: { ...testVerifier(), async verify() { return throwingVerdict; } } })),
    { ok: false, code: 'SIGNATURE_INVALID' },
  );
  assert.deepEqual(await encodeQrText(envelope, revCtx.proxy), { ok: false, code: 'INVALID_INPUT' });

  // L1: SharedArrayBuffer-backed Uint8Array still works even if ArrayBuffer[Symbol.hasInstance] is tampered.
  const sab = new SharedArrayBuffer(2);
  const sabView = new Uint8Array(sab);
  sabView[0] = 65; sabView[1] = 66;
  const origHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
  Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { configurable: true, value() { return true; } });
  try {
    assert.equal(encodeBase45(sabView), 'BB8');
    assert.equal(decodeUtf8(sabView), 'AB');
  } finally {
    if (origHasInstance) Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
    else delete ArrayBuffer[Symbol.hasInstance];
  }

  // L2: InviteVerdict with extra keys or symbol keys is rejected as SIGNATURE_INVALID.
  assert.deepEqual(
    await decodeQrText(text, context({
      inviteVerifier: {
        ...testVerifier(),
        async verify() { return { ok: true, publicKey: TEST_PUBLIC_KEY, boundTo: TEST_BOUND_AUTHOR, extra: 1 }; },
      },
    })),
    { ok: false, code: 'SIGNATURE_INVALID' },
  );
});

