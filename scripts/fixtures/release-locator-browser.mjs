/** Native document/Worker verification of a retained public OpenSSL vector only. */
import { verifyRelease } from '../../packages/security/src/release-manifest.ts';
import { verifyReleaseLocator } from '../../packages/security/src/release-locator.ts';

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const arrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const uint8Fill = Uint8Array.prototype.fill;

const MAX_BYTES = 1024 * 1024;
const MAX_COLLECTION = 64;
const MAX_DEPTH = 12;
const MAX_KEYS = 128;

function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function assertNotProxy(value) {
  try {
    structuredClone(value);
  } catch {
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  }
}

function snapshotPlainData(value, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_DEPTH) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    return value;
  }
  if (typeof value !== 'object') throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  if (seen.has(value)) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  seen.add(value);
  try {
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len > MAX_BYTES || off + len > bufLen) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const out = new Uint8Array(len);
      out.set(new Uint8Array(buf, off, len));
      return out;
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length !== 0) {
        throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      }
      const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lenDesc || !('value' in lenDesc) || !Number.isInteger(lenDesc.value)
        || lenDesc.value < 0 || lenDesc.value > MAX_BYTES) {
        throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      }
      const len = lenDesc.value;
      if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const copy = new Array(len);
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
        copy[i] = snapshotPlainData(desc.value, depth + 1, seen);
      }
      return copy;
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    }
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > MAX_KEYS) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    const copy = {};
    for (const key of keys) {
      if (key === '__proto__') throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      copy[key] = snapshotPlainData(desc.value, depth + 1, seen);
    }
    return copy;
  } catch (error) {
    if (error instanceof Error && error.message === 'LOCATOR_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  } finally {
    seen.delete(value);
  }
}

function toBytes(value, allowEmpty = false) {
  let out;
  try {
    if (value === null || typeof value !== 'object') throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len > MAX_BYTES || (!allowEmpty && len === 0) || off + len > bufLen) {
        throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      }
      out = new Uint8Array(len);
      out.set(new Uint8Array(buf, off, len));
      return out;
    }
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    }
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lenDesc || !('value' in lenDesc) || !Number.isInteger(lenDesc.value)
      || lenDesc.value > MAX_BYTES || (!allowEmpty && lenDesc.value === 0)) {
      throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    }
    const len = lenDesc.value;
    if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      const byte = desc.value;
      if (typeof byte !== 'number' || !Number.isInteger(byte) || Object.is(byte, -0) || byte < 0 || byte > 255) {
        throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      }
      out[i] = byte;
    }
    return out;
  } catch (error) {
    if (out) try { uint8Fill.call(out, 0); } catch { /* ignore */ }
    if (error instanceof Error && error.message === 'LOCATOR_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  }
}

export async function runLocatorQualification(rawCorpus) {
  let checks = 0;
  const equal = (actual, expected) => { checks++; if (actual !== expected) throw new Error('LOCATOR_BROWSER_ORACLE'); };
  const subtle = globalThis.crypto?.subtle;
  if (globalThis.isSecureContext !== true || typeof subtle?.digest !== 'function'
    || typeof subtle?.importKey !== 'function' || typeof subtle?.verify !== 'function') {
    throw new Error('LOCATOR_BROWSER_NATIVE_CRYPTO_UNAVAILABLE');
  }
  if ('ethereum' in globalThis || 'solana' in globalThis) {
    throw new Error('LOCATOR_BROWSER_UNEXPECTED_WALLET');
  }
  let corpus;
  try {
    if (!isPlainObject(rawCorpus)) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    corpus = snapshotPlainData(rawCorpus);
    assertNotProxy(rawCorpus);
  } catch (error) {
    if (error instanceof Error && error.message === 'LOCATOR_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  }
  if (!isPlainObject(corpus.manifestEnvelope)
    || !isPlainObject(corpus.key)
    || !Array.isArray(corpus.assets) || corpus.assets.length === 0 || corpus.assets.length > MAX_COLLECTION
    || !isPlainObject(corpus.envelope)
    || !isPlainObject(corpus.dagPbEnvelope)
    || !isPlainObject(corpus.wrongDomainEnvelope)
    || !isPlainObject(corpus.derEnvelope)) {
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  }
  const raw = toBytes(corpus.locatorBytes);
  const archive = toBytes(corpus.archive);
  const manifestBytes = toBytes(corpus.manifestBytes);
  const dagPbBytes = toBytes(corpus.dagPbBytes);
  const parsedAssets = corpus.assets.map(a => {
    if (!isPlainObject(a) || typeof a.path !== 'string' || a.path.length === 0) {
      throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    }
    return { path: a.path, bytes: toBytes(a.bytes, true) };
  });

  const expectOk = result => {
    equal(result !== null && typeof result === 'object' && result.ok === true, true);
    return result.value;
  };
  const expectError = (result, code) => {
    equal(
      result !== null && typeof result === 'object' && result.ok === false
        && result.error !== null && typeof result.error === 'object' && result.error.code === code,
      true,
    );
  };

  let now = 1500;
  const options = { channel: 'fixture-beta', nowSeconds: () => now, assets: parsedAssets };
  const makeProof = () => verifyRelease(manifestBytes, corpus.manifestEnvelope, [corpus.key], 0, options);
  const releaseValue = expectOk(await makeProof());
  const check = (bytes = raw, env = corpus.envelope, proof = releaseValue, extra = {}) =>
    verifyReleaseLocator(bytes, env, proof, [corpus.key], extra);
  const resultValue = expectOk(await check(raw, corpus.envelope, releaseValue, { archiveBytes: archive }));
  equal(resultValue.archiveVerified, true); equal(resultValue.releaseEnabled, false); equal(resultValue.installationAllowed, false);
  equal(Object.isFrozen(resultValue.locator), true);
  equal(expectOk(await check()).archiveVerified, false);
  expectOk(await check(dagPbBytes, corpus.dagPbEnvelope));
  expectError(await check(raw, corpus.wrongDomainEnvelope), 'SIGNATURE_INVALID');
  expectError(await check(raw, corpus.derEnvelope), 'SIGNATURE_INVALID');
  expectError(await check(raw, corpus.envelope, structuredClone(releaseValue)), 'MANIFEST_UNSUPPORTED');
  expectError(await check(raw, corpus.envelope, { ...releaseValue }), 'MANIFEST_UNSUPPORTED');
  expectError(await check(raw, corpus.envelope, releaseValue, { archiveBytes: new Uint8Array([1]) }), 'ASSET_MISMATCH');
  expectError(await verifyReleaseLocator(raw, corpus.envelope, releaseValue, []), 'KEY_UNTRUSTED');
  const text = new TextDecoder().decode(raw), encode = value => new TextEncoder().encode(value);
  expectError(await check(encode(text + '\n')), 'MANIFEST_UNSUPPORTED');
  expectError(await check(encode(text.replace('"v":1', '"v":1,"v":1'))), 'MANIFEST_UNSUPPORTED');
  const cidV0 = JSON.parse(text); cidV0.cid = 'QmYwAPJzv5CZsnAzt8auVZRnGi2CZZpXtgSQCoU8trDWn9';
  expectError(await check(encode(JSON.stringify(cidV0))), 'MANIFEST_UNSUPPORTED');
  let getters = 0; const hostile = { ...corpus.envelope }; Object.defineProperty(hostile, 'signature', { get() { getters++; return ''; }, enumerable: true });
  expectError(await check(raw, hostile), 'MANIFEST_UNSUPPORTED'); equal(getters, 0);
  const controller = new AbortController(); controller.abort();
  expectError(await check(raw, corpus.envelope, releaseValue, { signal: controller.signal }), 'CANCELLED');
  expectError(await check(raw, corpus.envelope, releaseValue, { isCurrent: () => false }), 'CANCELLED');
  now = 2000; expectError(await check(), 'MANIFEST_EXPIRED');
  now = 1500; expectError(await check(), 'MANIFEST_EXPIRED');
  const earlierValue = expectOk(await makeProof()); now = 1499;
  expectError(await check(raw, corpus.envelope, earlierValue), 'UNAVAILABLE');
  return Object.freeze({ runtime: typeof document === 'undefined' ? 'dedicated-module-worker' : 'document', checks, locatorVerified: true,
    archiveVerified: true, profile: 'cidv1-base32lower-raw-or-dagpb-sha2-256', releaseEnabled: false, installationAllowed: false });
}
