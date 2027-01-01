import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as d from '../../../contracts/solana/vectors/derive.mjs';

const DERIVE_PATH = fileURLToPath(new URL('../../../contracts/solana/vectors/derive.mjs', import.meta.url));
const DERIVE_URL = pathToFileURL(DERIVE_PATH).href;

function makeFifo(fifoPath) {
  execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
}

test('derive.mjs: strict Uint8Array/bounds guards, exact 1024/1025 boundaries, and subarray/SharedArrayBuffer fidelity', () => {
  // Exact 1024-byte boundary accepted; 1025-byte rejected
  const maxBytes = new Uint8Array(1024).fill(0x55);
  const encodedMax = d.base58Encode(maxBytes);
  assert.deepEqual(d.base58Decode(encodedMax, 1024), maxBytes);
  assert.throws(() => d.base58Encode(new Uint8Array(1025)), /maximum byte length/i);

  // base58Encode refuses non-Uint8Array inputs
  for (const bad of ['abc', [1, 2, 3], null, undefined, 123]) {
    assert.throws(() => d.base58Encode(bad), /Uint8Array/i);
  }

  // base58Decode enforces max length and valid expectedLength (including rejecting 0 per L3)
  assert.throws(() => d.base58Decode('1'.repeat(3000)), /length|size|max|limit/i);
  assert.throws(() => d.base58Decode('1'.repeat(200), 32), /length|expected|limit/i);
  for (const badLen of [-1, 0, 1.5, '32', NaN, 1025]) {
    assert.throws(() => d.base58Decode('11111111111111111111111111111111', badLen), /expectedLength/i);
  }

  // Positive non-zero byteOffset subarray and SharedArrayBuffer views match contiguous Uint8Array
  const pid = d.decodeKey(d.PROGRAM_ID);
  const padded = new Uint8Array(64);
  padded.set(pid, 7);
  const sub = padded.subarray(7, 39);
  const sab = new SharedArrayBuffer(64);
  const sabView = new Uint8Array(sab, 11, 32);
  sabView.set(pid);

  assert.equal(d.toHex(sub), d.toHex(pid));
  assert.equal(d.toHex(sabView), d.toHex(pid));
  assert.deepEqual(d.sha256(sub), d.sha256(pid));
  assert.deepEqual(d.sha256(sabView), d.sha256(pid));
  assert.equal(d.base58Encode(sub), d.PROGRAM_ID);
  assert.equal(d.base58Encode(sabView), d.PROGRAM_ID);
  assert.equal(d.isOnCurve(sub), d.isOnCurve(pid));
  assert.equal(d.isOnCurve(sabView), d.isOnCurve(pid));
  assert.deepEqual(d.findProgramAddress([sub], sabView), d.findProgramAddress([pid], pid));
  assert.deepEqual(d.findAta(sub, sabView), d.findAta(pid, pid));

  // isOnCurve MUST throw on non-Uint8Array or non-32-byte inputs instead of silently returning false
  for (const bad of ['a'.repeat(32), new Array(32).fill(0), new Uint8Array(31), new Uint8Array(33), null]) {
    assert.throws(() => d.isOnCurve(bad), /32-byte Uint8Array/i);
  }

  // createProgramAddress / findProgramAddress / findAta enforce Uint8Array types
  assert.throws(() => d.createProgramAddress('not-array', pid), /seeds/i);
  assert.throws(() => d.createProgramAddress(['string-seed'], pid), /Uint8Array/i);
  assert.throws(() => d.createProgramAddress([[1, 2, 3]], pid), /Uint8Array/i);
  assert.throws(() => d.createProgramAddress([], 'a'.repeat(32)), /Uint8Array/i);
  assert.throws(() => d.findProgramAddress('not-array', pid), /seeds/i);
  assert.throws(() => d.findProgramAddress(['string-seed'], pid), /Uint8Array/i);
  assert.throws(() => d.findAta('a'.repeat(32), pid), /Uint8Array/i);
  assert.throws(() => d.findAta(pid, new Uint8Array(31)), /32-byte Uint8Array/i);

  // sha256 / toHex / discriminator enforce types
  assert.throws(() => d.sha256('plain-string'), /Uint8Array/i);
  assert.throws(() => d.toHex('plain-string'), /Uint8Array/i);
  for (const bad of ['', null, undefined, 'ns\x00bad', 'a:b']) {
    assert.throws(() => d.discriminator(bad, 'EscrowV1'), /namespace|discriminator/i);
  }
  assert.throws(() => d.discriminator('account', ''), /name|discriminator/i);
  assert.throws(() => d.discriminator('account', 'bad\x00name'), /name|discriminator/i);
});

test('derive.mjs: atomic no-follow file I/O rejects symlinks, ancestor symlinks on read & write (M1), directory-style paths (L4), nonexistent TMPDIR (L2), FIFOs, invalid UTF-8, and oversize files', () => {
  assert.equal(typeof d.readRegularUtf8NoFollow, 'function');
  assert.equal(typeof d.writeAtomicFileNoFollow, 'function');

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-derive-io-')));
  try {
    // Missing file and missing parent directory return null
    assert.equal(d.readRegularUtf8NoFollow(join(base, 'missing.json')), null);
    assert.equal(d.readRegularUtf8NoFollow(join(base, 'missing-dir', 'missing.json')), null);

    // Regular round-trip
    const target = join(base, 'out.json');
    d.writeAtomicFileNoFollow(target, '{"ok":true}\n');
    assert.equal(d.readRegularUtf8NoFollow(target), '{"ok":true}\n');

    // L4: directory-style paths ending in / or /. or /.. refused
    for (const dirStyle of [`${target}/`, `${base}/foo/.`, `${base}/foo/..`, '.', '..']) {
      assert.throws(() => d.writeAtomicFileNoFollow(dirStyle, '{}'), /not a directory/i);
      assert.throws(() => d.readRegularUtf8NoFollow(dirStyle), /not a directory/i);
    }

    // L2: nonexistent TMPDIR must not break writes to non-temp paths
    const prevTmp = process.env.TMPDIR;
    try {
      process.env.TMPDIR = '/nonexistent-p2p-tmpdir-12345';
      const nonTmpOut = join(base, 'tmpdir-ok.json');
      d.writeAtomicFileNoFollow(nonTmpOut, '{"tmpdir":"ok"}\n');
      assert.equal(d.readRegularUtf8NoFollow(nonTmpOut), '{"tmpdir":"ok"}\n');
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }

    // Symlink target refused without mutating link destination
    const keep = join(base, 'keep.json');
    writeFileSync(keep, 'untouched');
    const sym = join(base, 'sym.json');
    symlinkSync(keep, sym);
    assert.throws(() => d.writeAtomicFileNoFollow(sym, 'overwritten'), /symlink|regular/i);
    assert.equal(readFileSync(keep, 'utf8'), 'untouched');
    assert.throws(() => d.readRegularUtf8NoFollow(sym), /symlink|regular/i);

    // M1: symlinked ancestor directory with existing real subdir refused on BOTH write AND read
    const outside = join(base, 'outside');
    const outsideSub = join(outside, 'existing-sub');
    mkdirSync(outsideSub, { recursive: true, mode: 0o700 });
    const outsideFile = join(outsideSub, 'existing.json');
    writeFileSync(outsideFile, '{"outside":true}\n');
    const escapeLink = join(base, 'escape-link');
    symlinkSync(outside, escapeLink);
    assert.throws(() => d.writeAtomicFileNoFollow(join(escapeLink, 'existing-sub', 'out.json'), '{}'), /ancestor|symlink/i);
    assert.equal(existsSync(join(outsideSub, 'out.json')), false);
    assert.throws(() => d.readRegularUtf8NoFollow(join(escapeLink, 'existing-sub', 'existing.json')), /ancestor|symlink/i);

    // FIFO refused without blocking
    const fifo = join(base, 'fifo.json');
    makeFifo(fifo);
    assert.throws(() => d.readRegularUtf8NoFollow(fifo), /regular|FIFO/i);
    assert.throws(() => d.writeAtomicFileNoFollow(fifo, '{}'), /regular|symlink/i);

    // Oversized file and invalid UTF-8 refused
    const big = join(base, 'big.json');
    writeFileSync(big, 'x'.repeat(2048));
    assert.throws(() => d.readRegularUtf8NoFollow(big, 1024), /size limit/i);

    const badUtf8 = join(base, 'bad-utf8.json');
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    assert.throws(() => d.readRegularUtf8NoFollow(badUtf8));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('derive.mjs: CLI enforces strict single flag, works via symlinked entrypoint, and stays inert under --eval=/--print=/-pe/-ep (M5)', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-derive-cli-')));
  try {
    // Symlinked entrypoint must still trigger CLI --check and exit 0
    const link = join(base, 'derive-link.mjs');
    symlinkSync(DERIVE_PATH, link);
    const viaLink = spawnSync(process.execPath, [link, '--check'], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(viaLink.status, 0, viaLink.stderr);

    // M5: importing derive.mjs under --eval=..., --print=..., -pe, -ep with argv[1] pointing to derive.mjs must remain inert
    const importSnippet = `import(${JSON.stringify(DERIVE_URL)}).then(() => console.log('INERT_OK'))`;
    for (const execFlags of [
      ['-e', importSnippet],
      [`--eval=${importSnippet}`],
      ['-p', importSnippet],
      ['--print', importSnippet],
      ['--print', `--eval=${importSnippet}`],
      ['-pe', importSnippet],
    ]) {
      const res = spawnSync(process.execPath, [...execFlags, DERIVE_PATH], {
        encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(res.status, 0, `expected inert import for ${JSON.stringify(execFlags)}: ${res.stderr}`);
      assert.match(res.stdout, /INERT_OK/);
    }

    // Ambiguous / invalid CLI flag combinations must exit 2 (never silently write!)
    for (const args of [['--write', '--check'], ['--check', '--bogus'], ['--write', '--extra'], []]) {
      const res = spawnSync(process.execPath, [DERIVE_PATH, ...args], { encoding: 'utf8', timeout: 15_000 });
      assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(args)}, got ${res.status}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
