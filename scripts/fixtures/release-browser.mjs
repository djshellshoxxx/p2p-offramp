/** Private public-data G15 qualification entry, outside the emitted app. No signing or wallet. */
import { verifyRelease, createReleaseRegistry } from '../../packages/security/src/release-manifest.ts';
export async function runReleaseQualification(corpus) {
  let assertions = 0;
  const check = (condition, code) => { assertions++; if (!condition) throw new Error('G15_BROWSER_' + code); };
  const equal = (value, expected) => { assertions++; if (value !== expected) throw new Error('G15_BROWSER_ORACLE'); };
  check(
    globalThis.isSecureContext === true
      && typeof crypto?.subtle?.importKey === 'function'
      && typeof crypto?.subtle?.verify === 'function',
    'NATIVE_CRYPTO_UNAVAILABLE',
  );
  check(!('ethereum' in globalThis) && !('solana' in globalThis), 'UNEXPECTED_WALLET');

  const fromHex = hex => {
    if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error('G15_BROWSER_INVALID_HEX');
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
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
  const toBytes = (value, allowEmpty = false) => {
    if (!(Array.isArray(value) || value instanceof Uint8Array) || value.length > 1024 * 1024 || (!allowEmpty && value.length === 0)) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const byte = value[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error('G15_BROWSER_INVALID_CORPUS');
      out[i] = byte;
    }
    return out;
  };
  const validateSource = source => {
    if (!source || typeof source !== 'object' || !source.envelope || typeof source.envelope !== 'object'
      || !Array.isArray(source.keys) || source.keys.length === 0
      || !Array.isArray(source.assets) || source.assets.length === 0) {
      throw new Error('G15_BROWSER_INVALID_CORPUS');
    }
    toBytes(source.manifestBytes, false);
    for (const asset of source.assets) {
      if (!asset || typeof asset !== 'object' || typeof asset.path !== 'string' || asset.path.length === 0) {
        throw new Error('G15_BROWSER_INVALID_CORPUS');
      }
      toBytes(asset.bytes, true);
    }
  };

  if (!corpus || typeof corpus !== 'object' || !corpus.publicVector || typeof corpus.publicVector !== 'object'
    || typeof corpus.publicVector.message !== 'string' || typeof corpus.channel !== 'string' || corpus.channel.length === 0
    || !corpus.wrongDomainEnvelope || typeof corpus.wrongDomainEnvelope !== 'object'
    || !corpus.registry || typeof corpus.registry !== 'object'
    || typeof corpus.registry.registryPath !== 'string' || corpus.registry.registryPath.length === 0) {
    throw new Error('G15_BROWSER_INVALID_CORPUS');
  }
  validateSource(corpus);
  validateSource(corpus.registry);
  const rawRegistryCheck = toBytes(corpus.registry.registryBytes, false);
  check(rawRegistryCheck.length > 0, 'INVALID_CORPUS');

  const vector = corpus.publicVector;
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: base64(fromHex(vector.x)), y: base64(fromHex(vector.y)), key_ops: ['verify'], ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromHex(vector.signature), new TextEncoder().encode(vector.message)), true);
  equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromHex(vector.signature), new TextEncoder().encode(vector.message + '!')), false);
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
  const badDomain = fresh(); badDomain.envelope = corpus.wrongDomainEnvelope; refused(await checkVerify(badDomain), 'SIGNATURE_INVALID');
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
  const rawRegistry = toBytes(corpus.registry.registryBytes, false), registryPath = corpus.registry.registryPath;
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
