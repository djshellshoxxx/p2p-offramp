import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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

const VALID_SHA512_A = 'sha512-' + 'A'.repeat(86) + '==';
const VALID_SHA512_B = 'sha512-' + 'B'.repeat(86) + '==';

function withTemp(fn) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'p2p-tooling-harden-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempAsync(fn) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'p2p-tooling-harden-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasHistoricalCommit(commit) {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{tree}`], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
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

  const hadOwnSetBefore = Object.hasOwn(Uint8Array.prototype, 'set');
  const origSet = Uint8Array.prototype.set;

  const realRes = fuzz.evaluateCase(sigCase);
  assert.equal(realRes.status, 'pass');
  assert.equal(Object.hasOwn(Uint8Array.prototype, 'set'), hadOwnSetBefore);
  assert.equal(Uint8Array.prototype.set, origSet);

  const naiveSigCopy = (input) => {
    const oversized = input.acceptances.find(a => a.signature.length === 66).signature;
    const dst = new Uint8Array(66);
    dst.set(oversized);
    return fuzz.realParser(input);
  };
  const naiveRes = fuzz.evaluateCase(sigCase, naiveSigCopy);
  assert.equal(naiveRes.status, 'counterexample');
  assert.equal(naiveRes.why, 'oversized-signature-copied');
  assert.equal(Object.hasOwn(Uint8Array.prototype, 'set'), hadOwnSetBefore);
  assert.equal(Uint8Array.prototype.set, origSet);

  // Flipping instr.noSigCopy getter must never leak Uint8Array.prototype.set
  let reads = 0;
  const flippingInstrCase = {
    ...sigCase,
    extra: {
      ...sigCase.extra,
      instr: Object.defineProperty({}, 'noSigCopy', {
        enumerable: true,
        get() { reads++; return reads === 1; },
      }),
    },
  };
  fuzz.evaluateCase(flippingInstrCase);
  assert.equal(Object.hasOwn(Uint8Array.prototype, 'set'), hadOwnSetBefore);
  assert.equal(Uint8Array.prototype.set, origSet);

  // Codex 5113248014 regression: parser copying 66-byte signature through its load-time cached u8Set intrinsic MUST be caught
  withTemp(dir => {
    const root = path.join(dir, 'fixture-cached-u8set');
    const files = [
      'package.json',
      'scripts/fuzz-evm-agreement-input.mjs',
      'scripts/lib/is-main.mjs',
      'packages/schemas/src/evm-agreement-input.ts',
      'packages/schemas/src/core.ts',
      'packages/schemas/src/vault.ts',
    ];
    for (const rel of files) {
      const dst = path.join(root, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, readFileSync(path.join(ROOT, rel)));
    }
    const parserCopyPath = path.join(root, 'packages/schemas/src/evm-agreement-input.ts');
    const origParserSrc = readFileSync(parserCopyPath, 'utf8');
    const targetLine = 'if (lenGet.call(value) !== 65) return fail();';
    assert.ok(origParserSrc.includes(targetLine), 'expected signature length guard in evm-agreement-input.ts');
    const mutatedParserSrc = origParserSrc.replace(
      targetLine,
      'const sigLen = lenGet.call(value); if (sigLen === 66) { u8Set.call(new NativeU8(66), value as Uint8Array); } if (sigLen !== 65) return fail();',
    );
    writeFileSync(parserCopyPath, mutatedParserSrc);
    const outFile = path.join(dir, 'metrics.json');
    const sub = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/fuzz-evm-agreement-input.mjs'), '--seed', '1', '--cases', '64', '--output', outFile],
      { encoding: 'utf8', timeout: 60000, cwd: dir },
    );
    assert.equal(sub.status, 1, `expected counterexample exit 1, got ${sub.status}; stderr=${sub.stderr}`);
    const metrics = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.equal(metrics.status, 'counterexample');
    assert.equal(metrics.firstFailure?.mutation, 'signature-66');
    assert.equal(metrics.firstFailure?.why, 'oversized-signature-copied');
  });
});

test('fuzz-evm-agreement-input: boundedCounterexample truncates by UTF-8 bytes, ignores Object.prototype pollution, and handles undefined', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  assert.equal(typeof fuzz.boundedCounterexample, 'function');
  const payload = { kind: 'counterexample', observed: 'bad-code', detail: '\u20ac'.repeat(1500) };
  const rawJson = JSON.stringify(payload);
  assert.ok(rawJson.length <= 4096, 'UTF-16 code units must fit <= 4096');
  assert.ok(Buffer.byteLength(rawJson, 'utf8') > 4096, 'UTF-8 bytes must exceed 4096');

  const truncated = fuzz.boundedCounterexample(payload);
  assert.deepEqual(truncated, { truncated: true, kind: 'counterexample', observed: 'bad-code' });
  assert.ok(Buffer.byteLength(JSON.stringify(truncated), 'utf8') <= 4096);

  const small = { kind: 'counterexample', observed: 'INVALID_INPUT', detail: 'ok' };
  assert.deepEqual(fuzz.boundedCounterexample(small), small);

  // undefined must not throw
  assert.deepEqual(fuzz.boundedCounterexample(undefined), { truncated: true, kind: 'unknown', observed: 'unknown' });

  // Object.prototype.kind must not leak into truncated fallback
  Object.defineProperty(Object.prototype, 'kind', { configurable: true, value: 'POLLUTED' });
  try {
    const noOwnKind = { observed: 'x', detail: '\u20ac'.repeat(1500) };
    assert.deepEqual(fuzz.boundedCounterexample(noOwnKind), { truncated: true, kind: 'unknown', observed: 'x' });
  } finally {
    delete Object.prototype.kind;
  }
});

test('fuzz-evm-agreement-input: validateParams / runCampaign defeat double-read Proxy TOCTOU and Object.prototype pollution', async () => {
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

    // M-1 regression: Proxy returning invalid cases=4 on read 1 and valid cases=8 on read 2 must fail!
    let casesReads = 0;
    const flippingCasesProxy = new Proxy({ seed: 1, cases: 8 }, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'cases') {
          casesReads++;
          return { value: casesReads === 1 ? 4 : 8, enumerable: true, writable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    assert.throws(() => fuzz.runCampaign(flippingCasesProxy), RangeError);
    assert.equal(casesReads, 1, 'params.cases must be read exactly once');
  } finally {
    delete Object.prototype.cases;
    delete Object.prototype.caseIndex;
  }
});

test('fuzz-evm-agreement-input: checkAccept classifies throwing-getter snapshots as counterexample and rejects resizable ArrayBuffers and forged signature getters', async () => {
  const fuzz = await import(pathToFileURL(FUZZ_PATH).href);
  const c = fuzz.generateCase(1, 0);
  assert.equal(c.expected.accepted, true);

  // M-2 regression 1: Throwing getter on frozen snapshot must be counterexample (snapshot-not-frozen), NOT harness-error!
  const throwingGetterSnap = () => Object.freeze({
    get privateAgreement() { throw new Error('boom'); },
  });
  const rThrow = fuzz.evaluateCase(c, throwingGetterSnap);
  assert.equal(rThrow.status, 'counterexample');
  assert.equal(rThrow.why, 'snapshot-not-frozen');

  // Non-enumerable unfrozen property attached to frozen snapshot must be caught
  const nonEnumUnfrozen = (input) => {
    const snap = fuzz.realParser(input);
    const wrapped = { ...snap };
    Object.defineProperty(wrapped, 'hidden', { value: { mutable: true }, enumerable: false });
    return Object.freeze(wrapped);
  };
  const r1 = fuzz.evaluateCase(fuzz.generateCase(1, 0), nonEnumUnfrozen);
  assert.equal(r1.status, 'counterexample');
  assert.equal(r1.why, 'snapshot-not-frozen');

  // M-2 regression 2: Resizable ArrayBuffer backing a 65-byte signature must fail!
  const resizableSig = (input) => {
    const snap = fuzz.realParser(input);
    const rab = new ArrayBuffer(65, { maxByteLength: 128 });
    const sig = new Uint8Array(rab);
    sig.set(snap.acceptances[0].signature);
    const acc0 = Object.freeze({ ...snap.acceptances[0], signature: sig });
    return Object.freeze({ ...snap, acceptances: Object.freeze([acc0, snap.acceptances[1]]) });
  };
  const rRab = fuzz.evaluateCase(fuzz.generateCase(1, 0), resizableSig);
  assert.equal(rRab.status, 'counterexample');
  assert.equal(rRab.why, 'signature-not-compact');

  // Forged signature own getter returning fake buffer/byteLength
  const forgedSig = (input) => {
    const snap = fuzz.realParser(input);
    const fakeSig = new Uint8Array(new ArrayBuffer(128), 8, 65);
    fakeSig.set(snap.acceptances[0].signature);
    Object.defineProperty(fakeSig, 'byteOffset', { value: 0 });
    Object.defineProperty(fakeSig, 'buffer', { value: new ArrayBuffer(65) });
    const acc0 = Object.freeze({ ...snap.acceptances[0], signature: fakeSig });
    return Object.freeze({ ...snap, acceptances: Object.freeze([acc0, snap.acceptances[1]]) });
  };
  const r2 = fuzz.evaluateCase(fuzz.generateCase(1, 0), forgedSig);
  assert.equal(r2.status, 'counterexample');
  assert.equal(r2.why, 'signature-not-compact');
});

test('fuzz-evm-agreement-input: CLI refuses dangling symlink output, trailing separator, and throwing Proxy argv without leaking errors', async () => {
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

      // L-2 regression: Proxy argv throwing secret message must not leak to stderr
      const hostileArgv = new Proxy([], {
        getOwnPropertyDescriptor() { throw new RangeError('SECRET_PROXY_TOKEN'); },
      });
      assert.equal(fuzz.main(hostileArgv), 2);
    } finally {
      process.stderr.write = stderrWrite;
    }
    assert.equal(existsSync(sourceTarget), false);
    assert.equal(existsSync(localTarget), false);
    assert.match(errText, /invalid arguments/);
    assert.equal(errText.includes('SECRET_PROXY_TOKEN'), false);
  });
});

// ---------- 2. scripts/capture-ux-screenshots.mjs ----------

test('capture-ux-screenshots: importing module is inert and enforces strict arg, symlinked-parent, opaque-origin, and screenshot-dir guards', async () => {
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

    // Pre-existing symlink output dir and symlinked parent dir (M-5) refused
    const symOut = path.join(dir, 'sym-out');
    const realSub = path.join(dir, 'real-sub');
    mkdirSync(realSub);
    symlinkSync(realSub, symOut);
    assert.throws(() => mod.parseCaptureArgs([symOut, 'ok']), RangeError);
    assert.throws(() => mod.parseCaptureArgs([path.join(symOut, 'new-child'), 'ok']), RangeError);

    // Pre-existing regular file as output dir refused
    const fileOut = path.join(dir, 'file-out');
    writeFileSync(fileOut, 'x');
    assert.throws(() => mod.parseCaptureArgs([fileOut, 'ok']), RangeError);

    // M-5 regression: assertSafeScreenshotPath refuses symlinked dir AND symlinked target PNG
    assert.throws(() => mod.assertSafeScreenshotPath(symOut, 'ok-home-desktop.png'), RangeError);
    const shotSym = path.join(dir, 'ok-home-desktop.png');
    symlinkSync(fileOut, shotSym);
    assert.throws(() => mod.assertSafeScreenshotPath(dir, 'ok-home-desktop.png'), RangeError);
    assert.throws(() => mod.assertSafeScreenshotPath(dir, '../escape.png'), RangeError);
  });

  // M-6 regression: opaque 'null' origin URLs never match 'null'
  assert.equal(mod.isSameOriginRouteUrl('http://127.0.0.1:4321/p2p-offramp/', 'http://127.0.0.1:4321'), true);
  assert.equal(mod.isSameOriginRouteUrl('https://evil.example/p2p-offramp/', 'http://127.0.0.1:4321'), false);
  assert.equal(mod.isSameOriginRouteUrl('file:///etc/passwd', 'null'), false);
  assert.equal(mod.isSameOriginRouteUrl('data:text/html,hi', 'null'), false);
  assert.equal(mod.isSameOriginRouteUrl('not a url :::', 'http://127.0.0.1:4321'), false);
  assert.equal(mod.isSameOriginRouteUrl('', 'http://127.0.0.1:4321'), false);
});

test('capture-ux-screenshots: static handler rejects non-GET, backslash/control-char smuggling, traversal, symlinks, bad extensions, and supports HEAD', async () => {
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

    const handler = mod.createDemoStaticHandler(out);

    // M-4 regression: direct raw request URL checks for backslash & tab/CR/LF smuggling
    for (const badUrl of ['/\\evil.com/p2p-offramp/index.html', '/\t/evil.com/p2p-offramp/index.html', '//evil.com/p2p-offramp/index.html']) {
      let status = 0;
      const res = {
        headersSent: false,
        writeHead(code) { status = code; this.headersSent = true; },
        end() {},
      };
      handler({ method: 'GET', url: badUrl }, res);
      assert.equal(status, 400, `expected 400 for ${JSON.stringify(badUrl)}`);
    }

    const server = createServer(handler);
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const okHtml = await fetch(`${base}/p2p-offramp/`);
      assert.equal(okHtml.status, 200);
      assert.equal(okHtml.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(okHtml.headers.get('cache-control'), 'no-store');
      assert.equal(okHtml.headers.get('content-length'), String(Buffer.byteLength('<h1>ok</h1>')));
      assert.match(okHtml.headers.get('content-type'), /^text\/html/);
      assert.equal(await okHtml.text(), '<h1>ok</h1>');

      const headHtml = await fetch(`${base}/p2p-offramp/`, { method: 'HEAD' });
      assert.equal(headHtml.status, 200);
      assert.equal(headHtml.headers.get('content-length'), String(Buffer.byteLength('<h1>ok</h1>')));
      assert.equal(await headHtml.text(), '');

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
      server.closeAllConnections?.();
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
    main: opts.sha3Main ?? 'src/sha3.js',
  }));
  writeFileSync(path.join(sha3SrcDir, 'sha3.js'), sha3Index);

  writeFileSync(path.join(ellipticDir, 'package.json'), JSON.stringify({
    name: 'elliptic',
    version: opts.ellipticVersion ?? '6.6.1',
    license: opts.ellipticLicense ?? 'MIT',
    main: opts.ellipticMain ?? 'lib/elliptic/ec/index.js',
  }));
  writeFileSync(path.join(ellipticEcDir, 'index.js'), ellipticIndex);

  const lock = opts.lockOverride ?? {
    lockfileVersion: 3,
    packages: {
      'node_modules/js-sha3': { version: '0.8.0', integrity: VALID_SHA512_A },
      'node_modules/elliptic': { version: '6.6.1', integrity: VALID_SHA512_B },
    },
  };
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  return { nm, sha3Index, ellipticIndex, lock };
}

test('g16_evm_independent: inert on import, refuses relative/symlink/escape/malformed inputs, and reproduces exact canonical fixture vectors', async () => {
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

  withTemp(dir => {
    assert.throws(() => mod.validateOracleRoot('node_modules'), /absolute existing node_modules/);
    assert.throws(() => mod.validateOracleRoot(path.join(dir, 'node_modules\0x')), /absolute existing node_modules/);
    const wrongName = path.join(dir, 'other_dir');
    mkdirSync(wrongName);
    assert.throws(() => mod.validateOracleRoot(wrongName), /named node_modules/);

    const { nm } = buildMockOracleTree(dir);

    const symNmParent = path.join(dir, 'sym-parent');
    mkdirSync(symNmParent);
    const symNm = path.join(symNmParent, 'node_modules');
    symlinkSync(nm, symNm);
    assert.throws(() => mod.validateOracleRoot(symNm), /non-symlink directory/);

    const expectedFixture = JSON.parse(readFileSync(FIXTURE_JSON_PATH, 'utf8'));
    const generated = mod.generateIndependentVectors(nm);
    assert.equal(generated.version, 1);
    assert.equal(generated.provenance.kind, expectedFixture.provenance.kind);
    assert.equal(generated.provenance.sourcePackageLockSha256, sha256(readFileSync(path.join(dir, 'package-lock.json'))));
    assert.equal(generated.provenance.providers.length, 2);
    assert.deepEqual(generated.vectors, expectedFixture.vectors);

    const cli = spawnSync(process.execPath, [ORACLE_PATH, nm], { encoding: 'utf8', timeout: 15000, cwd: tmpdir() });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).vectors, expectedFixture.vectors);
  });

  // L-4 + L-6: Malformed short SRI digest ('sha512-BBBB') and missing lock version must be refused
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, {
      lockOverride: {
        lockfileVersion: 3,
        packages: {
          'node_modules/js-sha3': { version: '0.8.0', integrity: 'sha512-BBBB' },
          'node_modules/elliptic': { version: '6.6.1', integrity: VALID_SHA512_B },
        },
      },
    });
    assert.throws(() => mod.generateIndependentVectors(nm), /lockfile integrity/);
  });

  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, {
      lockOverride: {
        lockfileVersion: 3,
        packages: {
          'node_modules/js-sha3': { integrity: VALID_SHA512_A },
          'node_modules/elliptic': { version: '6.6.1', integrity: VALID_SHA512_B },
        },
      },
    });
    assert.throws(() => mod.generateIndependentVectors(nm), /lockfile integrity/);
  });

  // Wrong package version and wrong license both explicitly tested
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, { sha3Version: '0.8.1' });
    assert.throws(() => mod.generateIndependentVectors(nm), /Unexpected offline oracle package/);
  });
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, { sha3License: 'GPL-3.0' });
    assert.throws(() => mod.generateIndependentVectors(nm), /Unexpected offline oracle package/);
  });

  // Symlinked leaf source file refused
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir);
    const outsideFile = path.join(dir, 'outside.js');
    writeFileSync(outsideFile, 'module.exports = {};');
    const targetSrc = path.join(nm, 'js-sha3', 'src', 'sha3.js');
    rmSync(targetSrc);
    symlinkSync(outsideFile, targetSrc);
    assert.throws(() => mod.generateIndependentVectors(nm), /must not traverse symlinks/);
  });

  // M-7 regression: intermediate symlink inside js-sha3 pointing to sibling package inside node_modules refused
  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir);
    const siblingDir = path.join(nm, 'other-pkg');
    mkdirSync(siblingDir);
    writeFileSync(path.join(siblingDir, 'sha3.js'), 'module.exports = { keccak_256: () => "" };');
    rmSync(path.join(nm, 'js-sha3', 'src'), { recursive: true, force: true });
    symlinkSync(siblingDir, path.join(nm, 'js-sha3', 'src'));
    assert.throws(() => mod.generateIndependentVectors(nm), /must not traverse symlinks/);
  });

  // M-9 regression: package.json main escaping pkgDir OR pointing to non-hashed entry / .node binary refused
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

  withTemp(dir => {
    const { nm } = buildMockOracleTree(dir, { sha3Main: 'src/other.js' });
    writeFileSync(path.join(nm, 'js-sha3', 'src', 'other.js'), 'throw new Error("SHOULD_NEVER_EXECUTE");');
    assert.throws(() => mod.generateIndependentVectors(nm), /does not match hashed provenance source/);
  });
});

// ---------- 4. scripts/distribution/test-fixture.mjs ----------

test('distribution/test-fixture: validateFixtureStageOutDir blocks dangling symlinks and disposal coordinator enforces abort -> rm -> prune order', async () => {
  const mod = await import(pathToFileURL(path.resolve(ROOT, 'scripts/distribution/test-fixture.mjs')).href);
  assert.equal(typeof mod.createBoundDistributionFixture, 'function');
  assert.equal(typeof mod.validateFixtureStageOutDir, 'function');
  assert.equal(typeof mod.createFixtureDisposalCoordinator, 'function');

  withTemp(dir => {
    const fakeRoot = path.join(dir, 'fixture-root');
    mkdirSync(fakeRoot);
    const linkToRepo = path.join(dir, 'link-to-repo');
    symlinkSync(ROOT, linkToRepo);

    // M-3 regressions: dangling leaf symlink and dangling ancestor symlink pointing into ROOT must fail
    const danglingToRepo = path.join(dir, 'dangling-to-repo');
    symlinkSync(path.join(ROOT, 'nonexistent-staged-dir'), danglingToRepo);

    assert.throws(() => mod.validateFixtureStageOutDir('', fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir('relative/out', fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(dir, 'bad\0out'), fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(fakeRoot, 'inside'), fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(ROOT, 'inside-repo'), fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(linkToRepo, 'nonexistent-sub', 'out'), fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(danglingToRepo, fakeRoot), /INVALID_STAGE_OUTPUT/);
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(danglingToRepo, 'sub'), fakeRoot), /INVALID_STAGE_OUTPUT/);

    // Uncreated fixtureRoot symlink check still enforced
    const uncreatedFixtureRoot = path.join(dir, 'uncreated-root');
    assert.throws(() => mod.validateFixtureStageOutDir(path.join(uncreatedFixtureRoot, 'child'), uncreatedFixtureRoot), /INVALID_STAGE_OUTPUT/);

    const okDir = path.join(dir, 'valid-out');
    assert.equal(mod.validateFixtureStageOutDir(okDir, fakeRoot), path.resolve(okDir));
  });

  // H-2 regression: concurrent dispose aborts in-flight stage, awaits completion, removes parent BEFORE pruning worktrees
  const events = [];
  let releaseStage;
  const stageStarted = new Promise(r => { releaseStage = r; });
  const coord = mod.createFixtureDisposalCoordinator({
    async removeWorktree() {
      events.push('removeWorktree');
      throw new Error('simulated busy worktree');
    },
    async removeParent() { events.push('removeParent'); },
    async pruneWorktrees() { events.push('pruneWorktrees'); },
  });
  coord.markWorktreeTouched();
  const stagePromise = coord.runTracked(async (signal) => {
    events.push('stage:start');
    releaseStage();
    await new Promise(resolve => {
      signal.addEventListener('abort', () => {
        events.push('stage:aborted');
        resolve();
      }, { once: true });
    });
    return 'should-not-return';
  });
  await stageStarted;
  const [disposeA, disposeB, stageOutcome] = await Promise.allSettled([
    coord.dispose(),
    coord.dispose(),
    stagePromise,
  ]);
  assert.equal(disposeA.status, 'fulfilled');
  assert.equal(disposeB.status, 'fulfilled');
  assert.equal(stageOutcome.status, 'rejected');
  assert.match(stageOutcome.reason.message, /FIXTURE_DISPOSED/);
  assert.deepEqual(events, [
    'stage:start',
    'stage:aborted',
    'removeWorktree',
    'removeParent',
    'pruneWorktrees',
  ]);
  await assert.rejects(() => coord.runTracked(async () => 'late'), /FIXTURE_DISPOSED/);

  // Full historical worktree test (runs whenever full git history is present, e.g. local dev and docs-tooling CI)
  if (hasHistoricalCommit(mod.BOUND_CLIENT_COMMIT)) {
    const fixture = await mod.createBoundDistributionFixture();
    try {
      assert.equal(Object.isFrozen(fixture), true);
      assert.equal(Object.isFrozen(fixture.toolingHashes), true);
      await assert.rejects(() => fixture.stage('relative/out'), /INVALID_STAGE_OUTPUT/);
      await assert.rejects(() => fixture.stage(path.join(fixture.root, 'inside')), /INVALID_STAGE_OUTPUT/);
      await assert.rejects(() => fixture.stage(path.join(ROOT, 'inside-repo')), /INVALID_STAGE_OUTPUT/);
    } finally {
      await Promise.all([fixture.dispose(), fixture.dispose()]);
      await fixture.dispose();
    }
    await assert.rejects(() => fixture.stage(path.join(tmpdir(), 'p2p-after-dispose')), /FIXTURE_DISPOSED/);
  }
});

test('distribution/test-fixture: runStageProcess kills child process tree (including grandchildren) and awaits child close before disposal removes worktree', async () => {
  const mod = await import(pathToFileURL(path.resolve(ROOT, 'scripts/distribution/test-fixture.mjs')).href);
  assert.equal(typeof mod.runStageProcess, 'function');

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error && error.code !== 'ESRCH';
    }
  };

  await withTempAsync(async (dir) => {
    const pidFile = path.join(dir, 'pids.json');
    const exitFile = path.join(dir, 'child-exited.txt');
    const childScript = `
      const { spawn } = require('node:child_process');
      const { renameSync, writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => {
        setTimeout(() => {
          writeFileSync(process.argv[2], 'CHILD_CLOSED');
          process.exit(0);
        }, 120);
      });
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      const tmp = process.argv[1] + '.tmp';
      writeFileSync(tmp, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
      renameSync(tmp, process.argv[1]);
      setInterval(() => {}, 1000);
    `;

    const order = [];
    let parentPid = 0;
    let grandchildPid = 0;
    let childExitedBeforeRemoval = false;
    let parentDeadBeforeRemoval = false;
    let grandchildDeadBeforeRemoval = false;

    const coord = mod.createFixtureDisposalCoordinator({
      async removeWorktree() {
        order.push('removeWorktree');
        childExitedBeforeRemoval = existsSync(exitFile);
        parentDeadBeforeRemoval = !isPidAlive(parentPid);
        grandchildDeadBeforeRemoval = !isPidAlive(grandchildPid);
      },
      async removeParent() { order.push('removeParent'); },
      async pruneWorktrees() { order.push('pruneWorktrees'); },
    });
    coord.markWorktreeTouched();

    const stagePromise = coord.runTracked((signal) =>
      mod.runStageProcess(process.execPath, ['-e', childScript, pidFile, exitFile], {
        cwd: dir,
        signal,
        timeout: 15000,
        killGraceMs: 2000,
      }),
    );

    // Wait for child + grandchild to boot and atomically publish PIDs
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(existsSync(pidFile), 'expected child to write pids.json');
    ({ parentPid, grandchildPid } = JSON.parse(readFileSync(pidFile, 'utf8')));
    assert.ok(parentPid > 0 && grandchildPid > 0);
    assert.equal(isPidAlive(parentPid), true);
    assert.equal(isPidAlive(grandchildPid), true);

    const [disposeRes, stageRes] = await Promise.allSettled([coord.dispose(), stagePromise]);
    assert.equal(disposeRes.status, 'fulfilled');
    assert.equal(stageRes.status, 'rejected');
    assert.match(stageRes.reason.message, /FIXTURE_DISPOSED/);
    assert.equal(childExitedBeforeRemoval, true, 'dispose must wait for child shutdown before removing worktree');
    assert.equal(parentDeadBeforeRemoval, true, 'child process must be dead before worktree removal');
    assert.equal(grandchildDeadBeforeRemoval, true, 'grandchild process must be dead before worktree removal');
    assert.deepEqual(order, ['removeWorktree', 'removeParent', 'pruneWorktrees']);
  });

  // Escalation test: a child that ignores SIGTERM is forcibly SIGKILLed within killGraceMs before dispose proceeds
  await withTempAsync(async (dir) => {
    const pidFile = path.join(dir, 'stubborn.json');
    const stubbornScript = `
      const { renameSync, writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => {});
      const tmp = process.argv[1] + '.tmp';
      writeFileSync(tmp, JSON.stringify({ pid: process.pid }));
      renameSync(tmp, process.argv[1]);
      setInterval(() => {}, 1000);
    `;
    let stubbornPid = 0;
    let deadBeforeRemove = false;
    const coord = mod.createFixtureDisposalCoordinator({
      async removeWorktree() { deadBeforeRemove = !isPidAlive(stubbornPid); },
      async removeParent() {},
      async pruneWorktrees() {},
    });
    coord.markWorktreeTouched();
    const p = coord.runTracked((signal) =>
      mod.runStageProcess(process.execPath, ['-e', stubbornScript, pidFile], {
        cwd: dir,
        signal,
        timeout: 15000,
        killGraceMs: 150,
      }),
    );
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(existsSync(pidFile), 'expected stubborn child to write stubborn.json');
    ({ pid: stubbornPid } = JSON.parse(readFileSync(pidFile, 'utf8')));
    assert.equal(isPidAlive(stubbornPid), true);
    const [dRes, sRes] = await Promise.allSettled([coord.dispose(), p]);
    assert.equal(dRes.status, 'fulfilled');
    assert.equal(sRes.status, 'rejected');
    assert.equal(deadBeforeRemove, true, 'SIGTERM-ignoring child must be SIGKILLed before worktree removal');
  });
});
