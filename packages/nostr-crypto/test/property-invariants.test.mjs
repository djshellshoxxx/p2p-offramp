import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  createUnsignedEvent,
  signEvent,
  verifyEvent,
  verifyEventSync,
  parseUnsignedEvent,
  computeEventId,
  parseEventJson,
  DEFAULT_EVENT_LIMITS,
  createLocalNobleNostrProvider,
  createSeal,
  createGiftWrap,
  unwrapGiftWrap,
  KIND_GIFT_WRAP,
  KIND_SEAL,
  createTradeChat,
  tradeConversationId,
  KIND_PRIVATE_DIRECT_MESSAGE,
  MAX_RUMOR_JSON_BYTES,
  NostrCryptoError,
  createRelayEventCrypto,
} from '../index.ts';
import { chacha20 } from '../src/chacha20.ts';
import {
  calcPaddedLength,
  pad,
  unpad,
  getConversationKey,
  getMessageKeys,
  encrypt,
  decrypt,
  liftXOnlyPublicKey,
  isValidSecretKey,
  NIP44_MIN_PLAINTEXT_BYTES,
  NIP44_MAX_PLAINTEXT_BYTES,
  NIP44_MAX_PAYLOAD_CHARS,
} from '../src/nip44.ts';
import { KIND_NIP04_DM, MAX_TIMESTAMP } from '../src/event.ts';
import { TIMESTAMP_WINDOW_SECONDS, MAX_FUTURE_SKEW_SECONDS, randomizedTimestamp } from '../src/nip59.ts';
import { MAX_CHAT_CONTENT_BYTES } from '../src/nip17.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const utf8 = new TextEncoder();

function randBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randSecretKey(rng) {
  const sk = randBytes(rng, 32);
  sk[0] = (sk[0] & 0x7f) | 1;
  return sk;
}

function randUtf8Text(rng, minLen = 1, maxLen = 120) {
  const chars = ['a', 'Z', '0', ' ', '-', '_', '\b', '\t', '\n', '\f', '\r', 'é', '€', '😀', '日'];
  const len = randInt(rng, minLen, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) out += pick(rng, chars);
  return out;
}

function assertNostrError(fn, code, ctx) {
  assert.throws(
    fn,
    err => err instanceof NostrCryptoError && err.code === code,
    `expected NostrCryptoError(${code}) (${ctx})`,
  );
}

async function assertNostrRejects(fn, code, ctx) {
  await assert.rejects(
    fn,
    err => err instanceof NostrCryptoError && err.code === code,
    `expected NostrCryptoError(${code}) (${ctx})`,
  );
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

test('PBT: chacha20 and NIP-44 v2 enforce involutive encryption, padding monotonicity, ECDH symmetry, exact bounds, and uniform MAC/version refusals', async () => {
  const provider = createLocalNobleNostrProvider();

  // 1) ChaCha20 involutive + XOR keystream linearity + block-counter seek + key/nonce/counter sensitivity + non-mutation + exact counter overflow boundary.
  for (const seed of [0x44010001, 0x44010002]) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 30; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=chacha20 iter=${i}`;
      const key = randBytes(rng, 32);
      const nonce = randBytes(rng, 12);
      const pt = randBytes(rng, i === 0 ? 0 : randInt(rng, 16, 260));
      const counter = randInt(rng, 0, 1_000_000);
      const keySnap = key.slice();
      const nonceSnap = nonce.slice();
      const ptSnap = pt.slice();

      const ct = chacha20(key, nonce, pt, counter);
      assert.equal(ct.byteLength, pt.byteLength, `${ctx} length preserved`);
      assert.deepEqual(key, keySnap, `${ctx} key unmodified`);
      assert.deepEqual(nonce, nonceSnap, `${ctx} nonce unmodified`);
      assert.deepEqual(pt, ptSnap, `${ctx} pt unmodified`);
      assert.deepEqual(chacha20(key, nonce, ct, counter), pt, `${ctx} involutive`);

      // XOR keystream linearity & non-identity (defeats no-op / constant-XOR stub).
      const keystream = chacha20(key, nonce, new Uint8Array(pt.length), counter);
      const expectedCt = new Uint8Array(pt.length);
      for (let b = 0; b < pt.length; b++) expectedCt[b] = pt[b] ^ keystream[b];
      assert.deepEqual(ct, expectedCt, `${ctx} xor keystream linearity`);
      if (pt.length >= 16) {
        assert.notDeepEqual(ct, pt, `${ctx} ciphertext differs from plaintext`);
      }

      // Block-counter seek consistency: second 64-byte block at counter === first 64-byte block at counter + 1.
      const twoBlocks = chacha20(key, nonce, new Uint8Array(128), counter);
      const secondBlock = chacha20(key, nonce, new Uint8Array(64), counter + 1);
      assert.deepEqual(twoBlocks.subarray(64), secondBlock, `${ctx} block-counter seek`);

      // Single-bit sensitivity in key, nonce, and counter on a 32-byte keystream block.
      const ks32 = twoBlocks.subarray(0, 32);
      const flipKey = key.slice();
      flipKey[i % 32] ^= 1 << (i % 8);
      const flipNonce = nonce.slice();
      flipNonce[i % 12] ^= 1 << (i % 8);
      assert.notDeepEqual(chacha20(flipKey, nonce, new Uint8Array(32), counter), ks32, `${ctx} key bit-flip sensitivity`);
      assert.notDeepEqual(chacha20(key, flipNonce, new Uint8Array(32), counter), ks32, `${ctx} nonce bit-flip sensitivity`);
      assert.notDeepEqual(chacha20(key, nonce, new Uint8Array(32), counter + 1), ks32, `${ctx} counter step sensitivity`);
    }
  }
  const ctxCc = 'seed=0x440100ff tag=chacha20-bounds';
  const ccKey = new Uint8Array(32).fill(7);
  const ccNonce = new Uint8Array(12).fill(9);
  assert.equal(chacha20(ccKey, ccNonce, new Uint8Array(64), 0xffff_fffe).byteLength, 64, `${ctxCc} high counter 1 block ok`);
  assertNostrError(() => chacha20(ccKey, ccNonce, new Uint8Array(65), 0xffff_ffff), 'LIMIT_EXCEEDED', `${ctxCc} 2 blocks overflow`);
  assertNostrError(() => chacha20(ccKey, ccNonce, new Uint8Array(1), -1), 'LIMIT_EXCEEDED', `${ctxCc} neg counter`);
  assertNostrError(() => chacha20(new Uint8Array(31), ccNonce, new Uint8Array(1)), 'INVALID_INPUT', `${ctxCc} short key`);
  assertNostrError(() => chacha20(ccKey, new Uint8Array(11), new Uint8Array(1)), 'INVALID_INPUT', `${ctxCc} short nonce`);

  // 2) calcPaddedLength exact exponential chunking, monotonicity, alignment, and boundary checks.
  const ctxPad = 'seed=0x44020001 tag=nip44-padding';
  const probeLengths = new Set([1, 2, 31, 32, 33, 63, 64, 65, 255, 256, 257, 511, 512, 513, 65534, 65535]);
  const rngPad = mulberry32(0x44020001);
  for (let i = 0; i < 200; i++) probeLengths.add(randInt(rngPad, 1, 65_535));
  const sortedLengths = [...probeLengths].sort((a, b) => a - b);
  let prevPadded = 0;
  for (const n of sortedLengths) {
    const p = calcPaddedLength(n);
    const chunk = n <= 256 ? 32 : 2 ** (Math.floor(Math.log2(n - 1)) - 2);
    if (n <= 32) {
      assert.equal(p, 32, `${ctxPad} n=${n} <= 32 pads to 32`);
    } else {
      assert.equal(p % chunk, 0, `${ctxPad} chunk alignment n=${n} chunk=${chunk} p=${p}`);
      assert.ok(p >= n && p - n < chunk, `${ctxPad} minimal chunk multiple n=${n} chunk=${chunk} p=${p}`);
    }
    assert.ok(p >= prevPadded, `${ctxPad} monotonic n=${n}`);
    prevPadded = p;
  }
  assert.equal(calcPaddedLength(257), 320, `${ctxPad} edge 257 -> 320`);
  assert.equal(calcPaddedLength(513), 640, `${ctxPad} edge 513 -> 640`);
  assert.equal(calcPaddedLength(65535), 65536, `${ctxPad} edge 65535 -> 65536`);
  assert.equal(calcPaddedLength(0xffff_ffff), 0x1_0000_0000, `${ctxPad} edge 2^32-1 -> 2^32`);
  assertNostrError(() => calcPaddedLength(0), 'INVALID_INPUT', `${ctxPad} len 0`);
  assertNostrError(() => calcPaddedLength(0x1_0000_0000), 'INVALID_INPUT', `${ctxPad} len 2^32`);

  // pad / unpad exact 1..65535 UTF-8 byte round-trip + tamper refusals.
  assert.equal(unpad(pad('x')), 'x', `${ctxPad} min 1 byte`);
  const exact65535 = 'é'.repeat(32767) + 'a'; // 32768 chars, exact 65535 UTF-8 bytes
  assert.equal(utf8.encode(exact65535).byteLength, NIP44_MAX_PLAINTEXT_BYTES, ctxPad);
  assert.equal(unpad(pad(exact65535)), exact65535, `${ctxPad} max 65535 UTF-8 bytes`);
  assertNostrError(() => pad(''), 'LIMIT_EXCEEDED', `${ctxPad} empty plaintext`);
  assertNostrError(() => pad(`${exact65535}b`), 'LIMIT_EXCEEDED', `${ctxPad} 65536 UTF-8 bytes`);
  assert.equal(NIP44_MIN_PLAINTEXT_BYTES, 1, ctxPad);

  const validPadded = pad('hello');
  const zeroLenMarker = new Uint8Array(validPadded.length); // length 0 extended-prefix marker
  assertNostrError(() => unpad(zeroLenMarker), 'INTEGRITY_FAILURE', `${ctxPad} extended-prefix marker`);
  const nonzeroTail = validPadded.slice();
  nonzeroTail[nonzeroTail.length - 1] = 1;
  assertNostrError(() => unpad(nonzeroTail), 'INTEGRITY_FAILURE', `${ctxPad} nonzero padding byte`);
  assertNostrError(() => unpad(validPadded.subarray(0, validPadded.length - 1)), 'INTEGRITY_FAILURE', `${ctxPad} wrong padded len`);

  // 3) ECDH conversation key symmetry + encrypt/decrypt + non-identity/nonce sensitivity + bit-flip tamper matrix across 20 random keypairs.
  const rngEnc = mulberry32(0x44030001);
  for (let i = 0; i < 20; i++) {
    const ctx = `seed=0x44030001 tag=nip44-ecdh iter=${i}`;
    const skA = randSecretKey(rngEnc);
    const skB = randSecretKey(rngEnc);
    assert.equal(isValidSecretKey(skA), true, `${ctx} valid skA`);
    const pkA = await provider.publicKey(skA);
    const pkB = await provider.publicKey(skB);
    assert.equal(liftXOnlyPublicKey(pkA).byteLength, 33, `${ctx} liftXOnly`);

    const convAB = getConversationKey(skA, pkB);
    const convBA = getConversationKey(skB, pkA);
    assert.deepEqual(convAB, convBA, `${ctx} symmetric conversation key`);

    const nonce = randBytes(rngEnc, 32);
    const msgKeys = getMessageKeys(convAB, nonce);
    assert.equal(msgKeys.chachaKey.byteLength, 32, `${ctx} chachaKey 32`);
    assert.equal(msgKeys.chachaNonce.byteLength, 12, `${ctx} chachaNonce 12`);
    assert.equal(msgKeys.hmacKey.byteLength, 32, `${ctx} hmacKey 32`);

    const pt = randUtf8Text(rngEnc, 1, 200);
    const payload = encrypt(pt, convAB, nonce);
    assert.equal(decrypt(payload, convBA), pt, `${ctx} symmetric decrypt`);

    // Wrong conversation key fails INTEGRITY_FAILURE.
    const wrongConv = convAB.slice();
    wrongConv[0] ^= 1;
    assertNostrError(() => decrypt(payload, wrongConv), 'INTEGRITY_FAILURE', `${ctx} wrong key`);

    // Ciphertext non-identity against padded plaintext & distinct-nonce sensitivity.
    const raw = Buffer.from(payload, 'base64');
    assert.notDeepEqual(
      new Uint8Array(raw.subarray(33, raw.length - 32)),
      pad(pt),
      `${ctx} ciphertext differs from padded plaintext`,
    );
    const nonce2 = nonce.slice();
    nonce2[0] ^= 1;
    assert.notEqual(encrypt(pt, convAB, nonce2), payload, `${ctx} distinct nonce yields distinct payload`);

    // Flipping version byte -> UNSUPPORTED_VERSION; flipping nonce, ciphertext, or MAC -> INTEGRITY_FAILURE.
    const badVer = Buffer.from(raw);
    badVer[0] = 3;
    assertNostrError(() => decrypt(badVer.toString('base64'), convBA), 'UNSUPPORTED_VERSION', `${ctx} version 3`);
    assertNostrError(() => decrypt(`#${payload}`, convBA), 'UNSUPPORTED_VERSION', `${ctx} hash prefix`);

    for (const [offset, label] of [
      [1, 'nonce'],
      [33 + (i % (raw.length - 65)), 'ciphertext'],
      [raw.length - 1, 'mac'],
    ]) {
      const tampered = Buffer.from(raw);
      tampered[offset] ^= 1;
      assertNostrError(() => decrypt(tampered.toString('base64'), convBA), 'INTEGRITY_FAILURE', `${ctx} flip ${label}`);
    }

    // Exact maxPayloadChars acceptance at payload.length vs refusal at payload.length - 1.
    assert.equal(decrypt(payload, convBA, { maxPayloadChars: payload.length }), pt, `${ctx} exact maxPayloadChars accepted`);
    assertNostrError(
      () => decrypt(payload, convBA, { maxPayloadChars: payload.length - 1 }),
      'INTEGRITY_FAILURE',
      `${ctx} maxPayloadChars exceeded`,
    );
  }
  assert.equal(isValidSecretKey(new Uint8Array(32)), false, 'tag=nip44-zero-sk');
  assert.equal(NIP44_MAX_PAYLOAD_CHARS, 87_472, 'tag=nip44-max-chars');
});

test('PBT: NIP-01 event signing/verification, parseEventJson strict bounds, NIP-04 kind-4 refusal, and RelayEventCrypto disposal', async () => {
  const provider = createLocalNobleNostrProvider();
  const seeds = [0x01010001, 0x01010002];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    const sk = randSecretKey(rng);
    const pk = await provider.publicKey(sk);

    for (let i = 0; i < 25; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=nip01-event iter=${i}`;
      const kind = pick(rng, [0, 1, 13, 14, 1059, 30078, 65535]);
      const created_at = i === 0 ? 0 : i === 1 ? MAX_TIMESTAMP : randInt(rng, 1, 2_000_000_000);
      const tagCount = randInt(rng, 0, 5);
      const tags = Array.from({ length: tagCount }, (_, ti) => [
        `t${ti}`,
        ...Array.from({ length: randInt(rng, 0, 3) }, () => randUtf8Text(rng, 1, 16)),
      ]);
      const content = randUtf8Text(rng, 0, 120);
      const tmpl = { created_at, kind, tags, content };

      // Independent SHA-256 NIP-01 event ID verification.
      const canonicalArr = JSON.stringify([0, pk, created_at, kind, tags, content]);
      const expectedId = Buffer.from(sha256(utf8.encode(canonicalArr))).toString('hex');
      assert.equal(computeEventId(pk, tmpl), expectedId, `${ctx} independent sha256 id`);

      const rumor = createUnsignedEvent(pk, tmpl);
      assertDeepFrozen(rumor, `${ctx} rumor frozen`);
      assert.equal(rumor.id, expectedId, `${ctx} rumor id`);
      assert.deepEqual(parseUnsignedEvent(rumor), rumor, `${ctx} parseUnsignedEvent roundtrip`);

      const signed = await signEvent(tmpl, sk, provider);
      assertDeepFrozen(signed, `${ctx} signed frozen`);
      assert.equal(signed.id, expectedId, `${ctx} signed id`);
      assert.deepEqual(await verifyEvent(signed, provider), signed, `${ctx} verifyEvent ok`);
      assert.deepEqual(verifyEventSync(signed), signed, `${ctx} verifyEventSync ok`);

      // Signed event refused by parseUnsignedEvent (extra sig key).
      assertNostrError(() => parseUnsignedEvent(signed), 'INVALID_INPUT', `${ctx} signed rejected as rumor`);

      // Tampering sig or content fails INTEGRITY_FAILURE in both verifyEvent & verifyEventSync.
      const badSig = { ...signed, sig: (signed.sig[0] === 'a' ? 'b' : 'a') + signed.sig.slice(1) };
      await assertNostrRejects(() => verifyEvent(badSig, provider), 'INTEGRITY_FAILURE', `${ctx} bad sig async`);
      assertNostrError(() => verifyEventSync(badSig), 'INTEGRITY_FAILURE', `${ctx} bad sig sync`);

      const badContent = { ...signed, content: `${signed.content}!` };
      await assertNostrRejects(() => verifyEvent(badContent, provider), 'INTEGRITY_FAILURE', `${ctx} bad content async`);
      assertNostrError(() => verifyEventSync(badContent), 'INTEGRITY_FAILURE', `${ctx} bad content sync`);
    }
  }

  // NIP-04 kind 4 unconditionally refused with UNSUPPORTED_VERSION everywhere.
  const ctxNip04 = 'seed=0x010100ff tag=nip01-nip04-and-bounds';
  const sk0 = randSecretKey(mulberry32(0x010100ff));
  const pk0 = await provider.publicKey(sk0);
  const nip04Tmpl = { created_at: 1000, kind: KIND_NIP04_DM, tags: [], content: 'secret' };
  assertNostrError(() => createUnsignedEvent(pk0, nip04Tmpl), 'UNSUPPORTED_VERSION', `${ctxNip04} unsigned kind 4`);
  await assertNostrRejects(() => signEvent(nip04Tmpl, sk0, provider), 'UNSUPPORTED_VERSION', `${ctxNip04} sign kind 4`);
  const forgedNip04 = {
    id: computeEventId(pk0, nip04Tmpl),
    pubkey: pk0,
    ...nip04Tmpl,
    sig: '0'.repeat(128),
  };
  assertNostrError(() => verifyEventSync(forgedNip04), 'UNSUPPORTED_VERSION', `${ctxNip04} verifySync kind 4`);
  await assertNostrRejects(() => verifyEvent(forgedNip04, provider), 'UNSUPPORTED_VERSION', `${ctxNip04} verify kind 4`);
  assertNostrError(
    () => parseUnsignedEvent({ id: forgedNip04.id, pubkey: pk0, ...nip04Tmpl }),
    'UNSUPPORTED_VERSION',
    `${ctxNip04} parseUnsigned kind 4`,
  );

  // Forbidden control chars & lone surrogates refused; hostile getters trigger 0 invocations!
  for (const badStr of ['a\u0000b', 'a\u0007b', 'a\u000bb', 'a\u000eb', 'a\u001fb', 'a\uD800b', 'a\uDC00b']) {
    assertNostrError(
      () => createUnsignedEvent(pk0, { created_at: 1000, kind: 1, tags: [], content: badStr }),
      'INVALID_INPUT',
      `${ctxNip04} forbidden char`,
    );
  }
  let getterHits = 0;
  const getterTmpl = { created_at: 1000, kind: 1, tags: [], content: 'ok' };
  Object.defineProperty(getterTmpl, 'content', {
    enumerable: true,
    get() {
      getterHits++;
      return 'trapped';
    },
  });
  assertNostrError(() => createUnsignedEvent(pk0, getterTmpl), 'INVALID_INPUT', `${ctxNip04} getter template`);
  assert.equal(getterHits, 0, `${ctxNip04} zero getter invocations`);

  // parseEventJson exact maxBytes (UTF-8), maxDepth, node cap (4096 vs 4097), duplicate keys, __proto__, trailing junk.
  const exactUtf8Json = `"${'é'.repeat(8)}"`; // 2 + 16 = 18 UTF-8 bytes, 10 chars
  assert.equal(utf8.encode(exactUtf8Json).byteLength, 18, ctxNip04);
  assert.equal(parseEventJson(exactUtf8Json, 18), 'é'.repeat(8), `${ctxNip04} json exact 18 bytes`);
  assertNostrError(() => parseEventJson(exactUtf8Json, 17), 'LIMIT_EXCEEDED', `${ctxNip04} json 17 byte cap`);
  assert.deepEqual(parseEventJson('[[[1]]]', 64, 3), [[[1]]], `${ctxNip04} exact depth 3`);
  assertNostrError(() => parseEventJson('[[[[1]]]]', 64, 3), 'LIMIT_EXCEEDED', `${ctxNip04} depth 4 > 3`);
  // 1 outer array + 4095 numbers = 4096 nodes ok vs 4096 numbers = 4097 nodes LIMIT_EXCEEDED!
  const nodes4096 = `[${Array(4095).fill('1').join(',')}]`;
  const nodes4097 = `[${Array(4096).fill('1').join(',')}]`;
  assert.equal(parseEventJson(nodes4096, 65536, 4).length, 4095, `${ctxNip04} 4096 nodes ok`);
  assertNostrError(() => parseEventJson(nodes4097, 65536, 4), 'LIMIT_EXCEEDED', `${ctxNip04} 4097 nodes refused`);
  assertNostrError(() => parseEventJson('{"a":1,"a":2}'), 'INVALID_INPUT', `${ctxNip04} duplicate key`);
  assertNostrError(() => parseEventJson('{"__proto__":1}'), 'INVALID_INPUT', `${ctxNip04} __proto__ key`);
  assertNostrError(() => parseEventJson('{} trailing'), 'INVALID_INPUT', `${ctxNip04} trailing garbage`);

  // createRelayEventCrypto: caller key isolation, verifyEvent never throws, post-dispose & in-flight dispose -> UNAUTHORIZED!
  const ctxRelayCrypto = 'seed=0x010100fe tag=relay-event-crypto';
  const callerKey = randSecretKey(mulberry32(0x010100fe));
  const rc = await createRelayEventCrypto(provider, callerKey);
  callerKey.fill(0); // mutating caller's buffer cannot corrupt internal copy
  const signedByRc = await rc.signEvent({ created_at: 1000, kind: 1, tags: [], content: 'hello' });
  assert.equal(signedByRc.pubkey, rc.pubkey, `${ctxRelayCrypto} pubkey matches`);
  assert.equal(rc.verifyEvent(signedByRc), true, `${ctxRelayCrypto} verifyEvent true`);
  assert.equal(rc.verifyEvent(forgedNip04), false, `${ctxRelayCrypto} verifyEvent false on NIP-04`);
  assert.equal(rc.verifyEvent(null), false, `${ctxRelayCrypto} verifyEvent false on null`);

  // In-flight dispose() during suspended provider.signSchnorr MUST reject UNAUTHORIZED!
  let signEntered;
  let releaseSign;
  const enteredP = new Promise(r => { signEntered = r; });
  const gateP = new Promise(r => { releaseSign = r; });
  const gatedProvider = {
    ...provider,
    async signSchnorr(hash, sk) {
      signEntered();
      await gateP;
      return provider.signSchnorr(hash, sk);
    },
  };
  const rcGated = await createRelayEventCrypto(gatedProvider, randSecretKey(mulberry32(0x010100fd)));
  const pendingSign = rcGated.signEvent({ created_at: 1000, kind: 1, tags: [], content: 'in-flight' });
  await enteredP;
  rcGated.dispose();
  rcGated.dispose(); // idempotent
  releaseSign();
  await assertNostrRejects(() => pendingSign, 'UNAUTHORIZED', `${ctxRelayCrypto} in-flight dispose UNAUTHORIZED`);
  await assertNostrRejects(
    () => rcGated.signEvent({ created_at: 1000, kind: 1, tags: [], content: 'after-dispose' }),
    'UNAUTHORIZED',
    `${ctxRelayCrypto} post-dispose UNAUTHORIZED`,
  );
  rc.dispose();
  assert.equal(DEFAULT_EVENT_LIMITS.maxTags, 64, ctxRelayCrypto);
});

test('PBT: NIP-59 gift wrap enforces seal/wrap layer authentication, timestamp window/skew bounds, author binding, and tamper refusals', async () => {
  const provider = createLocalNobleNostrProvider();
  const rng = mulberry32(0x59010001);

  // randomizedTimestamp exact bounds.
  const ctxTs = 'seed=0x59010001 tag=nip59-ts';
  assertNostrError(() => randomizedTimestamp(TIMESTAMP_WINDOW_SECONDS - 1), 'INVALID_INPUT', `${ctxTs} below window`);
  const edgeTs = randomizedTimestamp(TIMESTAMP_WINDOW_SECONDS);
  assert.ok(Number.isSafeInteger(edgeTs) && edgeTs >= 0 && edgeTs <= TIMESTAMP_WINDOW_SECONDS, `${ctxTs} exact window in [0, window]`);
  for (let i = 0; i < 40; i++) {
    const now = TIMESTAMP_WINDOW_SECONDS + randInt(rng, 0, 10_000_000);
    const ts = randomizedTimestamp(now);
    assert.ok(ts >= now - TIMESTAMP_WINDOW_SECONDS && ts <= now, `${ctxTs} ts in [now-2d, now] iter=${i}`);
  }

  // Multi-trial seal/wrap/unwrap including self-wrap (sender === recipient) and distinct ephemeral wrap keys.
  const seenEphemeralKeys = new Set();
  for (let i = 0; i < 15; i++) {
    const ctx = `seed=0x59010001 tag=nip59-roundtrip iter=${i}`;
    const senderSk = randSecretKey(rng);
    const selfMode = i % 5 === 0;
    const recipientSk = selfMode ? senderSk : randSecretKey(rng);
    const senderPk = await provider.publicKey(senderSk);
    const recipientPk = await provider.publicKey(recipientSk);
    const now = 1_700_000_000 + randInt(rng, 0, 1_000_000);

    const rumor = createUnsignedEvent(senderPk, {
      created_at: now,
      kind: KIND_PRIVATE_DIRECT_MESSAGE,
      tags: [['p', recipientPk]],
      content: randUtf8Text(rng, 1, 150),
    });
    const seal = await createSeal(rumor, senderSk, recipientPk, provider, now);
    assert.equal(seal.kind, KIND_SEAL, `${ctx} seal kind 13`);
    assert.deepEqual(seal.tags, [], `${ctx} seal empty tags`);
    assert.ok(seal.created_at >= now - TIMESTAMP_WINDOW_SECONDS && seal.created_at <= now, `${ctx} seal ts window`);

    const wrap = await createGiftWrap(seal, recipientPk, provider, now);
    assert.equal(wrap.kind, KIND_GIFT_WRAP, `${ctx} wrap kind 1059`);
    assert.deepEqual(wrap.tags, [['p', recipientPk]], `${ctx} wrap single p tag`);
    assert.notEqual(wrap.pubkey, senderPk, `${ctx} ephemeral pubkey != sender`);
    assert.equal(seenEphemeralKeys.has(wrap.pubkey), false, `${ctx} fresh ephemeral pubkey`);
    seenEphemeralKeys.add(wrap.pubkey);
    assert.ok(wrap.created_at >= now - TIMESTAMP_WINDOW_SECONDS && wrap.created_at <= now, `${ctx} wrap ts window`);

    const unwrapped = await unwrapGiftWrap(wrap, recipientSk, provider, { now });
    assertDeepFrozen(unwrapped, `${ctx} unwrapped frozen`);
    assert.deepEqual(unwrapped.rumor, rumor, `${ctx} exact rumor recovered`);
    assert.deepEqual(unwrapped.seal, seal, `${ctx} exact seal recovered`);

    // Wrong recipient refused with UNAUTHORIZED (p tag doesn't match wrong recipient).
    const bystanderSk = randSecretKey(rng);
    await assertNostrRejects(() => unwrapGiftWrap(wrap, bystanderSk, provider, { now }), 'UNAUTHORIZED', `${ctx} bystander refused`);
  }

  // Adversarial NIP-59 attacks: spoofed rumor.pubkey !== seal.pubkey, extra p tag, exact future skew (+600 ok vs +601 refused).
  const ctxAdv = 'seed=0x590100ff tag=nip59-adversarial';
  const aliceSk = randSecretKey(rng);
  const bobSk = randSecretKey(rng);
  const eveSk = randSecretKey(rng);
  const alicePk = await provider.publicKey(aliceSk);
  const bobPk = await provider.publicKey(bobSk);
  const now = 1_700_000_000;

  // 1) Spoofed rumor.pubkey inside a legitimately signed seal by Eve -> UNAUTHORIZED on unwrap!
  const spoofedRumor = createUnsignedEvent(alicePk, { created_at: now, kind: 14, tags: [['p', bobPk]], content: 'forged' });
  const convEveBob = getConversationKey(eveSk, bobPk);
  const spoofedSeal = await signEvent(
    { kind: KIND_SEAL, created_at: now, tags: [], content: encrypt(JSON.stringify(spoofedRumor), convEveBob) },
    eveSk,
    provider,
  );
  const spoofedWrap = await createGiftWrap(spoofedSeal, bobPk, provider, now);
  await assertNostrRejects(
    () => unwrapGiftWrap(spoofedWrap, bobSk, provider, { now }),
    'UNAUTHORIZED',
    `${ctxAdv} spoofed rumor.pubkey != seal.pubkey refused`,
  );

  // 2) Exact MAX_FUTURE_SKEW_SECONDS (+600 ok vs +601 refused) on BOTH wrap and seal!
  const validRumor = createUnsignedEvent(alicePk, { created_at: now, kind: 14, tags: [['p', bobPk]], content: 'skew-test' });
  const convAliceBob = getConversationKey(aliceSk, bobPk);
  const sealAtEdge = await signEvent(
    { kind: KIND_SEAL, created_at: now + MAX_FUTURE_SKEW_SECONDS, tags: [], content: encrypt(JSON.stringify(validRumor), convAliceBob) },
    aliceSk,
    provider,
  );
  const sealOverEdge = await signEvent(
    { kind: KIND_SEAL, created_at: now + MAX_FUTURE_SKEW_SECONDS + 1, tags: [], content: encrypt(JSON.stringify(validRumor), convAliceBob) },
    aliceSk,
    provider,
  );
  const wrapAtEdge = await signEvent(
    {
      kind: KIND_GIFT_WRAP,
      created_at: now + MAX_FUTURE_SKEW_SECONDS,
      tags: [['p', bobPk]],
      content: encrypt(JSON.stringify(sealAtEdge), getConversationKey(eveSk, bobPk)),
    },
    eveSk,
    provider,
  );
  const wrapOverEdge = await signEvent(
    {
      kind: KIND_GIFT_WRAP,
      created_at: now + MAX_FUTURE_SKEW_SECONDS + 1,
      tags: [['p', bobPk]],
      content: encrypt(JSON.stringify(sealAtEdge), getConversationKey(eveSk, bobPk)),
    },
    eveSk,
    provider,
  );
  const wrapWithOverSeal = await signEvent(
    {
      kind: KIND_GIFT_WRAP,
      created_at: now,
      tags: [['p', bobPk]],
      content: encrypt(JSON.stringify(sealOverEdge), getConversationKey(eveSk, bobPk)),
    },
    eveSk,
    provider,
  );
  assert.equal((await unwrapGiftWrap(wrapAtEdge, bobSk, provider, { now })).rumor.content, 'skew-test', `${ctxAdv} exact +600s ok`);
  await assertNostrRejects(() => unwrapGiftWrap(wrapOverEdge, bobSk, provider, { now }), 'INVALID_INPUT', `${ctxAdv} wrap +601s refused`);
  await assertNostrRejects(() => unwrapGiftWrap(wrapWithOverSeal, bobSk, provider, { now }), 'INVALID_INPUT', `${ctxAdv} seal +601s refused`);

  // 3) Duplicate p tags on outer wrap refused UNAUTHORIZED.
  const multiPWrap = await signEvent(
    {
      kind: KIND_GIFT_WRAP,
      created_at: now,
      tags: [['p', bobPk], ['p', bobPk]],
      content: encrypt(JSON.stringify(sealAtEdge), getConversationKey(eveSk, bobPk)),
    },
    eveSk,
    provider,
  );
  await assertNostrRejects(() => unwrapGiftWrap(multiPWrap, bobSk, provider, { now }), 'UNAUTHORIZED', `${ctxAdv} duplicate p tags`);
});

test('PBT: NIP-17 TradeChat enforces symmetric conversationId, two-party delivery, replay dedup, exact maxSeenMessages cap, cross-trade isolation, and close/abort lifecycle', async () => {
  const provider = createLocalNobleNostrProvider();
  const rng = mulberry32(0x17010001);

  const aliceSk = randSecretKey(rng);
  const bobSk = randSecretKey(rng);
  const eveSk = randSecretKey(rng);
  const alicePk = await provider.publicKey(aliceSk);
  const bobPk = await provider.publicKey(bobSk);
  const evePk = await provider.publicKey(eveSk);

  const baseBinding = {
    chain: 'evm',
    networkId: 'evm:31337',
    deploymentId: 'escrow-v1',
    tradeId: 'a'.repeat(64),
  };

  // 1) tradeConversationId symmetry and domain separation across every field.
  const ctxCid = 'seed=0x17010001 tag=nip17-convid';
  const cidAB = tradeConversationId(baseBinding, [alicePk, bobPk]);
  const cidBA = tradeConversationId(baseBinding, [bobPk, alicePk]);
  assert.equal(cidAB, cidBA, `${ctxCid} symmetric in participant order`);
  assert.match(cidAB, /^[0-9a-f]{64}$/, `${ctxCid} 64-hex`);
  const variants = [
    tradeConversationId({ ...baseBinding, chain: 'solana' }, [alicePk, bobPk]),
    tradeConversationId({ ...baseBinding, networkId: 'evm:1' }, [alicePk, bobPk]),
    tradeConversationId({ ...baseBinding, deploymentId: 'escrow-v2' }, [alicePk, bobPk]),
    tradeConversationId({ ...baseBinding, tradeId: 'b'.repeat(64) }, [alicePk, bobPk]),
    tradeConversationId(baseBinding, [alicePk, evePk]),
  ];
  for (let i = 0; i < variants.length; i++) {
    assert.notEqual(variants[i], cidAB, `${ctxCid} distinct variant[${i}]`);
  }

  const assertChatRefused = (res, code, ctx) => {
    assert.equal(res.ok, false, `expected refusal ${code} (${ctx})`);
    assert.equal(res.error.code, code, `expected exact code ${code} (${ctx})`);
  };

  // 2) Constructor guards (duplicate participants, self not in participants, bad tradeId, bad maxSeenMessages).
  assertChatRefused(createTradeChat({ binding: baseBinding, participants: [alicePk, alicePk], selfPublicKey: alicePk, provider }), 'INVALID_INPUT', `${ctxCid} dup participants`);
  assertChatRefused(createTradeChat({ binding: baseBinding, participants: [alicePk, bobPk], selfPublicKey: evePk, provider }), 'UNAUTHORIZED', `${ctxCid} self not in pair`);
  assertChatRefused(createTradeChat({ binding: { ...baseBinding, tradeId: 'not-hex64' }, participants: [alicePk, bobPk], selfPublicKey: alicePk, provider }), 'INVALID_INPUT', `${ctxCid} bad tradeId`);
  assertChatRefused(createTradeChat({ binding: baseBinding, participants: [alicePk, bobPk], selfPublicKey: alicePk, provider, maxSeenMessages: 0 }), 'INVALID_INPUT', `${ctxCid} maxSeen=0`);

  // 3) Multi-turn two-party stateful chat campaign with replay dedup, self-wrap, and cross-trade rejection.
  let clock = 1_700_000_000;
  const aliceChatRes = createTradeChat({ binding: baseBinding, participants: [alicePk, bobPk], selfPublicKey: alicePk, provider, now: () => clock });
  const bobChatRes = createTradeChat({ binding: baseBinding, participants: [bobPk, alicePk], selfPublicKey: bobPk, provider, now: () => clock });
  const otherTradeChatRes = createTradeChat({
    binding: { ...baseBinding, tradeId: 'b'.repeat(64) },
    participants: [alicePk, bobPk],
    selfPublicKey: bobPk,
    provider,
    now: () => clock,
  });
  assert.equal(aliceChatRes.ok, true, `${ctxCid} alice chat`);
  assert.equal(bobChatRes.ok, true, `${ctxCid} bob chat`);
  assert.equal(otherTradeChatRes.ok, true, `${ctxCid} other trade chat`);
  const aliceChat = aliceChatRes.value;
  const bobChat = bobChatRes.value;
  const otherTradeChat = otherTradeChatRes.value;
  assert.equal(aliceChat.conversationId, bobChat.conversationId, `${ctxCid} matching conversationId`);

  const sentToBob = [];
  const sentToAlice = [];
  for (let step = 0; step < 12; step++) {
    const ctx = `seed=0x17010001 tag=nip17-dialog step=${step}`;
    clock += randInt(rng, 1, 30);
    const fromAlice = step % 2 === 0;
    const text = randUtf8Text(rng, 1, 100);
    const sent = await (fromAlice ? aliceChat.send(text, aliceSk) : bobChat.send(text, bobSk));
    assert.equal(sent.ok, true, `${ctx} send ok`);
    assertDeepFrozen(sent.value, `${ctx} sent frozen`);
    assert.equal(sent.value.message.direction, 'outbound', `${ctx} outbound`);
    assert.equal(sent.value.message.content, text, `${ctx} sent content`);
    assert.ok(utf8.encode(JSON.stringify(sent.value.rumor)).byteLength <= MAX_RUMOR_JSON_BYTES, `${ctx} rumor byte cap`);

    // Sender receiving own selfWrap sees duplicate=true (send already recorded rumorId) and direction='outbound'.
    const selfRecv = await (fromAlice ? aliceChat.receive(sent.value.selfWrap, aliceSk) : bobChat.receive(sent.value.selfWrap, bobSk));
    assert.equal(selfRecv.ok, true, `${ctx} selfWrap receive ok`);
    assert.equal(selfRecv.value.duplicate, true, `${ctx} selfWrap already seen`);
    assert.equal(selfRecv.value.message.direction, 'outbound', `${ctx} selfWrap outbound`);

    // Counterparty receives recipientWrap fresh (duplicate=false), then replay sees duplicate=true.
    const recv1 = await (fromAlice ? bobChat.receive(sent.value.recipientWrap, bobSk) : aliceChat.receive(sent.value.recipientWrap, aliceSk));
    assert.equal(recv1.ok, true, `${ctx} peer receive ok`);
    assert.equal(recv1.value.duplicate, false, `${ctx} first receive fresh`);
    assert.equal(recv1.value.message.direction, 'inbound', `${ctx} inbound`);
    assert.equal(recv1.value.message.content, text, `${ctx} peer content`);

    const recv2 = await (fromAlice ? bobChat.receive(sent.value.recipientWrap, bobSk) : aliceChat.receive(sent.value.recipientWrap, aliceSk));
    assert.equal(recv2.ok, true, `${ctx} replay receive ok`);
    assert.equal(recv2.value.duplicate, true, `${ctx} replay marked duplicate`);

    if (fromAlice) {
      sentToBob.push(sent.value.recipientWrap);
      // Cross-trade isolation: Bob's chat for a DIFFERENT tradeId refuses Alice's wrap with UNAUTHORIZED!
      assertChatRefused(await otherTradeChat.receive(sent.value.recipientWrap, bobSk), 'UNAUTHORIZED', `${ctx} cross-trade UNAUTHORIZED`);
    } else {
      sentToAlice.push(sent.value.recipientWrap);
    }
  }
  assert.equal(sentToBob.length, 6, `${ctxCid} 6 alice->bob`);
  assert.equal(sentToAlice.length, 6, `${ctxCid} 6 bob->alice`);

  // 4) Exact maxSeenMessages cap (4 unique ok, replay of seen ok, 5th unique -> LIMIT_EXCEEDED with no eviction!),
  //    exact MAX_CHAT_CONTENT_BYTES (24_576 vs 24_577 UTF-8), wrong secret, AbortSignal, and close() -> LOCKED.
  const ctxCap = 'seed=0x170100ff tag=nip17-caps-lifecycle';
  const cappedBob = createTradeChat({
    binding: baseBinding,
    participants: [alicePk, bobPk],
    selfPublicKey: bobPk,
    provider,
    now: () => clock,
    maxSeenMessages: 4,
  }).value;
  for (let i = 0; i < 4; i++) {
    const r = await cappedBob.receive(sentToBob[i], bobSk);
    assert.equal(r.ok, true, `${ctxCap} seen[${i}] ok`);
    assert.equal(r.value.duplicate, false, `${ctxCap} seen[${i}] fresh`);
  }
  // Replaying an already-seen message MUST still succeed without hitting LIMIT_EXCEEDED.
  const replayAtCap = await cappedBob.receive(sentToBob[0], bobSk);
  assert.equal(replayAtCap.ok, true, `${ctxCap} replay at cap ok`);
  assert.equal(replayAtCap.value.duplicate, true, `${ctxCap} replay at cap duplicate`);
  // 5th distinct message MUST refuse with LIMIT_EXCEEDED (no eviction!).
  assertChatRefused(await cappedBob.receive(sentToBob[4], bobSk), 'LIMIT_EXCEEDED', `${ctxCap} 5th distinct LIMIT_EXCEEDED`);

  // Exact MAX_CHAT_CONTENT_BYTES (24_576 UTF-8 bytes accepted vs 24_577 refused LIMIT_EXCEEDED) & empty content -> INVALID_INPUT.
  const maxChat24576 = 'é'.repeat(MAX_CHAT_CONTENT_BYTES / 2); // 12288 chars, exact 24576 UTF-8 bytes
  const overChat24577 = `${maxChat24576}a`; // exact 24577 UTF-8 bytes
  assert.equal(utf8.encode(maxChat24576).byteLength, MAX_CHAT_CONTENT_BYTES, ctxCap);
  assert.equal(utf8.encode(overChat24577).byteLength, MAX_CHAT_CONTENT_BYTES + 1, ctxCap);
  assert.equal((await aliceChat.send(maxChat24576, aliceSk)).ok, true, `${ctxCap} exact 24576 UTF-8 ok`);
  assertChatRefused(await aliceChat.send(overChat24577, aliceSk), 'LIMIT_EXCEEDED', `${ctxCap} 24577 LIMIT_EXCEEDED`);
  assertChatRefused(await aliceChat.send('', aliceSk), 'INVALID_INPUT', `${ctxCap} empty INVALID_INPUT`);

  // Wrong secret -> UNAUTHORIZED; pre-aborted AbortSignal -> CANCELLED; close() -> LOCKED.
  assertChatRefused(await aliceChat.send('hi', bobSk), 'UNAUTHORIZED', `${ctxCap} wrong senderSecret`);
  assertChatRefused(await bobChat.receive(sentToBob[0], aliceSk), 'UNAUTHORIZED', `${ctxCap} wrong recipientSecret`);
  const ac = new AbortController();
  ac.abort();
  assertChatRefused(await aliceChat.send('hi', aliceSk, ac.signal), 'CANCELLED', `${ctxCap} aborted send`);
  assertChatRefused(await bobChat.receive(sentToBob[0], bobSk, ac.signal), 'CANCELLED', `${ctxCap} aborted receive`);

  aliceChat.close();
  bobChat.close();
  cappedBob.close();
  otherTradeChat.close();
  assertChatRefused(await aliceChat.send('after-close', aliceSk), 'LOCKED', `${ctxCap} send after close LOCKED`);
  assertChatRefused(await bobChat.receive(sentToBob[0], bobSk), 'LOCKED', `${ctxCap} receive after close LOCKED`);
});
