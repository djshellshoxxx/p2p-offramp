/** Offline evidence check over retained public registry metadata/keys. Never changes app trust or enables crypto. */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OBSERVED_DATE = '2026-10-26';
const OBSERVED_DATE_MS = Date.UTC(2026, 9, 26, 0, 0, 0, 0);
const MAX_EVIDENCE_BYTES = 1024 * 1024;
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const MAX_JSON_DEPTH = 32;
const MAX_KEYS = 64;
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_UNCOMPRESSED_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');
const EXPECTED_PACKAGES = new Set(['@noble/hashes', '@noble/curves']);
const EXPECTED_VERSION = '2.4.0';
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function readSafeFile(rootDir, segments, maxBytes) {
  const maxBig = BigInt(maxBytes);
  const rootStat = lstatSync(rootDir, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Repository root is not a real directory');
  }
  const checkedDirs = [];
  let current = rootDir;
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]);
    const st = lstatSync(current, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Unsafe directory component: ${segments.slice(0, i + 1).join('/')}`);
    }
    checkedDirs.push({ path: current, dev: st.dev, ino: st.ino });
  }
  const leafPath = join(current, segments[segments.length - 1]);
  const before = lstatSync(leafPath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.size < 0n || before.size > maxBig) {
    throw new Error(`Unsafe or oversized file: ${segments.join('/')}`);
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(leafPath, openFlags);
  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.dev !== before.dev ||
      fdStat.ino !== before.ino ||
      fdStat.size !== before.size ||
      fdStat.size < 0n ||
      fdStat.size > maxBig
    ) {
      throw new Error(`File identity changed: ${segments.join('/')}`);
    }
    const targetSize = Number(fdStat.size);
    const buffer = Buffer.alloc(targetSize);
    let offset = 0;
    while (offset < targetSize) {
      const n = readSync(fd, buffer, offset, Math.min(65536, targetSize - offset), null);
      if (n <= 0) throw new Error(`File truncated during read: ${segments.join('/')}`);
      offset += n;
    }
    const probe = Buffer.alloc(1);
    if (readSync(fd, probe, 0, 1, null) !== 0) {
      throw new Error(`File grew during read: ${segments.join('/')}`);
    }
    const afterFd = fstatSync(fd, { bigint: true });
    if (afterFd.size !== fdStat.size || afterFd.mtimeNs !== fdStat.mtimeNs || afterFd.ctimeNs !== fdStat.ctimeNs) {
      throw new Error(`File modified during read: ${segments.join('/')}`);
    }
    const rootAfter = lstatSync(rootDir, { bigint: true });
    if (rootAfter.isSymbolicLink() || !rootAfter.isDirectory() || rootAfter.dev !== rootStat.dev || rootAfter.ino !== rootStat.ino) {
      throw new Error('Repository root changed during read');
    }
    for (const dir of checkedDirs) {
      const dAfter = lstatSync(dir.path, { bigint: true });
      if (dAfter.isSymbolicLink() || !dAfter.isDirectory() || dAfter.dev !== dir.dev || dAfter.ino !== dir.ino) {
        throw new Error('Ancestor directory changed during read');
      }
    }
    const leafAfter = lstatSync(leafPath, { bigint: true });
    if (leafAfter.isSymbolicLink() || !leafAfter.isFile() || leafAfter.dev !== fdStat.dev || leafAfter.ino !== fdStat.ino) {
      throw new Error(`Leaf file changed during read: ${segments.join('/')}`);
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}

/** Strict RFC 8259 JSON parser: rejects BOM, invalid UTF-8, duplicate object keys, and produces null-prototype objects. */
function parseStrictJson(buffer, label) {
  let text;
  try {
    text = UTF8_DECODER.decode(buffer);
  } catch {
    throw new Error(`Invalid UTF-8 in ${label}`);
  }
  const len = text.length;
  let pos = 0;

  function skipWs() {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  }

  function parseString() {
    const start = pos;
    if (pos >= len || text.charCodeAt(pos) !== 0x22) throw new Error(`Invalid JSON string in ${label}`);
    pos++;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        pos++;
        try {
          return JSON.parse(text.slice(start, pos));
        } catch {
          throw new Error(`Invalid JSON string in ${label}`);
        }
      }
      if (c < 0x20) throw new Error(`Unescaped control character in ${label}`);
      if (c === 0x5c) {
        pos += 2;
        if (pos > len) throw new Error(`Unterminated escape in ${label}`);
        if (text.charCodeAt(pos - 1) === 0x75) {
          pos += 4;
          if (pos > len) throw new Error(`Incomplete unicode escape in ${label}`);
        }
      } else {
        pos++;
      }
    }
    throw new Error(`Unterminated JSON string in ${label}`);
  }

  function parseNumber() {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new Error(`Invalid JSON number in ${label}`);
    const first = text.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    } else {
      throw new Error(`Invalid JSON number in ${label}`);
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      const fracStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === fracStart) throw new Error(`Invalid JSON number in ${label}`);
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      const expStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === expStart) throw new Error(`Invalid JSON number in ${label}`);
    }
    const raw = text.slice(start, pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new Error(`Non-finite JSON number in ${label}`);
    return num;
  }

  function parseValue(depth) {
    skipWs();
    if (pos >= len) throw new Error(`Unexpected end of JSON in ${label}`);
    const c = text.charCodeAt(pos);
    if (c === 0x22) return parseString();
    if (c === 0x7b) {
      if (depth >= MAX_JSON_DEPTH) throw new Error(`JSON nesting too deep in ${label}`);
      pos++;
      const obj = Object.create(null);
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        return obj;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        if (Object.hasOwn(obj, key)) throw new Error(`Duplicate JSON key "${key}" in ${label}`);
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) throw new Error(`Expected ':' in ${label}`);
        pos++;
        obj[key] = parseValue(depth + 1);
        skipWs();
        if (pos >= len) throw new Error(`Unterminated JSON object in ${label}`);
        const sep = text.charCodeAt(pos++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) throw new Error(`Expected ',' or '}' in ${label}`);
      }
    }
    if (c === 0x5b) {
      if (depth >= MAX_JSON_DEPTH) throw new Error(`JSON nesting too deep in ${label}`);
      pos++;
      const arr = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (pos >= len) throw new Error(`Unterminated JSON array in ${label}`);
        const sep = text.charCodeAt(pos++);
        if (sep === 0x5d) return arr;
        if (sep !== 0x2c) throw new Error(`Expected ',' or ']' in ${label}`);
      }
    }
    if (c === 0x74 && text.startsWith('true', pos)) { pos += 4; return true; }
    if (c === 0x66 && text.startsWith('false', pos)) { pos += 5; return false; }
    if (c === 0x6e && text.startsWith('null', pos)) { pos += 4; return null; }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber();
    throw new Error(`Unexpected JSON token in ${label}`);
  }

  const parsed = parseValue(0);
  skipWs();
  if (pos !== len) throw new Error(`Trailing JSON tokens in ${label}`);
  return parsed;
}

function decodeStrictBase64(input, label, minBytes, maxBytes) {
  if (typeof input !== 'string' || input.length === 0 || input.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input)) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  const bytes = Buffer.from(input, 'base64');
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString('base64') !== input) {
    throw new Error(`Non-canonical base64 encoding for ${label}`);
  }
  return bytes;
}

function parseStrictUtcIso(input) {
  if (typeof input !== 'string') throw new Error('Invalid recorded key expiry');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(input);
  if (!match) throw new Error('Invalid recorded key expiry');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error('Invalid recorded key expiry');
  }
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(timestamp);
  if (
    !Number.isFinite(timestamp) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== ms
  ) {
    throw new Error('Invalid recorded key expiry');
  }
  return timestamp;
}

function validateDerInteger(bytes, offset) {
  if (offset + 2 > bytes.length || bytes[offset] !== 0x02) {
    throw new Error('Registry signature failed');
  }
  const len = bytes[offset + 1];
  if (len < 1 || len > 33 || offset + 2 + len > bytes.length) {
    throw new Error('Registry signature failed');
  }
  const start = offset + 2;
  const first = bytes[start];
  if ((first & 0x80) !== 0) {
    throw new Error('Registry signature failed');
  }
  if (first === 0x00) {
    if (len === 1 || (bytes[start + 1] & 0x80) === 0) {
      throw new Error('Registry signature failed');
    }
  } else if (len > 32) {
    throw new Error('Registry signature failed');
  }
  const scalar = BigInt(`0x${bytes.subarray(start, start + len).toString('hex')}`);
  if (scalar < 1n || scalar >= P256_ORDER) {
    throw new Error('Registry signature failed');
  }
  return start + len;
}

function validateDerEcdsaP256Signature(bytes) {
  if (bytes.length < 8 || bytes.length > 72 || bytes[0] !== 0x30) {
    throw new Error('Registry signature failed');
  }
  const seqLen = bytes[1];
  if (seqLen >= 0x80 || 2 + seqLen !== bytes.length) {
    throw new Error('Registry signature failed');
  }
  const afterR = validateDerInteger(bytes, 2);
  const afterS = validateDerInteger(bytes, afterR);
  if (afterS !== bytes.length) {
    throw new Error('Registry signature failed');
  }
}

function validateSriSha512(value) {
  if (typeof value !== 'string' || !value.startsWith('sha512-')) {
    throw new Error('Invalid package integrity');
  }
  decodeStrictBase64(value.slice(7), 'package integrity', 64, 64);
  return value;
}

// RFC5656 SSH public-key wire encoding, used for npm's key ID (not the SPKI DER hash).
function sshWirePart(bytes) {
  const buf = Buffer.from(bytes);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(buf.length);
  return Buffer.concat([size, buf]);
}

function parseRegistryKeyRecord(record) {
  if (!isPlainObject(record)) throw new Error('Invalid recorded key');
  if (record.keytype !== 'ecdsa-sha2-nistp256' || record.scheme !== 'ecdsa-sha2-nistp256') {
    throw new Error('Unsupported recorded key scheme');
  }
  let expiresMs = null;
  if (record.expires !== null) {
    expiresMs = parseStrictUtcIso(record.expires);
  }
  if (typeof record.keyid !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(record.keyid)) {
    throw new Error('Registry key ID mismatch');
  }
  const spkiDer = decodeStrictBase64(record.key, 'registry public key', 91, 91);
  const key = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  const jwk = key.export({ format: 'jwk' });
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('Unexpected registry curve');
  }
  const xBytes = Buffer.from(jwk.x, 'base64url');
  const yBytes = Buffer.from(jwk.y, 'base64url');
  if (xBytes.length !== 32 || yBytes.length !== 32) {
    throw new Error('Unexpected registry curve');
  }
  const canonicalUncompressedSpki = Buffer.concat([P256_UNCOMPRESSED_SPKI_PREFIX, xBytes, yBytes]);
  if (!spkiDer.equals(canonicalUncompressedSpki)) {
    throw new Error('Non-canonical SPKI registry key');
  }
  const point = Buffer.concat([Buffer.from([4]), xBytes, yBytes]);
  const wire = Buffer.concat([sshWirePart('ecdsa-sha2-nistp256'), sshWirePart('nistp256'), sshWirePart(point)]);
  const id = `SHA256:${createHash('sha256').update(wire).digest('base64').replace(/=+$/, '')}`;
  if (id !== record.keyid) throw new Error('Registry key ID mismatch');
  return {
    keyid: record.keyid,
    expires: record.expires,
    expiresMs,
    key,
    spkiHex: canonicalUncompressedSpki.toString('hex'),
  };
}

export function verifyNpmRegistrySignatures(rootDir = process.cwd()) {
  const root = resolve(rootDir);
  const keyBuffer = readSafeFile(root, ['docs', 'evidence', 'npm-registry-keys-20261026.json'], MAX_EVIDENCE_BYTES);
  const metadataBuffer = readSafeFile(root, ['docs', 'evidence', 'npm-signed-package-metadata-20261026.json'], MAX_EVIDENCE_BYTES);
  const lockBuffer = readSafeFile(root, ['package-lock.json'], MAX_LOCKFILE_BYTES);

  const keyDoc = parseStrictJson(keyBuffer, 'npm-registry-keys');
  const packages = parseStrictJson(metadataBuffer, 'npm-signed-package-metadata');
  const lock = parseStrictJson(lockBuffer, 'package-lock.json');

  if (!isPlainObject(keyDoc) || !Array.isArray(keyDoc.keys) || keyDoc.keys.length < 2 || keyDoc.keys.length > MAX_KEYS) {
    throw new Error('Invalid recorded key inventory');
  }
  const parsedKeys = [];
  const keysById = new Map();
  const seenSpki = new Set();
  for (const rawKey of keyDoc.keys) {
    const parsed = parseRegistryKeyRecord(rawKey);
    if (keysById.has(parsed.keyid) || seenSpki.has(parsed.spkiHex)) {
      throw new Error('Duplicate recorded key');
    }
    keysById.set(parsed.keyid, parsed);
    seenSpki.add(parsed.spkiHex);
    parsedKeys.push(parsed);
  }

  if (!isPlainObject(lock) || lock.lockfileVersion !== 3 || !isPlainObject(lock.packages)) {
    throw new Error('Invalid package-lock.json');
  }
  if (!Array.isArray(packages) || packages.length !== EXPECTED_PACKAGES.size) {
    throw new Error('Missing provider evidence');
  }

  const results = [];
  const seen = new Set();
  for (const entry of packages) {
    if (!isPlainObject(entry)) throw new Error('Unexpected evidence package');
    if (typeof entry.name !== 'string' || !EXPECTED_PACKAGES.has(entry.name) || entry.version !== EXPECTED_VERSION) {
      throw new Error('Unexpected evidence package');
    }
    if (seen.has(entry.name)) throw new Error('Duplicate evidence package');
    seen.add(entry.name);

    const integrity = validateSriSha512(entry.integrity);
    const lockKey = `node_modules/${entry.name}`;
    const locked = Object.hasOwn(lock.packages, lockKey) ? lock.packages[lockKey] : undefined;
    if (!isPlainObject(locked) || locked.version !== entry.version || locked.integrity !== integrity) {
      throw new Error('Lock differs from signed package');
    }

    if (!Array.isArray(entry.signatures) || entry.signatures.length !== 1 || !isPlainObject(entry.signatures[0])) {
      throw new Error('Unexpected signature set');
    }
    const signature = entry.signatures[0];
    if (typeof signature.keyid !== 'string' || typeof signature.sig !== 'string') {
      throw new Error('Unexpected signature set');
    }
    const record = keysById.get(signature.keyid);
    if (!record) throw new Error('No authoritative recorded key');
    if (record.expiresMs !== null && record.expiresMs <= OBSERVED_DATE_MS) {
      throw new Error('Recorded key expired at observation date');
    }

    const message = Buffer.from(`${entry.name}@${entry.version}:${integrity}`, 'utf8');
    const sigBytes = decodeStrictBase64(signature.sig, 'registry signature', 8, 72);
    validateDerEcdsaP256Signature(sigBytes);
    if (!verify('sha256', message, record.key, sigBytes)) {
      throw new Error('Registry signature failed');
    }

    const wrongMessage = Buffer.from(message);
    wrongMessage[0] ^= 1;
    const wrongSignature = Buffer.from(sigBytes);
    wrongSignature[wrongSignature.length - 1] ^= 1;
    const other = parsedKeys.find(candidate => candidate.keyid !== record.keyid && candidate.spkiHex !== record.spkiHex);
    if (!other) throw new Error('Missing alternate registry key');

    const negatives = [
      verify('sha256', wrongMessage, record.key, sigBytes),
      verify('sha256', message, record.key, wrongSignature),
      verify('sha256', message, other.key, sigBytes),
    ];
    if (negatives.some(Boolean)) throw new Error('Tamper control was accepted');

    results.push({
      package: entry.name,
      version: entry.version,
      integrity,
      keyid: record.keyid,
      keyExpires: record.expires,
      registrySignatureVerified: true,
      tamperedMessageRejected: true,
      tamperedSignatureRejected: true,
      wrongKeyRejected: true,
    });
  }

  if (results.length !== EXPECTED_PACKAGES.size) throw new Error('Missing provider evidence');
  return {
    observedDate: OBSERVED_DATE,
    keySource: 'https://registry.npmjs.org/-/npm/v1/keys',
    messageContract: 'https://docs.npmjs.com/about-registry-signatures/',
    node: process.version,
    scope: 'Authenticates registry assertion over name@version:integrity; does NOT sign gitHead or approve package safety',
    keyEvidenceSha256: createHash('sha256').update(keyBuffer).digest('hex'),
    signedMetadataSha256: createHash('sha256').update(metadataBuffer).digest('hex'),
    results,
  };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  if (process.argv.length !== 2) {
    throw new Error('Unexpected arguments');
  }
  console.log(JSON.stringify(verifyNpmRegistrySignatures(process.cwd()), null, 2));
}
