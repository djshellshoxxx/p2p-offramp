/** Private browser qualification entry. Public synthetic inputs only; never imported by the app.
 * Node prepares same-provider integration signatures. This module only hashes/recovers public data.
 */
import { keccak256, stringWord, addressWord, uintWord, eip712Digest, domainSeparator,
  tradeTermsStructHash, evmTermsHash, verifyEoaSignature, verifyEoaAcceptance, TRADE_TERMS_TYPE } from '../../packages/wallet/src/evm-terms.ts';
import { verifyEvmAgreementBundle } from '../../packages/wallet/src/evm-agreement.ts';
import { createEvmAgreementHost } from '../../packages/wallet/test/lib/evm-agreement-host.ts';
import { encodePrivateAgreement, encodeCapabilities, sha256Hex } from '../../packages/domain/index.ts';
import { parseEvmAgreementInput } from '../../packages/schemas/src/evm-agreement-input.ts';
import { parseEvmAgreementCheckRequest, parseEvmAgreementCheckReply } from '../../packages/schemas/src/evm-agreement-protocol.ts';

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const arrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const uint8Fill = Uint8Array.prototype.fill;

const MAX_HEX_BYTES = 1024;
const MAX_CORPUS_BUNDLES = 16;
const MAX_SNAPSHOT_DEPTH = 12;
const MAX_SNAPSHOT_KEYS = 256;
const MAX_SNAPSHOT_ARRAY = 1024;

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const unhex = (text, expectedBytes = null) => {
  if (typeof text !== 'string' || text.length === 0 || text.length % 2 !== 0
    || text.length > MAX_HEX_BYTES * 2 || !/^[0-9a-fA-F]+$/.test(text)) {
    throw new Error('G16_BROWSER_INVALID_HEX');
  }
  const byteLength = text.length / 2;
  if (expectedBytes !== null && byteLength !== expectedBytes) {
    throw new Error('G16_BROWSER_INVALID_HEX');
  }
  const out = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const wipeBytes = bytes => {
  try {
    if (bytes === null || typeof bytes !== 'object') return;
    if (typedArrayTag.call(bytes) !== 'Uint8Array') return;
    uint8Fill.call(bytes, 0);
  } catch { /* ignore Proxy, detached, or hostile views */ }
};
const wipeBundle = bundle => {
  try {
    if (!bundle || typeof bundle !== 'object') return;
    const acceptances = Object.getOwnPropertyDescriptor(bundle, 'acceptances')?.value;
    if (!Array.isArray(acceptances)) return;
    for (let i = 0; i < acceptances.length; i++) {
      try {
        const entry = Object.getOwnPropertyDescriptor(acceptances, String(i))?.value;
        if (entry && typeof entry === 'object') {
          const sig = Object.getOwnPropertyDescriptor(entry, 'signature')?.value;
          wipeBytes(sig);
        }
      } catch { /* ignore hostile entry */ }
    }
  } catch { /* ignore Proxy or hostile bundle */ }
};
const isPlainObject = value => {
  try {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};
const assertNotProxy = value => {
  try {
    structuredClone(value);
  } catch {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
};
const strictByteArray = (value, exactLength) => {
  let out;
  try {
    if (value === null || typeof value !== 'object') throw new Error('G16_BROWSER_INVALID_CORPUS');
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('G16_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len !== exactLength || off + len > bufLen) throw new Error('G16_BROWSER_INVALID_CORPUS');
      out = new Uint8Array(exactLength);
      out.set(new Uint8Array(buf, off, len));
      return out;
    }
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) throw new Error('G16_BROWSER_INVALID_CORPUS');
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    if (!lenDesc || !('value' in lenDesc) || lenDesc.value !== exactLength) {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length !== exactLength + 1) throw new Error('G16_BROWSER_INVALID_CORPUS');
    out = new Uint8Array(exactLength);
    for (let i = 0; i < exactLength; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G16_BROWSER_INVALID_CORPUS');
      const byte = desc.value;
      if (typeof byte !== 'number' || !Number.isInteger(byte) || Object.is(byte, -0) || byte < 0 || byte > 255) {
        throw new Error('G16_BROWSER_INVALID_CORPUS');
      }
      out[i] = byte;
    }
    assertNotProxy(value);
    return out;
  } catch (error) {
    wipeBytes(out);
    if (error instanceof Error && error.message === 'G16_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
};
const snapshotPlainData = (value, depth = 0, seen = new WeakSet()) => {
  if (depth > MAX_SNAPSHOT_DEPTH) throw new Error('G16_BROWSER_INVALID_CORPUS');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error('G16_BROWSER_INVALID_CORPUS');
    return value;
  }
  if (typeof value !== 'object') throw new Error('G16_BROWSER_INVALID_CORPUS');
  if (seen.has(value)) throw new Error('G16_BROWSER_INVALID_CORPUS');
  seen.add(value);
  try {
    let tag;
    try { tag = typedArrayTag.call(value); } catch { tag = undefined; }
    if (tag === 'Uint8Array') {
      const buf = typedArrayBuffer.call(value);
      const bufLen = arrayBufferByteLength.call(buf);
      if (arrayBufferDetached?.call(buf) === true) throw new Error('G16_BROWSER_INVALID_CORPUS');
      const len = typedArrayByteLength.call(value);
      const off = typedArrayByteOffset.call(value);
      if (len > MAX_SNAPSHOT_ARRAY || off + len > bufLen) throw new Error('G16_BROWSER_INVALID_CORPUS');
      return Array.from(new Uint8Array(buf, off, len));
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length !== 0) {
        throw new Error('G16_BROWSER_INVALID_CORPUS');
      }
      const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
      if (!lenDesc || !('value' in lenDesc) || !Number.isInteger(lenDesc.value)
        || lenDesc.value < 0 || lenDesc.value > MAX_SNAPSHOT_ARRAY) {
        throw new Error('G16_BROWSER_INVALID_CORPUS');
      }
      const len = lenDesc.value;
      if (Object.getOwnPropertyNames(value).length !== len + 1) throw new Error('G16_BROWSER_INVALID_CORPUS');
      const copy = new Array(len);
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G16_BROWSER_INVALID_CORPUS');
        copy[i] = snapshotPlainData(desc.value, depth + 1, seen);
      }
      return copy;
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > MAX_SNAPSHOT_KEYS) throw new Error('G16_BROWSER_INVALID_CORPUS');
    const copy = {};
    for (const key of keys) {
      if (key === '__proto__') throw new Error('G16_BROWSER_INVALID_CORPUS');
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc) || !desc.enumerable) throw new Error('G16_BROWSER_INVALID_CORPUS');
      copy[key] = snapshotPlainData(desc.value, depth + 1, seen);
    }
    return copy;
  } catch (error) {
    if (error instanceof Error && error.message === 'G16_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  } finally {
    seen.delete(value);
  }
};

const enc = text => new TextEncoder().encode(text);
const cat = (...parts) => { const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; } return bytes; };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const cleared = arrays => arrays.every(bytes => bytes.every(byte => byte === 0));

function validateAndSnapshotG16Corpus(rawCorpus) {
  let corpus;
  try {
    if (!isPlainObject(rawCorpus)) throw new Error('G16_BROWSER_INVALID_CORPUS');
    corpus = snapshotPlainData(rawCorpus);
    // Zero-trap Proxy rejection after own-descriptor walk proves zero getters exist.
    assertNotProxy(rawCorpus);
  } catch (error) {
    if (error instanceof Error && error.message === 'G16_BROWSER_INVALID_CORPUS') throw error;
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  const keccak = corpus.keccak, evm = corpus.evm, priv = corpus.private;
  if (!isPlainObject(keccak) || !Array.isArray(keccak.keccak256) || keccak.keccak256.length !== 2) {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  for (const row of keccak.keccak256) {
    if (!isPlainObject(row) || typeof row.utf8 !== 'string' || typeof row.digest !== 'string') {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
  }
  const mail = keccak.etherMail;
  if (!isPlainObject(mail) || !isPlainObject(mail.signature)
    || typeof mail.mailTypeHash !== 'string' || typeof mail.mailStructHash !== 'string'
    || typeof mail.domainSeparator !== 'string' || typeof mail.signingHash !== 'string'
    || typeof mail.signature.r !== 'string' || typeof mail.signature.s !== 'string'
    || typeof mail.signature.signer !== 'string'
    || !Number.isInteger(mail.signature.v) || mail.signature.v < 0 || mail.signature.v > 255) {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  if (!isPlainObject(evm) || !Array.isArray(evm.vectors) || evm.vectors.length !== 6) {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  for (const vector of evm.vectors) {
    if (!isPlainObject(vector) || typeof vector.typeHash !== 'string' || typeof vector.domainSeparator !== 'string'
      || typeof vector.structHash !== 'string' || typeof vector.termsHash !== 'string'
      || !isPlainObject(vector.domain) || !isPlainObject(vector.terms)) {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
    if (vector.acceptances !== undefined) {
      if (!Array.isArray(vector.acceptances) || vector.acceptances.length > 8) {
        throw new Error('G16_BROWSER_INVALID_CORPUS');
      }
      for (const acceptance of vector.acceptances) {
        if (!isPlainObject(acceptance) || (acceptance.role !== 'seller' && acceptance.role !== 'buyer')
          || typeof acceptance.signature !== 'string') {
          throw new Error('G16_BROWSER_INVALID_CORPUS');
        }
      }
    }
  }
  if (!isPlainObject(priv) || !Array.isArray(priv.privateAgreements) || priv.privateAgreements.length !== 2) {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  for (const vector of priv.privateAgreements) {
    if (!isPlainObject(vector) || !isPlainObject(vector.input)
      || !Array.isArray(vector.input.capabilities)
      || typeof vector.bytesHex !== 'string'
      || typeof vector.privateAgreementHash !== 'string'
      || typeof vector.capabilitiesHash !== 'string') {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
  }
  if (!Array.isArray(corpus.bundles) || corpus.bundles.length === 0 || corpus.bundles.length > MAX_CORPUS_BUNDLES
    || !Array.isArray(corpus.nodeDigests) || corpus.nodeDigests.length !== corpus.bundles.length) {
    throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  for (const digest of corpus.nodeDigests) {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('G16_BROWSER_INVALID_CORPUS');
  }
  for (const bundle of corpus.bundles) {
    if (!isPlainObject(bundle) || !isPlainObject(bundle.privateAgreement)
      || !isPlainObject(bundle.domain) || !isPlainObject(bundle.terms)
      || !Array.isArray(bundle.acceptances) || bundle.acceptances.length !== 2) {
      throw new Error('G16_BROWSER_INVALID_CORPUS');
    }
    for (const acceptance of bundle.acceptances) {
      if (!isPlainObject(acceptance)) throw new Error('G16_BROWSER_INVALID_CORPUS');
      const checked = strictByteArray(acceptance.signature, 65);
      wipeBytes(checked);
    }
  }
  return corpus;
}

/** Fixture contract only, not a peer/file import or application Worker API. Returns counts/codes only. */
export async function runG16BrowserQualification(rawCorpus) {
  let assertions = 0;
  const groups = [];
  const check = (condition, code) => { assertions++; if (!condition) throw new Error('G16_BROWSER_' + code); };
  const subtle = globalThis.crypto?.subtle;
  check(globalThis.isSecureContext === true && typeof subtle?.digest === 'function', 'NATIVE_CRYPTO_UNAVAILABLE');
  check(!('ethereum' in globalThis) && !('solana' in globalThis), 'UNEXPECTED_WALLET');
  const corpus = validateAndSnapshotG16Corpus(rawCorpus);
  const verify = (bundle, options = {}) => verifyEvmAgreementBundle(bundle, { isCurrent: () => true, ...options });
  const ok = result => {
    check(result !== null && typeof result === 'object' && result.ok === true, 'EXPECTED_SUCCESS');
    return result.value;
  };
  const failure = (result, code) => {
    check(
      result !== null && typeof result === 'object' && result.ok === false
        && result.error !== null && typeof result.error === 'object' && result.error.code === code,
      'EXPECTED_' + code,
    );
    check(!/PRIVATE-FIXTURE|paymentInstructions|agreementSalt|signature|https:\/\//.test(JSON.stringify(result)), 'PRIVATE_DIAGNOSTIC');
  };
  const bundleAt = index => {
    const bundle = structuredClone(corpus.bundles[index]);
    for (const acceptance of bundle.acceptances) acceptance.signature = strictByteArray(acceptance.signature, 65);
    return bundle;
  };
  const withBundle = async (index, fn) => {
    const bundle = bundleAt(index);
    const originals = bundle.acceptances.map(a => a.signature);
    try {
      return await fn(bundle);
    } finally {
      for (const bytes of originals) wipeBytes(bytes);
      wipeBundle(bundle);
    }
  };

  // Independent known answers retained unchanged. No browser signing is used to produce expectations.
  for (const vector of corpus.keccak.keccak256) check(hex(keccak256(enc(vector.utf8))) === vector.digest, 'KECCAK_KAT');
  const mail = corpus.keccak.etherMail;
  const personType = 'Person(string name,address wallet)', mailType = `Mail(Person from,Person to,string contents)${personType}`;
  const person = (name, account) => keccak256(cat(keccak256(enc(personType)), stringWord(name), addressWord(account)));
  const struct = keccak256(cat(keccak256(enc(mailType)), person('Cow', '0xcd2a3d9f938e13cd947ec05abc7fe734df8dd826'),
    person('Bob', '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), stringWord('Hello, Bob!')));
  const domain = keccak256(cat(keccak256(enc('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
    stringWord('Ether Mail'), stringWord('1'), uintWord(1n, (1n << 256n) - 1n), addressWord('0xcccccccccccccccccccccccccccccccccccccccc')));
  check(hex(keccak256(enc(mailType))) === mail.mailTypeHash && hex(struct) === mail.mailStructHash, 'MAIL_STRUCT');
  check(hex(domain) === mail.domainSeparator && hex(eip712Digest(domain, struct)) === mail.signingHash, 'MAIL_DOMAIN_DIGEST');
  let mailR, mailS, mailSignature;
  try {
    mailR = unhex(mail.signature.r, 32);
    mailS = unhex(mail.signature.s, 32);
    mailSignature = cat(mailR, mailS, Uint8Array.of(mail.signature.v));
    check(mailSignature.length === 65 && verifyEoaSignature(mail.signingHash, mailSignature, mail.signature.signer), 'MAIL_RECOVERY');
  } finally {
    wipeBytes(mailR);
    wipeBytes(mailS);
    wipeBytes(mailSignature);
  }
  let signatures = 0;
  for (const vector of corpus.evm.vectors) {
    check(hex(keccak256(enc(TRADE_TERMS_TYPE))) === vector.typeHash, 'TERMS_TYPE');
    check(hex(domainSeparator(vector.domain)) === vector.domainSeparator, 'TERMS_DOMAIN');
    check(hex(tradeTermsStructHash(vector.terms)) === vector.structHash, 'TERMS_STRUCT');
    check(evmTermsHash(vector.domain, vector.terms) === vector.termsHash, 'TERMS_DIGEST');
    for (const acceptance of vector.acceptances ?? []) {
      let signature;
      try {
        signature = unhex(acceptance.signature, 65);
        check(verifyEoaAcceptance(vector.domain, vector.terms, acceptance.role, signature), 'TERMS_SIGNATURE');
        check(!verifyEoaAcceptance(vector.domain, vector.terms, acceptance.role === 'seller' ? 'buyer' : 'seller', signature), 'TERMS_ROLE_REPLAY');
        check(!verifyEoaAcceptance({ ...vector.domain, chainId: '2' }, vector.terms, acceptance.role, signature), 'TERMS_CHAIN_REPLAY');
        signatures++;
      } finally {
        wipeBytes(signature);
      }
    }
  }
  check(corpus.evm.vectors.length === 6 && signatures === 4, 'INDEPENDENT_VECTOR_COUNT');
  groups.push('independent public digest and EOA known answers');

  for (const vector of corpus.private.privateAgreements) {
    let privateBytes, caps;
    try {
      privateBytes = encodePrivateAgreement(vector.input);
      caps = encodeCapabilities(vector.input.capabilities);
      check(hex(privateBytes) === vector.bytesHex, 'PRIVATE_ENCODING');
      check(await sha256Hex(privateBytes) === vector.privateAgreementHash && await sha256Hex(caps) === vector.capabilitiesHash, 'PRIVATE_COMMITMENTS');
    } finally {
      wipeBytes(privateBytes);
      wipeBytes(caps);
    }
  }
  groups.push('retained Python-implementation private encoding and SHA256 expectations');

  // Structural-only pre-clone snapshot: no crypto, no verifier lifecycle. Counts/codes only.
  const structCode = mutate => {
    const bundle = bundleAt(0);
    const originals = bundle.acceptances.map(a => a.signature);
    let snap;
    try {
      mutate(bundle);
      snap = parseEvmAgreementInput(bundle);
      return 'OK';
    } catch (error) {
      return error?.code ?? 'OTHER';
    } finally {
      for (const bytes of originals) wipeBytes(bytes);
      wipeBundle(bundle);
      wipeBundle(snap);
    }
  };
  for (let index = 0; index < corpus.bundles.length; index++) {
    await withBundle(index, bundle => {
      const before = JSON.stringify(bundle);
      let snap;
      try {
        snap = parseEvmAgreementInput(bundle);
        check(snap.acceptances.length === 2 && Object.isFrozen(snap) && Object.isFrozen(snap.terms) && Object.isFrozen(snap.acceptances), 'STRUCT_FROZEN');
        check(snap.acceptances.every((a, i) => a.signature.byteLength === 65 && a.signature.buffer.byteLength === 65 &&
          a.signature.buffer !== bundle.acceptances[i].signature.buffer && !Object.isFrozen(a.signature)), 'STRUCT_SIGNATURE_COPY');
        bundle.acceptances[0].signature.fill(0); bundle.terms.amountBaseUnits = '2'; bundle.privateAgreement.paymentInstructions = 'changed';
        check(snap.acceptances[0].signature.some(byte => byte !== 0) && snap.terms.amountBaseUnits !== '2' &&
          snap.privateAgreement.paymentInstructions !== 'changed', 'STRUCT_INDEPENDENT');
        check(before !== JSON.stringify(bundle) && !('verified' in snap), 'STRUCT_NO_AUTHORITY');
      } finally {
        wipeBundle(snap);
      }
    });
  }
  check(structCode(b => { b.acceptances.reverse(); }) === 'OK', 'STRUCT_ORDER');
  check(structCode(b => { b.acceptances[0].termsHash = 'f'.repeat(64); b.acceptances[0].signature.fill(1); }) === 'OK', 'STRUCT_NOT_VERIFIER');
  check(structCode(b => { b.privateAgreement.v = 2; }) === 'UNSUPPORTED_VERSION', 'STRUCT_VERSION');
  check(structCode(b => { b.extra = true; }) === 'INVALID_INPUT', 'STRUCT_EXTRA');
  check(structCode(b => { b.privateAgreement.paymentInstructions = 'x'.repeat(4097); }) === 'LIMIT_EXCEEDED', 'STRUCT_TEXT_LIMIT');
  check(structCode(b => { b.terms.amountBaseUnits = '9'.repeat(5000); }) === 'INVALID_INPUT', 'STRUCT_DECIMAL_WIDTH');
  check(structCode(b => { b.acceptances[0].signature = new Uint8Array(66); }) === 'INVALID_INPUT', 'STRUCT_SIGNATURE_WIDTH');
  check(structCode(b => { b.acceptances[0].signature = new Proxy(b.acceptances[0].signature, {}); }) === 'INVALID_INPUT', 'STRUCT_PROXY');
  check(structCode(b => { b.acceptances.push(b.acceptances[0]); }) === 'LIMIT_EXCEEDED', 'STRUCT_ACCEPTANCE_COUNT');
  let structGetter = 0;
  check(structCode(b => { Object.defineProperty(b.terms, 'buyer', { enumerable: true, get() { structGetter++; throw Error('PRIVATE-FIXTURE'); } }); }) === 'INVALID_INPUT' && structGetter === 0, 'STRUCT_GETTER');
  await withBundle(0, offset => {
    const backing = new ArrayBuffer(300), view = new Uint8Array(backing, 100, 65);
    let offsetSnap;
    try {
      view.set(offset.acceptances[0].signature);
      offset.acceptances[0].signature = view;
      offsetSnap = parseEvmAgreementInput(offset);
      check(offsetSnap.acceptances[0].signature.buffer.byteLength === 65 && offsetSnap.acceptances[0].signature.every((byte, i) => byte === view[i]), 'STRUCT_OFFSET_VIEW');
    } finally {
      wipeBundle(offsetSnap);
      wipeBytes(view);
    }
  });
  groups.push('bounded structural pre-clone input snapshot (parser only, not Worker lifecycle)');

  for (let index = 0; index < corpus.bundles.length; index++) {
    await withBundle(index, async source => {
      let snap;
      try {
        snap = parseEvmAgreementInput(source);
        const result = ok(await verify(snap));
        check(result.termsHash === corpus.nodeDigests[index], 'STRUCT_TO_VERIFIER_PARITY');
      } finally { wipeBundle(snap); }
    });
  }
  groups.push('parser snapshot feeds real verifier with same-provider complete-bundle parity');

  for (let index = 0; index < corpus.bundles.length; index++) {
    await withBundle(index, async bundle => {
      const before = JSON.stringify(bundle);
      const result = ok(await verify(bundle));
      check(result.termsHash === corpus.nodeDigests[index] && result.termsHash === evmTermsHash(bundle.domain, bundle.terms), 'BUNDLE_PARITY');
      check(result.testOnly === true && result.economicPreparationAllowed === false, 'SPENDING_DISABLED');
      check(Object.isFrozen(result) && Object.isFrozen(result.accounts), 'FROZEN_OUTPUT');
      check(!/paymentInstructions|agreementSalt|signature|capabilities/.test(JSON.stringify(result)), 'PRIVATE_OUTPUT');
      check(before === JSON.stringify(bundle), 'CALLER_UNCHANGED');
    });
  }
  groups.push('same-provider native ERC20 and nonempty-capability integration bundles');

  for (const field of ['paymentInstructions', 'agreementSalt', 'orderId', 'revision']) {
    await withBundle(0, async bundle => {
      bundle.privateAgreement[field] = field === 'revision' ? '2' : field === 'paymentInstructions' ? 'PRIVATE-FIXTURE tamper' : 'f'.repeat(64);
      failure(await verify(bundle), 'INTEGRITY_FAILURE');
    });
  }
  for (const kind of ['amount', 'chain', 'contract']) {
    await withBundle(0, async bundle => {
      if (kind === 'amount') bundle.terms.amountBaseUnits = '2';
      if (kind === 'chain') bundle.domain.chainId = '1';
      if (kind === 'contract') bundle.domain.verifyingContract = '0x' + '55'.repeat(20);
      failure(await verify(bundle), 'INTEGRITY_FAILURE');
      for (const acceptance of bundle.acceptances) acceptance.termsHash = evmTermsHash(bundle.domain, bundle.terms);
      failure(await verify(bundle), 'UNAUTHORIZED');
    });
  }
  await withBundle(0, async wrongRole => {
    wrongRole.acceptances[0].signature = wrongRole.acceptances[1].signature;
    failure(await verify(wrongRole), 'UNAUTHORIZED');
  });
  await withBundle(0, async duplicate => {
    duplicate.acceptances[0].role = 'buyer';
    failure(await verify(duplicate), 'INVALID_INPUT');
  });
  groups.push('private commitment tamper domain replay and distinct role binding');

  let getterCalls = 0;
  for (const key of ['outer', 'privateAgreement', 'domain', 'terms', 'acceptance', 'array']) {
    await withBundle(0, async bundle => {
      const object = key === 'outer' ? bundle : key === 'acceptance' ? bundle.acceptances[0] : key === 'array' ? bundle.acceptances : bundle[key];
      Object.defineProperty(object, key === 'array' ? '0' : Object.keys(object)[0], { get() { getterCalls++; throw Error('PRIVATE-FIXTURE accessor'); } });
      failure(await verify(bundle), 'INVALID_INPUT');
    });
  }
  check(getterCalls === 0, 'GETTER_EXECUTED');
  await withBundle(0, async long => { long.privateAgreement.paymentInstructions = 'x'.repeat(4097); failure(await verify(long), 'LIMIT_EXCEEDED'); });
  await withBundle(0, async caps => {
    caps.privateAgreement.capabilities = Array.from({ length: 9 }, (_, i) => ({ id: 'c' + i, version: '1', policyHash: 'a'.repeat(64) }));
    failure(await verify(caps), 'LIMIT_EXCEEDED');
  });
  await withBundle(0, async sparse => { delete sparse.acceptances[0]; failure(await verify(sparse), 'INVALID_INPUT'); });
  await withBundle(0, async extra => { extra.acceptances.push(extra.acceptances[0]); failure(await verify(extra), 'LIMIT_EXCEEDED'); });
  await withBundle(0, async hugeSig => { hugeSig.acceptances[0].signature = new Uint8Array(100000); failure(await verify(hugeSig), 'INVALID_INPUT'); });
  await withBundle(0, async proxy => { proxy.acceptances[0].signature = new Proxy(proxy.acceptances[0].signature, {}); failure(await verify(proxy), 'INVALID_INPUT'); });
  await withBundle(0, async badProxy => {
    const revoked = Proxy.revocable(new Uint8Array(65), {}); revoked.revoke();
    badProxy.acceptances[0].signature = revoked.proxy; failure(await verify(badProxy), 'INVALID_INPUT');
  });
  await withBundle(0, async utf8 => { utf8.privateAgreement.paymentInstructions = '\ud800'; failure(await verify(utf8), 'INVALID_INPUT'); });
  await withBundle(0, async highS => {
    const sig = highS.acceptances[0].signature;
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highSBytes = unhex((n - BigInt('0x' + hex(sig.subarray(32, 64)))).toString(16).padStart(64, '0'), 32);
    try {
      sig.set(highSBytes, 32);
    } finally {
      wipeBytes(highSBytes);
    }
    sig[64] = sig[64] === 27 ? 28 : 27;
    failure(await verify(highS), 'INVALID_INPUT');
  });
  groups.push('bounded malformed accessor proxy sparse UTF8 and low-s refusal');

  await withBundle(0, async override => {
    let overrides = 0;
    for (const acceptance of override.acceptances) {
      Object.defineProperty(acceptance.signature, 'byteLength', { get() { overrides++; throw Error('PRIVATE-FIXTURE length'); } });
      acceptance.signature[Symbol.iterator] = () => { overrides++; throw Error('PRIVATE-FIXTURE iterator'); };
      acceptance.signature.subarray = () => { overrides++; throw Error('PRIVATE-FIXTURE subarray'); };
    }
    ok(await verify(override)); check(overrides === 0, 'SIGNATURE_OVERRIDE_EXECUTED');
  });
  groups.push('intrinsic signature copy without caller overrides');

  for (const at of [1, 2]) for (const reason of ['abort', 'generation']) {
    await withBundle(0, async bundle => {
      const entered = deferred(), gate = deferred(), observed = [], controller = new AbortController(); let generation = 1;
      const pending = verify(bundle, { signal: controller.signal, isCurrent: () => generation === 1, sha256: async bytes => {
        observed.push(bytes); const native = subtle.digest('SHA-256', bytes);
        if (observed.length === at) { entered.resolve(); await gate.promise; } return native;
      } });
      await entered.promise;
      if (reason === 'abort') { controller.abort(); check(cleared(observed), 'ABORT_WIPE_IMMEDIATE'); } else generation++;
      gate.resolve(); failure(await pending, 'CANCELLED');
      check(observed.length === at && cleared(observed), 'CANCEL_WIPE_TERMINAL');
    });
  }
  const aborted = new AbortController(); aborted.abort(); let called = 0;
  await withBundle(0, async bundle => {
    failure(await verify(bundle, { signal: aborted.signal, sha256: async () => { called++; return new ArrayBuffer(32); } }), 'CANCELLED');
  });
  check(called === 0, 'PREABORT_HASH_CALLED');
  await withBundle(0, async bundle => {
    failure(await verify(bundle, { isCurrent: () => false }), 'CANCELLED');
  });
  groups.push('abort and generation guards at both native SHA awaits');

  await withBundle(0, async captured => {
    const entered = deferred(), gate = deferred(), observed = [];
    const pending = verify(captured, { sha256: async bytes => {
      observed.push(bytes); const native = subtle.digest('SHA-256', bytes);
      if (observed.length === 1) { entered.resolve(); await gate.promise; } return native;
    } });
    await entered.promise;
    captured.privateAgreement.paymentInstructions = 'PRIVATE-FIXTURE late mutation'; captured.domain.chainId = '1';
    captured.terms.amountBaseUnits = '2'; captured.acceptances[0].signature.fill(0);
    gate.resolve(); check(ok(await pending).termsHash === corpus.nodeDigests[0], 'CAPTURED_SNAPSHOT');
    check(cleared(observed), 'SNAPSHOT_BUFFERS_CLEAR');
  });
  await withBundle(0, async bundle => {
    const early = [], earlyEntered = deferred(), earlyGate = deferred();
    const earlyPending = verify(bundle, { sha256: async bytes => {
      early.push(bytes); const native = subtle.digest('SHA-256', bytes);
      if (early.length === 2) { earlyEntered.resolve(); await earlyGate.promise; } return native;
    } });
    await earlyEntered.promise; const alreadyCleared = early[0].every(byte => byte === 0);
    earlyGate.resolve(); ok(await earlyPending);
    check(alreadyCleared && cleared(early), 'PRIVATE_BUFFER_LIFETIME');
  });
  groups.push('immutable snapshot and private buffer clearing before later hash completes');

  for (const at of [1, 2]) {
    await withBundle(0, async bundle => {
      const observed = [];
      failure(await verify(bundle, { sha256: async bytes => {
        observed.push(bytes); if (observed.length === at) throw Error('PRIVATE-FIXTURE native failure'); return subtle.digest('SHA-256', bytes);
      } }), 'UNAVAILABLE');
      check(observed.length === at && cleared(observed), 'FAILED_BACKEND_WIPE');
    });
  }
  groups.push('sanitized hash failure and terminal buffer clearing');

  // Private request -> REAL verifier -> strict reply. Structural schema only: header IDs are data, not authority,
  // and the trusted verifier context (isCurrent/signal/sha256) never travels in the request or reply.
  const MAXSEQ = Number.MAX_SAFE_INTEGER - 1;
  const wipeReq = request => { if (request) wipeBundle(request.input); };
  const protoCode = fn => { try { fn(); return 'OK'; } catch (error) { return error?.name === 'CoreSchemaError' ? error.code : 'OTHER'; } };
  const toReply = (requestId, generation, result) => ({ version: 1, requestId, generation, operation: 'checkEvmAgreement', kind: 'response',
    result: result.ok ? { ok: true, value: { testOnly: result.value.testOnly, economicPreparationAllowed: result.value.economicPreparationAllowed,
      termsHash: result.value.termsHash, accounts: { seller: result.value.accounts.seller, buyer: result.value.accounts.buyer } } }
      : { ok: false, error: { code: result.error.code } } });
  for (let index = 0; index < corpus.bundles.length; index++) {
    await withBundle(index, async input => {
      let request;
      try {
        request = parseEvmAgreementCheckRequest({ version: 1, requestId: index + 1, generation: 3, operation: 'checkEvmAgreement', input });
        check(Object.isFrozen(request) && request.input.acceptances.length === 2 && request.requestId === index + 1, 'PROTO_REQUEST_SHAPE');
        const verified = await verify(request.input);
        const reply = parseEvmAgreementCheckReply(toReply(request.requestId, request.generation, verified));
        check(reply.result.ok === true && reply.result.value.termsHash === corpus.nodeDigests[index], 'PROTO_NODE_DIGEST_PARITY');
        check(reply.result.value.testOnly === true && reply.result.value.economicPreparationAllowed === false && Object.isFrozen(reply.result), 'PROTO_SPENDING_DISABLED');
        check(!/paymentInstructions|agreementSalt|signature|capabilities/.test(JSON.stringify(reply)), 'PROTO_PRIVATE_REPLY');
      } finally { wipeReq(request); }
    });
  }
  // Real failed CoreResult -> code-only reply projection (not the richer error object).
  await withBundle(0, async tampered => {
    let request;
    try {
      tampered.terms.amountBaseUnits = '2';
      request = parseEvmAgreementCheckRequest({ version: 1, requestId: 7, generation: 0, operation: 'checkEvmAgreement', input: tampered });
      const verified = await verify(request.input);
      check(verified.ok === false, 'PROTO_EXPECT_FAILURE');
      const reply = parseEvmAgreementCheckReply(toReply(7, 0, verified));
      check(reply.result.ok === false && reply.result.error.code === verified.error.code && Object.keys(reply.result.error).length === 1, 'PROTO_FAILURE_CODE_ONLY');
      check(protoCode(() => parseEvmAgreementCheckReply({ ...toReply(7, 0, verified), result: verified })) === 'INVALID_INPUT', 'PROTO_RICH_ERROR_REJECTED');
    } finally { wipeReq(request); }
  });
  // Header/shape refusal before body touch, meta-trap sanitization, privacy.
  await withBundle(0, target => {
    let bodyTouched = 0;
    const spyBody = new Proxy(target, { ownKeys(t) { bodyTouched++; return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, k) { bodyTouched++; return Reflect.getOwnPropertyDescriptor(t, k); } });
    for (const header of [{ version: 1, requestId: 0, generation: 0 }, { version: 1, requestId: MAXSEQ + 1, generation: 0 },
      { version: 1, requestId: 1, generation: -1 }, { version: 2, requestId: 1, generation: 0 }]) {
      check(protoCode(() => parseEvmAgreementCheckRequest({ ...header, operation: 'checkEvmAgreement', input: spyBody })) === 'INVALID_INPUT', 'PROTO_HEADER_REFUSAL');
    }
    check(protoCode(() => parseEvmAgreementCheckRequest({ version: 1, requestId: 1, generation: 0, operation: 'status', input: spyBody })) === 'INVALID_INPUT', 'PROTO_OPERATION_REFUSAL');
    check(bodyTouched === 0, 'PROTO_BODY_TOUCHED');
  });
  const forged = Object.assign(new Error('PRIVATE-FIXTURE forged'), { name: 'CoreSchemaError', code: 'LIMIT_EXCEEDED' });
  let sanitized;
  try { parseEvmAgreementCheckRequest({ version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', input: new Proxy({}, { ownKeys() { throw forged; } }) }); }
  catch (error) { sanitized = error; }
  check(sanitized !== undefined && sanitized !== forged && sanitized.code === 'INVALID_INPUT' && !String(sanitized.message).includes('PRIVATE-FIXTURE'), 'PROTO_TRAP_SANITIZED');
  check(protoCode(() => parseEvmAgreementCheckReply({ version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', kind: 'response', extra: 1,
    result: { ok: false, error: { code: 'BUSY' } } })) === 'INVALID_INPUT', 'PROTO_REPLY_EXTRA');
  check(parseEvmAgreementCheckReply({ version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', kind: 'response',
    result: { ok: false, error: { code: 'BUSY' } } }).result.error.code === 'BUSY', 'PROTO_BUSY_CODE');
  groups.push('private request-reply schema around the real verifier (structural, header IDs are data only)');

  // Actual host lifecycle around the REAL verifier. Only the sha256 seam is supplied (wrapping native digest);
  // no fake verifier, clock or timer, so the 30s bound is not exercised. Direct host calls: not transport/app inclusion.
  // Oracle rule: observed verifier arrays are asserted cleared BEFORE any test-owned cleanup; cleanup never masks assertions.
  {
    const hostRequest = (id, gen, input) => ({ version: 1, requestId: id, generation: gen, operation: 'checkEvmAgreement', input });
    const hostWipe = arrays => { for (const bytes of arrays) wipeBytes(bytes); };
    // One event-loop turn: drain barrier AFTER known backend completion, not a retry or poll.
    const drain = () => new Promise(done => setTimeout(done, 0));
    // Coherent: every corpus bundle through the real verifier via the host.
    {
      const observed = [], host = createEvmAgreementHost({ sha256: async bytes => {
        observed.push(bytes); return subtle.digest('SHA-256', bytes);
      } });
      try {
        for (let index = 0; index < corpus.bundles.length; index++) {
          await withBundle(index, async input => {
            const hostReply = await host.dispatch(hostRequest(index + 1, 0, input));
            check(hostReply !== undefined && hostReply.requestId === index + 1 && hostReply.generation === 0 && hostReply.result.ok === true, 'HOST_COHERENT_OK');
            check(hostReply.result.value.termsHash === corpus.nodeDigests[index], 'HOST_NODE_DIGEST_PARITY');
            check(hostReply.result.value.testOnly === true && hostReply.result.value.economicPreparationAllowed === false, 'HOST_SPENDING_DISABLED');
            check(!/paymentInstructions|agreementSalt|signature|capabilities/.test(JSON.stringify(hostReply)), 'HOST_PRIVATE_REPLY');
          });
        }
        check(observed.length > 0, 'HOST_REAL_HASH_USED');
        check(cleared(observed), 'HOST_OBSERVED_CLEARED');
      } finally { host.dispose(); hostWipe(observed); }
    }
    // Held SHA at first and second await: invalidate, BUSY while held, backend completion + drain, then recovery.
    for (const at of [1, 2]) {
      const observed = [], entered = deferred(), gate = deferred(), backendDone = deferred();
      const host = createEvmAgreementHost({ sha256: async bytes => {
        observed.push(bytes);
        const native = subtle.digest('SHA-256', bytes);
        if (observed.length === at) {
          entered.resolve();
          await gate.promise;
          try { return await native; } finally { backendDone.resolve(); }
        }
        return native;
      } });
      const b1 = bundleAt(0), b2 = bundleAt(0), b3 = bundleAt(0);
      try {
        const pending = host.dispatch(hostRequest(1, 0, b1));
        await entered.promise;
        host.invalidate();
        check(host.generation === 1, 'HOST_INVALIDATE_GENERATION');
        // Physical slot still held: current-generation request must be BUSY BEFORE the gate is released.
        const busy = await host.dispatch(hostRequest(2, 1, b2));
        check(busy !== undefined && busy.requestId === 2 && busy.generation === 1 && busy.result.ok === false && busy.result.error.code === 'BUSY', 'HOST_BUSY_UNTIL_SETTLED');
        gate.resolve();
        check(await pending === undefined, 'HOST_INVALIDATED_QUIET');
        // Explicit completion of the held backend digest, then one event-loop turn to drain verifier/host finalizers.
        await backendDone.promise;
        await drain();
        check(observed.length >= at, 'HOST_HELD_REACHED');
        check(cleared(observed), 'HOST_HELD_OBSERVED_CLEARED_BEFORE_RECOVERY');
        const fresh = await host.dispatch(hostRequest(3, 1, b3));
        check(fresh !== undefined && fresh.requestId === 3 && fresh.generation === 1 && fresh.result.ok === true && fresh.result.value.termsHash === corpus.nodeDigests[0], 'HOST_RECOVERY_AFTER_RELEASE');
        check(cleared(observed), 'HOST_HELD_OBSERVED_CLEARED_FINAL');
      } finally { gate.resolve(); host.dispose(); hostWipe(observed); wipeBundle(b1); wipeBundle(b2); wipeBundle(b3); }
    }
    // Dispose is quiet: a held job disposed settles to no reply and later dispatches are refused silently.
    {
      const observed = [], entered = deferred(), gate = deferred(), backendDone = deferred();
      const host = createEvmAgreementHost({ sha256: async bytes => {
        observed.push(bytes);
        const native = subtle.digest('SHA-256', bytes);
        if (observed.length === 1) {
          entered.resolve();
          await gate.promise;
          try { return await native; } finally { backendDone.resolve(); }
        }
        return native;
      } });
      const b1 = bundleAt(0), b2 = bundleAt(0);
      try {
        const pending = host.dispatch(hostRequest(1, 0, b1));
        await entered.promise;
        host.dispose();
        gate.resolve();
        check(await pending === undefined, 'HOST_DISPOSE_QUIET');
        await backendDone.promise;
        await drain();
        check(observed.length >= 1, 'HOST_DISPOSE_REACHED');
        check(cleared(observed), 'HOST_DISPOSE_OBSERVED_CLEARED');
        check(await host.dispatch(hostRequest(2, 0, b2)) === undefined, 'HOST_DISPOSED_REFUSES');
      } finally { gate.resolve(); host.dispose(); hostWipe(observed); wipeBundle(b1); wipeBundle(b2); }
    }
    groups.push('actual host lifecycle around real verifier (direct call; invalidate, BUSY while held, backend-completion drain, quiet dispose)');
  }
  return Object.freeze({ assertions, groups: Object.freeze(groups),
    independentKeccakKats: corpus.keccak.keccak256.length, independentG16Digests: corpus.evm.vectors.length,
    independentG16Signatures: signatures, officialMailRecovery: true,
    retainedPrivateEncodingVectors: corpus.private.privateAgreements.length,
    sameProviderIntegrationBundles: corpus.bundles.length, heldCancellationSchedules: 4,
    runtime: typeof document === 'undefined' ? 'dedicated-module-worker' : 'document',
    testOnly: true, economicPreparationAllowed: false, privateDetailsReturned: false });
}
