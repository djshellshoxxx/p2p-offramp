/** Native document/Worker verification of a retained public OpenSSL vector only. */
import { verifyRelease } from '../../packages/security/src/release-manifest.ts';
import { verifyReleaseLocator } from '../../packages/security/src/release-locator.ts';

export async function runLocatorQualification(corpus) {
  let checks = 0;
  const equal = (actual, expected) => { checks++; if (actual !== expected) throw new Error('LOCATOR_BROWSER_ORACLE'); };
  if (globalThis.isSecureContext !== true || typeof crypto?.subtle?.digest !== 'function') {
    throw new Error('LOCATOR_BROWSER_NATIVE_CRYPTO_UNAVAILABLE');
  }
  if ('ethereum' in globalThis || 'solana' in globalThis) {
    throw new Error('LOCATOR_BROWSER_UNEXPECTED_WALLET');
  }
  const toBytes = (value, allowEmpty = false) => {
    if (!(Array.isArray(value) || value instanceof Uint8Array) || value.length > 1024 * 1024 || (!allowEmpty && value.length === 0)) {
      throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
    }
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const byte = value[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
      out[i] = byte;
    }
    return out;
  };
  if (!corpus || typeof corpus !== 'object'
    || !corpus.manifestEnvelope || typeof corpus.manifestEnvelope !== 'object'
    || !corpus.key || typeof corpus.key !== 'object'
    || !Array.isArray(corpus.assets) || corpus.assets.length === 0
    || !corpus.envelope || typeof corpus.envelope !== 'object'
    || !corpus.dagPbEnvelope || typeof corpus.dagPbEnvelope !== 'object'
    || !corpus.wrongDomainEnvelope || typeof corpus.wrongDomainEnvelope !== 'object'
    || !corpus.derEnvelope || typeof corpus.derEnvelope !== 'object') {
    throw new Error('LOCATOR_BROWSER_INVALID_CORPUS');
  }
  const raw = toBytes(corpus.locatorBytes);
  const archive = toBytes(corpus.archive);
  const manifestBytes = toBytes(corpus.manifestBytes);
  const dagPbBytes = toBytes(corpus.dagPbBytes);
  const parsedAssets = corpus.assets.map(a => {
    if (!a || typeof a !== 'object' || typeof a.path !== 'string' || a.path.length === 0) {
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
  return Object.freeze({ runtime: typeof document === 'object' ? 'document' : 'dedicated-module-worker', checks, locatorVerified: true,
    archiveVerified: true, profile: 'cidv1-base32lower-raw-or-dagpb-sha2-256', releaseEnabled: false, installationAllowed: false });
}
