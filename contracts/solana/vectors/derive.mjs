// Independent Solana PDA / Anchor reference generator (second implementation, no Solana SDK).
// Usage: node derive.mjs --write | --check
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, openSync,
  readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAX_BASE58_BYTES = 1024;
const MAX_BASE58_CHARS = 2048;
const MAX_FIXTURE_BYTES = 4 * 1024 * 1024;
const EVAL_EXEC_ARG = /^(?:-(?:e|p|pe|ep)$|--(?:eval|print)(?:=|$))/;
const enc = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));

export const FORMAT = 'p2p-offramp/solana-independent-vectors/v1';
export const FIXTURE_PATH = join(HERE, 'solana-independent.json');

function assertUint8Array(value, label) {
  if (!(value instanceof Uint8Array)) throw new Error(`${label}: expected Uint8Array`);
}

function assertBytes32(value, label) {
  if (!(value instanceof Uint8Array) || value.length !== 32) {
    throw new Error(`${label}: expected 32-byte Uint8Array`);
  }
}

export const sha256 = (...parts) => {
  const h = createHash('sha256');
  for (const p of parts) {
    assertUint8Array(p, 'sha256');
    h.update(p);
  }
  return new Uint8Array(h.digest());
};
export const toHex = (b) => {
  assertUint8Array(b, 'toHex');
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
};

// ---- safe file I/O ----
function assertSafeFilePath(filePath, label) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\x00')) {
    throw new Error(`${label}: invalid file path`);
  }
  if (filePath.endsWith('/') || filePath.endsWith(sep)
    || filePath === '.' || filePath === '..'
    || filePath.endsWith('/.') || filePath.endsWith('/..')
    || filePath.endsWith(`${sep}.`) || filePath.endsWith(`${sep}..`)) {
    throw new Error(`${label}: file path must name a file, not a directory`);
  }
}

function normalizeTmpAlias(absPath) {
  const rawTmp = resolve(tmpdir());
  if (absPath === rawTmp || absPath.startsWith(rawTmp + sep)) {
    try {
      const realTmp = realpathSync(rawTmp);
      return realTmp + absPath.slice(rawTmp.length);
    } catch {
      return absPath;
    }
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
    // Best effort on filesystems that disallow directory fsync.
  } finally {
    if (dirFd !== null) {
      try { closeSync(dirFd); } catch { /* ignore */ }
    }
  }
}

export function readRegularUtf8NoFollow(filePath, maxBytes = MAX_FIXTURE_BYTES) {
  assertSafeFilePath(filePath, 'readRegularUtf8NoFollow');
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('readRegularUtf8NoFollow: invalid maxBytes');
  }
  let dir;
  try {
    dir = assertNoSymlinkExistingDir(dirname(filePath), 'readRegularUtf8NoFollow');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const targetPath = join(dir, basename(filePath));
  let initial;
  try {
    initial = lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (initial.isSymbolicLink() || !initial.isFile()) {
    throw new Error('readRegularUtf8NoFollow: target must be a regular file (no symlinks or FIFOs)');
  }
  if (initial.size > BigInt(maxBytes)) {
    throw new Error('readRegularUtf8NoFollow: file exceeds size limit');
  }
  const expectedSize = Number(initial.size);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(targetPath, flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.size !== initial.size) {
      throw new Error('readRegularUtf8NoFollow: file changed during open');
    }
    const buf = Buffer.alloc(expectedSize + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (total > maxBytes || total !== expectedSize
      || after.dev !== initial.dev || after.ino !== initial.ino || after.size !== initial.size) {
      throw new Error('readRegularUtf8NoFollow: file changed during read');
    }
    return utf8Fatal.decode(buf.subarray(0, total));
  } finally {
    closeSync(fd);
  }
}

export function writeAtomicFileNoFollow(filePath, content, mode = 0o644) {
  assertSafeFilePath(filePath, 'writeAtomicFileNoFollow');
  if (typeof content !== 'string') {
    throw new Error('writeAtomicFileNoFollow: content must be a string');
  }
  const dir = assertNoSymlinkExistingDir(dirname(filePath), 'writeAtomicFileNoFollow');
  const destPath = join(dir, basename(filePath));
  let existing = null;
  try { existing = lstatSync(destPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('writeAtomicFileNoFollow: target must not be a symlink or non-regular file');
  }
  const payload = Buffer.from(content, 'utf8');
  const tmpPath = join(dir, `.${basename(destPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd = null;
  let created = false;
  try {
    fd = openSync(tmpPath, flags, mode);
    created = true;
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error('writeAtomicFileNoFollow: short write');
      offset += written;
    }
    fsyncSync(fd);
    const closeFd = fd;
    fd = null;
    closeSync(closeFd);
    renameSync(tmpPath, destPath);
    created = false;
    fsyncDirNoFollow(dir);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (created) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    throw error;
  }
}

// ---- base58 (Bitcoin alphabet) ----
export function base58Encode(bytes) {
  assertUint8Array(bytes, 'base58Encode');
  if (bytes.length > MAX_BASE58_BYTES) {
    throw new Error(`base58Encode: input exceeds maximum byte length (${MAX_BASE58_BYTES})`);
  }
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

// Rejects invalid chars, non-canonical encodings (re-encode must match) and wrong length.
export function base58Decode(str, expectedLength = null) {
  if (typeof str !== 'string' || str.length === 0) throw new Error('base58: empty input');
  if (str.length > MAX_BASE58_CHARS) throw new Error(`base58: input exceeds maximum length (${MAX_BASE58_CHARS})`);
  if (expectedLength !== null) {
    if (typeof expectedLength !== 'number' || !Number.isInteger(expectedLength)
      || Object.is(expectedLength, -0) || expectedLength < 1 || expectedLength > MAX_BASE58_BYTES) {
      throw new Error('base58: invalid expectedLength');
    }
    const maxChars = Math.ceil(expectedLength * 1.38) + 2;
    if (str.length > maxChars) {
      throw new Error(`base58: input length exceeds expected ${expectedLength} bytes`);
    }
  }
  let n = 0n;
  for (const ch of str) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error(`base58: invalid character ${JSON.stringify(ch)}`);
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? new Uint8Array(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  if (zeros + body.length > MAX_BASE58_BYTES) {
    throw new Error(`base58: decoded length exceeds maximum (${MAX_BASE58_BYTES})`);
  }
  const bytes = new Uint8Array(zeros + body.length);
  bytes.set(body, zeros);
  if (base58Encode(bytes) !== str) throw new Error('base58: non-canonical encoding');
  if (expectedLength !== null && bytes.length !== expectedLength) {
    throw new Error(`base58: expected ${expectedLength} bytes, got ${bytes.length}`);
  }
  return bytes;
}
export const decodeKey = (s) => base58Decode(s, 32);

// ---- PDA ----
// Valid ed25519 point <=> compressed encoding decompresses. (Strict decoder; non-canonical y
// encodings that dalek might accept occur with probability ~2^-250 for a sha256 output.)
export function isOnCurve(bytes32) {
  assertBytes32(bytes32, 'isOnCurve');
  try {
    ed25519.Point.fromBytes(bytes32);
    return true;
  } catch {
    return false;
  }
}

export function createProgramAddress(seeds, programId) {
  if (!Array.isArray(seeds)) throw new Error('PDA: seeds must be an array');
  if (seeds.length > 16) throw new Error('PDA: max 16 seeds');
  for (const s of seeds) {
    assertUint8Array(s, 'PDA seed');
    if (s.length > 32) throw new Error('PDA: seed longer than 32 bytes');
  }
  assertBytes32(programId, 'PDA program id');
  const hash = sha256(...seeds, programId, enc.encode('ProgramDerivedAddress'));
  if (isOnCurve(hash)) throw new Error('PDA: derived address is on curve');
  return hash;
}

// Canonical bump = highest bump (255 downward) giving an off-curve address.
// Note: seeds + bump counts toward the 16-seed limit, so 16 user seeds fail on every bump.
export function findProgramAddress(seeds, programId) {
  if (!Array.isArray(seeds)) throw new Error('PDA: seeds must be an array');
  for (const s of seeds) assertUint8Array(s, 'PDA seed');
  assertBytes32(programId, 'PDA program id');
  for (let bump = 255; bump >= 0; bump--) {
    try {
      return { address: createProgramAddress([...seeds, Uint8Array.of(bump)], programId), bump };
    } catch (e) {
      if (e?.message !== 'PDA: derived address is on curve') throw e;
    }
  }
  throw new Error('PDA: no viable bump');
}

// ---- constants ----
export const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
// Address of the original SPL Token program (a public program ID, not a credential).
export const SPL_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const PROGRAM_ID_ASCII = 'escrow-program:p2p-offramp:local';
export const PROGRAM_ID = base58Encode(enc.encode(PROGRAM_ID_ASCII));
export const MINT_ASCII = ['mint-6dp-open:p2p-offramp:local1', 'freezable-mint-6dp:p2p-offramp:1'];
export const MINTS = MINT_ASCII.map((m) => base58Encode(enc.encode(m)));
if (PROGRAM_ID !== '7q2EChqznfQea58ZfUvBzRd97Bc28kwHaey1tYy7ADjq') throw new Error('PROGRAM_ID mismatch');

export function findAta(owner, mint) {
  assertBytes32(owner, 'findAta owner');
  assertBytes32(mint, 'findAta mint');
  return findProgramAddress([owner, decodeKey(SPL_PROGRAM_ID), mint], decodeKey(ATA_PROGRAM_ID));
}
const pda = (r) => ({ address: base58Encode(r.address), bump: r.bump });

export function discriminator(ns, name) {
  if (typeof ns !== 'string' || ns.length === 0 || ns.includes(':') || ns.includes('\x00')) {
    throw new Error('discriminator: invalid namespace');
  }
  if (typeof name !== 'string' || name.length === 0 || name.includes('\x00')) {
    throw new Error('discriminator: invalid name');
  }
  return toHex(sha256(enc.encode(`${ns}:${name}`)).slice(0, 8));
}

function escrowCase(i, seller, nonce, nonceLabel) {
  const programId = decodeKey(PROGRAM_ID);
  const escrow = findProgramAddress([enc.encode('p2p-offramp-escrow-v1'), seller, nonce], programId);
  const vault = findProgramAddress([enc.encode('p2p-offramp-vault-v1'), escrow.address], programId);
  const buyer = sha256(enc.encode(`vector-buyer-${i}`));
  return {
    index: i,
    seller: base58Encode(seller),
    sellerHex: toHex(seller),
    nonce: base58Encode(nonce),
    nonceHex: toHex(nonce),
    nonceLabel,
    escrow: pda(escrow),
    vault: pda(vault),
    buyer: base58Encode(buyer),
    buyerAtas: MINTS.map((m) => ({ mint: m, ata: pda(findAta(buyer, decodeKey(m))) })),
  };
}

function buildEscrowCases() {
  const cases = [];
  for (let i = 0; i < 6; i++) {
    const seller = sha256(enc.encode(`vector-seller-${i}`));
    let nonce = sha256(enc.encode(`vector-nonce-${i}`));
    let label = 'sha256';
    if (i === 2) [nonce, label] = [new Uint8Array(32), 'all-zero'];
    if (i === 4) [nonce, label] = [new Uint8Array(32).fill(0xff), 'all-0xff'];
    cases.push(escrowCase(i, seller, nonce, label));
  }
  // Ensure at least one canonical bump < 255 (search further indices if needed).
  const low = (c) => [c.escrow, c.vault, ...c.buyerAtas.map((a) => a.ata)].some((p) => p.bump < 255);
  for (let i = 6; !cases.some(low) && i < 200; i++) {
    const seller = sha256(enc.encode(`vector-seller-${i}`));
    cases.push(escrowCase(i, seller, sha256(enc.encode(`vector-nonce-${i}`)), 'sha256'));
  }
  return cases;
}

function negativeCases() {
  const attempt = (fn) => { try { fn(); return false; } catch { return true; } };
  const pid = decodeKey(PROGRAM_ID);
  const k = (n) => base58Encode(new Uint8Array(n).fill(1));
  const seeds = (n) => Array.from({ length: n }, () => Uint8Array.of(1));
  const rows = [
    ['createProgramAddress with 17 one-byte seeds', () => createProgramAddress(seeds(17), pid)],
    ['createProgramAddress with one 33-byte seed', () => createProgramAddress([new Uint8Array(33)], pid)],
    ['findProgramAddress with 16 user seeds (bump makes 17)', () => findProgramAddress(seeds(16), pid)],
    ['base58 decode of "0OIl" (excluded characters)', () => base58Decode('0OIl')],
    ['base58 decode of 31-byte key', () => decodeKey(k(31))],
    ['base58 decode of 33-byte key', () => decodeKey(k(33))],
  ];
  return rows.map(([description, fn]) => ({ description, expectError: attempt(fn) }));
}

export function buildFixture() {
  const req = createRequire(import.meta.url);
  // package.json is not in the exports map; locate it relative to a resolved entry file.
  const ver = (p) => {
    const entry = req.resolve(`${p}/utils.js`);
    const marker = `node_modules${sep}${p.replace('/', sep)}${sep}`;
    const idx = entry.lastIndexOf(marker);
    if (idx < 0) throw new Error(`buildFixture: unable to locate package root for ${p}`);
    const pkgDir = realpathSync(entry.slice(0, idx + marker.length));
    const pkgPath = join(pkgDir, 'package.json');
    const raw = readRegularUtf8NoFollow(pkgPath, 1024 * 1024);
    if (raw === null) throw new Error(`buildFixture: missing package.json for ${p}`);
    const version = JSON.parse(raw)?.version;
    if (typeof version !== 'string' || version.length === 0) {
      throw new Error(`buildFixture: invalid package version for ${p}`);
    }
    return version;
  };
  const names = ['fund_native', 'fund_spl', 'release', 'refund', 'payout_native', 'payout_spl'];
  const disc = (ns, list) => Object.fromEntries(list.map((n) => [n, discriminator(ns, n)]));
  return {
    format: FORMAT,
    generator: {
      file: 'contracts/solana/vectors/derive.mjs',
      nodeMajor: process.versions.node.split('.')[0],
      nobleCurves: ver('@noble/curves'),
      nobleHashes: ver('@noble/hashes'),
    },
    constants: {
      programId: PROGRAM_ID,
      programIdAscii: PROGRAM_ID_ASCII,
      ataProgramId: ATA_PROGRAM_ID,
      tokenProgramId: SPL_PROGRAM_ID,
      idsSource: 'known-constant-unverified-on-disk',
      escrowSeedPrefix: 'p2p-offramp-escrow-v1',
      vaultSeedPrefix: 'p2p-offramp-vault-v1',
      mints: MINT_ASCII.map((a, i) => ({ ascii: a, address: MINTS[i] })),
    },
    discriminators: {
      accounts: disc('account', ['EscrowV1']),
      instructions: disc('global', names),
      events: disc('event', ['Funded', 'Released', 'Refunded', 'PaidOut']),
    },
    escrowCases: buildEscrowCases(),
    negativeCases: negativeCases(),
  };
}

export const render = () => JSON.stringify(buildFixture(), null, 2) + '\n';

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  if (process.execArgv.some((arg) => EVAL_EXEC_ARG.test(arg))) {
    return false;
  }
  const url = new URL(metaUrl);
  if (url.search || url.hash) return false;
  try {
    return realpathSync(fileURLToPath(url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--write') {
    writeAtomicFileNoFollow(FIXTURE_PATH, render());
  } else if (args.length === 1 && args[0] === '--check') {
    const out = render();
    let cur = null;
    try {
      cur = readRegularUtf8NoFollow(FIXTURE_PATH);
    } catch (error) {
      console.error(`fixture read failed: ${error?.message ?? error}`);
      process.exit(1);
    }
    if (cur !== out) {
      console.error('fixture differs from regenerated output');
      process.exit(1);
    }
  } else {
    console.error('usage: derive.mjs --write | --check');
    process.exit(2);
  }
}
