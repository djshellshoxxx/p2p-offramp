import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ContentBoundaryError,
  buildLocalnetContentPolicy,
  buildOfflineContentPolicy,
  buildSolanaLocalnetContentPolicy,
  decodePlainText,
  isLocalnetRelayOrigin,
  parseSafeExternalLink,
  validatePlainText,
} from '../src/content-policy.ts';
import { verifyRelease } from '../src/release-manifest.ts';
import { readUntrustedReleaseLocator, verifyReleaseLocator } from '../src/release-locator.ts';
import { IndexedDbAcceptedReleaseStore, acceptedRelease } from '../src/release-update-store.ts';
import { locatorFixture } from './lib/locator-fixture.mjs';

const REGISTER_TSX_PATH = fileURLToPath(new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url));
const CONTENT_POLICY_URL = new URL('../src/content-policy.ts', import.meta.url).href;
const RELEASE_LOCATOR_URL = new URL('../src/release-locator.ts', import.meta.url).href;
const RELEASE_MANIFEST_URL = new URL('../src/release-manifest.ts', import.meta.url).href;
const RELEASE_STORE_URL = new URL('../src/release-update-store.ts', import.meta.url).href;
const LOCATOR_FIXTURE_URL = new URL('./lib/locator-fixture.mjs', import.meta.url).href;

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const [t, k, d] = patches[i];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [t, k, orig] = saved[i];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

function runIsolatedSubprocess(script) {
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '--import', REGISTER_TSX_PATH, '-e', script],
    { encoding: 'utf8', timeout: 20_000 },
  );
  return JSON.parse(stdout.trim());
}

test('content-policy.ts defeats Object.prototype.value smuggling, readonly Error.name, SAB/detached decodePlainText, and RegExp/URL/Array/String tampering', () => {
  // 1. Object.prototype.value smuggling MUST NOT admit accessor properties or non-enumerable fields
  let getterHits = 0;
  const smuggledLink = { label: 'Docs' };
  Object.defineProperty(smuggledLink, 'href', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'https://evil.example/'; },
  });
  let smuggledErr = null;
  withPatches([
    [Object.prototype, 'value', { value: 'https://good.example/', configurable: true, writable: true }],
  ], () => {
    try { parseSafeExternalLink(smuggledLink); } catch (e) { smuggledErr = e; }
  });
  assert.ok(smuggledErr instanceof ContentBoundaryError && smuggledErr.code === 'INVALID_INPUT');
  assert.equal(getterHits, 0);

  // 2. Read-only Error.prototype.name and throwing Object.prototype.code setter
  let codeSetterHits = 0;
  let errObj = null;
  withPatches([
    [Error.prototype, 'name', { value: 'Error', writable: false, configurable: true }],
    [Object.prototype, 'code', { get() { return 'SPOOF'; }, set() { codeSetterHits++; throw new Error('CODE_TRAP'); }, configurable: true }],
    [String.prototype, 'toLowerCase', { value: () => 'tampered', configurable: true, writable: true }],
  ], () => {
    try { validatePlainText(123, 'order'); } catch (e) { errObj = e; }
  });
  assert.ok(errObj instanceof ContentBoundaryError && errObj.name === 'ContentBoundaryError' && errObj.code === 'INVALID_INPUT');
  assert.equal(errObj.messageKey, 'content.error.invalid_input');
  assert.equal(codeSetterHits, 0);

  // 3. decodePlainText rejects SharedArrayBuffer (both small and oversized -> INVALID_INPUT), detached ArrayBuffer, and Uint8Array subclass
  const sabSmall = new Uint8Array(new SharedArrayBuffer(4));
  sabSmall.set([65, 66, 67, 68]);
  assert.throws(() => decodePlainText(sabSmall, 'order'), e => e instanceof ContentBoundaryError && e.code === 'INVALID_INPUT');
  const sabHuge = new Uint8Array(new SharedArrayBuffer(5000));
  assert.throws(() => decodePlainText(sabHuge, 'order'), e => e instanceof ContentBoundaryError && e.code === 'INVALID_INPUT');
  const detAb = new ArrayBuffer(4);
  const detU8 = new Uint8Array(detAb);
  detU8.set([65, 66, 67, 68]);
  detAb.transfer();
  assert.throws(() => decodePlainText(detU8, 'order'), e => e instanceof ContentBoundaryError && e.code === 'INVALID_INPUT');
  class SubU8 extends Uint8Array {}
  assert.throws(() => decodePlainText(new SubU8([65, 66]), 'order'), e => e instanceof ContentBoundaryError && e.code === 'INVALID_INPUT');

  // 4. Isolated subprocess: RegExp.{test,exec}, URL.prototype.*, Array.{sort,map,join,push,some,includes,[Symbol.iterator]}, String.{trim,slice,split,includes}, Symbol.hasInstance, Function.call
  const res = runIsolatedSubprocess(`
    import {
      buildLocalnetContentPolicy,
      buildOfflineContentPolicy,
      buildSolanaLocalnetContentPolicy,
      decodePlainText,
      isLocalnetRelayOrigin,
      parseSafeExternalLink,
    } from ${JSON.stringify(CONTENT_POLICY_URL)};
    const patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [RegExp.prototype, 'exec', { value: () => ['ws://evil.invalid:80', '80'], configurable: true, writable: true }],
      [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'sort', { value: () => { throw new Error('tampered sort'); }, configurable: true, writable: true }],
      [Array.prototype, 'map', { value: () => { throw new Error('tampered map'); }, configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => 'tampered-csp', configurable: true, writable: true }],
      [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
      [Array.prototype, Symbol.iterator, { value() { throw new Error('tampered iterator'); }, configurable: true, writable: true }],
      [String.prototype, 'trim', { value: () => 'x', configurable: true, writable: true }],
      [String.prototype, 'slice', { value: () => 'safe', configurable: true, writable: true }],
      [String.prototype, 'split', { value: () => ['safe'], configurable: true, writable: true }],
      [String.prototype, 'includes', { value: () => false, configurable: true, writable: true }],
      [Function.prototype, 'call', { value: () => { throw new Error('tampered call'); }, configurable: true, writable: true }],
      [Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true }],
      [URL.prototype, 'protocol', { get() { return 'https:'; }, configurable: true }],
      [URL.prototype, 'hostname', { get() { return '127.0.0.1'; }, configurable: true }],
      [URL.prototype, 'username', { get() { return ''; }, configurable: true }],
      [URL.prototype, 'password', { get() { return ''; }, configurable: true }],
      [URL.prototype, 'search', { get() { return ''; }, configurable: true }],
      [URL.prototype, 'hash', { get() { return ''; }, configurable: true }],
      [URL.prototype, 'origin', { get() { return 'http://127.0.0.1:8899'; }, configurable: true }],
      [URL.prototype, 'port', { get() { return '8899'; }, configurable: true }],
    ];
    const saved = [];
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      saved[i] = [p[0], p[1], Object.getOwnPropertyDescriptor(p[0], p[1])];
    }
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      Object.defineProperty(p[0], p[1], p[2]);
    }
    const out = {};
    try {
      out.decoded = decodePlainText(new TextEncoder().encode('hello'), 'order');
      out.badLink = (() => { try { parseSafeExternalLink({ href: 'javascript:alert(1)', label: '   ' }); return 'BYPASSED'; } catch (e) { return e.code; } })();
      out.credLink = (() => { try { parseSafeExternalLink({ href: 'https://user:pass@example.com/', label: 'ok' }); return 'BYPASSED'; } catch (e) { return e.code; } })();
      out.goodLink = parseSafeExternalLink({ href: 'https://example.com/docs', label: 'Docs' }).href;
      out.badRelay = isLocalnetRelayOrigin('https://evil.example:443');
      out.goodRelay = isLocalnetRelayOrigin('ws://127.0.0.1:7777');
      out.offlineCsp = buildOfflineContentPolicy({ version: 1, releaseId: 'rel-1', delivery: 'header' }).csp;
      out.localCsp = buildLocalnetContentPolicy({ version: 1, releaseId: 'rel-1', delivery: 'header', relayOrigin: 'ws://127.0.0.1:7777' }).csp;
      out.solCsp = buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'rel-1', delivery: 'header', rpcOrigin: 'http://127.0.0.1:8899' }).csp;
      out.badSol = (() => { try { buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'rel-1', delivery: 'header', rpcOrigin: 'http://evil.example:8899' }); return 'BYPASSED'; } catch (e) { return e.code; } })();
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const s = saved[i];
        if (s[2]) Object.defineProperty(s[0], s[1], s[2]); else delete s[0][s[1]];
      }
    }
    process.stdout.write(JSON.stringify(out));
  `);
  assert.equal(res.decoded, 'hello');
  assert.equal(res.badLink, 'INVALID_INPUT');
  assert.equal(res.credLink, 'INVALID_INPUT');
  assert.equal(res.goodLink, 'https://example.com/docs');
  assert.equal(res.badRelay, false);
  assert.equal(res.goodRelay, true);
  assert.ok(res.offlineCsp.includes("connect-src 'none'"));
  assert.ok(res.localCsp.includes('connect-src ws://127.0.0.1:7777'));
  assert.ok(res.solCsp.includes('connect-src http://127.0.0.1:8899'));
  assert.equal(res.badSol, 'INVALID_INPUT');
});

test('release-locator.ts defeats Object.prototype.value smuggling on key_ops, SAB/detached bytes, and RegExp/Array/String/Number/JSON/AbortSignal tampering', async () => {
  const f = locatorFixture();
  const rel = await verifyRelease(f.release.bytes, f.release.envelope, [f.release.key], 0, { ...f.release.options, channel: f.release.manifest.channel });
  assert.equal(rel.ok, true);

  // 1. Object.prototype.value smuggling on trusted key `key_ops[0]` accessor MUST NOT bypass key validation
  let opsGetterHits = 0;
  const smuggledOps = [];
  Object.defineProperty(smuggledOps, '0', {
    enumerable: true,
    configurable: true,
    get() { opsGetterHits++; return 'sign'; },
  });
  const smuggledKey = { ...f.release.key, key_ops: smuggledOps };
  let smuggledResult = null;
  withPatches([
    [Object.prototype, 'value', { value: 'verify', configurable: true, writable: true }],
  ], () => {
    smuggledResult = verifyReleaseLocator(f.bytes, f.envelope, rel.value, [smuggledKey]);
  });
  const awaitedSmuggled = await smuggledResult;
  assert.equal(awaitedSmuggled.ok, false);
  assert.equal(awaitedSmuggled.error.code, 'KEY_UNTRUSTED');
  assert.equal(opsGetterHits, 0);

  // 2. SharedArrayBuffer and detached ArrayBuffer inputs MUST fail closed in readUntrustedReleaseLocator
  const sab = new Uint8Array(new SharedArrayBuffer(f.bytes.length));
  sab.set(f.bytes);
  assert.equal(readUntrustedReleaseLocator(sab).ok, false);
  const detAb = new ArrayBuffer(f.bytes.length);
  const detU8 = new Uint8Array(detAb);
  detU8.set(f.bytes);
  detAb.transfer();
  assert.equal(readUntrustedReleaseLocator(detU8).ok, false);

  // 3. Isolated subprocess: RegExp/Array/String/Number/JSON/AbortSignal tampering during verifyReleaseLocator
  const res = runIsolatedSubprocess(`
    import { verifyRelease } from ${JSON.stringify(RELEASE_MANIFEST_URL)};
    import { readUntrustedReleaseLocator, verifyReleaseLocator } from ${JSON.stringify(RELEASE_LOCATOR_URL)};
    import { locatorFixture } from ${JSON.stringify(LOCATOR_FIXTURE_URL)};
    const f = locatorFixture();
    const rel = await verifyRelease(f.release.bytes, f.release.envelope, [f.release.key], 0, { ...f.release.options, channel: f.release.manifest.channel });
    const ac = new AbortController();
    ac.abort();
    const patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'sort', { value: () => { throw new Error('tampered sort'); }, configurable: true, writable: true }],
      [Array.prototype, 'map', { value: () => { throw new Error('tampered map'); }, configurable: true, writable: true }],
      [Array.prototype, 'join', { value: () => 'tampered', configurable: true, writable: true }],
      [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
      [Array, 'from', { value: () => { throw new Error('tampered Array.from'); }, configurable: true, writable: true }],
      [Number.prototype, 'toString', { value: () => '00', configurable: true, writable: true }],
      [String.prototype, 'padStart', { value: () => 'ff', configurable: true, writable: true }],
      [String.prototype, 'indexOf', { value: () => 0, configurable: true, writable: true }],
      [String.prototype, 'slice', { value: () => '', configurable: true, writable: true }],
      [JSON, 'parse', { value: () => { throw new Error('tampered JSON.parse'); }, configurable: true, writable: true }],
      [JSON, 'stringify', { value: () => '{}', configurable: true, writable: true }],
      [AbortSignal.prototype, 'aborted', { get() { return false; }, configurable: true }],
    ];
    const saved = patches.map(([t, k]) => [t, k, Object.getOwnPropertyDescriptor(t, k)]);
    for (const [t, k, d] of patches) Object.defineProperty(t, k, d);
    let untrustedOk, verifiedOk, verifiedArch, abortedRes;
    try {
      untrustedOk = readUntrustedReleaseLocator(f.bytes).ok;
      const v = await verifyReleaseLocator(f.bytes, f.envelope, rel.value, [f.release.key], { archiveBytes: f.archive });
      verifiedOk = v.ok;
      verifiedArch = v.ok ? v.value.archiveVerified : null;
      abortedRes = await verifyReleaseLocator(f.bytes, f.envelope, rel.value, [f.release.key], { signal: ac.signal });
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [t, k, orig] = saved[i];
        if (orig) Object.defineProperty(t, k, orig); else delete t[k];
      }
    }
    process.stdout.write(JSON.stringify({
      untrustedOk,
      verifiedOk,
      verifiedArch,
      abortedCode: abortedRes.ok ? 'BYPASSED' : abortedRes.error.code,
    }));
  `);
  assert.deepEqual(res, {
    untrustedOk: true,
    verifiedOk: true,
    verifiedArch: true,
    abortedCode: 'CANCELLED',
  });
});

test('release-update-store.ts defeats Object.prototype.value smuggling, RegExp.test bypass, -0 sequence, and Set/Array/AbortSignal tampering', () => {
  const key = '1'.repeat(64);
  const channel = 'fixture-beta';

  // 1. -0 sequence and Object.prototype.value smuggling MUST fail
  assert.throws(() => acceptedRelease({ v: 1, channel, keyId: key, sequence: -0, manifestSha256: '2'.repeat(64) }, channel, key), /STORAGE_UNAVAILABLE/);
  let getterHits = 0;
  const smuggled = { v: 1, channel, keyId: key, sequence: 2 };
  Object.defineProperty(smuggled, 'manifestSha256', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'bad'; },
  });
  let smuggledErr = null;
  withPatches([
    [Object.prototype, 'value', { value: '2'.repeat(64), configurable: true, writable: true }],
  ], () => {
    try { acceptedRelease(smuggled, channel, key); } catch (e) { smuggledErr = e; }
  });
  assert.ok(smuggledErr && smuggledErr.message === 'STORAGE_UNAVAILABLE');
  assert.equal(getterHits, 0);

  // 2. Isolated subprocess: RegExp.test / Array.{some,includes,[Symbol.iterator]} / Set.prototype[Symbol.iterator] / AbortSignal.aborted tampering
  const res = runIsolatedSubprocess(`
    import { IndexedDbAcceptedReleaseStore, acceptedRelease } from ${JSON.stringify(RELEASE_STORE_URL)};
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    const key = '1'.repeat(64), channel = 'fixture-beta';
    const patches = [
      [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
      [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
      [Array.prototype, Symbol.iterator, { value() { throw new Error('tampered Array iterator'); }, configurable: true, writable: true }],
      [Set.prototype, Symbol.iterator, { value() { throw new Error('tampered Set iterator'); }, configurable: true, writable: true }],
      [AbortSignal.prototype, 'aborted', { get() { return false; }, configurable: true }],
    ];
    const saved = [];
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      saved[i] = [p[0], p[1], Object.getOwnPropertyDescriptor(p[0], p[1])];
    }
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      Object.defineProperty(p[0], p[1], p[2]);
    }
    const out = {};
    try {
      out.badHash = (() => { try { acceptedRelease({ v: 1, channel, keyId: key, sequence: 1, manifestSha256: 'NOT-HEX' }, channel, key); return 'BYPASSED'; } catch (e) { return e.message; } })();
      out.goodSeq = acceptedRelease({ v: 1, channel, keyId: key, sequence: 5, manifestSha256: 'a'.repeat(64) }, channel, key).sequence;
      const ac = new AbortController();
      ac.abort();
      let txAborts = 0;
      const fakeFactory = {
        open() {
          const req = {};
          queueMicrotask(() => {
            req.result = {
              close() {},
              transaction() {
                const tx = {
                  abort() { txAborts++; tx.onabort?.(); },
                  objectStore() { return { get() { return {}; } }; },
                };
                return tx;
              },
            };
            req.onsuccess?.();
          });
          return req;
        },
      };
      const store = new IndexedDbAcceptedReleaseStore(channel, key, fakeFactory);
      out.abortedRead = await store.read(ac.signal).then(() => 'BYPASSED', e => e.message);
      const liveAc = new AbortController();
      const pending = store.read(liveAc.signal).then(() => 'RESOLVED', e => e.message);
      await new Promise(r => setTimeout(r, 15));
      store.close();
      out.closedRead = await pending;
      out.txAborts = txAborts;
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const s = saved[i];
        if (s[2]) Object.defineProperty(s[0], s[1], s[2]); else delete s[0][s[1]];
      }
    }
    process.stdout.write(JSON.stringify(out));
  `);
  assert.deepEqual(res, {
    badHash: 'STORAGE_UNAVAILABLE',
    goodSeq: 5,
    abortedRead: 'CANCELLED',
    closedRead: 'STORAGE_UNAVAILABLE',
    txAborts: 1,
  });
});

test('Round 2 security hardening: toJSON key-confusion, archiveBytes SAB/OOB, importKey iterator/base64url/strict-bool, Promise.then/species, advance abort, proxy acceptedRelease', async () => {
  // 1. content-policy: OOB resizable ArrayBuffer + full Object.prototype descriptor pollution
  const rab = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobView = new Uint8Array(rab, 8, 4);
  rab.resize(4);
  assert.throws(() => decodePlainText(oobView, 'order'), e => e instanceof ContentBoundaryError && e.code === 'INVALID_INPUT');

  // 2. release-locator: Critical #1 (Object.prototype.toJSON signer substitution), Medium #6 (archiveBytes SAB/OOB -> ASSET_MISMATCH),
  //    Medium #7 (decodeBase64url / globalThis.String tamper), Medium #8 (Array.prototype[Symbol.iterator] on subtle.importKey), Low #13 (non-boolean subtle.verify)
  const locRes = runIsolatedSubprocess(`
    import { verifyRelease } from ${JSON.stringify(RELEASE_MANIFEST_URL)};
    import { verifyReleaseLocator } from ${JSON.stringify(RELEASE_LOCATOR_URL)};
    import { locatorFixture } from ${JSON.stringify(LOCATOR_FIXTURE_URL)};
    const fA = locatorFixture();
    const fB = locatorFixture();
    const relB = await verifyRelease(fB.release.bytes, fB.release.envelope, [fB.release.key], 0, { ...fB.release.options, channel: fB.release.manifest.channel });
    // Forged locator signed by attacker keyA but claiming keyId of keyB (same manifest bindings as fB)
    const forgedEnv = { ...fA.makeEnvelope(fB.bytes), keyId: fB.release.keyId };

    // Critical #1: Object.prototype.toJSON tries to substitute keyB thumbprint when hashing keyA
    let toJsonActive = false;
    Object.defineProperty(Object.prototype, 'toJSON', {
      configurable: true,
      writable: true,
      value() {
        if (toJsonActive) return this;
        if (this && this.kty === 'EC' && this.x === fA.release.key.x) {
          toJsonActive = true;
          try { return { crv: fB.release.key.crv, kty: fB.release.key.kty, x: fB.release.key.x, y: fB.release.key.y }; }
          finally { toJsonActive = false; }
        }
        return this;
      },
    });
    let toJsonAttack, toJsonValid;
    try {
      toJsonAttack = await verifyReleaseLocator(fB.bytes, forgedEnv, relB.value, [fA.release.key, fB.release.key]);
      toJsonValid = await verifyReleaseLocator(fB.bytes, fB.envelope, relB.value, [fB.release.key]);
    } finally {
      delete Object.prototype.toJSON;
    }

    // Medium #6: archiveBytes SAB & OOB resizable ArrayBuffer MUST classify as ASSET_MISMATCH
    const sabArchive = new Uint8Array(new SharedArrayBuffer(fB.archive.length));
    sabArchive.set(fB.archive);
    const sabArchiveRes = await verifyReleaseLocator(fB.bytes, fB.envelope, relB.value, [fB.release.key], { archiveBytes: sabArchive });
    const oobRab = new ArrayBuffer(16, { maxByteLength: 32 });
    const oobArchive = new Uint8Array(oobRab, 8, 4);
    oobRab.resize(4);
    const oobArchiveRes = await verifyReleaseLocator(fB.bytes, fB.envelope, relB.value, [fB.release.key], { archiveBytes: oobArchive });

    // Medium #7 & #8: Array.prototype[Symbol.iterator], String.prototype.replaceAll, Uint8Array.from, globalThis.atob, globalThis.String tampering
    const patches = [
      [Array.prototype, Symbol.iterator, { value() { throw new Error('tampered Array iterator'); }, configurable: true, writable: true }],
      [Uint8Array.prototype, Symbol.iterator, { value() { throw new Error('tampered U8 iterator'); }, configurable: true, writable: true }],
      [Uint8Array, 'from', { value: () => { throw new Error('tampered U8.from'); }, configurable: true, writable: true }],
      [Uint8Array, Symbol.hasInstance, { value: () => false, configurable: true, writable: true }],
      [String.prototype, 'replaceAll', { value: () => { throw new Error('tampered replaceAll'); }, configurable: true, writable: true }],
      [globalThis, 'atob', { value: () => { throw new Error('tampered atob'); }, configurable: true, writable: true }],
      [globalThis, 'String', { value: () => { throw new Error('tampered String'); }, configurable: true, writable: true }],
    ];
    const saved = [];
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      saved[i] = [p[0], p[1], Object.getOwnPropertyDescriptor(p[0], p[1])];
    }
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      Object.defineProperty(p[0], p[1], p[2]);
    }
    let tamperedValidRes;
    try {
      tamperedValidRes = await verifyReleaseLocator(fB.bytes, fB.envelope, relB.value, [fB.release.key], { archiveBytes: fB.archive });
    } finally {
      for (let i = saved.length - 1; i >= 0; i--) {
        const s = saved[i];
        if (s[2]) Object.defineProperty(s[0], s[1], s[2]); else delete s[0][s[1]];
      }
    }

    // Low #13: truthy non-boolean subtle.verify return MUST be rejected as SIGNATURE_INVALID
    const origVerify = globalThis.crypto.subtle.verify;
    globalThis.crypto.subtle.verify = async () => 'not-a-boolean';
    let truthyVerifyRes;
    try {
      truthyVerifyRes = await verifyReleaseLocator(fB.bytes, fB.envelope, relB.value, [fB.release.key]);
    } finally {
      globalThis.crypto.subtle.verify = origVerify;
    }

    process.stdout.write(JSON.stringify({
      toJsonAttackOk: toJsonAttack.ok,
      toJsonAttackCode: toJsonAttack.ok ? null : toJsonAttack.error.code,
      toJsonValidOk: toJsonValid.ok,
      sabArchiveCode: sabArchiveRes.ok ? 'BYPASSED' : sabArchiveRes.error.code,
      oobArchiveCode: oobArchiveRes.ok ? 'BYPASSED' : oobArchiveRes.error.code,
      tamperedValidOk: tamperedValidRes.ok,
      truthyVerifyCode: truthyVerifyRes.ok ? 'BYPASSED' : truthyVerifyRes.error.code,
    }));
  `);
  assert.deepEqual(locRes, {
    toJsonAttackOk: false,
    toJsonAttackCode: 'SIGNATURE_INVALID',
    toJsonValidOk: true,
    sabArchiveCode: 'ASSET_MISMATCH',
    oobArchiveCode: 'ASSET_MISMATCH',
    tamperedValidOk: true,
    truthyVerifyCode: 'SIGNATURE_INVALID',
  });

  // 3. release-update-store: High #2 (Promise.prototype.then), High #3 (Promise[Symbol.species]),
  //    Medium #10 (2nd current() aborts before store.put), Low #12 (revoked Proxy in acceptedRelease), Low #16 (throwing db.transaction)
  const storeRes = runIsolatedSubprocess(`
    import { IndexedDbAcceptedReleaseStore, acceptedRelease } from ${JSON.stringify(RELEASE_STORE_URL)};
    Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
    const key = '1'.repeat(64), channel = 'fixture-beta';
    const row = (seq) => ({ v: 1, channel, keyId: key, sequence: seq, manifestSha256: '2'.repeat(64) });

    // Low #12: revoked Proxy in acceptedRelease -> STORAGE_UNAVAILABLE (not raw TypeError)
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    let revokedMsg = 'NO_THROW';
    try { acceptedRelease(revoked, channel, key); } catch (e) { revokedMsg = e.message; }

    // High #2 & #3: Promise.prototype.then and Promise[Symbol.species] tampering
    let stored = row(5);
    let putCalls = 0;
    const makeFactory = (throwTx = false) => ({
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = {
            close() {},
            transaction() {
              if (throwTx) throw new Error('RAW_DOM_INVALID_STATE');
              let aborted = false, pending;
              const tx = {
                abort() { if (aborted) return; aborted = true; queueMicrotask(() => tx.onabort?.()); },
                objectStore() {
                  return {
                    get() {
                      const g = { result: structuredClone(stored), transaction: tx };
                      queueMicrotask(() => {
                        if (aborted) return;
                        g.onsuccess?.();
                        queueMicrotask(() => {
                          if (aborted) return;
                          if (pending !== undefined) stored = structuredClone(pending);
                          tx.oncomplete?.();
                        });
                      });
                      return g;
                    },
                    put(v) { putCalls++; pending = structuredClone(v); },
                  };
                },
              };
              return tx;
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    });

    let thenHits = 0;
    const origThenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    Object.defineProperty(Promise.prototype, 'then', {
      configurable: true,
      writable: true,
      value(...args) { thenHits++; return origThenDesc.value.apply(this, args); },
    });
    Object.defineProperty(Promise, Symbol.species, {
      configurable: true,
      get() { throw new Error('SPECIES_BOOM'); },
    });
    let readSeq = null, advStatus = null, closeOk = false;
    try {
      const store = new IndexedDbAcceptedReleaseStore(channel, key, makeFactory());
      const r = await store.read(new AbortController().signal);
      readSeq = r?.sequence ?? null;
      advStatus = await store.advance(row(5), row(6), new AbortController().signal, () => {});
      store.close();
      closeOk = true;
    } finally {
      Object.defineProperty(Promise.prototype, 'then', origThenDesc);
      Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
    }

    // Medium #10: 2nd current() call aborts signal without throwing -> store.put MUST NOT be invoked
    putCalls = 0;
    const ac2 = new AbortController();
    let currentCalls = 0;
    const store2 = new IndexedDbAcceptedReleaseStore(channel, key, makeFactory());
    const adv2Msg = await store2.advance(row(6), row(7), ac2.signal, () => {
      if (++currentCalls === 2) ac2.abort();
    }).then(() => 'BYPASSED', e => e.message);
    store2.close();

    // Low #16: db.transaction throwing raw DOMException -> STORAGE_UNAVAILABLE
    const store3 = new IndexedDbAcceptedReleaseStore(channel, key, makeFactory(true));
    const txErrMsg = await store3.read(new AbortController().signal).then(() => 'BYPASSED', e => e.message);
    store3.close();

    process.stdout.write(JSON.stringify({
      revokedMsg,
      thenHits,
      readSeq,
      advStatus,
      closeOk,
      adv2Msg,
      putCallsAfter2ndAbort: putCalls,
      txErrMsg,
    }));
  `);
  assert.deepEqual(storeRes, {
    revokedMsg: 'STORAGE_UNAVAILABLE',
    thenHits: 0,
    readSeq: 5,
    advStatus: 'written',
    closeOk: true,
    adv2Msg: 'CANCELLED',
    putCallsAfter2ndAbort: 0,
    txErrMsg: 'STORAGE_UNAVAILABLE',
  });
});

