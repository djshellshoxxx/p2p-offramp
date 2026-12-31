/** Fixture-only oracle: runs in Node against the ACTUAL encrypted IndexedDB row before the proxy forwards a send. */
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { types } from 'node:util';
import { decodeBase64url, parseStrictJsonBytes, sameBinding } from '../../packages/schemas/index.ts';
import { hasTerminalLabel, parseSolanaIntent, verifyIntentForTrade } from '../../packages/chain-solana/src/intent.ts';
import { parseReservationEntries } from '../../packages/chain-solana/src/reservation.ts';
import { bindTrade, parseSolanaBinding } from '../../packages/chain-solana/src/bind.ts';
import { parseRecoveryDocument } from '../../packages/chain-solana/src/recovery.ts';
import { base58Encode, decodeKey } from '../../contracts/solana/vectors/derive.mjs';
import { decodeSolanaFundingProposalRecord, SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT }
  from '../../apps/web/src/solana-localnet/funding-proposal.ts';

const NativeAssertionError = assert.AssertionError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const jsonStringify = JSON.stringify;
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const setHas = Function.prototype.call.bind(Set.prototype.has);
const setAdd = Function.prototype.call.bind(Set.prototype.add);
const NativeUint8Array = Uint8Array;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer').get);
const typedArrayByteOffsetGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const bufferFrom = Buffer.from.bind(Buffer);
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const NativePromise = Promise;
const promiseProto = Promise.prototype;
const isProxy = types.isProxy;
const isSet = types.isSet;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const HEX32_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ZERO32 = '0'.repeat(32);
const ED25519_SPKI_PREFIX = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
const MAX_RECORDS = 10000;

function assertOk(cond, message) {
  if (!cond) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = false;
    opts.expected = true;
    opts.operator = '==';
    throw new NativeAssertionError(opts);
  }
}

function assertEqual(actual, expected, message) {
  if (!objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = actual;
    opts.expected = expected;
    opts.operator = 'strictEqual';
    throw new NativeAssertionError(opts);
  }
}

function assertNotEqual(actual, expected, message) {
  if (objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = actual;
    opts.expected = expected;
    opts.operator = 'notStrictEqual';
    throw new NativeAssertionError(opts);
  }
}

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function shieldNonThenable(obj) {
  const desc = objectCreate(null);
  desc.value = undefined;
  desc.writable = true;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(obj, 'then', desc);
  return obj;
}

function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function isDenseNonProxyArray(value, maxLen = MAX_RECORDS) {
  if (!arrayIsArray(value) || isProxy(value) || objectGetPrototypeOf(value) !== arrayPrototype) return false;
  const len = value.length;
  if (!numberIsSafeInteger(len) || len < 0 || len > maxLen) return false;
  for (let i = 0; i < len; i++) {
    if (!isDataDesc(objectGetOwnPropertyDescriptor(value, i))) return false;
  }
  return true;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function assertExactOwnKeys(obj, expectedKeys) {
  assertOk(isPlainNonProxy(obj), 'expected a non-Proxy plain object');
  const keys = reflectOwnKeys(obj);
  assertEqual(keys.length, expectedKeys.length, 'unexpected object key count');
  const allowed = objectCreate(null);
  for (let i = 0; i < expectedKeys.length; i++) allowed[expectedKeys[i]] = true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    assertOk(typeof k === 'string' && allowed[k] === true, 'unexpected object key');
    const desc = objectGetOwnPropertyDescriptor(obj, k);
    assertOk(isDataDesc(desc) && desc.enumerable, 'object key must be own enumerable data');
  }
}

function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      const desc = objectCreate(null);
      desc.value = NativePromise;
      desc.writable = false;
      desc.enumerable = false;
      desc.configurable = true;
      objectDefineProperty(p, 'constructor', desc);
    }
  }
  return p;
}

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
}

function freezePrivateRecordSnapshot(record) {
  assertExactOwnKeys(record, ['id', 'kind', 'schemaVersion', 'payload']);
  const snap = {};
  def(snap, 'id', ownData(record, 'id'));
  def(snap, 'kind', ownData(record, 'kind'));
  def(snap, 'schemaVersion', ownData(record, 'schemaVersion'));
  def(snap, 'payload', ownData(record, 'payload'));
  return objectFreeze(snap);
}

function assertValidProfileId(profileId) {
  assertOk(typeof profileId === 'string' && regExpExec(HEX32_RE, profileId) !== null, 'profileId must be 32 lowercase hex characters');
  assertNotEqual(profileId, ZERO32, 'profileId must be non-zero');
}

function readPins(pins) {
  assertOk(isPlainNonProxy(pins), 'pins must be a non-Proxy plain object');
  const genesisHash = ownData(pins, 'genesisHash');
  const programId = ownData(pins, 'programId');
  const programDataSha256 = ownData(pins, 'programDataSha256');
  assertOk(typeof genesisHash === 'string' && genesisHash.length > 0, 'pins.genesisHash must be a non-empty string');
  assertOk(typeof programId === 'string' && programId.length > 0, 'pins.programId must be a non-empty string');
  assertOk(typeof programDataSha256 === 'string' && regExpExec(HEX64_RE, programDataSha256) !== null, 'pins.programDataSha256 must be 64 lowercase hex characters');
  const out = {};
  def(out, 'genesisHash', genesisHash);
  def(out, 'programId', programId);
  def(out, 'programDataSha256', programDataSha256);
  return out;
}

function parseWire(base64Wire) {
  assertEqual(typeof base64Wire, 'string');
  assertOk(base64Wire.length > 0 && base64Wire.length <= 1644 && base64Wire.length % 4 === 0 && regExpExec(BASE64_RE, base64Wire) !== null);
  const wire = bufferFrom(base64Wire, 'base64');
  assertEqual(bufferToString(wire, 'base64'), base64Wire);
  const wireLen = typedArrayByteLengthGet(wire);
  assertOk(wireLen <= 1232 && wireLen > 100);
  assertEqual(wire[0], 1, 'one legacy signature');
  const signatureBytes = new NativeUint8Array(64);
  for (let i = 0; i < 64; i++) signatureBytes[i] = wire[1 + i];
  const msgLen = wireLen - 65;
  const message = new NativeUint8Array(msgLen);
  for (let i = 0; i < msgLen; i++) message[i] = wire[65 + i];
  const signature = base58Encode(signatureBytes);
  const messageBase64 = bufferToString(bufferFrom(typedArrayBufferGet(message), typedArrayByteOffsetGet(message), msgLen), 'base64');
  return { signatureBytes, message, signature, messageBase64 };
}

function verifyEd25519Signature(feePayer, message, signatureBytes, label) {
  const keyBytes = decodeKey(feePayer);
  assertOk(isUint8Array(keyBytes) && !isProxy(keyBytes) && typedArrayByteLengthGet(keyBytes) === 32, 'feePayer must decode to 32 bytes');
  const spki = new NativeUint8Array(44);
  for (let i = 0; i < 12; i++) spki[i] = ED25519_SPKI_PREFIX[i];
  for (let i = 0; i < 32; i++) spki[12 + i] = keyBytes[i];
  const keyOpts = objectCreate(null);
  keyOpts.key = spki;
  keyOpts.type = 'spki';
  keyOpts.format = 'der';
  const publicKey = createPublicKey(keyOpts);
  assertEqual(verify(null, message, publicKey, signatureBytes), true, label);
}

function findExactMarker(intents, signature, messageBase64) {
  assertOk(isDenseNonProxyArray(intents), 'intents must be a dense non-Proxy array');
  let matched = null;
  let matchCount = 0;
  for (let i = 0; i < intents.length; i++) {
    const record = ownData(intents, i);
    assertOk(isPlainNonProxy(record), 'intent record must be a non-Proxy plain object');
    if (ownData(record, 'state') === 'sendMarked'
      && ownData(record, 'signature') === signature
      && ownData(record, 'message') === messageBase64) {
      matched = record;
      matchCount++;
    }
  }
  assertEqual(matchCount, 1, 'exactly one durable marker precedes these exact signed bytes');
  return parseSolanaIntent(matched);
}

export function readSolanaVaultRecords(snapshot) {
  assertOk(isPlainNonProxy(snapshot), 'snapshot must be a non-Proxy plain object');
  const records = ownData(snapshot, 'records');
  assertOk(isDenseNonProxyArray(records), 'snapshot.records must be a dense non-Proxy array');
  const intents = [];
  const documents = [];
  let intentIdx = 0;
  let docIdx = 0;
  const seenRecordIds = objectCreate(null);
  const seenIntentIds = objectCreate(null);
  for (let i = 0; i < records.length; i++) {
    const record = ownData(records, i);
    assertOk(isPlainNonProxy(record), 'snapshot record must be a non-Proxy plain object');
    const id = ownData(record, 'id');
    const kind = ownData(record, 'kind');
    assertOk(typeof id === 'string' && id.length > 0, 'record.id must be a non-empty string');
    assertOk(seenRecordIds[id] !== true, 'duplicate record id in snapshot');
    seenRecordIds[id] = true;
    if (kind !== 'journal' && kind !== 'trade') continue;
    assertExactOwnKeys(record, ['kind', 'schemaVersion', 'id', 'payload']);
    const payload = ownData(record, 'payload');
    const raw = parseStrictJsonBytes(decodeBase64url(payload, 1, 262144), 262144);
    assertOk(isPlainNonProxy(raw), 'record payload must decode to a plain object');
    if (kind === 'journal') {
      const version = ownData(record, 'schemaVersion');
      assertOk(version === 1 || version === 2);
      assertExactOwnKeys(raw, ['format', 'binding', 'revision', version === 1 ? 'records' : 'entries']);
      const rawBinding = ownData(raw, 'binding');
      const binding = parseSolanaBinding(rawBinding);
      const locator = 'p2p-offramp/solana/vault-journal/v1';
      assertEqual(ownData(raw, 'format'), version === 1 ? locator : 'p2p-offramp/solana/vault-journal/v2');
      // The v1 namespace is permanent. Migration must replace the same row.
      const expectedId = stringSlice(createHash('sha256').update(jsonStringify([locator, binding.chain,
        binding.networkId, binding.deploymentId, binding.tradeId])).digest('hex'), 0, 32);
      assertEqual(id, expectedId);
      if (version === 2) {
        const entries = parseReservationEntries(ownData(raw, 'entries'), binding, ownData(raw, 'revision'));
        for (let j = 0; j < entries.length; j++) {
          const intent = entries[j].intent;
          assertOk(seenIntentIds[intent.intentId] !== true, 'duplicate intentId across vault journals');
          seenIntentIds[intent.intentId] = true;
          def(intents, intentIdx++, intent);
        }
        continue;
      }
      const rawRecords = ownData(raw, 'records');
      assertOk(isDenseNonProxyArray(rawRecords, 32) && rawRecords.length > 0 && rawRecords.length <= 32);
      const revision = ownData(raw, 'revision');
      assertOk(numberIsSafeInteger(revision) && revision >= rawRecords.length);
      let previous = '';
      let open = 0;
      for (let j = 0; j < rawRecords.length; j++) {
        const intent = parseSolanaIntent(ownData(rawRecords, j));
        assertEqual(sameBinding(binding, intent.binding), true);
        assertOk(intent.intentId > previous);
        previous = intent.intentId;
        if (!hasTerminalLabel(intent)) assertOk(++open <= 1);
        assertOk(seenIntentIds[intent.intentId] !== true, 'duplicate intentId across vault journals');
        seenIntentIds[intent.intentId] = true;
        def(intents, intentIdx++, intent);
      }
    } else {
      assertEqual(ownData(record, 'schemaVersion'), 1);
      assertExactOwnKeys(raw, ['format', 'document', 'originProfileId', 'role']);
      const format = ownData(raw, 'format');
      assertEqual(format, 'p2p-offramp/solana-local-recovery/v1');
      const document = parseRecoveryDocument(ownData(raw, 'document'));
      const expectedId = stringSlice(createHash('sha256').update(`${format}\0${document.termsHash}`).digest('hex'), 0, 32);
      assertEqual(id, expectedId);
      const originProfileId = ownData(raw, 'originProfileId');
      assertValidProfileId(originProfileId);
      const role = ownData(raw, 'role');
      assertOk(role === 'seller' || role === 'buyer');
      const docEntry = {};
      def(docEntry, 'document', document);
      def(docEntry, 'role', role);
      def(docEntry, 'originProfileId', originProfileId);
      def(documents, docIdx++, docEntry);
    }
  }
  const out = {};
  def(out, 'intents', intents);
  def(out, 'documents', documents);
  return out;
}

/** Validate proposal records separately from both exact journal formats. */
export function readSolanaBrowserVaultRecords(snapshot) {
  return pinPromiseCtor((async () => {
    assertOk(isPlainNonProxy(snapshot), 'snapshot must be a non-Proxy plain object');
    const sourceRecords = ownData(snapshot, 'records');
    assertOk(isDenseNonProxyArray(sourceRecords), 'snapshot.records must be a dense non-Proxy array');
    const records = [];
    const proposalSnapshots = [];
    let recIdx = 0;
    let propSnapIdx = 0;
    const seenAllRecordIds = objectCreate(null);
    // Synchronously validate, deduplicate and snapshot all records before the first await (no array-truncation TOCTOU).
    for (let i = 0; i < sourceRecords.length; i++) {
      const record = ownData(sourceRecords, i);
      assertOk(isPlainNonProxy(record), 'snapshot record must be a non-Proxy plain object');
      const id = ownData(record, 'id');
      assertOk(typeof id === 'string' && id.length > 0, 'record.id must be a non-empty string');
      assertOk(seenAllRecordIds[id] !== true, 'duplicate record id in browser snapshot');
      seenAllRecordIds[id] = true;
      if (ownData(record, 'kind') === 'trade') {
        assertExactOwnKeys(record, ['id', 'kind', 'schemaVersion', 'payload']);
        const raw = parseStrictJsonBytes(decodeBase64url(ownData(record, 'payload'), 1, 262144), 262144);
        assertOk(isPlainNonProxy(raw), 'trade payload must decode to a plain object');
        if (ownData(raw, 'format') === SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT) {
          def(proposalSnapshots, propSnapIdx++, freezePrivateRecordSnapshot(record));
          continue;
        }
      }
      def(records, recIdx++, record);
    }
    const vaultInput = {};
    def(vaultInput, 'records', records);
    const parsed = readSolanaVaultRecords(vaultInput);
    const proposals = [];
    for (let i = 0; i < proposalSnapshots.length; i++) {
      const retained = proposalSnapshots[i];
      const decodedPromise = pinPromiseCtor(decodeSolanaFundingProposalRecord(retained));
      assertOk(isSafeNativePromise(decodedPromise), 'proposal decode must return native promise');
      const value = await decodedPromise;
      assertOk(isPlainNonProxy(value), 'decoded proposal must be a non-Proxy plain object');
      const propEntry = {};
      def(propEntry, 'record', retained);
      def(propEntry, 'value', value);
      def(proposals, i, propEntry);
    }
    const out = {};
    def(out, 'intents', parsed.intents);
    def(out, 'documents', parsed.documents);
    def(out, 'proposals', proposals);
    return shieldNonThenable(out);
  })());
}

export function assertSolanaSendMarked(intents, base64Wire, profileId, pins, seenSignatures) {
  assertValidProfileId(profileId);
  const safePins = readPins(pins);
  assertOk(isSet(seenSignatures) && !isProxy(seenSignatures), 'seenSignatures must be a non-Proxy Set');
  const { signatureBytes, message, signature, messageBase64 } = parseWire(base64Wire);
  const marker = findExactMarker(intents, signature, messageBase64);
  assertEqual(marker.originProfileId, profileId, 'the current profile owns the new physical broadcast');
  assertEqual(marker.genesisHash, safePins.genesisHash);
  assertEqual(marker.programId, safePins.programId);
  assertEqual(marker.programDataSha256, safePins.programDataSha256);
  assertOk(numberIsSafeInteger(marker.createdAt) && marker.createdAt >= 0);
  assertOk(numberIsSafeInteger(marker.sendMarkedAt) && marker.sendMarkedAt >= marker.createdAt && marker.sendMarkedAt <= marker.updatedAt);
  assertEqual(marker.outcome, null);
  assertOk(marker.action === 'release' || marker.action === 'refund' || marker.action === 'payout', 'browser never funds');
  // Node's independent OpenSSL Ed25519 implementation verifies the actual physical wire, not a UI projection.
  verifyEd25519Signature(marker.feePayer, message, signatureBytes, 'physical transaction has the recorded role signature');
  assertEqual(setHas(seenSignatures, signature), false, 'one physical attempt per signed transaction; no retries or resends');
  setAdd(seenSignatures, signature);
  const out = {};
  def(out, 'intentId', marker.intentId);
  def(out, 'tradeId', marker.binding.tradeId);
  def(out, 'action', marker.action);
  def(out, 'signature', signature);
  def(out, 'profileId', profileId);
  def(out, 'originProfileId', marker.originProfileId);
  def(out, 'durableState', marker.state);
  def(out, 'sendMarkedAt', marker.sendMarkedAt);
  def(out, 'messageSha256', createHash('sha256').update(message).digest('hex'));
  def(out, 'replacementOf', marker.replacementOf);
  return out;
}

/** Separate fixed funding proof. A retained proposal is required; an exit marker never enters this path. */
export function assertSolanaFundingSendMarked(intents, proposals, base64Wire, profileId, pins, config, seenSignatures) {
  return pinPromiseCtor((async () => {
    assertValidProfileId(profileId);
    const safePins = readPins(pins);
    assertOk(isSet(seenSignatures) && !isProxy(seenSignatures), 'seenSignatures must be a non-Proxy Set');
    assertOk(isDenseNonProxyArray(proposals), 'proposals must be a dense non-Proxy array');
    assertOk(isPlainNonProxy(config), 'config must be a non-Proxy plain object');
    const { signatureBytes, message, signature, messageBase64 } = parseWire(base64Wire);
    const marker = findExactMarker(intents, signature, messageBase64);
    assertEqual(marker.originProfileId, profileId, 'the current profile owns the new physical broadcast');
    assertEqual(marker.genesisHash, safePins.genesisHash);
    assertEqual(marker.programId, safePins.programId);
    assertEqual(marker.programDataSha256, safePins.programDataSha256);
    assertEqual(marker.action, 'fund');
    assertEqual(marker.role, 'seller');
    assertEqual(marker.expectedEscrowState, 'absent');
    assertEqual(marker.outcome, null);
    assertOk(numberIsSafeInteger(marker.createdAt) && marker.createdAt >= 0);
    assertOk(numberIsSafeInteger(marker.sendMarkedAt) && marker.sendMarkedAt >= marker.createdAt && marker.sendMarkedAt <= marker.updatedAt);

    // Synchronously snapshot all proposal records and config fields before the first await (no array-truncation or config mutation TOCTOU).
    const proposalSnapshots = [];
    for (let i = 0; i < proposals.length; i++) {
      const entry = ownData(proposals, i);
      assertOk(isPlainNonProxy(entry), 'proposal entry must be a non-Proxy plain object');
      const retained = freezePrivateRecordSnapshot(ownData(entry, 'record'));
      def(proposalSnapshots, i, retained);
    }

    assertEqual(ownData(config, 'ReleaseEnabled'), 0);
    const network = ownData(config, 'network');
    assertOk(isPlainNonProxy(network), 'config.network must be a non-Proxy plain object');
    const deployments = ownData(network, 'deployments');
    assertOk(isDenseNonProxyArray(deployments, 1) && deployments.length === 1, 'network.deployments must contain exactly one deployment');
    const assets = ownData(network, 'assets');
    assertOk(isDenseNonProxyArray(assets, 1) && assets.length === 1, 'network.assets must contain exactly one asset');
    const deployment = ownData(deployments, 0);
    const asset = ownData(assets, 0);
    assertOk(isPlainNonProxy(deployment) && isPlainNonProxy(asset), 'deployment and asset must be non-Proxy plain objects');
    const runtime = ownData(deployment, 'runtime');
    assertOk(isPlainNonProxy(runtime), 'deployment.runtime must be a non-Proxy plain object');
    const configMargins = ownData(config, 'margins');
    assertExactOwnKeys(configMargins, ['submitMarginSeconds', 'releaseMarginSeconds']);
    const registry = ownData(config, 'registry');
    assertOk(typeof registry === 'object' && registry !== null && !isProxy(registry), 'config.registry must be a non-Proxy object');

    const networkEnvironment = ownData(network, 'environment');
    const networkChain = ownData(network, 'chain');
    const networkGenesisHash = ownData(network, 'genesisHash');
    const networkId = ownData(network, 'id');
    const deploymentId = ownData(deployment, 'id');
    const deploymentAddress = ownData(deployment, 'address');
    const deploymentArtifactSha256 = ownData(deployment, 'artifactSha256');
    const runtimeKind = ownData(runtime, 'kind');
    const runtimeProgramDataSha256 = ownData(runtime, 'programDataSha256');
    const runtimeUpgradeAuthority = ownData(runtime, 'upgradeAuthority');
    const assetId = ownData(asset, 'id');
    const assetKind = ownData(asset, 'kind');
    const assetAddress = ownData(asset, 'address');
    const assetDecimals = ownData(asset, 'decimals');
    const configRegistrySha256 = ownData(config, 'registrySha256');
    const configRpcUrl = ownData(config, 'rpcUrl');
    const configSubmitMargin = ownData(configMargins, 'submitMarginSeconds');
    const configReleaseMargin = ownData(configMargins, 'releaseMarginSeconds');

    assertEqual(networkEnvironment, 'local');
    assertEqual(networkChain, 'solana');
    assertEqual(networkGenesisHash, safePins.genesisHash);
    assertEqual(deploymentAddress, safePins.programId);
    assertEqual(runtimeKind, 'solana-program');
    assertEqual(runtimeProgramDataSha256, safePins.programDataSha256);
    assertEqual(runtimeUpgradeAuthority, null);
    assertEqual(assetKind, 'native');
    assertEqual(assetAddress, null);
    assertEqual(assetDecimals, 9);

    // Re-decode frozen record snapshots, rather than accepting a caller's cached display projection or mutable record.
    let matchedProposal = null;
    let matchedCount = 0;
    for (let i = 0; i < proposalSnapshots.length; i++) {
      const retained = proposalSnapshots[i];
      const recordId = ownData(retained, 'id');
      const decodedPromise = pinPromiseCtor(decodeSolanaFundingProposalRecord(retained));
      assertOk(isSafeNativePromise(decodedPromise), 'proposal decode must return native promise');
      const value = await decodedPromise;
      assertOk(isPlainNonProxy(value), 'decoded proposal must be a non-Proxy plain object');
      if (sameBinding(value.binding, marker.binding)) {
        matchedProposal = { recordId, value };
        matchedCount++;
      }
    }
    assertEqual(matchedCount, 1, 'one saved proposal matches the complete physical-send binding');

    const proposal = matchedProposal;
    assertEqual(proposal.value.binding.networkId, networkId);
    assertEqual(proposal.value.binding.deploymentId, deploymentId);

    const propConfig = proposal.value.configuration;
    assertExactOwnKeys(propConfig, ['registrySha256', 'programDataSha256', 'artifactSha256', 'assetId', 'rpcUrl', 'margins']);
    assertEqual(ownData(propConfig, 'registrySha256'), configRegistrySha256);
    assertEqual(ownData(propConfig, 'programDataSha256'), safePins.programDataSha256);
    assertEqual(ownData(propConfig, 'artifactSha256'), deploymentArtifactSha256);
    assertEqual(ownData(propConfig, 'assetId'), assetId);
    assertEqual(ownData(propConfig, 'rpcUrl'), configRpcUrl);
    const propMargins = ownData(propConfig, 'margins');
    assertExactOwnKeys(propMargins, ['submitMarginSeconds', 'releaseMarginSeconds']);
    assertEqual(ownData(propMargins, 'submitMarginSeconds'), configSubmitMargin);
    assertEqual(ownData(propMargins, 'releaseMarginSeconds'), configReleaseMargin);

    assertEqual(proposal.value.role, 'seller');
    assertEqual(proposal.value.proposal.terms.assetKind, 'native');

    const trade = bindTrade(registry, proposal.value.binding, proposal.value.proposal.terms);
    assertEqual(marker.feePayer, trade.terms.seller);
    assertEqual(marker.escrow, trade.escrow.address);
    verifyIntentForTrade(marker, trade); // Maintained recipe checks every fixed term and account in the exact message.
    // Node/OpenSSL independently verifies the physical wire after maintained parsing and recipe validation.
    verifyEd25519Signature(marker.feePayer, message, signatureBytes, 'physical funding transaction has the recorded seller signature');
    assertEqual(setHas(seenSignatures, signature), false, 'one physical attempt per signed transaction; no retries or resends');
    setAdd(seenSignatures, signature); // A refused proposal, recipe, pin or signature proof never consumes this slot.

    const out = {};
    def(out, 'intentId', marker.intentId);
    def(out, 'tradeId', marker.binding.tradeId);
    def(out, 'action', marker.action);
    def(out, 'signature', signature);
    def(out, 'profileId', profileId);
    def(out, 'originProfileId', marker.originProfileId);
    def(out, 'durableState', marker.state);
    def(out, 'sendMarkedAt', marker.sendMarkedAt);
    def(out, 'messageSha256', createHash('sha256').update(message).digest('hex'));
    def(out, 'replacementOf', marker.replacementOf);
    def(out, 'proposalId', proposal.recordId);
    def(out, 'proposalOriginProfileId', proposal.value.originProfileId);
    return shieldNonThenable(out);
  })());
}
