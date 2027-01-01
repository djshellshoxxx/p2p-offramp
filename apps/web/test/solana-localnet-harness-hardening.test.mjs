import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { MAX_VAULT_PROFILES } from '../../../packages/schemas/index.ts';
import { confinedPath, resolveTool } from '../../../contracts/solana/localnet/tool-path.mjs';
import * as driver from '../../../contracts/solana/localnet/driver.mjs';
import {
  MemoryVaultStore, createEncryptedClientJournal, migrateClientJournal, prepareWithCancellationRetirement,
} from '../../../contracts/solana/localnet/client-vault.mjs';
import { createReaderCheck, termsOf, NETWORK_ID, DEPLOYMENT_ID } from '../../../contracts/solana/localnet/reader-check.mjs';

const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const WSOL_SPL_MINT = 'So11111111111111111111111111111111111111112';
const WSOL_2022_MINT = '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP';

function makeFifo(fifoPath) {
  execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
}

function buildEscrowBytes({
  layoutVersion = 1,
  escrowBump = 255,
  vaultBump = 0,
  stateByte = 0,
  paidOutByte = 0,
  assetKind = 0,
  seller = driver.generateKeypair().address,
  buyer = driver.generateKeypair().address,
  mint = driver.SYSTEM_PROGRAM_ID,
  tokenProgram = driver.SYSTEM_PROGRAM_ID,
  amount = 100n,
  deadline = 2800n,
}) {
  const buf = new Uint8Array(driver.ESCROW_ACCOUNT_LEN);
  buf.set(driver.sha256(driver.utf8('account:EscrowV1')).slice(0, 8), 0);
  buf[8] = layoutVersion;
  buf[9] = escrowBump;
  buf[10] = vaultBump;
  buf[11] = stateByte;
  buf[12] = paidOutByte;
  buf[13] = assetKind;
  buf.set(driver.decodeKey(seller), 14);
  buf.set(driver.decodeKey(buyer), 46);
  buf.set(driver.decodeKey(mint), 78);
  buf.set(driver.decodeKey(tokenProgram), 110);
  const dv = new DataView(buf.buffer);
  dv.setBigUint64(142, amount, true);
  dv.setBigUint64(150, deadline, true);
  return buf;
}

test('tool-path: confines paths, rejects dangling symlinks, intermediate world-writable hops, non-sticky ancestors, relative PATH, and FIFOs', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-toolpath-')));
  try {
    const allowedRoot = join(base, 'allowed');
    const outsideDir = join(base, 'outside');
    mkdirSync(allowedRoot, { mode: 0o700 });
    mkdirSync(outsideDir, { mode: 0o700 });

    // 1) Valid path inside allowedRoot passes and returns canonical realpath.
    const validTarget = join(allowedRoot, 'sub/output.json');
    assert.equal(confinedPath(validTarget, [allowedRoot]), join(realpathSync(allowedRoot), 'sub/output.json'));

    // 2) Dangling symlink inside allowedRoot pointing outside MUST be refused.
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
    const safeTargetDir = join(base, 'safe-target');
    const wwDir = join(base, 'ww-dir');
    mkdirSync(safeBin, { mode: 0o700 });
    mkdirSync(safeTargetDir, { mode: 0o700 });
    mkdirSync(wwDir, { mode: 0o777 });
    chmodSync(wwDir, 0o777);

    const evilTarget = join(wwDir, 'fake-solana');
    writeFileSync(evilTarget, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    symlinkSync(evilTarget, join(safeBin, 'fake-solana'));
    assert.throws(() => resolveTool('fake-solana', safeBin), /TOOL_NOT_FOUND/);

    // 5) M1: intermediate symlink hop through a world-writable directory MUST be rejected even if final target is safe.
    const realSafeTool = join(safeTargetDir, 'real-tool');
    writeFileSync(realSafeTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(realSafeTool, 0o755);
    const wwHop = join(wwDir, 'hop-tool');
    symlinkSync(realSafeTool, wwHop);
    symlinkSync(wwHop, join(safeBin, 'hop-tool'));
    assert.throws(() => resolveTool('hop-tool', safeBin), /TOOL_NOT_FOUND/);

    // 6) M1/L1: symlinked PATH directory AND prefix symlink inside a safe PATH dir hopping through a world-writable directory MUST be rejected.
    const wwDirHop = join(wwDir, 'hop-bin');
    symlinkSync(safeTargetDir, wwDirHop);
    const safeLinkBin = join(base, 'safe-link-bin');
    symlinkSync(wwDirHop, safeLinkBin);
    assert.throws(() => resolveTool('real-tool', safeLinkBin), /TOOL_NOT_FOUND/);

    const safePrefixRoot = join(base, 'safe-prefix-root');
    const safeTargetNested = join(safeTargetDir, 'bin');
    mkdirSync(safePrefixRoot, { mode: 0o700 });
    mkdirSync(safeTargetNested, { mode: 0o700 });
    const nestedRealTool = join(safeTargetNested, 'prefix-tool');
    writeFileSync(nestedRealTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(nestedRealTool, 0o755);
    const prefixLink = join(safePrefixRoot, 'sub');
    symlinkSync(wwDirHop, prefixLink);
    assert.throws(() => resolveTool('prefix-tool', join(prefixLink, 'bin')), /TOOL_NOT_FOUND/);
    symlinkSync(join(prefixLink, 'bin', 'prefix-tool'), join(safeBin, 'via-prefix-tool'));
    assert.throws(() => resolveTool('via-prefix-tool', safeBin), /TOOL_NOT_FOUND/);

    // 7) M1: non-sticky world-writable ancestor MUST be rejected even when leaf dir is 0o755.
    const wwParent = join(base, 'ww-parent');
    const nestedBin = join(wwParent, 'sub', 'bin');
    mkdirSync(nestedBin, { recursive: true, mode: 0o755 });
    chmodSync(wwParent, 0o777);
    const nestedTool = join(nestedBin, 'nested-tool');
    writeFileSync(nestedTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(nestedTool, 0o755);
    assert.throws(() => resolveTool('nested-tool', nestedBin), /TOOL_NOT_FOUND/);

    // 8) Relative PATH entries and executable FIFOs MUST be rejected.
    const goodTool = join(safeBin, 'good-solana');
    writeFileSync(goodTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(goodTool, 0o755);
    const relPath = relative(process.cwd(), safeBin);
    assert.throws(() => resolveTool('good-solana', relPath), /TOOL_NOT_FOUND/);

    const fifoTool = join(safeBin, 'fifo-tool');
    makeFifo(fifoTool);
    chmodSync(fifoTool, 0o755);
    assert.throws(() => resolveTool('fifo-tool', safeBin), /TOOL_NOT_FOUND/);

    // 9) Genuine executable regular file inside a non-world-writable dir resolves to canonical realpath.
    assert.equal(resolveTool('good-solana', safeBin), realpathSync(goodTool));

    // 10) Invalid tool names and NUL searchPath refused.
    assert.throws(() => resolveTool('../evil', safeBin), /TOOL_NAME_INVALID/);
    assert.throws(() => resolveTool('good-solana', `${safeBin}\x00/usr/bin`), /TOOL_PATH_INVALID/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('driver: D5 decodeEscrow & termsHash enforce native SOL and original SPL only, rejecting Token-2022, wSOL, zero mint/amount, and Funded+paidOut', () => {
  const seller = driver.generateKeypair();
  const buyer = driver.generateKeypair();

  // Valid native SOL escrow decodes cleanly.
  const nativeOk = driver.decodeEscrow(buildEscrowBytes({
    assetKind: 0, vaultBump: 0, stateByte: 0, paidOutByte: 0,
    seller: seller.address, buyer: buyer.address,
    mint: driver.SYSTEM_PROGRAM_ID, tokenProgram: driver.SYSTEM_PROGRAM_ID, amount: 1n,
  }));
  assert.equal(nativeOk.assetKind, 0);
  assert.equal(nativeOk.state, 'Funded');
  assert.equal(nativeOk.paidOut, false);
  assert.equal(nativeOk.amount, '1');

  // Valid original SPL escrow decodes cleanly.
  const splOk = driver.decodeEscrow(buildEscrowBytes({
    assetKind: 2, vaultBump: 254, stateByte: 1, paidOutByte: 1,
    seller: seller.address, buyer: buyer.address,
    mint: driver.OPEN_MINT, tokenProgram: driver.SPL_PROGRAM_ID, amount: 25_000_000n,
  }));
  assert.equal(splOk.assetKind, 2);
  assert.equal(splOk.state, 'Released');
  assert.equal(splOk.paidOut, true);
  assert.equal(splOk.mint, driver.OPEN_MINT);
  assert.equal(splOk.tokenProgram, driver.SPL_PROGRAM_ID);

  // Refusals: non-Uint8Array, wrong layoutVersion, unassigned assetKind=1.
  assert.throws(() => driver.decodeEscrow(new Array(driver.ESCROW_ACCOUNT_LEN).fill(0)), /Uint8Array/i);
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ layoutVersion: 2 })), /layout/i);
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 1 })), /asset/i);

  // H1 D5: refuse Token-2022 program, both wSOL mints, and zero mint under SPL.
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({
    assetKind: 2, vaultBump: 254, mint: driver.OPEN_MINT, tokenProgram: TOKEN_2022_PROGRAM_ID,
  })), /D5|tokenProgram/i);
  for (const forbiddenMint of [WSOL_SPL_MINT, WSOL_2022_MINT, driver.SYSTEM_PROGRAM_ID]) {
    assert.throws(() => driver.decodeEscrow(buildEscrowBytes({
      assetKind: 2, vaultBump: 254, mint: forbiddenMint, tokenProgram: driver.SPL_PROGRAM_ID,
    })), /D5|wSOL|mint/i);
  }

  // H1: native escrow must have vaultBump === 0, zero mint, and zero tokenProgram.
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 0, vaultBump: 1 })), /native/i);
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 0, mint: driver.OPEN_MINT })), /native/i);
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 0, tokenProgram: driver.SPL_PROGRAM_ID })), /native/i);

  // H1: amount must be >= 1 and Funded cannot be paid_out.
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 0, amount: 0n })), /amount/i);
  assert.throws(() => driver.decodeEscrow(buildEscrowBytes({ assetKind: 0, stateByte: 0, paidOutByte: 1 })), /Funded.*paid_out/i);

  // H1: termsHash enforces D5 and bytes32 lengths.
  const sampleArgs = {
    orderId: new Uint8Array(32),
    buyer: buyer.address,
    privateAgreementHash: new Uint8Array(32),
    capabilitiesHash: new Uint8Array(32),
    sellerNonce: new Uint8Array(32),
    revision: 1,
    amount: 100,
    acceptBefore: 1000,
    expiry: 2800,
  };
  assert.equal(driver.termsHash({ seller: seller.address, assetKind: 0, args: sampleArgs }).length, 64);
  assert.equal(driver.termsHash({
    seller: seller.address, assetKind: 2, mint: driver.OPEN_MINT, tokenProgram: driver.SPL_PROGRAM_ID, args: sampleArgs,
  }).length, 64);
  assert.throws(() => driver.termsHash({ seller: seller.address, assetKind: 1, args: sampleArgs }), /assetKind/i);
  assert.throws(() => driver.termsHash({
    seller: seller.address, assetKind: 0, mint: driver.OPEN_MINT, tokenProgram: null, args: sampleArgs,
  }), /native/i);
  assert.throws(() => driver.termsHash({
    seller: seller.address, assetKind: 2, mint: driver.OPEN_MINT, tokenProgram: null, args: sampleArgs,
  }), /mint|tokenProgram/i);
  assert.throws(() => driver.termsHash({
    seller: seller.address, assetKind: 2, mint: driver.OPEN_MINT, tokenProgram: TOKEN_2022_PROGRAM_ID, args: sampleArgs,
  }), /D5|tokenProgram/i);
  for (const forbiddenMint of [WSOL_SPL_MINT, WSOL_2022_MINT, driver.SYSTEM_PROGRAM_ID]) {
    assert.throws(() => driver.termsHash({
      seller: seller.address, assetKind: 2, mint: forbiddenMint, tokenProgram: driver.SPL_PROGRAM_ID, args: sampleArgs,
    }), /D5|wSOL|mint/i);
  }
  // L3: bytes32 rejects wrong-length Uint8Array before copying.
  assert.throws(() => driver.encodeFundArgs({ ...sampleArgs, orderId: new Uint8Array(31) }), /expected 32 bytes/i);
  assert.throws(() => driver.encodeFundArgs({ ...sampleArgs, sellerNonce: new Uint8Array(33) }), /expected 32 bytes/i);
});

test('driver: strict u64le, keypair file safety (H4 ancestor symlinks, M2/L3 mismatch/FIFO/oversize/invalid-UTF8)', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-driver-fs-')));
  try {
    // u64le validation
    for (const bad of ['', ' ', true, false, null, undefined, 1.5, -1, -0, '01', '18446744073709551616', NaN]) {
      assert.throws(() => driver.u64le(bad), /u64/i, `expected u64le(${String(bad)}) to throw`);
    }
    assert.equal(driver.u64le(0).length, 8);
    assert.equal(driver.u64le('0').length, 8);
    assert.equal(driver.u64le(18446744073709551615n).length, 8);

    // keypairFromSeed invariants
    assert.throws(() => driver.keypairFromSeed('a'.repeat(32)), /seed/i);
    assert.throws(() => driver.keypairFromSeed(new Array(32).fill(1)), /seed/i);
    const kp = driver.generateKeypair();
    const other = driver.generateKeypair();
    assert.equal(Object.isFrozen(kp), true);
    assert.equal(JSON.stringify(kp), JSON.stringify(kp.address));

    // Atomic 0o600 keypair write + read round-trip
    const kpPath = join(base, 'kp.json');
    driver.writeKeypairFile(kpPath, kp);
    assert.equal(lstatSync(kpPath).mode & 0o777, 0o600);
    assert.equal(driver.loadKeypairFile(kpPath).address, kp.address);

    // L3: writeKeypairFile refuses keypair whose publicKey does not match seed.
    assert.throws(() => driver.writeKeypairFile(join(base, 'bad-kp.json'), {
      seed: kp.seed, publicKey: other.publicKey, address: other.address,
    }), /does not match seed/i);

    // Symlink target refused
    const extTarget = join(base, 'ext.json');
    writeFileSync(extTarget, 'keep');
    const symKp = join(base, 'sym-kp.json');
    symlinkSync(extTarget, symKp);
    assert.throws(() => driver.writeKeypairFile(symKp, kp), /symlink|regular/i);
    assert.equal(readFileSync(extTarget, 'utf8'), 'keep');
    assert.throws(() => driver.loadKeypairFile(symKp), /symlink|regular|open/i);

    // H4: symlinked ANCESTOR directory with an existing real subdirectory MUST be refused.
    const outsideDir = join(base, 'outside');
    const outsideSub = join(outsideDir, 'existing-sub');
    mkdirSync(outsideSub, { recursive: true, mode: 0o700 });
    const escapeLink = join(base, 'escape-link');
    symlinkSync(outsideDir, escapeLink);
    const escapedKp = join(escapeLink, 'existing-sub', 'kp.json');
    assert.throws(() => driver.writeKeypairFile(escapedKp, kp), /ancestor|symlink/i);
    assert.equal(existsSync(join(outsideSub, 'kp.json')), false);

    // M2 + L3: loadKeypairFile refuses mismatched pubkey, out-of-range byte, oversized file, invalid UTF-8, and FIFO.
    const mismatchPath = join(base, 'mismatch.json');
    writeFileSync(mismatchPath, JSON.stringify([...kp.seed, ...other.publicKey]));
    assert.throws(() => driver.loadKeypairFile(mismatchPath), /public key mismatch/i);

    const badBytesKp = join(base, 'bad-bytes.json');
    const invalidArr = [...kp.seed, ...kp.publicKey];
    invalidArr[0] = 256;
    writeFileSync(badBytesKp, JSON.stringify(invalidArr));
    assert.throws(() => driver.loadKeypairFile(badBytesKp), /invalid byte/i);

    const bigKp = join(base, 'big.json');
    writeFileSync(bigKp, ' '.repeat(5000));
    assert.throws(() => driver.loadKeypairFile(bigKp), /size limit/i);

    const badUtf8Kp = join(base, 'bad-utf8.json');
    writeFileSync(badUtf8Kp, Buffer.from([0xff, 0xfe, 0xfd]));
    assert.throws(() => driver.loadKeypairFile(badUtf8Kp));

    const fifoKp = join(base, 'fifo.json');
    makeFifo(fifoKp);
    assert.throws(() => driver.loadKeypairFile(fifoKp), /regular file|FIFO/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('driver: Rpc enforces strict loopback authority, private url, redirect:error (H2), streaming/Content-Length cap (H3), and strict getAccount/getBalance (L2)', async () => {
  // L2: reject non-loopback, userinfo, decimal IPv4, query, fragment, backslash, invalid timeoutMs.
  for (const badUrl of [
    'https://api.mainnet-beta.solana.com',
    'http://169.254.169.254/latest',
    'http://127.0.0.1@evil.example:8899',
    'http://@127.0.0.1:8899',
    'http://2130706433:8899',
    'http://127.0.0.1:8899?foo=bar',
    'http://127.0.0.1:8899?',
    'http://127.0.0.1:8899#frag',
    'http://127.0.0.1:8899#',
    'http://127.0.0.1:8899\\evil',
    'http://127.0.0.1:0',
  ]) {
    assert.throws(() => new driver.Rpc(badUrl), /loopback|invalid URL/i, `expected Rpc(${badUrl}) to throw`);
  }
  assert.throws(() => new driver.Rpc('http://127.0.0.1:8899', 0), /timeout/i);

  // Valid IPv6 loopback accepted and .url is read-only.
  const ipv6Rpc = new driver.Rpc('http://[::1]:8899');
  assert.equal(ipv6Rpc.url, 'http://[::1]:8899/');
  assert.throws(() => { ipv6Rpc.url = 'http://evil.example/'; }, TypeError);

  let mode = 'mismatch-id';
  let redirectHits = 0;
  let lastRequestId = 0;
  const srv = createServer((req, res) => {
    if (req.url === '/redirected') {
      redirectHits++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: lastRequestId, result: 'followed-redirect' }));
      return;
    }
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      lastRequestId = body.id;
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('location', `http://127.0.0.1:${srv.address().port}/redirected`);
        res.end();
        return;
      }
      if (mode === 'http-500') {
        res.statusCode = 500;
        res.end('server error');
        return;
      }
      if (mode === 'huge-content-length') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(17 * 1024 * 1024) });
        res.end();
        return;
      }
      if (mode === 'chunked-oversize') {
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        for (let i = 0; i < 17; i++) {
          if (res.destroyed) break;
          res.write(chunk);
        }
        res.end();
        return;
      }
      if (mode === 'bad-utf8') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(Buffer.from([0xff, 0xfe, 0xfd]));
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (mode === 'mismatch-id') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id + 99, result: 'ok' }));
      } else if (mode === 'bad-version') {
        res.end(JSON.stringify({ jsonrpc: '1.0', id: body.id, result: 'ok' }));
      } else if (mode === 'rpc-error') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'sim failed', data: { logs: ['x'] } } }));
      } else if (mode === 'bad-account-slot') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: -1 }, value: null } }));
      } else if (mode === 'bad-account-data') {
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { context: { slot: 10 }, value: { lamports: 100, owner: driver.PROGRAM_ID, executable: false, data: ['AA==', 'base58'] } },
        }));
      } else if (mode === 'good-account') {
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { context: { slot: 12 }, value: { lamports: 42, owner: driver.PROGRAM_ID, executable: false, data: ['AQID', 'base64'] } },
        }));
      } else if (mode === 'bad-balance') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { value: -5 } }));
      } else if (mode === 'good-balance') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { value: 999 } }));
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
    mode = 'redirect';
    await assert.rejects(() => rpc.call('getHealth'));
    assert.equal(redirectHits, 0, 'redirect: error must block following 302 to /redirected');
    mode = 'http-500';
    await assert.rejects(() => rpc.call('getHealth'), /HTTP 500/);
    mode = 'huge-content-length';
    await assert.rejects(() => rpc.call('getHealth'), /size limit/i);
    mode = 'chunked-oversize';
    await assert.rejects(() => rpc.call('getHealth'), /size limit/i);
    mode = 'bad-utf8';
    await assert.rejects(() => rpc.call('getHealth'));
    mode = 'rpc-error';
    await assert.rejects(() => rpc.call('getHealth'), (err) => err instanceof driver.RpcError && err.code === -32002);

    // L2: getAccount and getBalance validation
    await assert.rejects(() => driver.getAccount(rpc, driver.PROGRAM_ID, 'bogus'), /commitment/i);
    await assert.rejects(() => driver.getBalance(rpc, driver.PROGRAM_ID, 'bogus'), /commitment/i);
    mode = 'bad-account-slot';
    await assert.rejects(() => driver.getAccount(rpc, driver.PROGRAM_ID), /malformed response/i);
    mode = 'bad-account-data';
    await assert.rejects(() => driver.getAccount(rpc, driver.PROGRAM_ID), /malformed account data/i);
    mode = 'good-account';
    const acc = await driver.getAccount(rpc, driver.PROGRAM_ID);
    assert.equal(acc.lamports, 42);
    assert.equal(acc.slot, 12);
    assert.deepEqual([...acc.data], [1, 2, 3]);
    mode = 'bad-balance';
    await assert.rejects(() => driver.getBalance(rpc, driver.PROGRAM_ID), /malformed response/i);
    mode = 'good-balance';
    assert.equal(await driver.getBalance(rpc, driver.PROGRAM_ID), 999);

    // waitForSignature refuses bogus commitment
    mode = 'ok';
    assert.equal(await rpc.call('getHealth'), 'ok');
    await assert.rejects(() => driver.waitForSignature(rpc, 'sig', 'bogus', 100), /commitment/i);
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});

test('client-vault: MemoryVaultStore enforces MAX_VAULT_PROFILES, CAS CONFLICT, and CANCELLED signal/assertCurrent; encrypted journal enforces dispose', async () => {
  // L5: MemoryVaultStore invariants
  const store = new MemoryVaultStore();
  assert.equal(MAX_VAULT_PROFILES, 16);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => store.add({ profileId: 'p-abort', rev: 1 }, { signal: ac.signal }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => store.add({ profileId: 'p-stale', rev: 1 }, {
    assertCurrent: () => { throw new Error('stale'); },
  }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => store.add({ profileId: '' }), (e) => e.code === 'INVALID_INPUT');

  for (let i = 0; i < MAX_VAULT_PROFILES; i++) {
    await store.add({ profileId: `p-${i}`, rev: 1 });
  }
  await assert.rejects(() => store.add({ profileId: 'p-0', rev: 1 }), (e) => e.code === 'ALREADY_EXISTS');
  await assert.rejects(() => store.add({ profileId: 'p-overflow', rev: 1 }), (e) => e.code === 'LIMIT_EXCEEDED');

  // CAS conflict and valid CAS
  await assert.rejects(() => store.compareAndSwap({ profileId: 'p-0', rev: 999 }, { profileId: 'p-0', rev: 1000 }),
    (e) => e.code === 'CONFLICT');
  await assert.rejects(() => store.compareAndSwap({ profileId: 'p-0', rev: 1 }, { profileId: 'p-0', rev: 2 }, { signal: ac.signal }),
    (e) => e.code === 'CANCELLED');
  await store.compareAndSwap({ profileId: 'p-0', rev: 1 }, { profileId: 'p-0', rev: 2 });
  assert.deepEqual(await store.get('p-0'), { profileId: 'p-0', rev: 2 });

  // Encrypted client journal lifecycle & reopened round-trip
  const encrypted = await createEncryptedClientJournal();
  assert.equal(typeof encrypted.profileId, 'string');
  assert.ok(encrypted.profileId.length > 0);
  const binding = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID, tradeId: 'ab'.repeat(32) };
  const before = await encrypted.record(binding);
  assert.equal(before.ok, true);
  assert.equal(before.value, null);
  const reopenedBefore = await encrypted.reopened(binding);
  assert.equal(reopenedBefore.ok, true);

  encrypted.dispose();
  encrypted.dispose();
  await assert.rejects(async () => encrypted.record(binding), /DISPOSED/i);
  await assert.rejects(async () => encrypted.reopened(binding), /DISPOSED/i);

  await assert.rejects(() => migrateClientJournal(null), /INVALID/i);
  await assert.rejects(() => prepareWithCancellationRetirement(null), /INVALID/i);
});

test('reader-check: enforces D5 mint/tokenProgram refusals (H1), strict loopback URL, strict u64 termsOf, genesis mismatch, and dispose aborts in-flight calls (L4)', async () => {
  const kp = driver.generateKeypair();
  const baseOpts = {
    rpc: { call: async () => 'ok' },
    validatorGenesis: '11111111111111111111111111111111',
    compiledGenesis: '11111111111111111111111111111111',
    rpcUrl: 'http://127.0.0.1:18899',
    programId: driver.PROGRAM_ID,
    programDataSha256: 'a'.repeat(64),
    soSha256: 'b'.repeat(64),
    mints: [{ id: 'usd6', address: driver.OPEN_MINT }],
    sleep: async () => {},
  };

  // Strict loopback URL refusal
  for (const badUrl of [
    'https://api.devnet.solana.com',
    'http://2130706433:18899',
    'http://127.0.0.1:18899?q=1',
    'http://127.0.0.1:18899?',
    'http://127.0.0.1:18899#frag',
    'http://127.0.0.1:18899#',
    'http://127.0.0.1@evil:18899',
  ]) {
    await assert.rejects(() => createReaderCheck({ ...baseOpts, rpcUrl: badUrl }), /loopback|rpcUrl/i);
  }
  await assert.rejects(() => createReaderCheck({ ...baseOpts, programDataSha256: 'not-hex' }), /sha256|hex/i);
  await assert.rejects(() => createReaderCheck({ ...baseOpts, rpc: null }), /rpc/i);
  await assert.rejects(() => createReaderCheck({ ...baseOpts, sleep: null }), /sleep/i);

  // H1 D5: localRegistry refuses wSOL and zero mints.
  for (const forbiddenMint of [WSOL_SPL_MINT, WSOL_2022_MINT, driver.SYSTEM_PROGRAM_ID]) {
    await assert.rejects(
      () => createReaderCheck({ ...baseOpts, mints: [{ id: 'bad', address: forbiddenMint }] }),
      /D5|wSOL|mint/i,
    );
  }

  // Genesis mismatch in validateLive fails closed.
  const wrongGenReader = await createReaderCheck({
    ...baseOpts,
    rpc: {
      call: async (method) => {
        if (method === 'getGenesisHash') return 'WrongGenesisHash111111111111111111111111111';
        return null;
      },
    },
  });
  try {
    await assert.rejects(() => wrongGenReader.validateLive());
  } finally {
    wrongGenReader.dispose();
  }

  // Post-dispose refusal for both validateLive and observe, plus invalid observe arguments.
  const reader = await createReaderCheck(baseOpts);
  await assert.rejects(() => reader.observe(null, 'ab'.repeat(32)), /invalid observe/i);
  await assert.rejects(() => reader.observe({}, 'not-hex'), /invalid observe/i);
  reader.dispose();
  reader.dispose();
  await assert.rejects(() => reader.validateLive(), /DISPOSED/i);
  await assert.rejects(() => reader.observe({}, 'ab'.repeat(32)), /DISPOSED/i);

  // L4: dispose() aborts in-flight calls cleanly.
  let releasePending;
  const inflightReader = await createReaderCheck({
    ...baseOpts,
    rpc: {
      call: () => new Promise((resolve) => { releasePending = resolve; }),
    },
  });
  const pending = inflightReader.validateLive();
  inflightReader.dispose();
  releasePending?.('11111111111111111111111111111111');
  await assert.rejects(() => pending, /DISPOSED|CANCELLED|ABORT/i);

  // H1 + L4: termsOf validates D5 mint/tokenProgram and strict u64 numeric fields.
  const validArgs = {
    orderId: new Uint8Array(32),
    buyer: kp.address,
    privateAgreementHash: new Uint8Array(32),
    capabilitiesHash: new Uint8Array(32),
    sellerNonce: new Uint8Array(32),
    revision: 1,
    amount: 10,
    acceptBefore: 100,
    expiry: 2000,
  };
  const nativeTerms = termsOf({
    compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address, args: validArgs,
  });
  assert.equal(nativeTerms.assetKind, 'native');
  assert.equal(nativeTerms.amountBaseUnits, '10');

  const splTerms = termsOf({
    compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
    args: validArgs, mint: driver.OPEN_MINT, tokenProgram: driver.SPL_PROGRAM_ID,
  });
  assert.equal(splTerms.assetKind, 'spl');
  assert.equal(splTerms.mint, driver.OPEN_MINT);

  assert.throws(() => termsOf({
    compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
    args: { ...validArgs, orderId: new Uint8Array(16) },
  }), /orderId|32/i);
  assert.throws(() => termsOf({
    compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
    args: validArgs, mint: driver.OPEN_MINT, tokenProgram: TOKEN_2022_PROGRAM_ID,
  }), /D5|tokenProgram/i);
  for (const forbiddenMint of [WSOL_SPL_MINT, WSOL_2022_MINT, driver.SYSTEM_PROGRAM_ID]) {
    assert.throws(() => termsOf({
      compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
      args: validArgs, mint: forbiddenMint, tokenProgram: driver.SPL_PROGRAM_ID,
    }), /D5|wSOL|mint/i);
  }
  assert.throws(() => termsOf({
    compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
    args: validArgs, mint: null, tokenProgram: driver.SPL_PROGRAM_ID,
  }), /native/i);
  for (const badNum of [undefined, NaN, -1, 1.5, '01', '18446744073709551616']) {
    assert.throws(() => termsOf({
      compiledGenesis: baseOpts.compiledGenesis, programId: driver.PROGRAM_ID, seller: kp.address,
      args: { ...validArgs, amount: badNum },
    }), /u64/i);
  }
});

test('run.mjs: inert import (0 signal listeners), ELF64/port guards, H4 ancestor symlinks, M3 bounded no-follow reads, M4 non-blocking FIFO-safe log open', async () => {
  const events = ['SIGINT', 'SIGTERM', 'SIGHUP', 'exit'];
  const beforeListeners = Object.fromEntries(events.map((e) => [e, process.listenerCount(e)]));
  const mod = await import('../../../contracts/solana/localnet/run.mjs');
  for (const e of events) {
    assert.equal(process.listenerCount(e), beforeListeners[e], `importing run.mjs must not attach ${e} listener`);
  }

  assert.equal(typeof mod.elfSbpfVersion, 'function');
  assert.equal(typeof mod.parsePortOffset, 'function');
  assert.equal(typeof mod.writeAtomicJson, 'function');
  assert.equal(typeof mod.readRegularBytesNoFollow, 'function');
  assert.equal(typeof mod.openLogFileNoFollow, 'function');
  assert.equal(typeof mod.runLocalnet, 'function');

  // parsePortOffset
  assert.equal(mod.parsePortOffset(undefined), 0);
  assert.equal(mod.parsePortOffset('400'), 400);
  for (const bad of ['', ' ', '-1', '1001', '1.5', '01', 'abc']) {
    assert.throws(() => mod.parsePortOffset(bad), /SOLANA_LOCALNET_PORT_OFFSET/);
  }

  // elfSbpfVersion
  assert.throws(() => mod.elfSbpfVersion(new Uint8Array(53)), /ELF64/i);
  assert.throws(() => mod.elfSbpfVersion('not-bytes'), /ELF64|Uint8Array/i);
  const elf = new Uint8Array(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2], 0);
  new DataView(elf.buffer).setUint32(48, 3, true);
  assert.equal(mod.elfSbpfVersion(elf), 3);

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p2p-sol-run-')));
  try {
    // Symlink target refused by writeAtomicJson
    const ext = join(base, 'ext.json');
    writeFileSync(ext, 'original');
    const sym = join(base, 'sym.json');
    symlinkSync(ext, sym);
    assert.throws(() => mod.writeAtomicJson(sym, { ok: true }), /symlink|regular/i);
    assert.equal(readFileSync(ext, 'utf8'), 'original');

    // L1: non-JSON-serializable body refused cleanly before touching filesystem
    const undefDest = join(base, 'undef.json');
    assert.throws(() => mod.writeAtomicJson(undefDest, undefined), /JSON-serializable/i);
    assert.throws(() => mod.writeAtomicJson(undefDest, () => {}), /JSON-serializable/i);
    assert.equal(existsSync(undefDest), false);

    // H4: symlinked ANCESTOR directory (with existing real subdir AND missing nested subdir) MUST be refused.
    const outside = join(base, 'outside');
    const outsideSub = join(outside, 'existing-sub');
    mkdirSync(outsideSub, { recursive: true, mode: 0o700 });
    const escapeLink = join(base, 'escape-link');
    symlinkSync(outside, escapeLink);
    assert.throws(() => mod.writeAtomicJson(join(escapeLink, 'existing-sub', 'out.json'), { ok: true }), /ancestor|symlink/i);
    assert.throws(() => mod.writeAtomicJson(join(escapeLink, 'existing-sub', 'new-sub', 'out.json'), { ok: true }), /ancestor|symlink/i);
    assert.equal(existsSync(join(outsideSub, 'out.json')), false);
    assert.equal(existsSync(join(outsideSub, 'new-sub')), false);

    // Valid nested writeAtomicJson succeeds
    const dest = join(base, 'nested', 'out.json');
    mod.writeAtomicJson(dest, { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), { ok: true });

    // M3: readRegularBytesNoFollow reads regular files, refuses symlinks, FIFOs, and oversized files.
    const regularFile = join(base, 'program.so');
    writeFileSync(regularFile, elf);
    assert.deepEqual(mod.readRegularBytesNoFollow(regularFile, 1024, 'program .so'), elf);
    assert.throws(() => mod.readRegularBytesNoFollow(regularFile, 32, 'program .so'), /exceeds maximum size/i);
    const symSo = join(base, 'sym.so');
    symlinkSync(regularFile, symSo);
    assert.throws(() => mod.readRegularBytesNoFollow(symSo, 1024, 'program .so'), /regular file|symlink/i);
    const fifoSo = join(base, 'fifo.so');
    makeFifo(fifoSo);
    assert.throws(() => mod.readRegularBytesNoFollow(fifoSo, 1024, 'program .so'), /regular file|FIFO/i);

    // M4: openLogFileNoFollow opens valid regular file (0o600), refuses symlink without truncating, refuses FIFO without blocking, and refuses ancestor symlink.
    const logTarget = join(base, 'keep-log.txt');
    writeFileSync(logTarget, 'untouched');
    const symLog = join(base, 'sym.log');
    symlinkSync(logTarget, symLog);
    assert.throws(() => mod.openLogFileNoFollow(symLog));
    assert.equal(readFileSync(logTarget, 'utf8'), 'untouched');

    const fifoLog = join(base, 'fifo.log');
    makeFifo(fifoLog);
    assert.throws(() => mod.openLogFileNoFollow(fifoLog));

    assert.throws(() => mod.openLogFileNoFollow(join(escapeLink, 'existing-sub', 'v.log')), /ancestor|symlink/i);

    const goodLog = join(base, 'validator.out');
    const fd = mod.openLogFileNoFollow(goodLog);
    try {
      assert.equal(typeof fd, 'number');
      assert.equal(lstatSync(goodLog).mode & 0o777, 0o600);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
