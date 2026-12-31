import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const FUZZ_PATH = path.resolve(ROOT, 'scripts/fuzz-evm-agreement-input.mjs');
const SCREENSHOTS_PATH = path.resolve(ROOT, 'scripts/capture-ux-screenshots.mjs');
const ORACLE_PATH = path.resolve(ROOT, 'scripts/vectors/g16_evm_independent.mjs');
const FIXTURE_JSON_PATH = path.resolve(ROOT, 'packages/wallet/test/fixtures/g16-evm-independent.json');

function withTemp(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'p2p-tooling-harden-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempAsync(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'p2p-tooling-harden-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// ---------- 1. scripts/fuzz-evm-agreement-input.mjs ----------

test('fuzz-evm-agreement-input: resource noSigCopy oracle catches parser copying oversized 66-byte signature and leaves no own Uint8Array.prototype.set property', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  let sigCase = null;
  for (let s = 0; s < 16 && !sigCase; s++) {
    for (let i = 7; i < 128; i += 8) {
      const c = fuzz.generateCase(s, i);
      if (c.descriptor.mutation === 'signature-66') {
        sigCase = c;
        break;
      }
    }
  }
  assert.ok(sigCase, 'expected signature-66 resource case');

  const hadOwnSetBefore = Object.prototype.hasOwnProperty.call(Uint8Array.prototype, 'set');
  const origSet = Uint8Array.prototype.set;

  // Real parser must still pass
  const realRes = fuzz.evaluateCase(sigCase);
  assert.equal(realRes.status, 'pass');
  assert.equal(Object.prototype.hasOwnProperty.call(Uint8Array.prototype, 'set'), hadOwnSetBefore);
  assert.equal(Uint8Array.prototype.set, origSet);

  // Naive parser that copies the 66-byte signature via Uint8Array.prototype.set before rejecting must fail!
  const naiveSigCopy = (input) => {
    const oversized = input.acceptances.find(a => a.signature.length === 66).signature;
    const dst = new Uint8Array(66);
    dst.set(oversized);
    return fuzz.realParser(input);
  };
  const naiveRes = fuzz.evaluateCase(sigCase, naiveSigCopy);
  assert.equal(naiveRes.status, 'counterexample');
  assert.equal(naiveRes.why, 'oversized-signature-copied');
  assert.equal(Object.prototype.hasOwnProperty.call(Uint8Array.prototype, 'set'), hadOwnSetBefore);
  assert.equal(Uint8Array.prototype.set, origSet);
});

test('fuzz-evm-agreement-input: bounded counterexample truncates by UTF-8 bytes (not UTF-16 code units)', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  assert.equal(typeof fuzz.boundedCounterexample, 'function');
  const payload = { kind: 'counterexample', observed: 'bad-code', detail: '\u20ac'.repeat(1500) };
  const rawJson = JSON.stringify(payload);
  assert.ok(rawJson.length <= 4096, 'UTF-16 code units must fit <= 4096');
  assert.ok(Buffer.byteLength(rawJson, 'utf8') > 4096, 'UTF-8 bytes must exceed 4096');

  const truncated = fuzz.boundedCounterexample(payload);
  assert.deepEqual(truncated, { truncated: true, kind: 'counterexample', observed: 'bad-code' });
  assert.ok(Buffer.byteLength(JSON.stringify(truncated), 'utf8') <= 4096);

  // Small UTF-8 payload passes through unchanged
  const small = { kind: 'counterexample', observed: 'INVALID_INPUT', detail: 'ok' };
  assert.deepEqual(fuzz.boundedCounterexample(small), small);
});

test('fuzz-evm-agreement-input: validateParams / runCampaign ignore Object.prototype pollution and reject hostile accessors/null', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  const hits = [];
  Object.defineProperty(Object.prototype, 'cases', {
    configurable: true,
    get() { hits.push('cases'); return 9999; },
  });
  Object.defineProperty(Object.prototype, 'caseIndex', {
    configurable: true,
    get() { hits.push('caseIndex'); return 0; },
  });
  try {
    assert.doesNotThrow(() => fuzz.validateParams({ seed: 7 }));
    const m = fuzz.runCampaign({ seed: 7, cases: 8 });
    assert.equal(m.status, 'pass');
    assert.equal(m.executedCases, 8);
    assert.equal(m.replayCaseIndex, null);
    assert.deepEqual(hits, []);

    assert.throws(() => fuzz.validateParams(null), RangeError);
    assert.throws(() => fuzz.runCampaign(null), RangeError);
    let getterCalled = 0;
    const hostileParams = {};
    Object.defineProperty(hostileParams, 'seed', {
      enumerable: true,
      get() { getterCalled++; return 1; },
    });
    assert.throws(() => fuzz.validateParams(hostileParams), RangeError);
    assert.equal(getterCalled, 0);
  } finally {
    delete Object.prototype.cases;
    delete Object.prototype.caseIndex;
  }
});

test('fuzz-evm-agreement-input: deepFrozen rejects non-enumerable unfrozen nested objects and forged signature getters', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  const c = fuzz.generateCase(1, 0);
  assert.equal(c.expected.accepted, true);

  // Non-enumerable unfrozen property attached to frozen snapshot must be caught
  const nonEnumUnfrozen = (input) => {
    const snap = fuzz.realParser(input);
    const wrapped = { ...snap };
    Object.defineProperty(wrapped, 'hidden', { value: { mutable: true }, enumerable: false });
    return Object.freeze(wrapped);
  };
  const r1 = fuzz.evaluateCase(c, nonEnumUnfrozen);
  assert.equal(r1.status, 'counterexample');
  assert.equal(r1.why, 'snapshot-not-frozen');

  // Forged signature own getter returning fake buffer/byteLength
  const c2 = fuzz.generateCase(1, 0);
  const forgedSig = (input) => {
    const snap = fuzz.realParser(input);
    const fakeSig = new Uint8Array(new ArrayBuffer(128), 8, 65);
    fakeSig.set(snap.acceptances[0].signature);
    Object.defineProperty(fakeSig, 'byteOffset', { value: 0 });
    Object.defineProperty(fakeSig, 'buffer', { value: new ArrayBuffer(65) });
    const acc0 = Object.freeze({ ...snap.acceptances[0], signature: fakeSig });
    return Object.freeze({ ...snap, acceptances: Object.freeze([acc0, snap.acceptances[1]]) });
  };
  const r2 = fuzz.evaluateCase(c2, forgedSig);
  assert.equal(r2.status, 'counterexample');
  assert.equal(r2.why, 'signature-not-compact');
});

test('fuzz-evm-agreement-input: CLI refuses dangling symlink output and trailing separator with exit code 2 without running campaign', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  withTemp(dir => {
    const danglingToSource = path.join(dir, 'dangling-source.json');
    const sourceTarget = path.join(ROOT, 'fuzz-dangling-should-not-exist.json');
    symlinkSync(sourceTarget, danglingToSource);

    const danglingLocal = path.join(dir, 'dangling-local.json');
    const localTarget = path.join(dir, 'nonexistent-target.json');
    symlinkSync(localTarget, danglingLocal);

    const stderrWrite = process.stderr.write;
    let errText = '';
    process.stderr.write = (chunk) => { errText += String(chunk); return true; };
    try {
      assert.equal(fuzz.main(['--seed', '1', '--cases', '8', '--output', danglingToSource]), 2);
      assert.equal(fuzz.main(['--seed', '1', '--cases', '8', '--output', danglingLocal]), 2);
      assert.equal(fuzz.main(['--seed', '1', '--cases', '8', '--output', path.join(dir, 'trailing.json') + path.sep]), 2);
    } finally {
      process.stderr.write = stderrWrite;
    }
    assert.equal(existsSync(sourceTarget), false);
    assert.equal(existsSync(localTarget), false);
    assert.match(errText, /invalid arguments/);
  });
});

// ---------- 2. scripts/capture-ux-screenshots.mjs ----------

test('capture-ux-screenshots: importing module is inert and exports strict arg/route/static/path guards', async () => {
  // Subprocess inert-import guard
  const sub = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', 'await import(process.argv[1])', SCREENSHOTS_PATH],
    { encoding: 'utf8', timeout: 15000, cwd: tmpdir() },
  );
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, '');
  assert.equal(sub.stderr, '');

  const mod = await import(pathToFileURL(SCREENSHOTS_PATH).href);
  assert.equal(typeof mod.parseCaptureArgs, 'function');
  assert.equal(typeof mod.isSameOriginRouteUrl, 'function');
  assert.equal(typeof mod.createDemoStaticHandler, 'function');
  assert.equal(typeof mod.assertSafeScreenshotPath, 'function');

  // Arg validation
  withTemp(dir => {
    const ok = mod.parseCaptureArgs([dir, 'ux-check-01']);
    assert.equal(ok.output, path.resolve(dir));
    assert.equal(ok.label, 'ux-check-01');
    assert.equal(Object.isFrozen(ok), true);

    assert.throws(() => mod.parseCaptureArgs([]), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir]), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir, 'ok', 'extra']), RangeError);
    assert.throws(() => mod.parseCaptureArgs(['', 'ok']), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir + '\0x', 'ok']), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir, 'UPPER']), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir, '../escape']), RangeError);
    assert.throws(() => mod.parseCaptureArgs([dir, 'a'.repeat(33)]), RangeError);

    // Pre-existing symlink output dir refused
    const symOut = path.join(dir, 'sym-out');
    const realSub = path.join(dir, 'real-sub');
    mkdirSync(realSub);
    symlinkSync(realSub, symOut);
    assert.throws(() => mod.parseCaptureArgs([symOut, 'ok']), RangeError);

    // Pre-existing regular file as output dir refused
    const fileOut = path.join(dir, 'file-out');
    writeFileSync(fileOut, 'x');
    assert.throws(() => mod.parseCaptureArgs([fileOut, 'ok']), RangeError);

    // Screenshot path symlink refused
    const shotSym = path.join(dir, 'ok-home-desktop.png');
    symlinkSync(fileOut, shotSym);
    assert.throws(() => mod.assertSafeScreenshotPath(dir, 'ok-home-desktop.png'), RangeError);
    assert.throws(() => mod.assertSafeScreenshotPath(dir, '../escape.png'), RangeError);
  });

  // Same-origin route helper never throws on malformed URLs
  assert.equal(mod.isSameOriginRouteUrl('http://127.0.0.1:4321/p2p-offramp/', 'http://127.0.0.1:4321'), true);
  assert.equal(mod.isSameOriginRouteUrl('https://evil.example/p2p-offramp/', 'http://127.0.0.1:4321'), false);
  assert.equal(mod.isSameOriginRouteUrl('not a url :::', 'http://127.0.0.1:4321'), false);
  assert.equal(mod.isSameOriginRouteUrl('', 'http://127.0.0.1:4321'), false);
});

test('capture-ux-screenshots: static handler rejects non-GET, traversal, symlinks, bad extensions, and sets nosniff/no-store', async () => {
  const mod = await import(pathToFileURL(SCREENSHOTS_PATH).href);
  await withTempAsync(async (dir) => {
    const out = path.join(dir, 'demo');
    const outside = path.join(dir, 'secret.html');
    mkdirSync(out);
    writeFileSync(path.join(out, 'index.html'), '<h1>ok</h1>');
    writeFileSync(path.join(out, 'app.js'), 'console.log(1);');
    writeFileSync(path.join(out, 'secret.env'), 'SECRET=1');
    writeFileSync(outside, 'TOP_SECRET');
    symlinkSync(outside, path.join(out, 'linked.html'));

    const server = createServer(mod.createDemoStaticHandler(out));
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const okHtml = await fetch(`${base}/p2p-offramp/`);
      assert.equal(okHtml.status, 200);
      assert.equal(okHtml.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okHtml.headers.get('cache-control'), 'no-store');
      assert.match(okHtml.headers.get('content-type'), /^text\/html/);
      assert.equal(await okHtml.text(), '<h1>ok</h1>');

      const post = await fetch(`${base}/p2p-offramp/`, { method: 'POST' });
      assert.equal(post.status, 405);

      const outsidePrefix = await fetch(`${base}/index.html`);
      assert.equal(outsidePrefix.status, 404);

      const traversal = await fetch(`${base}/p2p-offramp/%2e%2e/secret.html`);
      assert.equal(traversal.status, 404);

      const badExt = await fetch(`${base}/p2p-offramp/secret.env`);
      assert.equal(badExt.status, 404);

      const symlinked = await fetch(`${base}/p2p-offramp/linked.html`);
      assert.equal(symlinked.status, 404);
    } finally {
      await new Promise(done => server.close(done));
    }
  });
});

// ---------- 3. scripts/vectors/g16_evm_independent.mjs ----------

function buildMockOracleTree(dir, opts = {}) {
  const nm = path.join(dir, 'node_modules');
  const sha3Dir = path.join(nm, 'js-sha3');
  const sha3SrcDir = path.join(sha3Dir, 'src');
  const ellipticDir = path.join(nm, 'elliptic');
  const ellipticEcDir = path.join(ellipticDir, 'lib', 'elliptic', 'ec');
  mkdirSync(sha3SrcDir, { recursive: true });
  mkdirSync(ellipticEcDir, { recursive: true });

  const nobleSha3Path = path.resolve(ROOT, 'node_modules/@noble/hashes/sha3.js');
  const nobleSecpPath = path.resolve(ROOT, 'node_modules/@noble/curves/secp256k1.js');

  const sha3Index = `
    const { keccak_256: nobleKeccak } = require(${JSON.stringify(nobleSha3Path)});
    function keccak_256(input) {
      const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
      return Buffer.from(nobleKeccak(bytes)).toString('hex');
    }
    module.exports = { keccak_256 };
  `;
  const ellipticIndex = `
    const { secp256k1 } = require(${JSON.stringify(nobleSecpPath)});
    const toHex = (bytes) => Buffer.from(bytes).toString('hex');
    const fromHex = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
    class BnWrap {
      constructor(big) { this.big = big; }
      toString(base, width) {
        let s = this.big.toString(base);
        if (width) s = s.padStart(width, '0');
        return s;
      }
    }
    class EC {
      constructor(curve) {
        if (curve !== 'secp256k1') throw new Error('bad curve');
      }
      keyFromPrivate(hex) {
        const priv = fromHex(hex);
        const pub = secp256k1.getPublicKey(priv, false);
        return {
          priv,
          getPublic(compact, enc) {
            const p = secp256k1.getPublicKey(priv, !!compact);
            return enc === 'hex' ? toHex(p) : p;
          },
          sign(msgHex, signOpts) {
            const msg = fromHex(msgHex);
            const sig = secp256k1.sign(msg, priv, { lowS: signOpts?.canonical !== false, prehash: false, format: 'recovered' });
            const recoveryParam = sig[0];
            const rBytes = sig.slice(1, 33);
            const sBytes = sig.slice(33, 65);
            const compact64 = sig.slice(1, 65);
            return {
              r: new BnWrap(BigInt('0x' + toHex(rBytes))),
              s: new BnWrap(BigInt('0x' + toHex(sBytes))),
              recoveryParam,
              _compact64: compact64,
              _recovered65: sig,
            };
          },
        };
      }
      verify(msgHex, sig, key) {
        const pub = secp256k1.getPublicKey(key.priv, false);
        return secp256k1.verify(sig._compact64, fromHex(msgHex), pub, { prehash: false, lowS: true });
      }
      recoverPubKey(msgBuf, sig, recId) {
        const raw = new Uint8Array(65);
        raw[0] = recId;
        raw.set(sig._compact64, 1);
        const pub = secp256k1.recoverPublicKey(raw, new Uint8Array(msgBuf), { prehash: false });
        return {
          encode(enc, compact) {
            if (enc !== 'hex') throw new Error('enc');
            const pt = secp256k1.Point.fromBytes(pub).toBytes(!!compact);
            return toHex(pt);
          },
        };
      }
    }
    module.exports = { ec: EC };
  `;

  writeFileSync(path.join(sha3Dir, 'package.json'), JSON.stringify({
    name: 'js-sha3',
    version: opts.sha3Version ?? '0.8.0',
    license: opts.sha3License ?? 'MIT',
    main: 'src/sha3.js',
  }));
  writeFileSync(path.join(sha3SrcDir, 'sha3.js'), sha3Index);

  writeFileSync(path.join(ellipticDir, 'package.json'), JSON.stringify({
    name: 'elliptic',
    version: opts.ellipticVersion ?? '6.6.1',
    license: opts.ellipticLicense ?? 'MIT',
    main: 'lib/elliptic/ec/index.js',
  }));
  writeFileSync(path.join(ellipticEcDir, 'index.js'), ellipticIndex);

  const lock = opts.lockOverride ?? {
    lockfileVersion: 3,
    packages: {
      'node_modules/js-sha3': {
        version: '0.8.0',
        integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
      },
      'node_modules/elliptic': {
        version: '6.6.1',
        integrity: 'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==',
      },
    },
  };
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  return { nm, sha3Index, ellipticIndex, lock };
}

test('g16_evm_independent: inert on import, refuses relative/symlink/malformed paths, and reproduces exact canonical fixture vectors', async () => {
  // Inert on import
  const sub = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', 'await import(process.argv[1])', ORACLE_PATH],
    { encoding: 'utf8', timeout: 15000, cwd: tmpdir() },
  );
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, '');
  assert.equal(sub.stderr, '');

  const mod = await import(pathToFileURL(ORACLE_PATH).href);
  assert.equal(typeof mod.validateOracleRoot, 'function');
  assert.equal(typeof mod.generateIndependentVectors, 'function');
  assert.equal(typeof mod.main, 'function');

  // Relative path, null byte, non-node_modules basename, symlinked node_modules/lock/source all refused
  withTemp(dir => {
    assert.throws(() => mod.validateOracleRoot('node_modules'));
    assert.throws(() => mod.validateOracleRoot(path.join(dir, 'node_modules\0x')));
    const wrongName = path.join(dir, 'other_dir');
    mkdirSync(wrongName);
    assert.throws(() => mod.validateOracleRoot(wrongName));

    const { nm } = buildMockOracleTree(dir);

    // Symlinked node_modules refused
    const symNmParent = path.join(dir, 'sym-parent');
    mkdirSync(symNmParent);
    const symNm = path.join(symNmParent, 'node_modules');
    symlinkSync(nm, symNm);
    assert.throws(() => mod.validateOracleRoot(symNm));

    // Exact canonical vector parity!
    const expectedFixture = JSON.parse(readFileSync(FIXTURE_JSON_PATH, 'utf8'));
    const generated = mod.generateIndependentVectors(nm);
    assert.equal(generated.version, 1);
    assert.equal(generated.provenance.kind, expectedFixture.provenance.kind);
    assert.equal(generated.provenance.sourcePackageLockSha256, sha256(readFileSync(path.join(dir, 'package-lock.json'))));
    assert.equal(generated.provenance.providers.length, 2);
    assert.deepEqual(generated.vectors, expectedFixture.vectors);

    // CLI invocation matches exported output
    const cli = spawnSync(process.execPath, [ORACLE_PATH, nm], { encoding: 'utf8', timeout: 15000, cwd: tmpdir() });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).vectors, expectedFixture.vectors);
  });

  // Tampered lockfile integrity / wrong version / symlinked source file refused
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, {
      lockOverride: {
        lockfileVersion: 3,
        packages: {
          'node_modules/js-sha3': { version: '0.8.0', integrity: 'not-valid-sri' },
          'node_modules/elliptic': { version: '6.6.1', integrity: 'sha512-BBBB' },
        },
      },
    });
    assert.throws(() => mod.generateIndependentVectors(nm));
  });

  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, { sha3License: 'GPL-3.0' });
    assert.throws(() => mod.generateIndependentVectors(nm));
  });

  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir);
    const outsideFile = path.join(dir, 'outside.js');
    writeFileSync(outsideFile, 'module.exports = {};');
    const targetSrc = path.join(nm, 'js-sha3', 'src', 'sha3.js');
    rmSync(targetSrc);
    symlinkSync(outsideFile, targetSrc);
    assert.throws(() => mod.generateIndependentVectors(nm));
  });

  // Malicious package.json main escaping package directory must be refused before require()
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir);
    const escapedJs = path.join(dir, 'escaped-entry.js');
    writeFileSync(escapedJs, 'throw new Error("SHOULD_NEVER_EXECUTE");');
    writeFileSync(path.join(nm, 'js-sha3', 'package.json'), JSON.stringify({
      name: 'js-sha3',
      version: '0.8.0',
      license: 'MIT',
      main: '../../escaped-entry.js',
    }));
    assert.throws(() => mod.generateIndependentVectors(nm), /escapes expected root/);
  });
});

// ---------- 4. scripts/distribution/test-fixture.mjs ----------

test('distribution/test-fixture: idempotent dispose, frozen handle, strict outDir validation, and post-dispose refusal', async () => {
  const mod = await import(pathToFileURL(path.resolve(ROOT, 'scripts/distribution/test-fixture.mjs')).href);
  assert.equal(typeof mod.createBoundDistributionFixture, 'function');
  assert.equal(typeof mod.validateFixtureStageOutDir, 'function');

  withTemp(dir => {
    const fakeRoot = path.join(dir, 'fixture-root');
    mkdirSync(fakeRoot);
    const linkToRepo = path.join(dir, 'link-to-repo');
    symlinkSync(ROOT, linkToRepo);
    assert.throws(() => mod.validateFixtureStageOutDir('', fakeRoot));
    assert.throws(() => mod.validateFixtureStageOutDir('relative/out', fakeRoot));
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(dir, 'bad\0out'), fakeRoot));
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(fakeRoot, 'inside'), fakeRoot));
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(ROOT, 'inside-repo'), fakeRoot));
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(linkToRepo, 'nonexistent-sub', 'out'), fakeRoot));
    const okDir = path.join(dir, 'valid-out');
    assert.equal(mod.validateFixtureStageOutDir(okDir, fakeRoot), path.resolve(okDir));
  });

  const fixture = await mod.createBoundDistributionFixture();
  try {
    assert.equal(Object.isFrozen(fixture), true);
    assert.equal(Object.isFrozen(fixture.toolingHashes), true);
    await assert.rejects(() => fixture.stage('relative/out'), /INVALID_STAGE_OUTPUT/);
    await assert.rejects(() => fixture.stage(path.join(fixture.root, 'inside')), /INVALID_STAGE_OUTPUT/);
    await assert.rejects(() => fixture.stage(path.join(ROOT, 'inside-repo')), /INVALID_STAGE_OUTPUT/);
  } finally {
    // Concurrent and repeated dispose must succeed idempotently without throwing
    await Promise.all([fixture.dispose(), fixture.dispose()]);
    await fixture.dispose();
  }
  await assert.rejects(() => fixture.stage(path.join(tmpdir(), 'p2p-after-dispose')), /FIXTURE_DISPOSED/);
});
