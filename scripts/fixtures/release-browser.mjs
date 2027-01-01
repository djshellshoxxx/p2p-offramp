/** Private public-data G15 qualification entry, outside the emitted app. No signing or wallet. */
import { verifyRelease, createReleaseRegistry } from '../../packages/security/src/release-manifest.ts';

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
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  }
}

function snapshotPlainData(value, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_DEPTH) throw new Error('G15_BROWSER_INVALID_CORPUS');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error('G15_BROWSER_INVALID_CORPUS');
    return value;
  }
  if (typeof value !== 'object') throw new Error('G15_BROWSER_INVALID_CORPUS');
  if (seen.has(value)) throw new Error('G15_BROWSER_INVALID_CORPUS');
  seen.add(value);
  try {
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('G15_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len > MAX_BYTES || off + len > bufLen) throw new Error('G15_BROWSER_INVALID_CORPUS');
      const out = new Uint8Array(len);
      out.set(new Uint8Array(buf, off, len));
      return out;
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length !== 0) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lenDesc || !('value' in lenDesc) || !Number.isInteger(lenDesc.value)
        || lenDesc.value < 0 || lenDesc.value > MAX_BYTES) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      const len = lenDesc.value;
      if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error('G15_BROWSER_INVALID_CORPUS');
      const copy = new Array(len);
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G15_BROWSER_INVALID_CORPUS');
        copy[i] = snapshotPlainData(desc.value, depth + 1, seen);
      }
      return copy;
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > MAX_KEYS) throw new Error('G15_BROWSER_INVALID_CORPUS');
    const copy = {};
    for (const key of keys) {
      if (key === '__proto__') throw new Error('G15_BROWSER_INVALID_CORPUS');
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G15_BROWSER_INVALID_CORPUS');
      copy[key] = snapshotPlainData(desc.value, depth + 1, seen);
    }
    return copy;
  } catch (error) {
    if (error instanceof Error && error.message === 'G15_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  } finally {
    seen.delete(value);
  }
}

function toBytes(value, allowEmpty = false) {
  let out;
  try {
    if (value === null || typeof value !== 'object') throw new Error('G15_BROWSER_INVALID_CORPUS');
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('G15_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len > MAX_BYTES || (!allowEmpty && len === 0) || off + len > bufLen) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      out = new Uint8Array(len);
      out.set(new Uint8Array(buf, off, len));
      return out;
    }
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lenDesc || !('value' in lenDesc) || !Number.isInteger(lenDesc.value)
      || lenDesc.value > MAX_BYTES || (!allowEmpty && lenDesc.value === 0)) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    const len = lenDesc.value;
    if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error('G15_BROWSER_INVALID_CORPUS');
    out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G15_BROWSER_INVALID_CORPUS');
      const byte = desc.value;
      if (typeof byte !== 'number' || !Number.isInteger(byte) || Object.is(byte, -0) || byte < 0 || byte > 255) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      out[i] = byte;
    }
    return out;
  } catch (error) {
    if (out) try { uint8Fill.call(out, 0); } catch { /* ignore */ }
    if (error instanceof Error && error.message === 'G15_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  }
}

export async function runReleaseQualification(rawCorpus) {
  let assertions = 0;
  const check = (condition, code) => { assertions++; if (!condition) throw new Error('G15_BROWSER_' + code); };
  const equal = (value, expected) => { assertions++; if (value !== expected) throw new Error('G15_BROWSER_ORACLE'); };
  const subtle = globalThis.crypto?.subtle;
  check(
    globalThis.isSecureContext === true
      && typeof subtle?.digest === 'function'
      && typeof subtle?.importKey === 'function'
      && typeof subtle?.verify === 'function',
    'NATIVE_CRYPTO_UNAVAILABLE',
  );
  check(!('ethereum' in globalThis) && !('solana' in globalThis), 'UNEXPECTED_WALLET');

  const fromHex = (hex, expectedBytes) => {
    if (typeof hex !== 'string' || hex.length !== expectedBytes * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error('G15_BROWSER_INVALID_HEX');
    }
    const out = new Uint8Array(expectedBytes);
    for (let i = 0; i < expectedBytes; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  const base64 = bytes => {
    if (!(bytes instanceof Uint8Array)) throw new Error('G15_BROWSER_INVALID_CORPUS');
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    return btoa(chunks.join('')).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  };
  const validateSource = source => {
    if (!isPlainObject(source) || !isPlainObject(source.envelope)
      || !Array.isArray(source.keys) || source.keys.length === 0 || source.keys.length > MAX_COLLECTION
      || !Array.isArray(source.assets) || source.assets.length === 0 || source.assets.length > MAX_COLLECTION) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    for (const k of source.keys) {
      if (!isPlainObject(k)) throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    toBytes(source.manifestBytes, false);
    for (const asset of source.assets) {
      if (!isPlainObject(asset) || typeof asset.path !== 'string' || asset.path.length === 0) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      toBytes(asset.bytes, true);
    }
  };

  let corpus;
  try {
    if (!isPlainObject(rawCorpus)) throw new Error('G15_BROWSER_INVALID_CORPUS');
    corpus = snapshotPlainData(rawCorpus);
    assertNotProxy(rawCorpus);
  } catch (error) {
    if (error instanceof Error && error.message === 'G15_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  }

  if (!isPlainObject(corpus.publicVector)
    || typeof corpus.publicVector.message !== 'string'
    || typeof corpus.channel !== 'string' || corpus.channel.length === 0
    || !isPlainObject(corpus.wrongDomainEnvelope)
    || !isPlainObject(corpus.registry)
    || typeof corpus.registry.registryPath !== 'string' || corpus.registry.registryPath.length === 0) {
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  }
  validateSource(corpus);
  validateSource(corpus.registry);
  const rawRegistry = toBytes(corpus.registry.registryBytes, false);

  const vector = corpus.publicVector;
  const vecX = fromHex(vector.x, 32);
  const vecY = fromHex(vector.y, 32);
  const vecSig = fromHex(vector.signature, 64);
  const key = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: base64(vecX), y: base64(vecY), key_ops: ['verify'], ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  equal(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, vecSig, new TextEncoder().encode(vector.message)), true);
  equal(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, vecSig, new TextEncoder().encode(vector.message + '!')), false);
  const fresh = (source = corpus) => ({ bytes: toBytes(source.manifestBytes, false), envelope: structuredClone(source.envelope), keys: structuredClone(source.keys),
    assets: source.assets.map(asset => ({ path: asset.path, bytes: toBytes(asset.bytes, true) })) });
  const checkVerify = (f, overrides = {}, highest = 0) => verifyRelease(f.bytes, f.envelope, f.keys, highest,
    { channel: corpus.channel, assets: f.assets, nowSeconds: () => 1500, ...overrides });
  const refused = (result, code) => {
    equal(result !== null && typeof result === 'object' && result.ok === false, true);
    equal(result.error !== null && typeof result.error === 'object' && result.error.code === code, true);
  };
  const success = await checkVerify(fresh()); equal(success?.ok, true); equal(success.value.manifestSha256, corpus.envelope.manifestSha256);
  equal(success.value.assetsVerified, true); equal(success.value.releaseEnabled, false); equal(success.value.deploymentsVerified, false);
  equal(Object.isFrozen(success.value.manifest.assets[0]), true); equal(success.value.manifest.assets[0].bytes, 4);
  const wrong = fresh(); wrong.keys = []; refused(await checkVerify(wrong), 'KEY_UNTRUSTED');
  const badSig = fresh(); badSig.envelope.signature += '='; refused(await checkVerify(badSig), 'SIGNATURE_INVALID');
  const badDomain = fresh(); badDomain.envelope = structuredClone(corpus.wrongDomainEnvelope); refused(await checkVerify(badDomain), 'SIGNATURE_INVALID');
  const modified = fresh(); modified.assets[0].bytes[0] ^= 1; refused(await checkVerify(modified), 'ASSET_MISMATCH');
  const omitted = fresh(); omitted.assets.shift(); refused(await checkVerify(omitted), 'ASSET_MISMATCH');
  const unlisted = fresh(); unlisted.assets.push({ path: 'extra.js', bytes: new Uint8Array() }); refused(await checkVerify(unlisted), 'ASSET_MISMATCH');
  const noncanonical = fresh(); noncanonical.bytes = new Uint8Array([...noncanonical.bytes, 10]); refused(await checkVerify(noncanonical), 'MANIFEST_UNSUPPORTED');
  refused(await checkVerify(fresh(), { nowSeconds: () => 2000 }), 'MANIFEST_EXPIRED');
  refused(await checkVerify(fresh(), {}, 2), 'RELEASE_ROLLBACK');
  equal((await checkVerify(fresh(), { installedManifestSha256: corpus.envelope.manifestSha256 }, 2))?.ok, true);
  const abort = new AbortController(); abort.abort(); refused(await checkVerify(fresh(), { signal: abort.signal }), 'CANCELLED');
  refused(await checkVerify(fresh(), { isCurrent: () => false }), 'CANCELLED');
  const pendingInput = fresh(), before = Array.from(pendingInput.bytes), pending = checkVerify(pendingInput);
  pendingInput.bytes.fill(0); pendingInput.assets[0].bytes.fill(0); pendingInput.keys[0].x = '';
  equal((await pending)?.ok, true); equal(before[0], corpus.manifestBytes[0]);
  const controller = new AbortController(), cancelled = checkVerify(fresh(), { signal: controller.signal }); controller.abort();
  refused(await cancelled, 'CANCELLED');
  // A structured-cloned projection is correlation/display data, never the verification capability.
  const registryInput = fresh(corpus.registry); let current = true;
  const registryProof = await checkVerify(registryInput, { isCurrent: () => current }); equal(registryProof?.ok, true);
  const registryPath = corpus.registry.registryPath;
  const registry = await createReleaseRegistry(registryProof.value, registryPath, rawRegistry); equal(registry?.ok, true);
  equal(registry.value.network('local-evm')?.chainIdentity, '31337');
  equal(registry.value.deployment('local-evm', 'escrow-fixture')?.address, '0x' + '22'.repeat(20));
  equal(registry.value.liveValidated, false); equal(registry.value.releaseEnabled, false);
  refused(await createReleaseRegistry(structuredClone(registryProof.value), registryPath, rawRegistry), 'MANIFEST_UNSUPPORTED');
  const wrongRegistry = new Uint8Array(rawRegistry); wrongRegistry[0] ^= 1;
  refused(await createReleaseRegistry(registryProof.value, registryPath, wrongRegistry), 'ASSET_MISMATCH');
  current = false; equal(registry.value.network('local-evm'), null); equal(registry.value.deployment('local-evm', 'escrow-fixture'), null);
  current = true; equal(registry.value.network('local-evm'), null);
  refused(await createReleaseRegistry(registryProof.value, registryPath, rawRegistry), 'CANCELLED');
  for (const projection of ['network', 'post-load']) {
    let reader, armed = false, live = true, calls = 0;
    const target = projection === 'network' ? 3 : 1;
    const p = await checkVerify(fresh(corpus.registry), { isCurrent: () => {
      if (armed && ++calls === target) {
        armed = false; live = false; equal(reader.network('local-evm'), null); live = true;
      }
      return live;
    } });
    equal(p?.ok, true);
    const first = await createReleaseRegistry(p.value, registryPath, rawRegistry); equal(first?.ok, true); reader = first.value;
    if (projection === 'network') { armed = true; equal(reader.network('local-evm'), null); }
    else { const pendingLoad = createReleaseRegistry(p.value, registryPath, rawRegistry); armed = true; refused(await pendingLoad, 'CANCELLED'); }
    equal(armed, false);
    refused(await createReleaseRegistry(p.value, registryPath, rawRegistry), 'CANCELLED');
  }
  return Object.freeze({ runtime: typeof document === 'undefined' ? 'dedicated-module-worker' : 'document', assertions,
    publishedPrimitiveVector: true, syntheticEnvelopeProviderIndependent: false, noSigningOrWallet: true, releaseEnabled: false });
}
