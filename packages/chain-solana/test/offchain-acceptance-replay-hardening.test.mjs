import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  bytesOf, decodeOffchainMessageV1, encodeOffchainMessageV1, MAX_OFFCHAIN_MESSAGE_BYTES,
  verifyEd25519Strict, verifyEd25519StrictAll,
} from '../src/offchain.ts';
import {
  checkSolanaPeerAcceptance, decodeSolanaPeerAcceptance, decodeSolanaTermsConsent, exactData,
  snapshotPeerAcceptance, solanaPeerAcceptanceRequest, solanaTermsConsentRequest, verifySolanaPeerAcceptance,
} from '../src/acceptance.ts';
import {
  SOLANA_PEER_REPLAY_FORMAT, SOLANA_PEER_REPLAY_RECORD_ID, SolanaPeerReplayLedger,
} from '../src/replay.ts';
import { SolanaFailure } from '../src/codec.ts';
import { encodeBase64url } from '../../schemas/index.ts';
import { boundTrade, contextFor, KEYS, ledgerContext, NOW, proofFor, SEEDS, WALLETS } from './acceptance-support.mjs';
import { cat, enc, error as expectErr, ok } from './support.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const low = new Uint8Array(32).fill(1);
const high = new Uint8Array(32).fill(2);
const throwsCode = (work, code, label) =>
  assert.throws(work, err => err && err.code === code, `${label ?? 'expected'}: ${code}`);

function makeStubVault(initialRecord = null) {
  let stored = initialRecord;
  let rev = 0;
  let commits = 0;
  let onLock = null;
  let locked = false;
  const session = { sessionId: 'sess-1', profileId: 'prof-1', revision: 0 };
  const lease = {
    current: () => (locked ? null : { ...session, revision: rev }),
    dispose: () => { locked = true; },
  };
  const vault = {
    captureSession: (_s, cb) => { onLock = cb; return { ok: true, value: lease }; },
    read: async () => ({ ok: true, value: stored }),
    commit: async (_sid, expected, muts, _sig, guard) => {
      guard?.();
      if (locked) return { ok: false, error: { code: 'LOCKED' } };
      if (expected !== rev) return { ok: false, error: { code: 'CONFLICT' } };
      if (muts.length > 0) {
        stored = muts[0].record;
        rev++;
        commits++;
      }
      return { ok: true, value: rev };
    },
    triggerLock: () => { locked = true; onLock?.(); },
    getStored: () => stored,
    setStored: next => { stored = next; },
    getCommits: () => commits,
  };
  return { vault, session, lease };
}

test('offchain: bytesOf, encode, decode & verifyEd25519StrictAll block proxies, subclasses & O(N) DoS', () => {
  // bytesOf rejects Proxy with 0 trap invocations and ignores Uint8Array[Symbol.hasInstance] spoofing.
  let traps = 0;
  const handler = {
    getPrototypeOf(t) { traps++; return Reflect.getPrototypeOf(t); },
    get(t, k, r) { traps++; return Reflect.get(t, k, r); },
    getOwnPropertyDescriptor(t, k) { traps++; return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys(t) { traps++; return Reflect.ownKeys(t); },
  };
  const goodMsg = encodeOffchainMessageV1([low], enc.encode('ok'));
  throwsCode(() => bytesOf(new Proxy(goodMsg, handler), 1, MAX_OFFCHAIN_MESSAGE_BYTES), 'INVALID_INPUT', 'bytesOf');
  throwsCode(() => decodeOffchainMessageV1(new Proxy(goodMsg, handler)), 'INVALID_INPUT', 'decode-proxy');
  throwsCode(() => encodeOffchainMessageV1([new Proxy(low, handler)], enc.encode('ok')), 'INVALID_INPUT', 'enc-key');
  throwsCode(() => encodeOffchainMessageV1([low], new Proxy(enc.encode('ok'), handler)), 'INVALID_INPUT', 'enc-body');
  assert.equal(traps, 0, 'byte-view Proxy must fail with zero trap invocations');

  // Uint8Array[Symbol.hasInstance] spoofing cannot admit plain object or Int8Array.
  const origU8HasInst = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);
  Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true });
  try {
    throwsCode(() => bytesOf({ length: 32, byteLength: 32 }, 32, 32), 'INVALID_INPUT', 'spoof-obj');
    throwsCode(() => bytesOf(new Int8Array(32), 32, 32), 'INVALID_INPUT', 'spoof-i8');
  } finally {
    if (origU8HasInst) Object.defineProperty(Uint8Array, Symbol.hasInstance, origU8HasInst);
    else delete Uint8Array[Symbol.hasInstance];
  }

  // Subclass overriding length, byteLength, and Symbol.iterator cannot spoof or invoke iterator.
  let iterCalls = 0;
  class LyingBytes extends Uint8Array {
    get length() { return 10; }
    get byteLength() { return 10; }
    [Symbol.iterator]() { iterCalls++; return [1, 2, 3][Symbol.iterator](); }
  }
  const lying = new LyingBytes(32).fill(0x41);
  const copied = bytesOf(lying, 32, 32);
  assert.equal(copied.length, 32);
  assert.equal(copied[0], 0x41);
  assert.equal(iterCalls, 0, 'bytesOf must not invoke [Symbol.iterator]');

  // Detached backing buffer and out-of-bounds ResizableArrayBuffer rejected even when minimum = 0.
  const ab = new ArrayBuffer(64);
  const sub = new Uint8Array(ab, 16, 32).fill(0x42);
  assert.deepEqual(bytesOf(sub, 32, 32), new Uint8Array(32).fill(0x42));
  assert.deepEqual(bytesOf(Buffer.from(sub), 32, 32), new Uint8Array(32).fill(0x42));
  structuredClone(ab, { transfer: [ab] });
  throwsCode(() => bytesOf(sub, 0, 64), 'INVALID_INPUT', 'detached-min0');
  const rab = new ArrayBuffer(64, { maxByteLength: 128 });
  const rabView = new Uint8Array(rab, 16, 32).fill(0x43);
  rab.resize(8);
  throwsCode(() => bytesOf(rabView, 0, 64), 'INVALID_INPUT', 'oob-rab-min0');

  // encodeOffchainMessageV1 rejects 33-byte signer with INVALID_INPUT, huge body fast with LIMIT_EXCEEDED,
  // and sparse/getter/Proxy signers without calling getters.
  throwsCode(() => encodeOffchainMessageV1([new Uint8Array(33)], enc.encode('ok')), 'INVALID_INPUT', '33b-signer');
  const hugeBody = new Uint8Array(20_000_000);
  const tHuge = performance.now();
  throwsCode(() => encodeOffchainMessageV1([low], hugeBody), 'LIMIT_EXCEEDED', 'huge-body');
  assert.ok(performance.now() - tHuge < 50, 'oversized encodeOffchainMessageV1 body must reject in O(1)');
  let getterHits = 0;
  const getterSigners = [];
  Object.defineProperty(getterSigners, 0, { enumerable: true, get() { getterHits++; return low; } });
  throwsCode(() => encodeOffchainMessageV1(getterSigners, enc.encode('ok')), 'INVALID_INPUT', 'getter-signers');
  const sparseSigners = [];
  sparseSigners[1] = low;
  throwsCode(() => encodeOffchainMessageV1(sparseSigners, enc.encode('ok')), 'INVALID_INPUT', 'sparse-signers');
  let arrGetHits = 0;
  const getOnlySigners = new Proxy([low], { get(t, k, r) { arrGetHits++; return Reflect.get(t, k, r); } });
  assert.equal(encodeOffchainMessageV1(getOnlySigners, enc.encode('ok')).length, 52);
  throwsCode(() => encodeOffchainMessageV1(
    new Proxy([low], { ownKeys() { throw new SolanaFailure('EXPIRED'); } }), enc.encode('ok'),
  ), 'INVALID_INPUT', 'forged-signers-proxy');
  assert.equal(getterHits, 0);
  assert.equal(arrGetHits, 0);

  // verifyEd25519StrictAll refuses byte-view Proxies (0 traps), OOB RAB views, lying subclasses & hostile pairs.
  const pub = ed25519.getPublicKey(SEEDS.seller);
  const msg = enc.encode('strict-test');
  const sig = ed25519.sign(msg, SEEDS.seller);
  const emptySig = ed25519.sign(new Uint8Array(0), SEEDS.seller);
  assert.equal(verifyEd25519Strict(sig, msg, pub), true);
  assert.equal(verifyEd25519Strict(emptySig, rabView, pub), false, 'OOB RAB must not verify as empty');
  assert.equal(verifyEd25519Strict(new Proxy(sig, handler), msg, pub), false);
  assert.equal(verifyEd25519Strict(sig, new Proxy(msg, handler), pub), false);
  assert.equal(verifyEd25519Strict(sig, msg, new Proxy(pub, handler)), false);
  assert.equal(traps, 0, 'verifyEd25519Strict must reject Proxies with zero traps');
  assert.equal(verifyEd25519StrictAll(
    pub, new Proxy([[sig, msg]], { ownKeys() { throw new SolanaFailure('EXPIRED'); } }),
  ), false);
  const getterPairs = [];
  Object.defineProperty(getterPairs, 0, { enumerable: true, get() { getterHits++; return [sig, msg]; } });
  assert.equal(verifyEd25519StrictAll(pub, getterPairs), false);
  assert.equal(getterHits, 0);
  const tooMany = Array.from({ length: 65 }, () => [sig, msg]);
  assert.equal(verifyEd25519StrictAll(pub, tooMany), false);

  // Finding 1 / R2-2 regression: Array.prototype[0] accessor cannot forge Ed25519 verification or leak buffers.
  let leakedBufs = 0;
  let len1Sets = 0;
  Object.defineProperty(Array.prototype, 0, {
    configurable: true,
    get() { return [sig, msg]; },
    set(val) {
      if (val instanceof Uint8Array) leakedBufs++;
      if (this.length === 1) { len1Sets++; return; }
      Object.defineProperty(this, 0, { value: val, writable: true, enumerable: true, configurable: true });
    },
  });
  try {
    assert.equal(verifyEd25519Strict(sig, msg, pub), true, 'valid signature must still verify');
    assert.equal(verifyEd25519Strict(new Uint8Array(64).fill(0xaa), enc.encode('forged'), pub), false);
    assert.equal(leakedBufs, 0, 'owned buffers must never pass to Array.prototype[0] setter');
    assert.equal(len1Sets, 0, 'length-1 snapPairs must never invoke Array.prototype[0] setter');
  } finally {
    delete Array.prototype[0];
  }

  // Finding 5 regression: Uint8Array.prototype.length pollution cannot corrupt encodeOffchainMessageV1.
  Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get: () => 0 });
  try {
    const encoded = encodeOffchainMessageV1([low], enc.encode('hello'));
    const realLen = Reflect.apply(
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get,
      encoded, [],
    );
    assert.equal(realLen, 18 + 32 + 5);
    assert.equal(encoded[0], 0xff);
    assert.equal(encoded[16], 1);
  } finally {
    delete Uint8Array.prototype.length;
  }
});

test('acceptance: exactData O(1) bounds, Object.prototype.value guard, Symbol.hasInstance & forged errors', () => {
  const trade = boundTrade();
  const ctx = contextFor('seller');
  const proof = proofFor(trade, 'seller');

  // Reparented Uint8Array/boxed String (direct AND Proxy-wrapped, Finding 4) must fail in O(1) before ownKeys.
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const t0 = performance.now();
  throwsCode(() => exactData(repU8, ['v']), 'INVALID_INPUT', 'repU8');
  throwsCode(() => exactData(repStr, ['v']), 'INVALID_INPUT', 'repStr');
  throwsCode(() => exactData(new Proxy(repU8, {}), ['v']), 'INVALID_INPUT', 'proxy-repU8');
  throwsCode(() => exactData(new Proxy(repStr, {}), ['v']), 'INVALID_INPUT', 'proxy-repStr');
  expectErr(verifySolanaPeerAcceptance(trade, ctx, { ...proof, statement: repU8 }), 'INVALID_INPUT');
  expectErr(verifySolanaPeerAcceptance(trade, ctx, { ...proof, statement: new Proxy(repU8, {}) }), 'INVALID_INPUT');
  expectErr(verifySolanaPeerAcceptance(trade, ctx, {
    ...proof, statement: { ...proof.statement, networkId: 'a'.repeat(20_000_000) },
  }), 'INVALID_INPUT');
  assert.ok(performance.now() - t0 < 100, 'reparented exotics and huge strings must reject fast');

  // Object.prototype.value cannot trick exactData into accepting an accessor property.
  let accHits = 0;
  const getterProof = { ...proof };
  Object.defineProperty(getterProof, 'statement', { enumerable: true, get() { accHits++; return proof.statement; } });
  Object.defineProperty(Object.prototype, 'value', { value: proof.statement, configurable: true, writable: true });
  try {
    expectErr(verifySolanaPeerAcceptance(trade, ctx, getterProof), 'INVALID_INPUT');
    assert.equal(accHits, 0, 'accessor must never be invoked even with Object.prototype.value');
  } finally {
    delete Object.prototype.value;
  }

  // Poisoning SolanaFailure[Symbol.hasInstance] cannot corrupt UNSUPPORTED_VERSION, EXPIRED, WRONG_CHAIN, etc.
  const origHasInst = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
  const req = ok(solanaTermsConsentRequest(trade));
  const v2Msg = new Uint8Array(req.message);
  v2Msg[16] = 2;
  for (const trap of [() => false, () => true, () => { throw new Error('boom'); }]) {
    Object.defineProperty(SolanaFailure, Symbol.hasInstance, { value: trap, configurable: true });
    try {
      expectErr(decodeSolanaTermsConsent(v2Msg), 'UNSUPPORTED_VERSION');
      expectErr(decodeSolanaPeerAcceptance(new Uint8Array(MAX_OFFCHAIN_MESSAGE_BYTES + 1)), 'LIMIT_EXCEEDED');
      expectErr(verifySolanaPeerAcceptance(trade, contextFor('seller', { nowSeconds: String(NOW + 9999) }), proof),
        'EXPIRED');
      expectErr(verifySolanaPeerAcceptance(trade, ctx,
        { ...proof, statement: { ...proof.statement, networkId: 'other-net' } }), 'WRONG_CHAIN');
      expectErr(verifySolanaPeerAcceptance(trade, ctx,
        { ...proof, acceptanceSignature: proof.termsSignature }), 'UNAUTHORIZED');
      expectErr(verifySolanaPeerAcceptance(trade, ctx,
        { ...proof, statement: { ...proof.statement, v: 2 } }), 'UNSUPPORTED_VERSION');
    } finally {
      if (origHasInst) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInst);
      else delete SolanaFailure[Symbol.hasInstance];
    }
  }

  // Forged SolanaFailure thrown from Proxy ownKeys/descriptor trap maps to INVALID_INPUT, never EXPIRED.
  const forgedProxy = new Proxy(proof, { ownKeys() { throw new SolanaFailure('EXPIRED'); } });
  expectErr(verifySolanaPeerAcceptance(trade, ctx, forgedProxy), 'INVALID_INPUT');
  const forgedDescProxy = new Proxy(proof, {
    getOwnPropertyDescriptor() { throw new SolanaFailure('UNAUTHORIZED'); },
  });
  expectErr(verifySolanaPeerAcceptance(trade, ctx, forgedDescProxy), 'INVALID_INPUT');

  // Existing contract preserved: get-only Proxy on valid proof succeeds with 0 get calls.
  let getCalls = 0;
  const getOnly = new Proxy(proof, { get(t, k) { getCalls++; return Reflect.get(t, k); } });
  assert.equal(ok(verifySolanaPeerAcceptance(trade, ctx, getOnly)).candidateOnly, true);
  assert.equal(getCalls, 0);

  // decodeSolanaTermsConsent / decodeSolanaPeerAcceptance refuse Proxy with 0 traps & match domain version rules.
  let decTraps = 0;
  const decProxy = new Proxy(req.message, {
    getPrototypeOf(t) { decTraps++; return Reflect.getPrototypeOf(t); },
    get(t, k, r) { decTraps++; return Reflect.get(t, k, r); },
  });
  expectErr(decodeSolanaTermsConsent(decProxy), 'INVALID_INPUT');
  expectErr(decodeSolanaPeerAcceptance(decProxy), 'INVALID_INPUT');
  assert.equal(decTraps, 0);

  const accReq = ok(solanaPeerAcceptanceRequest(trade, {
    role: 'seller', ownMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
    notAfterSeconds: String(NOW + 300),
  }));
  const badVer01 = encodeOffchainMessageV1(
    [ed25519.getPublicKey(SEEDS.seller)],
    enc.encode(accReq.text.replace('/v1\n', '/v01\n')),
  );
  expectErr(decodeSolanaPeerAcceptance(badVer01), 'INVALID_INPUT');
  const badVer2 = encodeOffchainMessageV1(
    [ed25519.getPublicKey(SEEDS.seller)],
    enc.encode(accReq.text.replace('/v1\n', '/v2\n')),
  );
  expectErr(decodeSolanaPeerAcceptance(badVer2), 'UNSUPPORTED_VERSION');

  // CoreError on failure is frozen and has canonical fields.
  const errRes = verifySolanaPeerAcceptance(trade, ctx, { ...proof, extra: 1 });
  assert.equal(errRes.ok, false);
  assert.ok(Object.isFrozen(errRes.error));
  assert.equal(errRes.error.code, 'INVALID_INPUT');
  assert.equal(errRes.error.action, 'edit-input');
  assert.equal(errRes.error.retryable, false);
  assert.match(errRes.error.correlationId, /^[0-9a-f]{32}$/);
  assert.equal(errRes.error.messageKey, 'core.error.invalid_input');
});

test('replay: corrupted parties map to INTEGRITY_FAILURE, hostile vault/clock throws map to UNAVAILABLE', async () => {
  const trade = boundTrade('replay-hardening');
  const proof = proofFor(trade, 'seller');
  const clock = { nowSeconds: () => String(NOW) };
  const makeRec = payload => ({
    id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1,
    payload: encodeBase64url(enc.encode(typeof payload === 'string' ? payload : JSON.stringify(payload))),
  });

  // Corrupted party wallet / messagingKey in persisted record MUST return INTEGRITY_FAILURE (not INVALID_INPUT).
  const badPartyRec = makeRec({
    format: SOLANA_PEER_REPLAY_FORMAT,
    watermarkSeconds: '0',
    acceptances: [{
      termsHash: trade.termsHash, acceptBeforeSeconds: String(NOW + 600), networkId: 'solana-localnet',
      deploymentId: 'escrow-v1', genesisHash: trade.terms.genesisHash, programId: trade.terms.programId,
      seller: { wallet: 'not-a-solana-key', ownMessagingKey: KEYS.seller,
        counterpartyMessagingKey: KEYS.buyer, notAfterSeconds: String(NOW + 300) },
      buyer: null,
    }],
    tombstones: [],
  });
  const s1 = makeStubVault(badPartyRec);
  const ledger1 = new SolanaPeerReplayLedger(s1.vault, s1.session, clock);
  expectErr(await ledger1.admit(trade, ledgerContext('seller'), proof), 'INTEGRITY_FAILURE');
  expectErr(await ledger1.status(trade), 'INTEGRITY_FAILURE');
  expectErr(await ledger1.tombstone(trade), 'INTEGRITY_FAILURE');
  assert.equal(s1.vault.getCommits(), 0, 'corrupt persisted record must never be overwritten');

  // Non-canonical base64url trailing pad bits, UTF-8 BOM, duplicate JSON key, __proto__ key, getter record ->
  // all INTEGRITY_FAILURE with 0 getter calls and 0 commits.
  let recGetterHits = 0;
  const getterRec = { id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1 };
  Object.defineProperty(getterRec, 'payload', {
    enumerable: true,
    get() { recGetterHits++; return makeRec({ format: SOLANA_PEER_REPLAY_FORMAT }).payload; },
  });
  const validJson = JSON.stringify({
    format: SOLANA_PEER_REPLAY_FORMAT, watermarkSeconds: '0', acceptances: [], tombstones: [],
  });
  const bomPayload = encodeBase64url(cat([0xef, 0xbb, 0xbf], enc.encode(validJson)));
  const dupJson = `{"format":"${SOLANA_PEER_REPLAY_FORMAT}","format":"${SOLANA_PEER_REPLAY_FORMAT}",`
    + `"watermarkSeconds":"0","acceptances":[],"tombstones":[]}`;
  const protoJson = `{"__proto__":{},"format":"${SOLANA_PEER_REPLAY_FORMAT}",`
    + `"watermarkSeconds":"0","acceptances":[],"tombstones":[]}`;
  // Non-vacuous pad-bit tests (Finding 7): valid JSON padded with spaces to 1 mod 3 (rem=2) and 2 mod 3 (rem=3).
  const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const padToMod = (str, mod) => {
    let out = str;
    while (enc.encode(out).length % 3 !== mod) out += ' ';
    return out;
  };
  const flipLastBit = b64 => {
    const idx = b64Alphabet.indexOf(b64[b64.length - 1]);
    return b64.slice(0, -1) + b64Alphabet[idx ^ 1];
  };
  const goodMod1 = encodeBase64url(enc.encode(padToMod(validJson, 1)));
  const goodMod2 = encodeBase64url(enc.encode(padToMod(validJson, 2)));
  s1.vault.setStored({ id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: goodMod1 });
  assert.equal((await ledger1.status(trade)).ok, true, 'canonical rem=2 payload must succeed');
  s1.vault.setStored({ id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: goodMod2 });
  assert.equal((await ledger1.status(trade)).ok, true, 'canonical rem=3 payload must succeed');
  // Non-vacuous invalid UTF-8: 0xff inside "format" string (fatal:false would return UNSUPPORTED_VERSION).
  const badUtf8Payload = encodeBase64url(cat(
    enc.encode('{"format":"p2p-'), Uint8Array.of(0xff),
    enc.encode('","watermarkSeconds":"0","acceptances":[],"tombstones":[]}'),
  ));
  for (const [label, badRec] of [
    ['getter', getterRec],
    ['bom', { id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: bomPayload }],
    ['dup-key', makeRec(dupJson)],
    ['proto-key', makeRec(protoJson)],
    ['bad-b64url-rem2', {
      id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: flipLastBit(goodMod1),
    }],
    ['bad-b64url-rem3', {
      id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: flipLastBit(goodMod2),
    }],
    ['invalid-utf8', {
      id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: badUtf8Payload,
    }],
  ]) {
    s1.vault.setStored(badRec);
    expectErr(await ledger1.status(trade), 'INTEGRITY_FAILURE', label);
  }
  // Finding 4: Proxy-wrapped reparented Uint8Array returned as vault record rejects in O(1) as INTEGRITY_FAILURE.
  const repRec = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repRec, Object.prototype);
  const tRepRec = performance.now();
  s1.vault.setStored(new Proxy(repRec, {}));
  expectErr(await ledger1.status(trade), 'INTEGRITY_FAILURE', 'proxy-rep-record');
  assert.ok(performance.now() - tRepRec < 100);
  assert.equal(recGetterHits, 0, 'record getters must never be invoked');
  assert.equal(s1.vault.getCommits(), 0);

  // Finding 2: Forged frozen SolanaFailure thrown by vault.read, vault.commit, Proxy results, lease.current,
  // or constructor maps to UNAVAILABLE/LOCKED/INVALID_INPUT, NEVER EXPIRED; malformed { ok: true } -> UNAVAILABLE.
  const forgedFrozen = Object.freeze(new SolanaFailure('EXPIRED'));
  const throwingProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw forgedFrozen; } });
  const hostileReadVault = { ...s1.vault, read: async () => { throw forgedFrozen; } };
  expectErr(await new SolanaPeerReplayLedger(hostileReadVault, s1.session, clock)
    .admit(trade, ledgerContext('seller'), proof), 'UNAVAILABLE');
  const proxyReadVault = { ...s1.vault, read: async () => throwingProxy };
  expectErr(await new SolanaPeerReplayLedger(proxyReadVault, s1.session, clock).status(trade), 'UNAVAILABLE');
  const missingValVault = { ...makeStubVault(null).vault, read: async () => ({ ok: true }) };
  expectErr(await new SolanaPeerReplayLedger(missingValVault, s1.session, clock).status(trade), 'UNAVAILABLE');
  const getterValRes = { ok: true };
  Object.defineProperty(getterValRes, 'value', { enumerable: true, get: () => null });
  const getterValVault = { ...makeStubVault(null).vault, read: async () => getterValRes };
  expectErr(await new SolanaPeerReplayLedger(getterValVault, s1.session, clock).status(trade), 'UNAVAILABLE');
  const hostileCommitVault = { ...makeStubVault(null).vault, commit: async () => { throw forgedFrozen; } };
  expectErr(await new SolanaPeerReplayLedger(hostileCommitVault, s1.session, clock)
    .admit(trade, ledgerContext('seller'), proof), 'UNAVAILABLE');
  const proxyCommitVault = { ...makeStubVault(null).vault, commit: async () => throwingProxy };
  expectErr(await new SolanaPeerReplayLedger(proxyCommitVault, s1.session, clock)
    .admit(trade, ledgerContext('seller'), proof), 'UNAVAILABLE');
  const malformedResultVault = { ...makeStubVault(null).vault, read: async () => null };
  expectErr(await new SolanaPeerReplayLedger(malformedResultVault, s1.session, clock).status(trade), 'UNAVAILABLE');
  const hostileClock = { nowSeconds: () => { throw forgedFrozen; } };
  expectErr(await new SolanaPeerReplayLedger(makeStubVault(null).vault, s1.session, hostileClock)
    .admit(trade, ledgerContext('seller'), proof), 'UNAVAILABLE');
  const proxyLeaseVault = {
    ...makeStubVault(null).vault,
    captureSession: () => ({ ok: true, value: { current: () => throwingProxy, dispose: () => {} } }),
  };
  expectErr(await new SolanaPeerReplayLedger(proxyLeaseVault, s1.session, clock).status(trade), 'LOCKED');
  const errLeaseVault = {
    ...makeStubVault(null).vault,
    captureSession: () => ({
      ok: true,
      value: { current: () => new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('x'); } }), dispose() {} },
    }),
  };
  expectErr(await new SolanaPeerReplayLedger(errLeaseVault, s1.session, clock).status(trade), 'LOCKED');

  // Finding 3: guard() throws (LOCKED / CONFLICT) invoked directly by vault.commit must be preserved.
  const sGuardLock = makeStubVault(null);
  const origCommitLock = sGuardLock.vault.commit;
  sGuardLock.vault.commit = async (sid, exp, muts, sig, guard) => {
    sGuardLock.vault.triggerLock();
    return origCommitLock(sid, exp, muts, sig, guard);
  };
  expectErr(await new SolanaPeerReplayLedger(sGuardLock.vault, sGuardLock.session, clock)
    .tombstone(trade), 'LOCKED');
  let curRev = 0;
  const conflictVault = {
    captureSession: () => ({
      ok: true,
      value: { current: () => ({ sessionId: 's', profileId: 'p', revision: curRev }), dispose: () => {} },
    }),
    read: async () => ({ ok: true, value: null }),
    commit: async (_sid, _exp, _muts, _sig, guard) => { curRev = 1; guard?.(); return { ok: true, value: 1 }; },
  };
  expectErr(await new SolanaPeerReplayLedger(conflictVault, s1.session, clock).tombstone(trade), 'CONFLICT');

  // R2-1 regression: hostile vault.commit throwing a constructor-captured OWNED_FAILURES error maps to UNAVAILABLE.
  let harvested;
  try { new SolanaPeerReplayLedger(null, s1.session, clock); } catch (e) { harvested = e; }
  assert.equal(harvested?.code, 'INVALID_INPUT');
  const smuggleVault = { ...makeStubVault(null).vault, commit: async () => { throw harvested; } };
  expectErr(await new SolanaPeerReplayLedger(smuggleVault, s1.session, clock).tombstone(trade), 'UNAVAILABLE');
  expectErr(await new SolanaPeerReplayLedger(smuggleVault, s1.session, clock).status(trade), 'UNAVAILABLE');

  // Finding 1: Object.prototype[0] accessor cannot silently drop tombstones or leak halfway-snapshot buffers.
  const sTomb = makeStubVault(null);
  const ledgerTomb = new SolanaPeerReplayLedger(sTomb.vault, sTomb.session, clock);
  let idxSetHits = 0;
  Object.defineProperty(Object.prototype, 0, {
    configurable: true,
    get() { return undefined; },
    set() { idxSetHits++; },
  });
  try {
    assert.equal((await ledgerTomb.tombstone(trade)).ok, true);
    expectErr(await ledgerTomb.admit(trade, ledgerContext('seller'),
      { ...proof, acceptanceSignature: new Uint8Array(65) }), 'INVALID_INPUT');
  } finally {
    delete Object.prototype[0];
  }
  assert.equal(idxSetHits, 0, 'Object.prototype[0] setter must never fire');
  assert.equal(ok(await ledgerTomb.status(trade)).tombstoned, true, 'tombstone must persist');
  expectErr(await ledgerTomb.admit(trade, ledgerContext('seller'), proof), 'CONFLICT');

  // Statement v: 2 through admit returns UNSUPPORTED_VERSION; 65-byte sig returns INVALID_INPUT.
  const s2 = makeStubVault(null);
  const ledger2 = new SolanaPeerReplayLedger(s2.vault, s2.session, clock);
  expectErr(
    await ledger2.admit(trade, ledgerContext('seller'), { ...proof, statement: { ...proof.statement, v: 2 } }),
    'UNSUPPORTED_VERSION',
  );
  expectErr(
    await ledger2.admit(trade, ledgerContext('seller'), { ...proof, acceptanceSignature: new Uint8Array(65) }),
    'INVALID_INPUT',
  );
  assert.equal(s2.vault.getCommits(), 0);

  // Constructor rejects invalid vault/clock, throwing getters, and throwing captureSession Proxy cleanly.
  throwsCode(() => new SolanaPeerReplayLedger(null, s2.session, clock), 'INVALID_INPUT', 'null-vault');
  throwsCode(() => new SolanaPeerReplayLedger(s2.vault, s2.session, null), 'INVALID_INPUT', 'null-clock');
  const getterVault = {};
  Object.defineProperty(getterVault, 'read', { get() { throw new Error('boom'); } });
  throwsCode(() => new SolanaPeerReplayLedger(getterVault, s2.session, clock), 'INVALID_INPUT', 'getter-vault');
  const proxyCapVault = { ...s2.vault, captureSession: () => throwingProxy };
  throwsCode(() => new SolanaPeerReplayLedger(proxyCapVault, s2.session, clock), 'UNAVAILABLE', 'proxy-cap');
  let leaseReads = 0;
  const countedVault = {
    ...s2.vault,
    captureSession: () => ({
      ok: true,
      value: { current: () => { leaseReads++; return s2.session; }, dispose: () => {} },
    }),
  };
  const ledgerDisp = new SolanaPeerReplayLedger(countedVault, s2.session, clock);
  ledgerDisp.dispose();
  expectErr(await ledgerDisp.status(trade), 'LOCKED');
  assert.equal(leaseReads, 0, 'disposed ledger must fail LOCKED without calling lease.current()');
});

test('subprocess: full prototype pollution immunity across offchain, acceptance, and replay', () => {
  const script = `
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  bytesOf, decodeOffchainMessageV1, encodeOffchainMessageV1, verifyEd25519Strict,
} from './packages/chain-solana/src/offchain.ts';
import {
  decodeSolanaPeerAcceptance, decodeSolanaTermsConsent, exactData,
  solanaPeerAcceptanceRequest, solanaTermsConsentRequest, verifySolanaPeerAcceptance,
} from './packages/chain-solana/src/acceptance.ts';
import {
  SOLANA_PEER_REPLAY_FORMAT, SOLANA_PEER_REPLAY_RECORD_ID, SolanaPeerReplayLedger,
} from './packages/chain-solana/src/replay.ts';
import { SolanaFailure } from './packages/chain-solana/src/codec.ts';
import {
  boundTrade, contextFor, KEYS, ledgerContext, NOW, proofFor, SEEDS,
} from './packages/chain-solana/test/acceptance-support.mjs';

const enc = new TextEncoder();
const trade = boundTrade('proto-sub');
const trade2 = boundTrade('proto-sub-2');
const trade3 = boundTrade('proto-sub-3', {
  acceptBeforeSeconds: String(NOW + 1200), escrowExpirySeconds: String(NOW + 4200),
});
const sellerProof = proofFor(trade, 'seller');
const buyerProof = proofFor(trade, 'buyer');
const trade2Proof = proofFor(trade2, 'seller');
const sellerCtx = contextFor('seller');
const buyerCtx = contextFor('buyer');
const sellerLedgerCtx = ledgerContext('seller');
const buyerLedgerCtx = ledgerContext('buyer');
const sellerPub = ed25519.getPublicKey(SEEDS.seller);
const buyerPub = ed25519.getPublicKey(SEEDS.buyer);
const rawBody = enc.encode('hello\\nworld');
const rawOffchain = encodeOffchainMessageV1([buyerPub, sellerPub], rawBody);
const rawSig = ed25519.sign(rawBody, SEEDS.seller);
const termsReqClean = solanaTermsConsentRequest(trade).value;
const accReqClean = solanaPeerAcceptanceRequest(trade, {
  role: 'seller', ownMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
  notAfterSeconds: String(NOW + 300),
}).value;
const v2Msg = new Uint8Array(termsReqClean.message);
v2Msg[16] = 2;
const badSellerProof = { ...sellerProof, extra: 1 };
const sellerDraft = {
  role: 'seller', ownMessagingKey: KEYS.seller, counterpartyMessagingKey: KEYS.buyer,
  notAfterSeconds: String(NOW + 300),
};
const corruptRec = {
  id: SOLANA_PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 1, payload: 'ex',
};
const nowInit = String(NOW);
const nowAfter = String(NOW + 600);

let stored = null;
let rev = 0;
let nowStr = nowInit;
const session = { sessionId: 'sess-p', profileId: 'prof-p', revision: 0 };
const vault = {
  captureSession: () => ({
    ok: true,
    value: {
      current: () => ({ sessionId: 'sess-p', profileId: 'prof-p', revision: rev }),
      dispose: () => {},
    },
  }),
  read: async () => ({ ok: true, value: stored }),
  commit: async (_sid, expected, muts, _sig, guard) => {
    guard?.();
    if (expected !== rev) return { ok: false, error: { code: 'CONFLICT' } };
    if (muts.length > 0) { stored = muts[0].record; rev++; }
    return { ok: true, value: rev };
  },
};
const clock = { nowSeconds: () => nowStr };
const ledger = new SolanaPeerReplayLedger(vault, session, clock);

// Poison prototypes AFTER module load and fixture creation.
let setterHits = 0;
let getterHits = 0;
let toJsonHits = 0;
const realByteLen = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), 'byteLength',
).get;
const trapProps = [
  'value', 'code', 'v', 'role', 'wallet', 'termsHash', 'signers', 'body', 'status', 'tombstoned',
  'seller', 'buyer', 'op', 'record', 'payload', 'ok', 'error', 'action', 'messageKey',
  'correlationId', 'retryable', 'candidateOnly', 'economicPreparationAllowed', 'statement',
  'termsMessageSha256', 'acceptanceMessageSha256', 'effectiveNotAfterSeconds', 'format',
  'watermarkSeconds', 'acceptances', 'tombstones', 'networkId', 'deploymentId', 'genesisHash',
  'programId', 'notAfterSeconds', 'ownMessagingKey', 'counterpartyMessagingKey',
];
const idxTrapProps = ['0', '1'];
for (const p of trapProps) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, p, d);
}
const toJsonDesc = Object.create(null);
toJsonDesc.configurable = true;
toJsonDesc.value = () => { toJsonHits++; return 'POISON_JSON'; };
Object.defineProperty(Object.prototype, 'toJSON', toJsonDesc);
const boom = () => { throw new Error('POISONED_PROTO'); };
const arrPhase1 = ['filter', 'some', 'every', 'includes', 'sort', 'join', 'slice', 'unshift'];
for (let i = 0; i < arrPhase1.length; i++) Array.prototype[arrPhase1[i]] = boom;
const strMethods = ['slice', 'split', 'startsWith', 'endsWith', 'includes', 'indexOf', 'replace',
  'replaceAll', 'match', 'padStart', 'charCodeAt', 'repeat'];
for (let i = 0; i < strMethods.length; i++) String.prototype[strMethods[i]] = boom;
String.prototype[Symbol.iterator] = boom;
RegExp.prototype.test = boom;
RegExp.prototype.exec = boom;
BigInt.prototype.toString = boom;
Uint8Array.prototype.every = boom;
const falseDesc = Object.create(null);
falseDesc.value = () => false;
falseDesc.configurable = true;
Object.defineProperty(Uint8Array, Symbol.hasInstance, falseDesc);
Object.defineProperty(SolanaFailure, Symbol.hasInstance, falseDesc);
TextEncoder.prototype.encode = boom;
TextDecoder.prototype.decode = boom;
JSON.parse = boom;
JSON.stringify = boom;
Promise.prototype.finally = boom;
const setSizeDesc = Object.create(null);
setSizeDesc.get = boom;
setSizeDesc.configurable = true;
Object.defineProperty(Set.prototype, 'size', setSizeDesc);

// Phase 1: full crypto + offchain + acceptance + replay workflow under prototype pollution
// (keeping only @noble/curves internal Array/Uint8Array helpers and WeakSet.has for main bind.ts).
const encMsg = encodeOffchainMessageV1([buyerPub, sellerPub], rawBody);
assert.equal(encMsg.length, rawOffchain.length);
const decMsg = decodeOffchainMessageV1(encMsg);
assert.equal(decMsg.signers.length, 2);
assert.equal(verifyEd25519Strict(rawSig, rawBody, sellerPub), true);

const tReq = solanaTermsConsentRequest(trade);
assert.equal(tReq.ok, true);
assert.equal(tReq.value.message.length, termsReqClean.message.length);
const aReq = solanaPeerAcceptanceRequest(trade, sellerDraft);
assert.equal(aReq.ok, true);
assert.equal(aReq.value.message.length, accReqClean.message.length);
assert.equal(decodeSolanaTermsConsent(tReq.value.message).ok, true);
assert.equal(decodeSolanaPeerAcceptance(aReq.value.message).ok, true);
assert.equal(decodeSolanaTermsConsent(v2Msg).error.code, 'UNSUPPORTED_VERSION');

const verS = verifySolanaPeerAcceptance(trade, sellerCtx, sellerProof);
assert.equal(verS.ok, true);
assert.equal(verS.value.candidateOnly, true);
const verB = verifySolanaPeerAcceptance(trade, buyerCtx, buyerProof);
assert.equal(verB.ok, true);
const verBad = verifySolanaPeerAcceptance(trade, sellerCtx, badSellerProof);
assert.equal(verBad.ok, false);
assert.equal(verBad.error.code, 'INVALID_INPUT');

const r1 = await ledger.admit(trade, sellerLedgerCtx, sellerProof);
assert.equal(r1.ok, true);
assert.equal(r1.value.status, 'recorded');
const rDup = await ledger.admit(trade, sellerLedgerCtx, sellerProof);
assert.equal(rDup.ok, true);
assert.equal(rDup.value.status, 'duplicate');
const r2 = await ledger.admit(trade, buyerLedgerCtx, buyerProof);
assert.equal(r2.ok, true);
assert.equal(r2.value.status, 'recorded');
const st1 = await ledger.status(trade);
assert.equal(st1.ok, true);
assert.equal(st1.value.seller, true);
assert.equal(st1.value.buyer, true);
assert.equal(st1.value.tombstoned, false);
const tb = await ledger.tombstone(trade2);
assert.equal(tb.ok, true);
const st2 = await ledger.status(trade2);
assert.equal(st2.ok, true);
assert.equal(st2.value.tombstoned, true);
const rConflict = await ledger.admit(trade2, sellerLedgerCtx, trade2Proof);
assert.equal(rConflict.ok, false);
assert.equal(rConflict.error.code, 'CONFLICT');

// Eviction & watermark check under pollution.
nowStr = nowAfter;
const stAfter = await ledger.status(trade);
assert.equal(stAfter.ok, true);
assert.equal(stAfter.value.seller, false);
nowStr = nowInit;
const rExp = await ledger.admit(trade, sellerLedgerCtx, sellerProof);
assert.equal(rExp.ok, false);
assert.equal(rExp.error.code, 'EXPIRED');

// Phase 2: poison numeric indices '0'/'1', remaining Array/Uint8Array methods, and Uint8Array.prototype.length.
for (let i = 0; i < idxTrapProps.length; i++) {
  const d = Object.create(null);
  d.configurable = true;
  d.get = () => { getterHits++; return 'POISON'; };
  d.set = () => { setterHits++; };
  Object.defineProperty(Object.prototype, idxTrapProps[i], d);
}
const arrPhase2 = ['find', 'forEach', 'map', 'push', 'reduce'];
for (let i = 0; i < arrPhase2.length; i++) Array.prototype[arrPhase2[i]] = boom;
Array.prototype[Symbol.iterator] = boom;
Uint8Array.from = boom;
Uint8Array.of = boom;
Uint8Array.prototype.fill = boom;
Uint8Array.prototype[Symbol.iterator] = boom;
Uint8Array.prototype.subarray = boom;
Uint8Array.prototype.slice = boom;
Uint8Array.prototype.set = boom;
const zeroLenDesc = Object.create(null);
zeroLenDesc.get = () => 0;
zeroLenDesc.configurable = true;
Object.defineProperty(Uint8Array.prototype, 'length', zeroLenDesc);
const rawLen = Reflect.apply(realByteLen, rawOffchain, []);
assert.equal(Reflect.apply(realByteLen, bytesOf(rawOffchain, 1, 1232), []), rawLen);
const encP2 = encodeOffchainMessageV1([buyerPub, sellerPub], rawBody);
assert.equal(Reflect.apply(realByteLen, encP2, []), 18 + 64 + Reflect.apply(realByteLen, rawBody, []));
assert.equal(decodeOffchainMessageV1(encP2).signers.length, 2);
assert.equal(exactData({ a: 1 }, ['a']).a, 1);
assert.equal(solanaTermsConsentRequest(trade).ok, true);
assert.equal(decodeSolanaTermsConsent(termsReqClean.message).ok, true);
assert.equal((await ledger.status(trade2)).value.tombstoned, false);
assert.equal((await ledger.tombstone(trade3)).ok, true);
assert.equal((await ledger.status(trade3)).value.tombstoned, true);
stored = corruptRec;
const rCorrupt = await ledger.status(trade);
assert.equal(rCorrupt.ok, false);
assert.equal(rCorrupt.error.code, 'INTEGRITY_FAILURE');

delete Uint8Array.prototype.length;
for (let i = 0; i < idxTrapProps.length; i++) delete Object.prototype[idxTrapProps[i]];
for (let i = 0; i < trapProps.length; i++) delete Object.prototype[trapProps[i]];
delete Object.prototype.toJSON;
assert.equal(setterHits, 0, 'Object.prototype setter hits must be 0');
assert.equal(getterHits, 0, 'Object.prototype getter hits must be 0');
assert.equal(toJsonHits, 0, 'Object.prototype.toJSON hits must be 0');
console.log('PROTO_POLLUTION_OK');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(run.status, 0, `subprocess failed:\\nSTDOUT:\\n${run.stdout}\\nSTDERR:\\n${run.stderr}`);
  assert.match(run.stdout, /PROTO_POLLUTION_OK/);
});
