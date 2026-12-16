import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  MAX_BACKUP_BYTES,
  canonicalEnvelopeBytes,
  encodeBackup,
  parseBackupBytes,
} from '../src/backup.ts';
import {
  MAX_RECOVERY_REFERENCE_EXPORT_BYTES,
  RECOVERY_REFERENCE_PAGE_SIZE,
  parseRecoveryReferenceExportBytes,
  parseRecoveryReferences,
  projectRecoveryReferences,
} from '../src/recovery-reference.ts';
import {
  IntentSchemaError,
  decodeIntentPayload,
  encodeIntentPayload,
  parseIntent,
} from '../src/intent.ts';
import {
  MAX_REVISION,
  SNAPSHOT_BLOCK_BYTES,
  ValidationError,
  decodeBase64url,
  decodeSnapshot,
  encodeBase64url,
  encodePassphrase,
  encodeSnapshot,
  parseVaultEnvelope,
} from '../src/vault.ts';
import {
  MAX_SAVED_REVIEW_BYTES,
  SAVED_REVIEW_SCHEMA_VERSION,
  encodeSavedReviewPayload,
  parseSavedReviewPayload,
} from '../src/saved-review.ts';
import {
  MAX_TRADE_TEMPLATES,
  TRADE_DRAFT_LIBRARY_FORMAT,
  TRADE_DRAFT_SCHEMA_VERSION,
  decodeTradeDraftLibraryPayload,
  encodeTradeDraftLibraryPayload,
  parseTradeDraftChange,
  parseTradeDraftInput,
} from '../src/trade-drafts.ts';
import {
  MAX_TRANSPORT_SELECTION_GENERATION,
  TransportSelectionValidationError,
  parseRuntimeSelectTransportMode,
  parseRuntimeTransportSelection,
} from '../src/transport-selection.ts';
import {
  MAX_RUNTIME_SEQUENCE,
  RuntimeBoundaryError,
  parseRuntimeCommand,
  parseRuntimeConfig,
  parseRuntimeMessage,
  parseRuntimeStatus,
} from '../src/runtime.ts';

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const utf8 = new TextEncoder();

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
  const bytes = length => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 4) {
      const w = nextU32();
      out[i] = w & 0xff;
      if (i + 1 < length) out[i + 1] = (w >>> 8) & 0xff;
      if (i + 2 < length) out[i + 2] = (w >>> 16) & 0xff;
      if (i + 3 < length) out[i + 3] = (w >>> 24) & 0xff;
    }
    return out;
  };
  const hex = byteLen => Buffer.from(bytes(byteLen)).toString('hex');
  const nonzeroAddress = () => {
    const b = bytes(20);
    if (b.every(v => v === 0)) b[19] = 1;
    return `0x${Buffer.from(b).toString('hex')}`;
  };
  const bigUint = max => {
    const mode = nextInt(0, 6);
    if (mode === 0) return 0n;
    if (mode === 1) return 1n;
    if (mode === 2) return max;
    const chunks = Math.ceil(max.toString(2).length / 32);
    let value = 0n;
    for (let i = 0; i < chunks; i++) value = (value << 32n) | BigInt(nextU32());
    return value % (max + 1n);
  };
  const shuffle = items => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextInt(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  };
  return { nextU32, nextInt, pick, bytes, hex, nonzeroAddress, bigUint, shuffle };
}

function encodeBase58(bytes) {
  let leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) leading++;
  let value = 0n;
  for (let i = leading; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  let digits = '';
  while (value > 0n) {
    digits = BASE58[Number(value % 58n)] + digits;
    value /= 58n;
  }
  return '1'.repeat(leading) + digits;
}

function randomBase58(rng, byteLen) {
  const b = rng.bytes(byteLen);
  if (b.every(x => x === 0)) b[byteLen - 1] = 1;
  return encodeBase58(b);
}

function makeEnvelope(rng, blockCount = 1) {
  const snapshotLen = blockCount * SNAPSHOT_BLOCK_BYTES + 16;
  return {
    format: 'p2p-offramp-vault',
    version: 1,
    profileId: rng.hex(16),
    keyId: rng.hex(16),
    revision: rng.nextInt(0, MAX_REVISION),
    wrappedKey: {
      kdf: 'PBKDF2-SHA256',
      iterations: 600000,
      salt: encodeBase64url(rng.bytes(32)),
      cipher: 'AES-256-GCM',
      nonce: encodeBase64url(rng.bytes(12)),
      ciphertext: encodeBase64url(rng.bytes(48)),
    },
    snapshot: {
      nonce: encodeBase64url(rng.bytes(12)),
      ciphertext: encodeBase64url(rng.bytes(snapshotLen)),
    },
  };
}

function makeBackup(rng) {
  const envelope = makeEnvelope(rng, 1);
  const checksum = createHash('sha256').update(canonicalEnvelopeBytes(envelope)).digest('hex');
  return { format: 'p2p-offramp-backup', version: 1, envelope, checksum };
}

function makeIntent(rng, version = 1, chain = 'evm') {
  const state = rng.pick([
    'prepared',
    'broadcast-unknown',
    'pending',
    'confirmed',
    'finalized',
    'failed',
    'reorged',
    'expired',
    'replaced',
  ]);
  const createdAt = rng.nextInt(0, 100_000);
  const updatedAt = createdAt + rng.nextInt(0, 100_000);
  const sendMarkedAt = version === 2
    ? (state === 'prepared'
      ? null
      : (state === 'broadcast-unknown' || rng.nextInt(0, 1) === 1
        ? rng.nextInt(createdAt, updatedAt)
        : null))
    : undefined;
  const submission = chain === 'evm'
    ? {
        chain: 'evm',
        hash: state === 'prepared' ? null : (rng.nextInt(0, 1) === 0 ? null : `0x${rng.hex(32)}`),
        nonce: rng.nextInt(0, 1) === 0 ? null : rng.bigUint(U64_MAX).toString(),
      }
    : {
        chain: 'solana',
        signature: state === 'prepared' ? null : (rng.nextInt(0, 1) === 0 ? null : randomBase58(rng, 64)),
        blockhash: randomBase58(rng, 32),
        lastValidBlockHeight: rng.bigUint(U64_MAX).toString(),
      };
  const base = {
    version: 1,
    intentId: encodeBase64url(rng.bytes(32)),
    binding: {
      chain,
      networkId: chain === 'evm' ? 'local-evm' : 'local-sol',
      deploymentId: 'escrow-local-v1',
      tradeId: rng.hex(32),
    },
    account: chain === 'evm' ? rng.nonzeroAddress() : randomBase58(rng, 32),
    action: rng.pick(['approve', 'fund', 'release', 'refund']),
    state,
    walletGeneration: rng.nextInt(0, 1000),
    expectedEscrowState: rng.pick(['absent', 'funded']),
    preparedRequest: `{"step":${rng.nextInt(1, 999)}}`,
    submission,
    replacementOf: rng.nextInt(0, 3) === 0 ? encodeBase64url(rng.bytes(32)) : null,
    createdAt,
    updatedAt,
  };
  if (version === 1) return base;
  return {
    ...base,
    version: 2,
    sendMarkedAt,
    originProfileId: rng.hex(16),
  };
}

function makeDraftDefaults(rng) {
  return {
    networkId: `net-${rng.nextInt(1, 99)}`,
    deploymentId: `dep-${rng.nextInt(1, 99)}`,
    assetId: rng.pick(['native', 'test-usd']),
    amountBaseUnits: (rng.bigUint(U256_MAX - 1n) + 1n).toString(),
    fiatCurrency: String.fromCharCode(rng.nextInt(65, 90), rng.nextInt(65, 90), rng.nextInt(65, 90)),
    fiatMinorUnits: (rng.bigUint(U128_MAX - 1n) + 1n).toString(),
    fiatScale: rng.nextInt(0, 6),
  };
}

test('fuzz: encodeBase64url / decodeBase64url roundtrip and trailing-bit / padding rejection', () => {
  const rng = createPrng(0x6464);
  for (let i = 0; i < 256; i++) {
    const len = i === 0 ? 0 : rng.nextInt(1, 256);
    const raw = rng.bytes(len);
    const encoded = encodeBase64url(raw);
    const decoded = decodeBase64url(encoded, 0, 512);
    assert.deepEqual(decoded, raw);

    if (encoded.length > 0) {
      assert.throws(() => decodeBase64url(`${encoded}=`, 0, 512), ValidationError);
      assert.throws(() => decodeBase64url(`${encoded}+`, 0, 512), ValidationError);
      if (len % 3 !== 0) {
        const last = encoded[encoded.length - 1];
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const idx = alphabet.indexOf(last);
        const badChar = alphabet[idx ^ 1];
        const nonCanonical = encoded.slice(0, -1) + badChar;
        if (nonCanonical !== encoded) {
          assert.throws(() => decodeBase64url(nonCanonical, 0, 512), ValidationError);
        }
      }
    }
    if (len > 0) {
      assert.throws(() => decodeBase64url(encoded, len + 1, 512), ValidationError);
      assert.throws(
        () => decodeBase64url(encoded, 0, len - 1),
        err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
      );
    }
  }
});

test('fuzz: encodeBackup -> parseBackupBytes roundtrip and frame/UTF-8/depth/getter mutations', () => {
  const rng = createPrng(0xbac0b);
  const encodedSamples = [];
  for (let i = 0; i < 8; i++) {
    const backup = makeBackup(rng);
    const encoded = encodeBackup(backup);
    const parsed = parseBackupBytes(encoded);
    assert.deepEqual(parsed, backup);
    assert.deepEqual(parseVaultEnvelope(parsed.envelope), backup.envelope);
    encodedSamples.push(encoded);
  }

  for (let i = 0; i < 32; i++) {
    const encoded = rng.pick(encodedSamples);
    const cut = rng.nextInt(0, encoded.byteLength - 1);
    assert.throws(() => parseBackupBytes(encoded.subarray(0, cut)), ValidationError);

    const mutated = encoded.slice();
    const flips = rng.nextInt(1, 3);
    for (let f = 0; f < flips; f++) {
      const pos = rng.nextInt(0, mutated.byteLength - 1);
      mutated[pos] ^= 1 << rng.nextInt(0, 7);
    }
    try {
      const maybe = parseBackupBytes(mutated);
      assert.equal(maybe.format, 'p2p-offramp-backup');
    } catch (err) {
      assert.ok(err instanceof ValidationError);
    }
  }

  const deep = `${'{"a":'.repeat(10)}0${'}'.repeat(10)}`;
  assert.throws(() => parseBackupBytes(utf8.encode(deep)), ValidationError);
  const sample = encodedSamples[0];
  assert.throws(() => parseBackupBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...sample])), ValidationError);
  assert.throws(() => parseBackupBytes(Uint8Array.from([0xff, 0xfe, 0xfd])), ValidationError);
  assert.throws(
    () => parseBackupBytes(new Uint8Array(MAX_BACKUP_BYTES + 1)),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
  );

  let reads = 0;
  const lying = new (class extends Uint8Array {
    get byteLength() {
      reads++;
      return 16;
    }
  })(MAX_BACKUP_BYTES + 1);
  assert.throws(
    () => parseBackupBytes(lying),
    err => err instanceof ValidationError && err.code === 'LIMIT_EXCEEDED',
  );
  assert.equal(reads, 0);
});

test('fuzz: encodeSnapshot -> decodeSnapshot and encodePassphrase invariants', () => {
  const rng = createPrng(0x54a9);
  const kinds = ['identity', 'preference', 'trade', 'chat', 'journal'];
  for (let i = 0; i < 48; i++) {
    const count = rng.nextInt(0, 12);
    const ids = new Set();
    while (ids.size < count) ids.add(rng.hex(16));
    const records = [...ids].sort().map(id => ({
      id,
      kind: rng.pick(kinds),
      schemaVersion: rng.nextInt(1, 65535),
      payload: encodeBase64url(rng.bytes(rng.nextInt(0, 64))),
    }));
    const snapshot = {
      format: 'p2p-offramp-private-records',
      version: 1,
      profileId: rng.hex(16),
      keyId: rng.hex(16),
      revision: rng.nextInt(0, MAX_REVISION),
      records,
    };
    const encoded = encodeSnapshot(snapshot);
    assert.equal(encoded.byteLength % SNAPSHOT_BLOCK_BYTES, 0);
    assert.deepEqual(decodeSnapshot(encoded), snapshot);

    const padded = encoded.slice();
    padded[padded.byteLength - 1] = 1;
    assert.throws(() => decodeSnapshot(padded), ValidationError);

    const badLen = encoded.slice();
    new DataView(badLen.buffer).setUint32(0, encoded.byteLength, false);
    assert.throws(() => decodeSnapshot(badLen), ValidationError);

    if (records.length >= 2) {
      assert.throws(() => encodeSnapshot({ ...snapshot, records: [records[1], records[0]] }), ValidationError);
      assert.throws(() => encodeSnapshot({ ...snapshot, records: [records[0], records[0]] }), ValidationError);
    }
  }

  assert.equal(encodePassphrase('a'.repeat(12)).byteLength, 12);
  assert.equal(encodePassphrase('a'.repeat(1024)).byteLength, 1024);
  assert.throws(() => encodePassphrase('a'.repeat(11)), ValidationError);
  assert.throws(() => encodePassphrase('a'.repeat(1025)), ValidationError);
  assert.throws(() => encodePassphrase(`${'a'.repeat(12)}\ud800`), ValidationError);
});

test('fuzz: intent v1/v2 roundtrips, mutations, and accessor traps', () => {
  const rng = createPrng(0x147e47);
  let getterReads = 0;
  for (let i = 0; i < 64; i++) {
    const version = i % 2 === 0 ? 1 : 2;
    const chain = i % 3 === 0 ? 'solana' : 'evm';
    const intent = makeIntent(rng, version, chain);
    const parsed = parseIntent(intent);
    assert.deepEqual(parsed, intent);
    assert.equal(Object.isFrozen(parsed), true);

    const payload = encodeIntentPayload(intent);
    assert.deepEqual(decodeIntentPayload(payload), parsed);

    const paddedJson = ` ${JSON.stringify(parsed)}`;
    assert.throws(
      () => decodeIntentPayload(encodeBase64url(utf8.encode(paddedJson))),
      IntentSchemaError,
    );

    const cut = rng.nextInt(0, payload.length - 1);
    assert.throws(() => decodeIntentPayload(payload.slice(0, cut)), IntentSchemaError);

    const trapped = structuredClone(intent);
    const key = rng.pick(Object.keys(trapped));
    Object.defineProperty(trapped, key, {
      enumerable: true,
      get() {
        getterReads++;
        return intent[key];
      },
    });
    assert.throws(() => parseIntent(trapped), IntentSchemaError);
  }
  assert.equal(getterReads, 0);
});

test('fuzz: recovery-reference export parsing and journal projection pagination', () => {
  const rng = createPrng(0x7ec07e);
  for (let i = 0; i < 32; i++) {
    const itemCount = rng.nextInt(1, 10);
    const recordIds = new Set();
    while (recordIds.size < itemCount) recordIds.add(rng.hex(16));
    const items = [...recordIds].map(recordId => {
      const chain = rng.nextInt(0, 1) === 0 ? 'evm' : 'solana';
      const storedState = rng.pick([
        'prepared',
        'broadcast-unknown',
        'pending',
        'confirmed',
        'finalized',
        'failed',
        'reorged',
        'expired',
        'replaced',
      ]);
      return {
        recordId,
        intentId: encodeBase64url(rng.bytes(32)),
        binding: {
          chain,
          networkId: chain === 'evm' ? 'local-evm' : 'local-sol',
          deploymentId: 'escrow-local-v1',
          tradeId: rng.hex(32),
        },
        account: chain === 'evm' ? rng.nonzeroAddress() : randomBase58(rng, 32),
        action: rng.pick(['approve', 'fund', 'release', 'refund']),
        storedState,
        chainReference: rng.nextInt(0, 1) === 0
          ? null
          : (chain === 'evm' ? `0x${rng.hex(32)}` : randomBase58(rng, 64)),
        nonce: chain === 'evm' && rng.nextInt(0, 1) === 1 ? rng.bigUint(U64_MAX).toString() : null,
      };
    });
    const doc = {
      format: 'p2p-offramp/offline-recovery-references/v1',
      authority: 'unverified-offline-reference',
      localSnapshotRevision: rng.nextInt(0, MAX_REVISION),
      items,
    };
    const encoded = utf8.encode(JSON.stringify(doc));
    assert.ok(encoded.byteLength <= MAX_RECOVERY_REFERENCE_EXPORT_BYTES);
    assert.deepEqual(parseRecoveryReferenceExportBytes(encoded), doc);

    assert.throws(() => parseRecoveryReferenceExportBytes(encoded.subarray(0, rng.nextInt(0, encoded.byteLength - 1))));
    if (items.length >= 2) {
      const dup = { ...doc, items: [items[0], items[0]] };
      assert.throws(() => parseRecoveryReferenceExportBytes(utf8.encode(JSON.stringify(dup))));
    }
  }

  const total = RECOVERY_REFERENCE_PAGE_SIZE + 17;
  const records = Array.from({ length: total }, (_, idx) => {
    const id = idx.toString(16).padStart(32, '0');
    if (idx % 5 === 0) return { id, kind: 'journal', schemaVersion: 2, payload: 'AAAA' };
    if (idx % 7 === 0) return { id, kind: 'journal', schemaVersion: 1, payload: 'invalid-payload' };
    return { id, kind: 'journal', schemaVersion: 1, payload: encodeIntentPayload(makeIntent(rng, 2, 'evm')) };
  });
  const page1 = projectRecoveryReferences(records, 0, 42);
  const page2 = projectRecoveryReferences(records, RECOVERY_REFERENCE_PAGE_SIZE, 42);
  assert.equal(page1.nextOffset, RECOVERY_REFERENCE_PAGE_SIZE);
  assert.equal(page2.nextOffset, null);
  assert.equal(page1.items.length + page1.unsupported, RECOVERY_REFERENCE_PAGE_SIZE);
  assert.equal(page2.items.length + page2.unsupported, 17);
  assert.deepEqual(parseRecoveryReferences(page1), page1);
  assert.deepEqual(parseRecoveryReferences(page2), page2);
  assert.throws(() => parseRecoveryReferenceExportBytes(new Uint8Array(MAX_RECOVERY_REFERENCE_EXPORT_BYTES + 1)));
});

test('fuzz: saved-review, trade-drafts, transport-selection, and runtime parsers roundtrip & fail closed', () => {
  const rng = createPrng(0x9a75e7);
  let getterReads = 0;

  for (let i = 0; i < 32; i++) {
    const source = rng.pick(['file', 'synthetic-sample']);
    const termsBytes = rng.bytes(rng.nextInt(1, 256));
    const savedPayload = encodeSavedReviewPayload(source, termsBytes);
    const parsedSaved = parseSavedReviewPayload(savedPayload, SAVED_REVIEW_SCHEMA_VERSION);
    assert.deepEqual(parsedSaved, { source, terms: termsBytes });
    assert.equal(parseSavedReviewPayload(savedPayload, 2), null);
    assert.equal(parseSavedReviewPayload(savedPayload.slice(0, -1), 1), null);

    const slotCount = rng.nextInt(0, MAX_TRADE_TEMPLATES);
    const slots = rng.shuffle([0, 1, 2, 3, 4, 5, 6, 7]).slice(0, slotCount).sort((a, b) => a - b);
    const templates = slots.map(slot => ({ slot, defaults: makeDraftDefaults(rng) }));
    const repeatDefaultSlot = slots.length > 0 && rng.nextInt(0, 1) === 1 ? rng.pick(slots) : null;
    const library = {
      format: TRADE_DRAFT_LIBRARY_FORMAT,
      version: 1,
      templates,
      repeatDefaultSlot,
    };
    const libPayload = encodeTradeDraftLibraryPayload(library);
    assert.deepEqual(decodeTradeDraftLibraryPayload(libPayload, TRADE_DRAFT_SCHEMA_VERSION), library);
    assert.throws(() => decodeTradeDraftLibraryPayload(libPayload, 2), ValidationError);

    const seller = rng.nonzeroAddress();
    let buyer = rng.nonzeroAddress();
    if (buyer === seller) buyer = `0x${seller.slice(2, 40)}${seller.endsWith('00') ? '01' : '00'}`;
    const draftInput = {
      ...makeDraftDefaults(rng),
      seller,
      buyer,
      paymentInstructions: `ref-${rng.nextInt(1, 10000)}`,
      acceptBeforeSeconds: rng.bigUint(U64_MAX).toString(),
      escrowExpirySeconds: rng.bigUint(U64_MAX).toString(),
    };
    assert.deepEqual(parseTradeDraftInput(draftInput), draftInput);
    assert.throws(() => parseTradeDraftInput({ ...draftInput, buyer: seller }), ValidationError);
    assert.deepEqual(
      parseTradeDraftChange({ kind: 'put-template', slot: rng.nextInt(0, 7), defaults: makeDraftDefaults(rng) }).kind,
      'put-template',
    );

    const allChannels = ['rpc', 'relay', 'map', 'proof', 'update'];
    const subset = rng.shuffle(allChannels).slice(0, rng.nextInt(0, allChannels.length));
    const gen = rng.nextInt(0, 1) === 0 ? MAX_TRANSPORT_SELECTION_GENERATION : rng.nextInt(0, 1_000_000);
    const sel = parseRuntimeTransportSelection({
      version: 1,
      mode: rng.pick(['ordinary', 'strict']),
      brokerGeneration: gen,
      brokeredChannels: subset,
    });
    assert.deepEqual(sel.brokeredChannels, allChannels.filter(c => subset.includes(c)));
    assert.deepEqual(
      parseRuntimeSelectTransportMode({
        mode: rng.pick(['ordinary', 'strict']),
        expectedBrokerGeneration: gen,
        ordinaryConsent: rng.nextInt(0, 1) === 1,
      }).expectedBrokerGeneration,
      gen,
    );
    assert.throws(
      () => parseRuntimeTransportSelection({ version: 1, mode: 'ordinary', brokerGeneration: -0, brokeredChannels: [] }),
      TransportSelectionValidationError,
    );

    const profileId = rng.hex(16);
    const recordId = rng.hex(16);
    const requestId = rng.nextInt(1, MAX_RUNTIME_SEQUENCE);
    const generation = rng.nextInt(0, MAX_RUNTIME_SEQUENCE);
    assert.deepEqual(
      parseRuntimeConfig({ version: 1, ReleaseEnabled: 0, connectOrigins: [] }),
      { version: 1, ReleaseEnabled: 0, connectOrigins: [] },
    );
    const favCmd = parseRuntimeCommand({
      version: 1,
      requestId,
      generation,
      operation: 'setReviewFavorite',
      profileId,
      recordId,
      favorite: rng.nextInt(0, 1) === 1,
      expectedRevision: rng.nextInt(0, MAX_REVISION),
    });
    assert.equal(favCmd.operation, 'setReviewFavorite');

    const status = parseRuntimeStatus({
      state: 'unlocked',
      handle: { id: encodeBase64url(rng.bytes(32)), generation, purpose: 'vault', profileId },
    }, generation);
    const msg = parseRuntimeMessage({
      version: 1,
      requestId,
      generation,
      operation: 'status',
      kind: 'response',
      result: { ok: true, value: status },
    });
    assert.equal(msg.result.ok, true);

    const trappedCmd = { version: 1, requestId, generation, operation: 'deleteTermsReview', profileId, recordId };
    Object.defineProperty(trappedCmd, 'recordId', {
      enumerable: true,
      get() {
        getterReads++;
        return recordId;
      },
    });
    assert.throws(() => parseRuntimeCommand(trappedCmd), RuntimeBoundaryError);
  }
  assert.equal(getterReads, 0);
  assert.equal(MAX_SAVED_REVIEW_BYTES, 64 * 1024);
});
