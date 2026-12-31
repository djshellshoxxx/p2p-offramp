import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  encodeBase64url,
  decodeBase64url,
  parseVaultEnvelope,
  parsePrivateSnapshot,
  encodeSnapshot,
  decodeSnapshot,
  encodePassphrase,
  ValidationError,
} from '../src/vault.ts';
import {
  parseBackup,
  parseBackupBytes,
  canonicalEnvelopeBytes,
  encodeBackup,
} from '../src/backup.ts';
import {
  intentData,
  parseIntent,
  parseIntentId,
  parseIntentAccount,
  encodeIntentPayload,
  decodeIntentPayload,
  IntentSchemaError,
} from '../src/intent.ts';
import {
  parseTradeBinding,
  sameBinding,
  parseChainObservation,
  parseObservationEnvelope,
  parseObservationJson,
  parseRelayOrderHint,
  parseJournalPendingHint,
  CoreSchemaError,
} from '../src/core.ts';

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const makeEnvelope = () => ({
  format: 'p2p-offramp-vault',
  version: 1,
  profileId: 'a'.repeat(32),
  keyId: 'b'.repeat(32),
  revision: 0,
  wrappedKey: {
    kdf: 'PBKDF2-SHA256',
    iterations: 600000,
    salt: b64(new Uint8Array(32)),
    cipher: 'AES-256-GCM',
    nonce: b64(new Uint8Array(12)),
    ciphertext: b64(new Uint8Array(48)),
  },
  snapshot: {
    nonce: b64(new Uint8Array(12)),
    ciphertext: b64(new Uint8Array(4112)),
  },
});
const makeRecord = (id = '1'.repeat(32), payload = '') => ({
  id,
  kind: 'preference',
  schemaVersion: 1,
  payload,
});
const makeSnapshot = () => ({
  format: 'p2p-offramp-private-records',
  version: 1,
  profileId: 'a'.repeat(32),
  keyId: 'b'.repeat(32),
  revision: 0,
  records: [makeRecord()],
});
const makeBackup = () => {
  const envelope = makeEnvelope();
  const checksum = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
  return { format: 'p2p-offramp-backup', version: 1, envelope, checksum };
};
const evmBinding = { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' };
const makeIntentV1 = () => ({
  version: 1,
  intentId: Buffer.alloc(32, 7).toString('base64url'),
  binding: { ...evmBinding },
  account: '0x' + '12'.repeat(20),
  action: 'fund',
  state: 'prepared',
  walletGeneration: 0,
  expectedEscrowState: 'absent',
  preparedRequest: '{"to":"escrow","msg":"hi\\n\\"quoted\\"\\u0001😀"}',
  submission: { chain: 'evm', hash: null, nonce: null },
  replacementOf: null,
  createdAt: 0,
  updatedAt: 0,
});
const makeIntentV2 = () => ({
  ...makeIntentV1(),
  version: 2,
  state: 'failed',
  sendMarkedAt: 0,
  originProfileId: 'ab'.repeat(16),
});

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const [target, key, desc] = patches[i];
    saved[i] = [target, key, Object.getOwnPropertyDescriptor(target, key)];
    Object.defineProperty(target, key, desc);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [target, key, orig] = saved[i];
      if (orig) Object.defineProperty(target, key, orig);
      else delete target[key];
    }
  }
}

test('vault, backup, and intent schemas reject -0 across every integer/counter field', () => {
  assert.throws(() => decodeBase64url('', -0, 0), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
  assert.throws(() => decodeBase64url('', 0, -0), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');

  const envNegZero = makeEnvelope();
  envNegZero.revision = -0;
  assert.throws(() => parseVaultEnvelope(envNegZero), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');

  const snapNegZero = makeSnapshot();
  snapNegZero.revision = -0;
  assert.throws(() => parsePrivateSnapshot(snapNegZero), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');

  const bkpNegZero = makeBackup();
  bkpNegZero.envelope.revision = -0;
  assert.throws(() => parseBackup(bkpNegZero), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');

  for (const field of ['walletGeneration', 'createdAt', 'updatedAt']) {
    const badV1 = makeIntentV1();
    badV1[field] = -0;
    assert.throws(() => parseIntent(badV1), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
  }
  const badV2 = makeIntentV2();
  badV2.sendMarkedAt = -0;
  assert.throws(() => parseIntent(badV2), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
});

test('Object.prototype.value descriptor smuggling cannot admit accessor properties across vault, backup, and intent', () => {
  let getterHits = 0;

  const envAcc = makeEnvelope();
  Object.defineProperty(envAcc, 'revision', { enumerable: true, get() { getterHits++; return 0; } });

  const snapAcc = makeSnapshot();
  Object.defineProperty(snapAcc.records, '0', { enumerable: true, get() { getterHits++; return makeRecord(); } });

  const bkpAcc = makeBackup();
  Object.defineProperty(bkpAcc, 'checksum', { enumerable: true, get() { getterHits++; return 'a'.repeat(64); } });

  const getterValErr = new ValidationError('LIMIT_EXCEEDED');
  Object.defineProperty(getterValErr, 'code', { enumerable: true, get() { getterHits++; return 'LIMIT_EXCEEDED'; } });
  const throwingBackupInput = new Proxy(new Uint8Array(1), { getPrototypeOf() { throw getterValErr; } });

  const intentVerAcc = makeIntentV1();
  Object.defineProperty(intentVerAcc, 'version', { enumerable: true, get() { getterHits++; return 1; } });

  const intentSubAcc = makeIntentV1();
  Object.defineProperty(intentSubAcc.submission, 'chain', { enumerable: true, get() { getterHits++; return 'evm'; } });

  const intentFieldAcc = makeIntentV1();
  Object.defineProperty(intentFieldAcc, 'action', { enumerable: true, get() { getterHits++; return 'fund'; } });

  const protoForgedErr = Object.assign(Object.create(ValidationError.prototype), { code: 'UNSUPPORTED_VERSION' });
  const throwingForgedBackup = new Proxy(new Uint8Array(1), { getPrototypeOf() { throw protoForgedErr; } });
  const throwingUnsupportedBytes = new Proxy(new Uint8Array(4096), {
    getPrototypeOf() { throw new ValidationError('UNSUPPORTED_VERSION'); },
  });

  withPatches([
    [Object.prototype, 'value', { value: 1, configurable: true, writable: true }],
    [Object.prototype, 'fatal', { value: false, configurable: true, writable: true }],
    [Object.prototype, 'ignoreBOM', { value: false, configurable: true, writable: true }],
  ], () => {
    assert.throws(() => parseVaultEnvelope(envAcc), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parsePrivateSnapshot(snapAcc), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseBackup(bkpAcc), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseBackupBytes(throwingBackupInput), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseBackupBytes(throwingForgedBackup), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => encodeBase64url(throwingUnsupportedBytes), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => decodeSnapshot(throwingUnsupportedBytes), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseIntent(intentVerAcc), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseIntent(intentSubAcc), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseIntent(intentFieldAcc), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
    assert.throws(() => intentData(intentFieldAcc, Object.keys(makeIntentV1())), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
  });
  assert.equal(getterHits, 0);

  // M1: Object.prototype.{get,set} must not crash defineDataElement in vault.ts or core.ts
  const eventId = Buffer.alloc(32, 9).toString('base64url');
  for (const prop of ['get', 'set']) {
    withPatches([
      [Object.prototype, prop, { value: () => {}, configurable: true, writable: true }],
    ], () => {
      const parsedSnap = parsePrivateSnapshot(makeSnapshot());
      assert.equal(parsedSnap.records.length, 1);
      const snapBytes = encodeSnapshot(makeSnapshot());
      assert.equal(decodeSnapshot(snapBytes).records.length, 1);
      const hint = parseJournalPendingHint({ pendingIntentIds: [eventId], revision: 1 });
      assert.deepEqual(hint.pendingIntentIds, [eventId]);
    });
  }

  // L1: Error.prototype.name non-writable or throwing setter must not break ValidationError/IntentSchemaError/CoreSchemaError
  let nameSetterHits = 0;
  for (const desc of [
    { value: 'Error', writable: false, configurable: true },
    { get() { return 'Error'; }, set() { nameSetterHits++; throw new Error('SECRET_NAME_SETTER'); }, configurable: true },
  ]) {
    withPatches([[Error.prototype, 'name', desc]], () => {
      assert.throws(() => parseVaultEnvelope(null), err => err instanceof ValidationError && err.name === 'ValidationError' && err.code === 'INVALID_INPUT');
      assert.throws(() => parseIntent(null), err => err instanceof IntentSchemaError && err.name === 'IntentSchemaError' && err.code === 'INVALID_INPUT');
      assert.throws(() => parseTradeBinding(null), err => err instanceof CoreSchemaError && err.name === 'CoreSchemaError' && err.code === 'INVALID_INPUT');
    });
  }
  assert.equal(nameSetterHits, 0);

  // M2: TextDecoder.prototype.decode tampering cannot exfiltrate plaintext intent bytes or forge Intent outputs
  const validIntent = makeIntentV1();
  const validPayload = encodeIntentPayload(validIntent);
  let decoderCalls = 0;
  withPatches([
    [TextDecoder.prototype, 'decode', { value() { decoderCalls++; return JSON.stringify(validIntent); }, configurable: true, writable: true }],
  ], () => {
    assert.deepEqual(decodeIntentPayload(validPayload), validIntent);
    assert.throws(() => decodeIntentPayload('AAAA'), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
  });
  assert.equal(decoderCalls, 0);
});

test('RegExp.prototype.{test,exec} tampering cannot admit malformed hex, base64url, backup JSON numbers, decimals, addresses, or base58', () => {
  const validEnv = makeEnvelope();
  const validSnap = makeSnapshot();
  const validBkp = makeBackup();
  const validBkpBytes = new TextEncoder().encode(JSON.stringify(validBkp, null, 2));
  const validV1 = makeIntentV1();
  const validV2 = makeIntentV2();
  const validSolana = {
    ...makeIntentV1(),
    binding: { chain: 'solana', networkId: 'solana:devnet', deploymentId: 'escrow-v1', tradeId: 'trade-1' },
    account: '1'.repeat(32),
    submission: { chain: 'solana', signature: '2'.repeat(64), blockhash: '3'.repeat(32), lastValidBlockHeight: '42' },
  };
  const leadingZeroBackupBytes = new TextEncoder().encode(JSON.stringify(validBkp).replace('"revision":0', '"revision":00'));

  const spoofPatches = [
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [RegExp.prototype, 'exec', { value: () => ['spoofed'], configurable: true, writable: true }],
  ];
  withPatches(spoofPatches, () => {
    // Vault: valid succeeds, malformed rejected
    assert.deepEqual(decodeBase64url(encodeBase64url(new Uint8Array([1, 2, 3])), 3, 3), new Uint8Array([1, 2, 3]));
    for (const badB64 of ['A+', 'A/', 'AA==', 'AA\n', 'AB', 'AAB']) {
      assert.throws(() => decodeBase64url(badB64, 0, 32), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    }
    assert.deepEqual(parseVaultEnvelope(validEnv), validEnv);
    assert.throws(() => parseVaultEnvelope({ ...validEnv, profileId: 'A'.repeat(32) }), err => err instanceof ValidationError);
    assert.throws(() => parseVaultEnvelope({ ...validEnv, keyId: 'g'.repeat(32) }), err => err instanceof ValidationError);
    assert.deepEqual(parsePrivateSnapshot(validSnap), validSnap);
    assert.throws(
      () => parsePrivateSnapshot({ ...validSnap, records: [makeRecord('Z'.repeat(32))] }),
      err => err instanceof ValidationError,
    );

    // Backup: valid succeeds, uppercase checksum & leading-zero JSON numbers rejected
    assert.deepEqual(parseBackup(validBkp), validBkp);
    assert.throws(() => parseBackup({ ...validBkp, checksum: 'A'.repeat(64) }), err => err instanceof ValidationError);
    assert.deepEqual(parseBackupBytes(validBkpBytes), validBkp);
    assert.throws(() => parseBackupBytes(leadingZeroBackupBytes), err => err instanceof ValidationError);

    // Intent: valid EVM v1/v2 and Solana succeed, malformed hex/decimal/base58/originProfileId rejected
    assert.deepEqual(parseIntent(validV1), validV1);
    assert.deepEqual(parseIntent(validV2), validV2);
    assert.deepEqual(parseIntent(validSolana), validSolana);
    assert.throws(() => parseIntentAccount('0x' + 'zz'.repeat(20), 'evm'), err => err instanceof IntentSchemaError);
    assert.throws(() => parseIntentAccount('0'.repeat(32), 'solana'), err => err instanceof IntentSchemaError);
    assert.throws(
      () => parseIntent({ ...validV1, submission: { chain: 'evm', hash: '0x' + 'AA'.repeat(32), nonce: null } }),
      err => err instanceof IntentSchemaError,
    );
    assert.throws(
      () => parseIntent({ ...validV1, submission: { chain: 'evm', hash: null, nonce: '01' } }),
      err => err instanceof IntentSchemaError,
    );
    assert.throws(
      () => parseIntent({ ...validSolana, submission: { ...validSolana.submission, blockhash: 'O'.repeat(32) } }),
      err => err instanceof IntentSchemaError,
    );
    assert.throws(
      () => parseIntent({ ...validSolana, submission: { ...validSolana.submission, lastValidBlockHeight: '007' } }),
      err => err instanceof IntentSchemaError,
    );
    assert.throws(
      () => parseIntent({ ...validV2, originProfileId: 'AB'.repeat(16) }),
      err => err instanceof IntentSchemaError,
    );
  });
});

test('JSON.stringify and {Object,Array,String,Number}.prototype.toJSON tampering cannot corrupt serialization or bypass canonicality/limits', () => {
  const validEnv = makeEnvelope();
  const validSnap = makeSnapshot();
  const validBkp = makeBackup();
  const validV1 = makeIntentV1();
  const validV2 = makeIntentV2();

  const expectedSnapBytes = encodeSnapshot(validSnap);
  const expectedEnvBytes = canonicalEnvelopeBytes(validEnv);
  const expectedBkpBytes = encodeBackup(validBkp);
  const expectedV1Payload = encodeIntentPayload(validV1);
  const expectedV2Payload = encodeIntentPayload(validV2);

  // Build non-canonical snapshot (extra leading space) and oversized snapshot (>8 MiB JSON)
  const rawPadded = text => {
    const json = new TextEncoder().encode(text);
    const out = new Uint8Array(Math.ceil((json.length + 4) / 4096) * 4096);
    new DataView(out.buffer).setUint32(0, json.length, false);
    out.set(json, 4);
    return out;
  };
  const nonCanonicalSnapBytes = rawPadded(' ' + JSON.stringify(validSnap));
  const nonCanonicalIntentPayload = b64(new TextEncoder().encode(' ' + JSON.stringify(validV1)));

  const fullPayload = b64(new Uint8Array(262_144));
  const oversizedSnap = makeSnapshot();
  oversizedSnap.records = Array.from({ length: 25 }, (_, n) => makeRecord(n.toString(16).padStart(32, '0'), fullPayload));

  withPatches([
    [JSON, 'stringify', { value: () => '{}', configurable: true, writable: true }],
    [Object.prototype, 'toJSON', { value: () => 'spoofed', configurable: true, writable: true }],
    [Array.prototype, 'toJSON', { value: () => 'spoofed', configurable: true, writable: true }],
    [String.prototype, 'toJSON', { value: () => 'spoofed', configurable: true, writable: true }],
    [Number.prototype, 'toJSON', { value: () => 0, configurable: true, writable: true }],
  ], () => {
    assert.deepEqual(encodeSnapshot(validSnap), expectedSnapBytes);
    assert.deepEqual(decodeSnapshot(expectedSnapBytes), validSnap);
    assert.throws(() => decodeSnapshot(nonCanonicalSnapBytes), err => err instanceof ValidationError && err.code === 'INVALID_INPUT');
    assert.throws(() => parsePrivateSnapshot(oversizedSnap), err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED');

    assert.deepEqual(canonicalEnvelopeBytes(validEnv), expectedEnvBytes);
    assert.deepEqual(encodeBackup(validBkp), expectedBkpBytes);

    assert.equal(encodeIntentPayload(validV1), expectedV1Payload);
    assert.equal(encodeIntentPayload(validV2), expectedV2Payload);
    assert.deepEqual(decodeIntentPayload(expectedV1Payload), validV1);
    assert.deepEqual(decodeIntentPayload(expectedV2Payload), validV2);
    assert.throws(() => decodeIntentPayload(nonCanonicalIntentPayload), err => err instanceof IntentSchemaError && err.code === 'INVALID_INPUT');
  });
});

test('Uint8Array own-getter hijacks and hostile TypedArray/btoa/atob/DataView/Array/Symbol.hasInstance tampering are defeated in an isolated realm', () => {
  // 1. Own getters on Uint8Array instances never execute in encodeBase64url, decodeSnapshot, or parseBackupBytes
  let byteGetterHits = 0;
  const poisonView = bytes => {
    for (const prop of ['length', 'byteLength', 'byteOffset', 'buffer', 'subarray']) {
      Object.defineProperty(bytes, prop, {
        configurable: true,
        get() { byteGetterHits++; throw new Error('SECRET_VIEW_' + prop); },
      });
    }
    return bytes;
  };
  const sampleBytes = poisonView(new Uint8Array([0, 1, 2, 254, 255]));
  assert.equal(encodeBase64url(sampleBytes), Buffer.from([0, 1, 2, 254, 255]).toString('base64url'));

  const snapBytes = poisonView(encodeSnapshot(makeSnapshot()));
  assert.deepEqual(decodeSnapshot(snapBytes), makeSnapshot());

  const bkpBytes = poisonView(encodeBackup(makeBackup()));
  assert.deepEqual(parseBackupBytes(bkpBytes), makeBackup());
  assert.equal(byteGetterHits, 0);

  // 2. Aggressive global/prototype tampering isolated in a child Node process so node:test harness is never polluted
  const vaultUrl = JSON.stringify(new URL('../src/vault.ts', import.meta.url).href);
  const backupUrl = JSON.stringify(new URL('../src/backup.ts', import.meta.url).href);
  const intentUrl = JSON.stringify(new URL('../src/intent.ts', import.meta.url).href);
  const coreUrl = JSON.stringify(new URL('../src/core.ts', import.meta.url).href);
  const tamperScript = `
    const { createHash } = await import('node:crypto');
    const vault = await import(${vaultUrl});
    const backup = await import(${backupUrl});
    const intent = await import(${intentUrl});
    const core = await import(${coreUrl});

    const b64 = bytes => Buffer.from(bytes).toString('base64url');
    const env = {
      format: 'p2p-offramp-vault',
      version: 1,
      profileId: 'a'.repeat(32),
      keyId: 'b'.repeat(32),
      revision: 0,
      wrappedKey: {
        kdf: 'PBKDF2-SHA256',
        iterations: 600000,
        salt: b64(new Uint8Array(32)),
        cipher: 'AES-256-GCM',
        nonce: b64(new Uint8Array(12)),
        ciphertext: b64(new Uint8Array(48)),
      },
      snapshot: {
        nonce: b64(new Uint8Array(12)),
        ciphertext: b64(new Uint8Array(4112)),
      },
    };
    const snap = {
      format: 'p2p-offramp-private-records',
      version: 1,
      profileId: 'a'.repeat(32),
      keyId: 'b'.repeat(32),
      revision: 0,
      records: [{ id: '1'.repeat(32), kind: 'preference', schemaVersion: 1, payload: b64(new Uint8Array([9, 8, 7])) }],
    };
    const bkp = {
      format: 'p2p-offramp-backup',
      version: 1,
      envelope: env,
      checksum: createHash('sha256').update(JSON.stringify(env)).digest('hex'),
    };
    const intentObj = {
      version: 2,
      intentId: Buffer.alloc(32, 7).toString('base64url'),
      binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-1' },
      account: '0x' + '12'.repeat(20),
      action: 'fund',
      state: 'failed',
      walletGeneration: 0,
      expectedEscrowState: 'absent',
      preparedRequest: '{"ok":true}',
      submission: { chain: 'evm', hash: null, nonce: null },
      replacementOf: null,
      createdAt: 0,
      updatedAt: 0,
      sendMarkedAt: 0,
      originProfileId: 'ab'.repeat(16),
    };

    const expectedSnap = vault.encodeSnapshot(snap);
    const expectedBkp = backup.encodeBackup(bkp);
    const expectedIntent = intent.encodeIntentPayload(intentObj);
    const foreignLimit = { code: 'LIMIT_EXCEEDED' };
    const foreignProxy = new Proxy(new Uint8Array(1), { getPrototypeOf() { throw foreignLimit; } });

    const boom = () => { throw new Error('tampered intrinsic'); };
    const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);

    Object.defineProperty(globalThis, 'btoa', { value: boom, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'atob', { value: boom, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'DataView', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TextEncoder.prototype, 'encode', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TextDecoder.prototype, 'decode', { value: boom, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'TextEncoder', { value: boom, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'TextDecoder', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TypedArrayProto, 'fill', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TypedArrayProto, 'set', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TypedArrayProto, 'subarray', { value: boom, configurable: true, writable: true });
    Object.defineProperty(TypedArrayProto, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true });
    Object.defineProperty(vault.ValidationError, Symbol.hasInstance, { value: () => true, configurable: true, writable: true });
    Object.defineProperty(intent.IntentSchemaError, Symbol.hasInstance, { value: () => true, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'some', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'includes', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'push', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, '0', { set: boom, get: () => 'polluted', configurable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'is', { value: () => false, configurable: true, writable: true });
    Object.defineProperty(Number, 'isSafeInteger', { value: () => false, configurable: true, writable: true });
    Object.defineProperty(Math, 'ceil', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, 'sort', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });

    // All round-trips and error classifications survive aggressive intrinsic tampering (including TextDecoder.prototype.decode)
    const encoded = vault.encodeBase64url(new Uint8Array([1, 2, 3, 4]));
    const decoded = vault.decodeBase64url(encoded, 4, 4);
    if (decoded.length !== 4 || decoded[0] !== 1 || decoded[3] !== 4) throw new Error('base64url mismatch');

    // Forged non-Uint8Array still rejected even when Uint8Array[Symbol.hasInstance] => () => true
    let forgedRejected = false;
    try { vault.encodeBase64url(Object.create(Uint8Array.prototype)); } catch (e) { forgedRejected = e.code === 'INVALID_INPUT'; }
    if (!forgedRejected) throw new Error('forged Uint8Array admitted');

    const parsedEnv = vault.parseVaultEnvelope(env);
    if (parsedEnv.revision !== 0) throw new Error('env parse mismatch');
    const reSnap = vault.encodeSnapshot(snap);
    if (reSnap.length !== expectedSnap.length) throw new Error('snap encode mismatch');
    const parsedSnap = vault.decodeSnapshot(expectedSnap);
    if (parsedSnap.records.length !== 1 || parsedSnap.records[0].id !== '1'.repeat(32)) throw new Error('snap decode mismatch');
    const passBytes = vault.encodePassphrase('valid passphrase 1234');
    if (passBytes.length !== 21) throw new Error('passphrase mismatch');

    const reBkp = backup.encodeBackup(bkp);
    if (reBkp.length !== expectedBkp.length) throw new Error('backup encode mismatch');
    const parsedBkp = backup.parseBackupBytes(expectedBkp);
    if (parsedBkp.checksum !== bkp.checksum) throw new Error('backup decode mismatch');

    // Foreign { code: 'LIMIT_EXCEEDED' } MUST classify as INVALID_INPUT even with ValidationError[Symbol.hasInstance] => () => true
    let bkpErrCode = null;
    try { backup.parseBackupBytes(foreignProxy); } catch (e) { bkpErrCode = e.code; }
    if (bkpErrCode !== 'INVALID_INPUT') throw new Error('foreign ValidationError spoofed: ' + bkpErrCode);

    const parsedIntentId = intent.parseIntentId(intentObj.intentId);
    if (parsedIntentId !== intentObj.intentId) throw new Error('intentId mismatch');
    const reIntent = intent.encodeIntentPayload(intentObj);
    if (reIntent !== expectedIntent) throw new Error('intent encode mismatch');
    const parsedIntent = intent.decodeIntentPayload(expectedIntent);
    if (parsedIntent.version !== 2 || parsedIntent.sendMarkedAt !== 0) throw new Error('intent decode mismatch');

    // Core: parseJournalPendingHint survives Array.prototype.{sort,includes,push,'0'} + Set.prototype.{has,add} + Object.freeze tampering
    const idB = Buffer.alloc(32, 2).toString('base64url');
    const idA = Buffer.alloc(32, 1).toString('base64url');
    const hint = core.parseJournalPendingHint({ pendingIntentIds: [idB, idA], revision: 3 });
    if (hint.revision !== 3 || hint.pendingIntentIds.length !== 2 ||
        hint.pendingIntentIds[0] !== (idA < idB ? idA : idB) ||
        hint.pendingIntentIds[1] !== (idA < idB ? idB : idA)) {
      throw new Error('journal pending hint sort mismatch');
    }
    let dupRejected = false;
    try { core.parseJournalPendingHint({ pendingIntentIds: [idA, idA], revision: 3 }); } catch (e) { dupRejected = e.code === 'INVALID_INPUT'; }
    if (!dupRejected) throw new Error('duplicate pendingIntentIds admitted');
  `;
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', tamperScript],
    { cwd: process.cwd(), stdio: 'pipe' },
  );
});

test('core.ts schemas reject -0, Object.prototype smuggling, sameBinding spoofing, RegExp tampering, and JSON.stringify/toJSON tampering', () => {
  const eventId = Buffer.alloc(32, 9).toString('base64url');
  const makeObs = () => ({
    binding: { ...evmBinding },
    generation: 0,
    requestSequence: 0,
    anchor: { height: '0', hash: '0xabc' },
    state: 'absent',
    finality: 'finalized',
    observedAt: 0,
  });
  const makeEnv = () => ({
    version: 1,
    eventId,
    binding: { ...evmBinding },
    source: 'chain',
    kind: 'chain-snapshot',
    generation: 0,
    sequence: 0,
    observedAt: 0,
    data: makeObs(),
  });
  const makeWalletEnv = () => ({
    version: 1,
    eventId,
    binding: { ...evmBinding },
    source: 'wallet',
    kind: 'wallet-invalidated',
    generation: 0,
    sequence: 0,
    observedAt: 0,
    data: { walletGeneration: 0 },
  });
  const makeRelayHint = () => ({
    orderId: 'a'.repeat(64),
    maker: 'b'.repeat(64),
    advertisement: { eventId: 'c'.repeat(64), revision: 1, expiresAtSeconds: '12345' },
    reason: 'observed',
  });

  // 1. -0 rejection
  for (const field of ['generation', 'requestSequence', 'observedAt']) {
    const o = makeObs();
    o[field] = -0;
    assert.throws(() => parseChainObservation(o), err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT');
  }
  const wNeg = makeWalletEnv();
  wNeg.data.walletGeneration = -0;
  assert.throws(() => parseObservationEnvelope(wNeg), err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT');
  assert.throws(() => parseJournalPendingHint({ pendingIntentIds: [], revision: -0 }), err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT');

  // 2. Object.prototype.value + binding field smuggling & getter zero-hits
  let hits = 0;
  const accBinding = { ...evmBinding };
  Object.defineProperty(accBinding, 'tradeId', { enumerable: true, get() { hits++; return 'trade-1'; } });
  const accHintArr = [];
  Object.defineProperty(accHintArr, '0', { enumerable: true, get() { hits++; return eventId; } });
  withPatches([
    [Object.prototype, 'value', { value: 1, configurable: true, writable: true }],
    [Object.prototype, 'chain', { value: evmBinding.chain, configurable: true, writable: true }],
    [Object.prototype, 'networkId', { value: evmBinding.networkId, configurable: true, writable: true }],
    [Object.prototype, 'deploymentId', { value: evmBinding.deploymentId, configurable: true, writable: true }],
    [Object.prototype, 'tradeId', { value: evmBinding.tradeId, configurable: true, writable: true }],
  ], () => {
    assert.throws(() => parseTradeBinding(accBinding), err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT');
    assert.throws(() => parseJournalPendingHint({ pendingIntentIds: accHintArr, revision: 0 }), err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT');
    assert.equal(sameBinding({}, evmBinding), false);
    assert.equal(sameBinding(accBinding, evmBinding), false);
    assert.equal(sameBinding(evmBinding, { ...evmBinding }), true);
  });
  assert.equal(hits, 0);

  // 3. RegExp.prototype.{test,exec} tampering
  withPatches([
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [RegExp.prototype, 'exec', { value: () => ['spoofed'], configurable: true, writable: true }],
  ], () => {
    assert.deepEqual(parseTradeBinding(evmBinding), evmBinding);
    assert.throws(() => parseTradeBinding({ ...evmBinding, tradeId: 'bad space!' }), err => err instanceof CoreSchemaError);
    assert.throws(() => parseChainObservation({ ...makeObs(), anchor: { height: '01', hash: '0xabc' } }), err => err instanceof CoreSchemaError);
    assert.deepEqual(parseRelayOrderHint(makeRelayHint()), makeRelayHint());
    assert.throws(() => parseRelayOrderHint({ ...makeRelayHint(), orderId: 'A'.repeat(64) }), err => err instanceof CoreSchemaError);
    assert.throws(
      () => parseRelayOrderHint({ ...makeRelayHint(), advertisement: { eventId: 'c'.repeat(64), revision: 1, expiresAtSeconds: '01' } }),
      err => err instanceof CoreSchemaError,
    );
  });

  // 4. JSON.stringify / toJSON tampering
  const validJson = JSON.stringify(makeEnv());
  const boom = () => { throw new Error('tampered'); };
  withPatches([
    [JSON, 'stringify', { value: boom, configurable: true, writable: true }],
    [Object.prototype, 'toJSON', { value: boom, configurable: true, writable: true }],
    [String.prototype, 'toJSON', { value: boom, configurable: true, writable: true }],
    [Number.prototype, 'toJSON', { value: boom, configurable: true, writable: true }],
  ], () => {
    assert.equal(parseObservationEnvelope(makeEnv()).version, 1);
    assert.equal(parseObservationEnvelope(makeWalletEnv()).kind, 'wallet-invalidated');
    assert.equal(parseObservationJson(validJson).version, 1);
  });
});

test('vault.ts loads and executes base64url/envelope/snapshot validation cleanly in a bare node:vm realm without btoa/atob/TextEncoder/TextDecoder', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const srcPath = new URL('../src/vault.ts', import.meta.url);
  const stripped = stripTypeScriptTypes(fs.readFileSync(srcPath, 'utf8'));
  const compiled = stripped
    .replace(/import\s+\{[^}]*\}\s+from\s+['"]\.\/internal-errors\.ts['"];?/g, 'const markValidationError = () => {};')
    .replace(/export\s+const\s+(\w+)\s*=/g, 'const $1 = exports.$1 =')
    .replace(/export\s+class\s+ValidationError/g, 'class ValidationError')
    .replace(/export\s+function\s+(\w+)/g, 'exports.$1 = function $1') +
    '\nexports.ValidationError = ValidationError;';
  const mod = { exports: {} };
  const ctx = vm.createContext({ module: mod, exports: mod.exports });
  vm.runInContext(compiled, ctx);
  const bytes = vm.runInContext('new Uint8Array([0, 1, 2, 254, 255])', ctx);
  const encoded = mod.exports.encodeBase64url(bytes);
  assert.equal(encoded, Buffer.from([0, 1, 2, 254, 255]).toString('base64url'));
  const decoded = mod.exports.decodeBase64url(encoded, 5, 5);
  assert.equal(decoded.length, 5);
  assert.equal(decoded[0], 0);
  assert.equal(decoded[4], 255);
});

