import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import * as d from '../../../contracts/solana/vectors/derive.mjs';

const DERIVE_PATH = resolve('contracts/solana/vectors/derive.mjs');

function makeFifo(fifoPath) {
  execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
}

test('derive.mjs: strict Uint8Array/bounds guards on base58, sha256, toHex, isOnCurve, PDA, ATA, and discriminator', () => {
  // base58Encode requires bounded Uint8Array (refuses strings, arrays, null, oversize)
  for (const bad of ['abc', [1, 2, 3], null, undefined, 123, new Uint8Array(2049)]) {
    assert.throws(() => d.base58Encode(bad), /Uint8Array|size|length|max/i);
  }

  // base58Decode enforces max length and valid expectedLength
  assert.throws(() => d.base58Decode('1'.repeat(3000)), /length|size|max|limit/i);
  assert.throws(() => d.base58Decode('1'.repeat(200), 32), /length|expected|limit/i);
  for (const badLen of [-1, 1.5, '32', NaN, 5000]) {
    assert.throws(() => d.base58Decode('11111111111111111111111111111111', badLen), /expectedLength/i);
  }

  // isOnCurve MUST throw on non-Uint8Array or non-32-byte inputs instead of silently returning false
  for (const bad of ['a'.repeat(32), new Array(32).fill(0), new Uint8Array(31), new Uint8Array(33), null]) {
    assert.throws(() => d.isOnCurve(bad), /32-byte Uint8Array/i);
  }

  // createProgramAddress / findProgramAddress / findAta enforce Uint8Array types
  const pid = d.decodeKey(d.PROGRAM_ID);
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

test('derive.mjs: atomic no-follow file I/O rejects symlinks, ancestor symlinks, FIFOs, invalid UTF-8, and oversize files', () => {
  assert.equal(typeof d.readRegularUtf8NoFollow, 'function');
  assert.equal(typeof d.writeAtomicFileNoFollow, 'function');

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-derive-io-')));
  try {
    // Missing file returns null
    assert.equal(d.readRegularUtf8NoFollow(join(base, 'missing.json')), null);

    // Regular round-trip
    const target = join(base, 'out.json');
    d.writeAtomicFileNoFollow(target, '{"ok":true}\n');
    assert.equal(d.readRegularUtf8NoFollow(target), '{"ok":true}\n');

    // Symlink target refused without mutating link destination
    const keep = join(base, 'keep.json');
    writeFileSync(keep, 'untouched');
    const sym = join(base, 'sym.json');
    symlinkSync(keep, sym);
    assert.throws(() => d.writeAtomicFileNoFollow(sym, 'overwritten'), /symlink|regular/i);
    assert.equal(readFileSync(keep, 'utf8'), 'untouched');
    assert.throws(() => d.readRegularUtf8NoFollow(sym), /symlink|regular/i);

    // Symlinked ancestor directory with existing real subdir refused
    const outside = join(base, 'outside');
    const outsideSub = join(outside, 'existing-sub');
    mkdirSync(outsideSub, { recursive: true, mode: 0o700 });
    const escapeLink = join(base, 'escape-link');
    symlinkSync(outside, escapeLink);
    assert.throws(() => d.writeAtomicFileNoFollow(join(escapeLink, 'existing-sub', 'out.json'), '{}'), /ancestor|symlink/i);
    assert.equal(existsSync(join(outsideSub, 'out.json')), false);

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

test('derive.mjs: CLI enforces strict single flag, works via symlinked entrypoint, and preserves byte-identical fixture', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-derive-cli-')));
  try {
    // Symlinked entrypoint must still trigger CLI --check and exit 0
    const link = join(base, 'derive-link.mjs');
    symlinkSync(DERIVE_PATH, link);
    const viaLink = spawnSync(process.execPath, [link, '--check'], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(viaLink.status, 0, viaLink.stderr);

    // Ambiguous / invalid CLI flag combinations must exit 2 (never silently write!)
    for (const args of [['--write', '--check'], ['--check', '--bogus'], ['--write', '--extra'], []]) {
      const res = spawnSync(process.execPath, [DERIVE_PATH, ...args], { encoding: 'utf8', timeout: 15_000 });
      assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(args)}, got ${res.status}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
