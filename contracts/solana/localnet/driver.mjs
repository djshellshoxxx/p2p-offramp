// Dependency-free Solana localnet driver: keypairs, legacy transactions, JSON-RPC and the basic_escrow
// instruction builders. Uses only node: built-ins, @noble/curves (ed25519) and ../vectors/derive.mjs.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, openSync,
  readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  ATA_PROGRAM_ID, MINTS, PROGRAM_ID, SPL_PROGRAM_ID,
  base58Encode, decodeKey, discriminator, findAta, findProgramAddress, sha256, toHex,
} from '../vectors/derive.mjs';

export { ATA_PROGRAM_ID, MINTS, PROGRAM_ID, SPL_PROGRAM_ID, base58Encode, decodeKey, sha256, toHex };
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const LOADER_V3_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const SYSVAR_CLOCK_ID = 'SysvarC1ock11111111111111111111111111111111';
export const SYSVAR_RENT_ID = 'SysvarRent111111111111111111111111111111111';
export const WRAPPED_SOL_MINTS = Object.freeze(new Set([
  'So11111111111111111111111111111111111111112',
  '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]));
export const OPEN_MINT = MINTS[0];
export const FREEZABLE_MINT = MINTS[1];
export const GENESIS_HASH_ASCII = 'genesis-hash:p2p-offramp:localv1';
export const ESCROW_ACCOUNT_LEN = 8 + 6 + 4 * 32 + 2 * 8 + 2 * 32;
export const PROGRAMDATA_HEADER_LEN = 45;
export const MAX_TX_BYTES = 1232;
const TERMS_PREFIX = 'p2p-offramp/solana/basic/v1';
const MAX_KEYPAIR_FILE_BYTES = 4096;
const MAX_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_U64 = 0xffffffffffffffffn;
const CANONICAL_UINT = /^(?:0|[1-9][0-9]{0,19})$/;
const CANONICAL_CONTENT_LENGTH = /^(?:0|[1-9][0-9]{0,12})$/;
const RAW_LOOPBACK_AUTHORITY = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(?:[1-9][0-9]{0,4}))?$/i;
const enc = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

// ---- bytes ----
export const concat = (...parts) => new Uint8Array(Buffer.concat(parts.map((p) => Uint8Array.from(p))));
export function equalBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
    throw new Error('equalBytes: expected Uint8Array arguments');
  }
  return a.length === b.length && timingSafeEqual(a, b);
}
export const utf8 = (s) => {
  if (typeof s !== 'string') throw new Error('utf8: expected string');
  return enc.encode(s);
};

export function compactU16(n) {
  if (typeof n !== 'number' || !Number.isInteger(n) || Object.is(n, -0) || n < 0 || n > 0xffff) {
    throw new Error(`compact-u16 out of range: ${n}`);
  }
  const out = [];
  for (let v = n; ; v >>= 7) {
    if (v < 0x80) return Uint8Array.from([...out, v]);
    out.push((v & 0x7f) | 0x80);
  }
}

export function u64le(value) {
  let n;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < 0) {
      throw new Error(`u64 out of range: ${value}`);
    }
    n = BigInt(value);
  } else if (typeof value === 'string') {
    if (!CANONICAL_UINT.test(value)) throw new Error(`u64 invalid decimal string: ${value}`);
    n = BigInt(value);
  } else {
    throw new Error(`u64 invalid type: ${typeof value}`);
  }
  if (n < 0n || n > MAX_U64) throw new Error(`u64 out of range: ${value}`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

const u32le = (n) => {
  if (typeof n !== 'number' || !Number.isInteger(n) || Object.is(n, -0) || n < 0 || n > 0xffffffff) {
    throw new Error(`u32 out of range: ${n}`);
  }
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

function bytes32(value, name) {
  if (typeof value === 'string') {
    const decoded = decodeKey(value);
    if (decoded.length !== 32) throw new Error(`${name}: expected 32 bytes, got ${decoded.length}`);
    return decoded;
  }
  if (value instanceof Uint8Array) {
    if (value.length !== 32) throw new Error(`${name}: expected 32 bytes, got ${value.length}`);
    return new Uint8Array(value);
  }
  throw new Error(`${name}: expected base58 string or 32-byte Uint8Array`);
}

function assertUint8Array(data, name) {
  if (!(data instanceof Uint8Array)) throw new Error(`${name}: expected Uint8Array`);
}

const view = (data) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const readU64 = (data, off) => view(data).getBigUint64(off, true);
const readI64 = (data, off) => view(data).getBigInt64(off, true);
const readKey = (data, off) => base58Encode(data.slice(off, off + 32));

function assertSafePath(filePath, label) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\x00')) {
    throw new Error(`${label}: invalid file path`);
  }
}

function normalizeTmpAlias(absPath) {
  const rawTmp = resolve(tmpdir());
  const realTmp = realpathSync(rawTmp);
  if (absPath === rawTmp || absPath.startsWith(rawTmp + sep)) {
    return realTmp + absPath.slice(rawTmp.length);
  }
  return absPath;
}

function assertNoSymlinkExistingDir(dirPath, label) {
  const normalized = normalizeTmpAlias(resolve(dirPath));
  const info = lstatSync(normalized);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${label}: parent directory must not be a symlink`);
  }
  if (realpathSync(normalized) !== normalized) {
    throw new Error(`${label}: ancestor directory must not be a symlink`);
  }
  return normalized;
}

function fsyncDirNoFollow(dirPath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let dirFd = null;
  try {
    dirFd = openSync(dirPath, flags);
    fsyncSync(dirFd);
  } catch {
    // Best effort on filesystems that disallow fsync on directory descriptors.
  } finally {
    if (dirFd !== null) {
      try { closeSync(dirFd); } catch { /* ignore */ }
    }
  }
}

function readRegularUtf8NoFollow(filePath, maxBytes, label) {
  assertSafePath(filePath, label);
  const initial = lstatSync(filePath, { bigint: true });
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error(`${label}: path must be a regular file (no symlinks or FIFOs)`);
  }
  if (initial.size > BigInt(maxBytes)) throw new Error(`${label}: file exceeds size limit`);
  const expectedSize = Number(initial.size);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(filePath, flags);
  const buf = Buffer.alloc(expectedSize + 1);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.size !== initial.size) {
      throw new Error(`${label}: file changed during open`);
    }
    let total = 0;
    while (total < buf.length) {
      const read = readSync(fd, buf, total, buf.length - total, null);
      if (read <= 0) break;
      total += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (total > maxBytes || total !== expectedSize
      || after.dev !== initial.dev || after.ino !== initial.ino || after.size !== initial.size) {
      throw new Error(`${label}: file changed during read`);
    }
    return utf8Fatal.decode(buf.subarray(0, total));
  } finally {
    buf.fill(0);
    closeSync(fd);
  }
}

// ---- keypairs (the seed is non-enumerable so JSON.stringify never emits it) ----
export function keypairFromSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new Error('keypair: seed must be a 32-byte Uint8Array');
  }
  const seedCopy = new Uint8Array(seed);
  const publicKey = ed25519.getPublicKey(seedCopy);
  const kp = { address: base58Encode(publicKey), publicKey };
  Object.defineProperty(kp, 'seed', { value: seedCopy, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(kp, 'toJSON', { value: () => kp.address, enumerable: false, writable: false, configurable: false });
  return Object.freeze(kp);
}

export const generateKeypair = () => {
  const raw = randomBytes(32);
  try {
    return keypairFromSeed(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  } finally {
    raw.fill(0);
  }
};

export function loadKeypairFile(path) {
  const text = readRegularUtf8NoFollow(path, MAX_KEYPAIR_FILE_BYTES, `keypair file ${path}`);
  const arr = JSON.parse(text);
  if (!Array.isArray(arr) || arr.length !== 64) {
    throw new Error(`keypair file ${path}: expected a 64-byte array`);
  }
  const bytes = new Uint8Array(64);
  try {
    for (let i = 0; i < 64; i++) {
      const value = arr[i];
      if (typeof value !== 'number' || !Number.isInteger(value) || Object.is(value, -0) || value < 0 || value > 255) {
        throw new Error(`keypair file ${path}: invalid byte at index ${i}`);
      }
      bytes[i] = value;
    }
    const kp = keypairFromSeed(bytes.subarray(0, 32));
    if (!equalBytes(kp.publicKey, bytes.subarray(32, 64))) {
      kp.seed.fill(0);
      throw new Error(`keypair file ${path}: public key mismatch`);
    }
    return kp;
  } finally {
    bytes.fill(0);
  }
}

export function writeKeypairFile(path, kp) {
  assertSafePath(path, 'writeKeypairFile');
  if (!kp || typeof kp !== 'object'
    || !(kp.seed instanceof Uint8Array) || kp.seed.length !== 32
    || !(kp.publicKey instanceof Uint8Array) || kp.publicKey.length !== 32) {
    throw new Error('writeKeypairFile: invalid keypair');
  }
  const derived = ed25519.getPublicKey(kp.seed);
  if (!equalBytes(derived, kp.publicKey)) {
    throw new Error('writeKeypairFile: keypair public key does not match seed');
  }
  const dir = assertNoSymlinkExistingDir(dirname(path), 'writeKeypairFile');
  const destPath = join(dir, basename(path));
  let existing = null;
  try { existing = lstatSync(destPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('writeKeypairFile: target must not be a symlink or non-regular file');
  }
  const payload = Buffer.from(JSON.stringify([...kp.seed, ...kp.publicKey]), 'utf8');
  const tmpName = `.${basename(destPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = join(dir, tmpName);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd = null;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error('writeKeypairFile: short write');
      offset += written;
    }
    fsyncSync(fd);
    const closeFd = fd;
    fd = null;
    closeSync(closeFd);
    renameSync(tmpPath, destPath);
    fsyncDirNoFollow(dir);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  } finally {
    payload.fill(0);
  }
}

// ---- legacy transactions ----
export const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner: Boolean(isSigner), isWritable: Boolean(isWritable) });

function collectAccounts(feePayer, instructions) {
  decodeKey(feePayer);
  const metas = new Map([[feePayer, { signer: true, writable: true }]]);
  const add = (pubkey, signer, writable) => {
    decodeKey(pubkey);
    const m = metas.get(pubkey) ?? { signer: false, writable: false };
    metas.set(pubkey, { signer: m.signer || signer, writable: m.writable || writable });
  };
  for (const ix of instructions) {
    if (!ix || typeof ix !== 'object' || !Array.isArray(ix.keys) || !(ix.data instanceof Uint8Array)) {
      throw new Error('transaction: invalid instruction');
    }
    for (const k of ix.keys) {
      if (!k || typeof k !== 'object' || typeof k.pubkey !== 'string') {
        throw new Error('transaction: invalid account meta');
      }
      add(k.pubkey, Boolean(k.isSigner), Boolean(k.isWritable));
    }
    add(ix.programId, false, false);
  }
  const rank = ([addr, m]) => (addr === feePayer ? -1 : (m.signer ? 0 : 2) + (m.writable ? 0 : 1));
  return [...metas.entries()].sort((a, b) => rank(a) - rank(b));
}

export function compileLegacyMessage(feePayer, instructions, recentBlockhash) {
  if (!Array.isArray(instructions) || instructions.length === 0) throw new Error('transaction: no instructions');
  const accounts = collectAccounts(feePayer, instructions);
  if (accounts.length > 255) throw new Error('transaction: too many accounts');
  const index = new Map(accounts.map(([a], i) => [a, i]));
  const signers = accounts.filter(([, m]) => m.signer).map(([a]) => a);
  const roSigned = accounts.filter(([, m]) => m.signer && !m.writable).length;
  const roUnsigned = accounts.filter(([, m]) => !m.signer && !m.writable).length;
  const ixBytes = instructions.map((ix) => concat(
    [index.get(ix.programId)],
    compactU16(ix.keys.length), ix.keys.map((k) => index.get(k.pubkey)),
    compactU16(ix.data.length), ix.data,
  ));
  const message = concat(
    [signers.length, roSigned, roUnsigned],
    compactU16(accounts.length), ...accounts.map(([a]) => decodeKey(a)),
    bytes32(recentBlockhash, 'recentBlockhash'),
    compactU16(instructions.length), ...ixBytes,
  );
  return { message, signers };
}

export function signTransaction(compiled, keypairs) {
  if (!compiled || typeof compiled !== 'object'
    || !(compiled.message instanceof Uint8Array)
    || !Array.isArray(compiled.signers) || compiled.signers.length === 0
    || !Array.isArray(keypairs)) {
    throw new Error('transaction: invalid compiled message or keypairs');
  }
  const byAddress = new Map();
  for (const k of keypairs) {
    if (!k || typeof k !== 'object' || typeof k.address !== 'string'
      || !(k.seed instanceof Uint8Array) || k.seed.length !== 32) {
      throw new Error('transaction: invalid signer keypair');
    }
    if (byAddress.has(k.address)) throw new Error(`transaction: duplicate signer ${k.address}`);
    if (!compiled.signers.includes(k.address)) throw new Error(`transaction: unexpected signer ${k.address}`);
    byAddress.set(k.address, k);
  }
  const sigs = compiled.signers.map((addr) => {
    const kp = byAddress.get(addr);
    if (!kp) throw new Error(`transaction: missing signer ${addr}`);
    return ed25519.sign(compiled.message, kp.seed);
  });
  const wire = concat(compactU16(sigs.length), ...sigs, compiled.message);
  if (wire.length > MAX_TX_BYTES) throw new Error(`transaction: ${wire.length} bytes exceeds ${MAX_TX_BYTES}`);
  return { wire, signature: base58Encode(sigs[0]) };
}

// ---- JSON-RPC ----
export class RpcError extends Error {
  constructor(method, error) {
    super(`rpc ${method}: ${error?.code} ${error?.message}`);
    this.code = error?.code;
    this.data = error?.data;
  }
}

function validateLoopbackRpcUrl(url) {
  if (typeof url !== 'string' || url.length === 0 || /[\u0000-\u0020\u007f\\?#]/.test(url)) {
    throw new Error('rpc: invalid URL');
  }
  const schemeIdx = url.indexOf('://');
  if (schemeIdx < 0) throw new Error('rpc: invalid URL');
  const authority = url.slice(schemeIdx + 3).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@') || !RAW_LOOPBACK_AUTHORITY.test(authority)) {
    throw new Error('rpc: only loopback localnet URLs are allowed');
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('rpc: invalid URL'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('rpc: only loopback localnet URLs are allowed');
  }
  return parsed.href;
}

async function readBoundedResponseBytes(res, method, maxBytes) {
  const rawLength = res.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined) {
    const trimmed = rawLength.trim();
    if (!CANONICAL_CONTENT_LENGTH.test(trimmed) || Number(trimmed) > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`rpc ${method}: response exceeds size limit`);
    }
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`rpc ${method}: response exceeds size limit`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`rpc ${method}: response exceeds size limit`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export class Rpc {
  #url;
  #timeoutMs;
  #nextId = 1;

  constructor(url, timeoutMs = 15_000) {
    this.#url = validateLoopbackRpcUrl(url);
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
      throw new Error('rpc: invalid timeoutMs');
    }
    this.#timeoutMs = timeoutMs;
  }

  get url() { return this.#url; }
  get timeoutMs() { return this.#timeoutMs; }

  async call(method, params = []) {
    if (typeof method !== 'string' || method.length === 0) throw new Error('rpc: invalid method');
    if (!Array.isArray(params)) throw new Error('rpc: params must be an array');
    const requestId = this.#nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params });
    const res = await fetch(this.#url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`rpc ${method}: HTTP ${res.status}`);
    }
    const rawBuf = await readBoundedResponseBytes(res, method, MAX_RPC_RESPONSE_BYTES);
    const json = JSON.parse(utf8Fatal.decode(rawBuf));
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error(`rpc ${method}: malformed JSON-RPC response`);
    }
    if (json.jsonrpc !== '2.0' || json.id !== requestId) {
      throw new Error(`rpc ${method}: jsonrpc version or response id mismatch`);
    }
    if (json.error !== undefined && json.error !== null) throw new RpcError(method, json.error);
    if (!Object.hasOwn(json, 'result')) throw new Error(`rpc ${method}: missing result field`);
    return json.result;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LEVELS = Object.freeze({ processed: 0, confirmed: 1, finalized: 2 });

export async function getAccount(rpc, address, commitment = 'confirmed') {
  if (!Object.hasOwn(LEVELS, commitment)) throw new Error(`getAccount: invalid commitment ${commitment}`);
  const res = await rpc.call('getAccountInfo', [address, { encoding: 'base64', commitment }]);
  if (!res || typeof res !== 'object' || !res.context
    || !Number.isSafeInteger(res.context.slot) || res.context.slot < 0
    || !Object.hasOwn(res, 'value')) {
    throw new Error('getAccountInfo: malformed response');
  }
  const v = res.value;
  if (v === null) return null;
  if (typeof v !== 'object'
    || !Number.isSafeInteger(v.lamports) || v.lamports < 0
    || typeof v.owner !== 'string' || typeof v.executable !== 'boolean'
    || !Array.isArray(v.data) || v.data.length !== 2
    || typeof v.data[0] !== 'string' || v.data[1] !== 'base64') {
    throw new Error('getAccountInfo: malformed account data');
  }
  const data = new Uint8Array(Buffer.from(v.data[0], 'base64'));
  return { lamports: v.lamports, owner: v.owner, executable: v.executable, data, slot: res.context.slot };
}

export async function getBalance(rpc, address, commitment = 'finalized') {
  if (!Object.hasOwn(LEVELS, commitment)) throw new Error(`getBalance: invalid commitment ${commitment}`);
  const res = await rpc.call('getBalance', [address, { commitment }]);
  if (!res || typeof res !== 'object' || !Number.isSafeInteger(res.value) || res.value < 0) {
    throw new Error('getBalance: malformed response');
  }
  return res.value;
}

export async function readClock(rpc, commitment = 'confirmed') {
  const acc = await getAccount(rpc, SYSVAR_CLOCK_ID, commitment);
  if (!acc || acc.data.length < 40) throw new Error('clock sysvar: missing or short');
  return {
    slot: Number(readU64(acc.data, 0)),
    epochStartTimestamp: Number(readI64(acc.data, 8)),
    epoch: Number(readU64(acc.data, 16)),
    unixTimestamp: Number(readI64(acc.data, 32)),
  };
}

export async function waitForSignature(rpc, signature, commitment, timeoutMs) {
  if (typeof signature !== 'string' || signature.length === 0) throw new Error('waitForSignature: invalid signature');
  if (typeof commitment !== 'string' || !Object.hasOwn(LEVELS, commitment)) {
    throw new Error(`waitForSignature: invalid commitment ${commitment}`);
  }
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000) {
    throw new Error(`waitForSignature: invalid timeoutMs ${timeoutMs}`);
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await rpc.call('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const st = res?.value?.[0];
    if (st && typeof st.confirmationStatus === 'string' && Object.hasOwn(LEVELS, st.confirmationStatus)
      && LEVELS[st.confirmationStatus] >= LEVELS[commitment]) {
      return st;
    }
    if (Date.now() > deadline) {
      throw new Error(`signature ${signature}: not ${commitment} within ${timeoutMs} ms (last ${JSON.stringify(st)})`);
    }
    await sleep(500);
  }
}

function preflightFailure(err) {
  if (!(err instanceof RpcError)) return err;
  const logs = Array.isArray(err.data?.logs) ? err.data.logs.slice(-8).join(' | ') : '';
  return new Error(`${err.message}; err=${JSON.stringify(err.data?.err ?? null)}; logs: ${logs}`);
}

/// Builds, signs, sends and confirms one legacy transaction. Returns { signature, slot, err, status }.
export async function sendTx(rpc, { feePayer, instructions, signers, skipPreflight = false, commitment }) {
  const { value } = await rpc.call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const compiled = compileLegacyMessage(feePayer.address, instructions, value.blockhash);
  const { wire, signature } = signTransaction(compiled, signers);
  const opts = { encoding: 'base64', skipPreflight: Boolean(skipPreflight), preflightCommitment: 'confirmed' };
  let sent;
  try {
    sent = await rpc.call('sendTransaction', [Buffer.from(wire).toString('base64'), opts]);
  } catch (e) {
    throw preflightFailure(e);
  }
  if (sent !== signature) throw new Error(`sendTransaction returned ${sent}, expected ${signature}`);
  const status = await waitForSignature(rpc, signature, commitment ?? 'confirmed', 60_000);
  return { signature, slot: status.slot, err: status.err, status };
}

export async function getTransactionLogs(rpc, signature, commitment = 'finalized') {
  if (!Object.hasOwn(LEVELS, commitment)) throw new Error(`getTransactionLogs: invalid commitment ${commitment}`);
  const opts = { commitment, encoding: 'json', maxSupportedTransactionVersion: 0 };
  const tx = await rpc.call('getTransaction', [signature, opts]);
  if (!tx) throw new Error(`getTransaction ${signature}: not found at ${commitment}`);
  return { slot: tx.slot, blockTime: tx.blockTime, fee: tx.meta.fee, err: tx.meta.err, logs: tx.meta.logMessages };
}

// ---- addresses ----
export function escrowAddress(seller, nonce) {
  const seeds = [utf8('p2p-offramp-escrow-v1'), decodeKey(seller), bytes32(nonce, 'seller_nonce')];
  const r = findProgramAddress(seeds, decodeKey(PROGRAM_ID));
  return { address: base58Encode(r.address), bump: r.bump };
}

export function vaultAddress(escrow) {
  const r = findProgramAddress([utf8('p2p-offramp-vault-v1'), decodeKey(escrow)], decodeKey(PROGRAM_ID));
  return { address: base58Encode(r.address), bump: r.bump };
}

export const ataAddress = (owner, mint) => base58Encode(findAta(decodeKey(owner), decodeKey(mint)).address);

export function programDataAddress(programId) {
  return base58Encode(findProgramAddress([decodeKey(programId)], decodeKey(LOADER_V3_ID)).address);
}

// ---- basic_escrow instructions (account order mirrors the IDL; see ACCOUNT_ORDER) ----
export const ACCOUNT_ORDER = Object.freeze({
  fund_native: Object.freeze(['seller', 'escrow', 'buyer', 'system_program']),
  fund_spl: Object.freeze(['seller', 'escrow', 'mint', 'seller_token', 'vault', 'token_program', 'system_program']),
  release: Object.freeze(['seller', 'escrow']),
  refund: Object.freeze(['escrow']),
  payout_native: Object.freeze(['escrow', 'recipient']),
  payout_spl: Object.freeze(['escrow', 'vault', 'mint', 'destination', 'token_program']),
});

export const ixDiscriminator = (name) => Uint8Array.from(Buffer.from(discriminator('global', name), 'hex'));
const escrowIx = (name, keys, args = new Uint8Array(0)) => {
  if (!Object.hasOwn(ACCOUNT_ORDER, name) || keys.length !== ACCOUNT_ORDER[name].length) {
    throw new Error(`${name}: wrong account count`);
  }
  return { programId: PROGRAM_ID, keys, data: concat(ixDiscriminator(name), args) };
};

/// Borsh FundArgs: order_id[32], buyer, private_agreement_hash[32], capabilities_hash[32], seller_nonce[32],
/// revision u64, amount u64, accept_before u64, expiry u64 (192 bytes).
export function encodeFundArgs(a) {
  if (!a || typeof a !== 'object') throw new Error('FundArgs: expected object');
  const out = concat(
    bytes32(a.orderId, 'order_id'), bytes32(a.buyer, 'buyer'),
    bytes32(a.privateAgreementHash, 'private_agreement_hash'), bytes32(a.capabilitiesHash, 'capabilities_hash'),
    bytes32(a.sellerNonce, 'seller_nonce'),
    u64le(a.revision), u64le(a.amount), u64le(a.acceptBefore), u64le(a.expiry),
  );
  if (out.length !== 192) throw new Error(`FundArgs: encoded ${out.length} bytes, expected 192`);
  return out;
}

/// The buyer is passed writable: newer program builds declare it `mut` (payout must credit it); older
/// builds ignore the extra writability, so one client works with both.
export function fundNativeIx({ seller, escrow, args }) {
  const keys = [meta(seller, true, true), meta(escrow, false, true), meta(args.buyer, false, true),
    meta(SYSTEM_PROGRAM_ID, false, false)];
  return escrowIx('fund_native', keys, encodeFundArgs(args));
}

export function fundSplIx({ seller, escrow, mint, sellerToken, vault, args }) {
  const keys = [meta(seller, true, true), meta(escrow, false, true), meta(mint, false, false),
    meta(sellerToken, false, true), meta(vault, false, true), meta(SPL_PROGRAM_ID, false, false),
    meta(SYSTEM_PROGRAM_ID, false, false)];
  return escrowIx('fund_spl', keys, encodeFundArgs(args));
}

export const releaseIx = (seller, escrow) =>
  escrowIx('release', [meta(seller, true, false), meta(escrow, false, true)]);
export const refundIx = (escrow) => escrowIx('refund', [meta(escrow, false, true)]);
export const payoutNativeIx = (escrow, recipient) =>
  escrowIx('payout_native', [meta(escrow, false, true), meta(recipient, false, true)]);

export function payoutSplIx({ escrow, vault, mint, destination }) {
  const keys = [meta(escrow, false, true), meta(vault, false, true), meta(mint, false, false),
    meta(destination, false, true), meta(SPL_PROGRAM_ID, false, false)];
  return escrowIx('payout_spl', keys);
}

// ---- system / SPL Token / ATA / loader-v3 instructions ----
export function transferIx(from, to, lamports) {
  return { programId: SYSTEM_PROGRAM_ID, keys: [meta(from, true, true), meta(to, false, true)],
    data: concat(u32le(2), u64le(lamports)) };
}

export function createAtaIdempotentIx(payer, owner, mint) {
  const ata = ataAddress(owner, mint);
  const keys = [meta(payer, true, true), meta(ata, false, true), meta(owner, false, false), meta(mint, false, false),
    meta(SYSTEM_PROGRAM_ID, false, false), meta(SPL_PROGRAM_ID, false, false)];
  return { ata, ix: { programId: ATA_PROGRAM_ID, keys, data: Uint8Array.of(1) } };
}

export function mintToIx(mint, destination, authority, amount) {
  const keys = [meta(mint, false, true), meta(destination, false, true), meta(authority, true, false)];
  return { programId: SPL_PROGRAM_ID, keys, data: concat([7], u64le(amount)) };
}

/// SPL Token FreezeAccount (10) / ThawAccount (11): account, mint, freeze authority (signer).
const freezeKeys = (account, mint, authority) =>
  [meta(account, false, true), meta(mint, false, false), meta(authority, true, false)];
export const freezeAccountIx = (account, mint, authority) =>
  ({ programId: SPL_PROGRAM_ID, keys: freezeKeys(account, mint, authority), data: Uint8Array.of(10) });
export const thawAccountIx = (account, mint, authority) =>
  ({ programId: SPL_PROGRAM_ID, keys: freezeKeys(account, mint, authority), data: Uint8Array.of(11) });

/// Loader-v3 Upgrade (enum index 3): programdata, program, buffer, spill, rent, clock, authority.
export function loaderUpgradeIx({ programId, programData, buffer, spill, authority }) {
  const keys = [meta(programData, false, true), meta(programId, false, true), meta(buffer, false, true),
    meta(spill, false, true), meta(SYSVAR_RENT_ID, false, false), meta(SYSVAR_CLOCK_ID, false, false),
    meta(authority, true, false)];
  return { programId: LOADER_V3_ID, keys, data: u32le(3) };
}

// ---- account decoding ----
const ESCROW_STATES = ['Funded', 'Released', 'Refunded'];

export function decodeEscrow(data) {
  assertUint8Array(data, 'EscrowV1');
  const disc = sha256(utf8('account:EscrowV1')).slice(0, 8);
  if (data.length !== ESCROW_ACCOUNT_LEN) throw new Error(`EscrowV1: length ${data.length}`);
  if (!equalBytes(data.slice(0, 8), disc)) throw new Error('EscrowV1: discriminator mismatch');
  if (data[8] !== 1) throw new Error(`EscrowV1: unsupported layout version ${data[8]}`);
  const state = ESCROW_STATES[data[11]];
  if (!state || data[12] > 1) throw new Error('EscrowV1: invalid state or paid_out byte');
  const paidOut = data[12] === 1;
  if (state === 'Funded' && paidOut) throw new Error('EscrowV1: Funded escrow cannot be paid_out');
  const assetKind = data[13];
  // D5 invariant: only native SOL (0) or original SPL token (2) are supported.
  if (assetKind !== 0 && assetKind !== 2) throw new Error(`EscrowV1: unsupported asset kind ${assetKind}`);
  const vaultBump = data[10];
  const mint = readKey(data, 78);
  const tokenProgram = readKey(data, 110);
  if (assetKind === 0) {
    if (vaultBump !== 0 || mint !== SYSTEM_PROGRAM_ID || tokenProgram !== SYSTEM_PROGRAM_ID) {
      throw new Error('EscrowV1: native escrow must have zero vaultBump, mint, and tokenProgram');
    }
  } else {
    if (tokenProgram !== SPL_PROGRAM_ID) {
      throw new Error(`EscrowV1: D5 refuses non-original SPL tokenProgram ${tokenProgram}`);
    }
    if (mint === SYSTEM_PROGRAM_ID || WRAPPED_SOL_MINTS.has(mint)) {
      throw new Error(`EscrowV1: D5 refuses wSOL or zero mint ${mint}`);
    }
  }
  const amount = readU64(data, 142);
  if (amount < 1n) throw new Error('EscrowV1: amount must be >= 1');
  return {
    layoutVersion: data[8], escrowBump: data[9], vaultBump, state, paidOut,
    assetKind, seller: readKey(data, 14), buyer: readKey(data, 46), mint,
    tokenProgram, amount: amount.toString(), deadline: Number(readU64(data, 150)),
    termsHash: toHex(data.slice(158, 190)), sellerNonce: toHex(data.slice(190, 222)),
  };
}

export function decodeTokenAccount(data) {
  assertUint8Array(data, 'token account');
  if (data.length !== 165) throw new Error(`token account: length ${data.length}`);
  return { mint: readKey(data, 0), owner: readKey(data, 32), amount: readU64(data, 64).toString(), state: data[108] };
}

export function decodeProgramAccount(data) {
  assertUint8Array(data, 'loader-v3 Program');
  if (data.length !== 36 || view(data).getUint32(0, true) !== 2) throw new Error('loader-v3 Program: bad layout');
  return { programData: readKey(data, 4) };
}

export function decodeProgramDataHeader(data) {
  assertUint8Array(data, 'loader-v3 ProgramData');
  if (data.length < PROGRAMDATA_HEADER_LEN || view(data).getUint32(0, true) !== 3) {
    throw new Error('loader-v3 ProgramData: bad header');
  }
  const tag = data[12];
  if (tag > 1) throw new Error('loader-v3 ProgramData: bad authority option tag');
  return { slot: Number(readU64(data, 4)), upgradeAuthority: tag === 1 ? readKey(data, 13) : null };
}

// ---- fixtures ----
/// SPL Token Mint (82 bytes) for `solana-test-validator --account - <file>`.
export function mintAccountFile(address, { mintAuthority, freezeAuthority = null, decimals, lamports }) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`mintAccountFile: invalid decimals ${decimals}`);
  }
  if (!Number.isSafeInteger(lamports) || lamports < 0) {
    throw new Error(`mintAccountFile: invalid lamports ${lamports}`);
  }
  decodeKey(address);
  const data = new Uint8Array(82);
  data.set(u32le(1), 0);
  data.set(decodeKey(mintAuthority), 4);
  data[44] = decimals;
  data[45] = 1;
  if (freezeAuthority) {
    data.set(u32le(1), 46);
    data.set(decodeKey(freezeAuthority), 50);
  }
  const b64 = Buffer.from(data).toString('base64');
  return { pubkey: address, account: { lamports, data: [b64, 'base64'], owner: SPL_PROGRAM_ID,
    executable: false, rentEpoch: 0, space: 82 } };
}

/// Off-chain rebuild of the G16 terms hash (programs/basic-escrow/src/terms.rs); mint/tokenProgram null => zero.
export function termsHash({ seller, mint = null, tokenProgram = null, assetKind, args }) {
  if (assetKind !== 0 && assetKind !== 2) throw new Error(`termsHash: unsupported assetKind ${assetKind}`);
  if (assetKind === 0) {
    if (mint !== null || tokenProgram !== null) throw new Error('termsHash: native assetKind requires null mint/tokenProgram');
  } else {
    if (typeof mint !== 'string' || typeof tokenProgram !== 'string') {
      throw new Error('termsHash: SPL assetKind requires mint and tokenProgram');
    }
    // D5 invariant: original SPL Token program only; refuse Token-2022, wSOL, and zero-key mints.
    if (tokenProgram !== SPL_PROGRAM_ID) {
      throw new Error(`termsHash: D5 refuses non-original SPL tokenProgram ${tokenProgram}`);
    }
    if (mint === SYSTEM_PROGRAM_ID || WRAPPED_SOL_MINTS.has(mint)) {
      throw new Error(`termsHash: D5 refuses wSOL or zero mint ${mint}`);
    }
  }
  if (!args || typeof args !== 'object') throw new Error('termsHash: missing args');
  const zero = new Uint8Array(32);
  const key = (k) => (k ? decodeKey(k) : zero);
  const bytes = concat(
    utf8(TERMS_PREFIX), [0], utf8(GENESIS_HASH_ASCII), decodeKey(PROGRAM_ID), bytes32(args.orderId, 'order_id'),
    decodeKey(seller), decodeKey(args.buyer), key(mint), key(tokenProgram),
    bytes32(args.privateAgreementHash, 'private_agreement_hash'),
    bytes32(args.capabilitiesHash, 'capabilities_hash'),
    bytes32(args.sellerNonce, 'seller_nonce'),
    [1], u64le(args.revision), [assetKind], u64le(args.amount), u64le(args.acceptBefore), u64le(args.expiry), [0],
  );
  if (bytes.length !== 383) throw new Error(`terms: ${bytes.length} bytes, expected 383`);
  return toHex(sha256(bytes));
}
