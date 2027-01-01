import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { confinedPath, resolveTool } from '../../../contracts/solana/localnet/tool-path.mjs';
import * as driver from '../../../contracts/solana/localnet/driver.mjs';
import { createEncryptedClientJournal, migrateClientJournal, prepareWithCancellationRetirement } from '../../../contracts/solana/localnet/client-vault.mjs';
import { createReaderCheck, termsOf, NETWORK_ID, DEPLOYMENT_ID } from '../../../contracts/solana/localnet/reader-check.mjs';

test('tool-path: rejects dangling symlink escape, non-string/NUL inputs, and symlinked tool targets in world-writable dirs', () => {
  const base = mkdtempSync(join(tmpdir(), 'p2p-sol-toolpath-'));
  try {
    const allowedRoot = join(base, 'allowed');
    const outsideDir = join(base, 'outside');
    mkdirSync(allowedRoot, { mode: 0o700 });
    mkdirSync(outsideDir, { mode: 0o700 });

    // 1) Valid path inside allowedRoot passes.
    const validTarget = join(allowedRoot, 'sub/output.json');
    assert.equal(confinedPath(validTarget, [allowedRoot]), validTarget);

    // 2) Dangling symlink inside allowedRoot pointing outside MUST be refused (not skipped by existsSync).
    const danglingLink = join(allowedRoot, 'dangling-escape');
    symlinkSync(join(outsideDir, 'nonexistent-file'), danglingLink);
    assert.throws(() => confinedPath(danglingLink, [allowedRoot]), /PATH_OUTSIDE_ALLOWED_ROOTS/);
    assert.throws(() => confinedPath(join(danglingLink, 'nested'), [allowedRoot]), /PATH_OUTSIDE_ALLOWED_ROOTS/);

    // 3) Empty, NUL, non-string input, or empty roots refused.
    for (const bad of ['', '\x00', 'ok\x00bad', null, undefined, 123]) {
      assert.throws(() => confinedPath(bad, [allowedRoot]), /PATH_OUTSIDE_ALLOWED_ROOTS|PATH_INVALID/);
    }
    assert.throws(() => confinedPath(validTarget, []), /PATH_OUTSIDE_ALLOWED_ROOTS|PATH_INVALID/);

    // 4) resolveTool rejects tool symlink whose target lives in a world-writable directory.
    const safeBin = join(base, 'safe-bin');
    const wwDir = join(base, 'ww-dir');
    mkdirSync(safeBin, { mode: 0o700 });
    mkdirSync(wwDir, { mode: 0o777 });
    chmodSync(wwDir, 0o777);
    const evilTarget = join(wwDir, 'fake-solana');
    writeFileSync(evilTarget, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const symlinkTool = join(safeBin, 'fake-solana');
    symlinkSync(evilTarget, symlinkTool);
    assert.throws(() => resolveTool('fake-solana', safeBin), /TOOL_NOT_FOUND/);

    // 5) resolveTool accepts a genuine executable regular file inside a non-world-writable dir.
    const goodTool = join(safeBin, 'good-solana');
    writeFileSync(goodTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(goodTool, 0o755);
    assert.equal(resolveTool('good-solana', safeBin), goodTool);

    // 6) resolveTool rejects non-string / NUL searchPath and invalid tool names.
    assert.throws(() => resolveTool('../evil', safeBin), /TOOL_NAME_INVALID/);
    assert.throws(() => resolveTool('good-solana', `${safeBin}\x00/usr/bin`), /TOOL_NOT_FOUND|TOOL_PATH_INVALID/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('driver: strict u64le/u32le/keypair/file I/O, loopback-only Rpc, commitment validation, and D5 decode guards', async () => {
  const base = mkdtempSync(join(tmpdir(), 'p2p-sol-driver-'));
  try {
    // 1) u64le refuses empty string, booleans, floats, whitespace, leading zeros, and > u64 max.
    for (const bad of ['', ' ', true, false, null, undefined, 1.5, -1, '01', '18446744073709551616', NaN]) {
      assert.throws(() => driver.u64le(bad), /u64/i, `expected u64le(${String(bad)}) to throw`);
    }
    assert.equal(driver.u64le(0).length, 8);
    assert.equal(driver.u64le('0').length, 8);
    assert.equal(driver.u64le(18446744073709551615n).length, 8);

    // 2) keypairFromSeed requires 32-byte Uint8Array (refuses strings and plain arrays), freezes output, hides seed.
    assert.throws(() => driver.keypairFromSeed('a'.repeat(32)), /seed/i);
    assert.throws(() => driver.keypairFromSeed(new Array(32).fill(1)), /seed/i);
    const kp = driver.generateKeypair();
    assert.equal(Object.isFrozen(kp), true);
    assert.equal(JSON.stringify(kp), JSON.stringify(kp.address));

    // 3) writeKeypairFile refuses symlink target and writes atomically with 0o600; loadKeypairFile refuses symlinks/FIFOs/non-byte JSON.
    const kpPath = join(base, 'kp.json');
    driver.writeKeypairFile(kpPath, kp);
    assert.equal(lstatSync(kpPath).mode & 0o777, 0o600);
    const loaded = driver.loadKeypairFile(kpPath);
    assert.equal(loaded.address, kp.address);

    const extTarget = join(base, 'ext.json');
    writeFileSync(extTarget, 'keep');
    const symKp = join(base, 'sym-kp.json');
    symlinkSync(extTarget, symKp);
    assert.throws(() => driver.writeKeypairFile(symKp, kp), /symlink|regular/i);
    assert.equal(readFileSync(extTarget, 'utf8'), 'keep');
    assert.throws(() => driver.loadKeypairFile(symKp), /symlink|regular|open/i);

    const badBytesKp = join(base, 'bad-bytes.json');
    const invalidArr = [...kp.seed, ...kp.publicKey];
    invalidArr[0] = 256;
    writeFileSync(badBytesKp, JSON.stringify(invalidArr));
    assert.throws(() => driver.loadKeypairFile(badBytesKp), /byte|invalid/i);

    // 4) Rpc enforces loopback-only URLs and validates JSON-RPC id / jsonrpc version.
    assert.throws(() => new driver.Rpc('https://api.mainnet-beta.solana.com'), /loopback|local/i);
    assert.throws(() => new driver.Rpc('http://169.254.169.254/latest'), /loopback|local/i);
    assert.throws(() => new driver.Rpc('http://127.0.0.1:8899', 0), /timeout/i);

    let mode = 'mismatch-id';
    const srv = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        res.setHeader('content-type', 'application/json');
        if (mode === 'mismatch-id') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id + 99, result: 'ok' }));
        } else if (mode === 'bad-version') {
          res.end(JSON.stringify({ jsonrpc: '1.0', id: body.id, result: 'ok' }));
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'ok' }));
        }
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    try {
      const rpc = new driver.Rpc(`http://127.0.0.1:${srv.address().port}`, 5000);
      await assert.rejects(() => rpc.call('getHealth'), /id|jsonrpc/i);
      mode = 'bad-version';
      await assert.rejects(() => rpc.call('getHealth'), /id|jsonrpc/i);
      mode = 'ok';
      assert.equal(await rpc.call('getHealth'), 'ok');

      // 5) waitForSignature rejects unknown commitment instead of spinning infinitely on NaN comparison.
      await assert.rejects(() => driver.waitForSignature(rpc, 'sig', 'bogus', 100), /commitment/i);
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }

    // 6) decodeEscrow enforces Uint8Array, layoutVersion === 1, and D5 assetKind in {0, 2}.
    assert.throws(() => driver.decodeEscrow(new Array(driver.ESCROW_ACCOUNT_LEN).fill(0)), /Uint8Array/i);
    const badEscrow = new Uint8Array(driver.ESCROW_ACCOUNT_LEN);
    badEscrow.set(driver.sha256(driver.utf8('account:EscrowV1')).slice(0, 8), 0);
    badEscrow[8] = 2; // invalid layoutVersion
    badEscrow[11] = 0; // Funded
    badEscrow[12] = 0;
    badEscrow[13] = 0;
    assert.throws(() => driver.decodeEscrow(badEscrow), /layout/i);
    badEscrow[8] = 1;
    badEscrow[13] = 1; // Token-2022 / unsupported assetKind
    assert.throws(() => driver.decodeEscrow(badEscrow), /asset/i);

    // 7) termsHash rejects invalid assetKind or mismatched mint/tokenProgram.
    const sampleArgs = {
      orderId: new Uint8Array(32),
      buyer: kp.address,
      privateAgreementHash: new Uint8Array(32),
      capabilitiesHash: new Uint8Array(32),
      sellerNonce: new Uint8Array(32),
      revision: 1,
      amount: 100,
      acceptBefore: 1000,
      expiry: 2800,
    };
    assert.throws(() => driver.termsHash({ seller: kp.address, assetKind: 1, args: sampleArgs }), /assetKind/i);
    assert.throws(() => driver.termsHash({ seller: kp.address, mint: driver.OPEN_MINT, tokenProgram: null, assetKind: 2, args: sampleArgs }), /mint|tokenProgram/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('client-vault: dispose is idempotent, post-dispose operations fail closed, and helper arguments are validated', async () => {
  const encrypted = await createEncryptedClientJournal();
  assert.equal(typeof encrypted.profileId, 'string');
  assert.ok(encrypted.profileId.length > 0);
  const binding = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID, tradeId: 'ab'.repeat(32) };
  const before = await encrypted.record(binding);
  assert.equal(before.ok, true);
  assert.equal(before.value, null);

  encrypted.dispose();
  // Second dispose is safe and idempotent.
  encrypted.dispose();
  await assert.rejects(async () => encrypted.record(binding), /DISPOSED/i);
  await assert.rejects(async () => encrypted.reopened(binding), /DISPOSED/i);

  await assert.rejects(() => migrateClientJournal(null), /INVALID/i);
  await assert.rejects(() => prepareWithCancellationRetirement(null), /INVALID/i);
});

test('reader-check: validates loopback rpcUrl, hex hashes, termsOf args, and post-dispose calls', async () => {
  const fakeRpc = { call: async () => 'ok' };
  const baseOpts = {
    rpc: fakeRpc,
    validatorGenesis: '11111111111111111111111111111111',
    compiledGenesis: '11111111111111111111111111111111',
    rpcUrl: 'http://127.0.0.1:18899',
    programId: driver.PROGRAM_ID,
    programDataSha256: 'a'.repeat(64),
    soSha256: 'b'.repeat(64),
    mints: [{ id: 'usd6', address: driver.OPEN_MINT }],
    sleep: async () => {},
  };

  // Non-loopback RPC URL refused.
  await assert.rejects(() => createReaderCheck({ ...baseOpts, rpcUrl: 'https://api.devnet.solana.com' }), /loopback|rpcUrl/i);
  // Malformed hex digest refused.
  await assert.rejects(() => createReaderCheck({ ...baseOpts, programDataSha256: 'not-hex' }), /sha256|hex/i);
  // Missing rpc/sleep refused.
  await assert.rejects(() => createReaderCheck({ ...baseOpts, rpc: null }), /rpc/i);
  await assert.rejects(() => createReaderCheck({ ...baseOpts, sleep: null }), /sleep/i);

  // Valid reader rejects calls after dispose().
  const reader = await createReaderCheck(baseOpts);
  reader.dispose();
  reader.dispose();
  await assert.rejects(() => reader.validateLive(), /DISPOSED/i);

  // termsOf validates 32-byte Uint8Array fields and mint/tokenProgram pairing.
  const kp = driver.generateKeypair();
  const badArgs = {
    orderId: new Uint8Array(16),
    buyer: kp.address,
    privateAgreementHash: new Uint8Array(32),
    capabilitiesHash: new Uint8Array(32),
    sellerNonce: new Uint8Array(32),
    revision: 1,
    amount: 10,
    acceptBefore: 100,
    expiry: 2000,
  };
  assert.throws(() => termsOf({
    compiledGenesis: baseOpts.compiledGenesis,
    programId: driver.PROGRAM_ID,
    seller: kp.address,
    args: badArgs,
    mint: null,
    tokenProgram: null,
  }), /orderId|32/i);
});

test('run.mjs: import is inert (no validator spawn/tmp dir) and exported helpers validate ELF64, port offset, and atomic writes', async () => {
  const mod = await import('../../../contracts/solana/localnet/run.mjs');
  assert.equal(typeof mod.elfSbpfVersion, 'function');
  assert.equal(typeof mod.parsePortOffset, 'function');
  assert.equal(typeof mod.writeAtomicJson, 'function');
  assert.equal(typeof mod.runLocalnet, 'function');

  // parsePortOffset refuses empty/whitespace/float/negative/out-of-range values.
  assert.equal(mod.parsePortOffset(undefined), 0);
  assert.equal(mod.parsePortOffset('400'), 400);
  for (const bad of ['', ' ', '-1', '1001', '1.5', '01', 'abc']) {
    assert.throws(() => mod.parsePortOffset(bad), /SOLANA_LOCALNET_PORT_OFFSET/);
  }

  // elfSbpfVersion requires >= 64 byte ELF64 Uint8Array.
  assert.throws(() => mod.elfSbpfVersion(new Uint8Array(53)), /ELF64/i);
  assert.throws(() => mod.elfSbpfVersion('not-bytes'), /ELF64|Uint8Array/i);
  const elf = new Uint8Array(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2], 0);
  new DataView(elf.buffer).setUint32(48, 3, true);
  assert.equal(mod.elfSbpfVersion(elf), 3);

  // writeAtomicJson refuses symlink targets and writes atomically.
  const base = mkdtempSync(join(tmpdir(), 'p2p-sol-run-'));
  try {
    const ext = join(base, 'ext.json');
    writeFileSync(ext, 'original');
    const sym = join(base, 'sym.json');
    symlinkSync(ext, sym);
    assert.throws(() => mod.writeAtomicJson(sym, { ok: true }), /symlink|regular/i);
    assert.equal(readFileSync(ext, 'utf8'), 'original');

    const dest = join(base, 'nested/out.json');
    mod.writeAtomicJson(dest, { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), { ok: true });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
