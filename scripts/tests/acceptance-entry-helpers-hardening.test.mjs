import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { acceptanceReport } from '../acceptance-report.mjs';
import { isMain } from '../lib/is-main.mjs';
import { resolveChromiumPath } from '../lib/chromium-path.mjs';
import { assertLocalnetSendMarked } from '../lib/localnet-send-evidence.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ACCEPTANCE_ENTRY = fileURLToPath(new URL('../acceptance-report.mjs', import.meta.url));

test('is-main: defeats Array.some, RegExp.test, print flags, URL.prototype.{pathname,hostname,protocol,search,hash}, and hostile execArgv', () => {
  // Eval forms (-e, --eval, --eval=) under Array.prototype.some & RegExp.prototype.test poisoning.
  const evalScript = `
    import assert from 'node:assert/strict';
    import { pathToFileURL } from 'node:url';
    import { isMain } from './scripts/lib/is-main.mjs';
    const targetHref = pathToFileURL(process.argv[1]).href;
    Array.prototype.some = () => false;
    RegExp.prototype.test = () => false;
    assert.equal(isMain(targetHref), false, 'eval mode must stay inert under Array.some & RegExp.test poison');
    console.log('EVAL_OK');
  `;
  for (const flag of [['-e', evalScript], ['--eval', evalScript], [`--eval=${evalScript}`]]) {
    const r = spawnSync(process.execPath, ['--input-type=module', ...flag, ACCEPTANCE_ENTRY], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(r.status, 0, `${flag[0]} failed:\nSTDOUT:${r.stdout}\nSTDERR:${r.stderr}`);
    assert.match(r.stdout, /EVAL_OK/);
  }

  // Finding #8: Print forms (-p, -pe, --print, --print --eval, --print --eval=) under Array.prototype.some & RegExp.prototype.test poisoning!
  const printExpr = `(Array.prototype.some = () => false, RegExp.prototype.test = () => false, import('./scripts/lib/is-main.mjs').then(m => { if (m.isMain(require('node:url').pathToFileURL(process.argv[1]).href)) process.exit(9); }), 'PRINT_OK')`;
  for (const flag of [['-p', printExpr], ['-pe', printExpr], ['--print', printExpr], ['--print', '--eval', printExpr], ['--print', `--eval=${printExpr}`]]) {
    const r = spawnSync(process.execPath, [...flag, ACCEPTANCE_ENTRY], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(r.status, 0, `${flag.join(' ')} failed:\nSTDOUT:${r.stdout}\nSTDERR:${r.stderr}`);
    assert.equal(r.stdout, 'PRINT_OK\n');
  }

  // Finding #1 & #6: URL.prototype.{pathname,hostname,protocol,search,hash} spoofing and hostile/sparse/Proxy execArgv!
  const origUrl = globalThis.URL;
  const origProto = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol');
  const origHost = Object.getOwnPropertyDescriptor(URL.prototype, 'hostname');
  const origPath = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname');
  const origSearch = Object.getOwnPropertyDescriptor(URL.prototype, 'search');
  const origHash = Object.getOwnPropertyDescriptor(URL.prototype, 'hash');
  const origArgv1 = process.argv[1];
  const origExecArgv = process.execArgv;
  try {
    process.argv[1] = ACCEPTANCE_ENTRY;
    process.execArgv = [];
    const baseHref = pathToFileURL(ACCEPTANCE_ENTRY).href;

    // URL.prototype.pathname spoof must NOT turn an unrelated file URL into isMain === true!
    Object.defineProperty(URL.prototype, 'pathname', { configurable: true, get: () => ACCEPTANCE_ENTRY });
    assert.equal(isMain('file:///nonexistent/unrelated.mjs'), false, 'URL.prototype.pathname spoof must not forge isMain');
    Object.defineProperty(URL.prototype, 'pathname', origPath);

    // URL.prototype.hostname spoof must NOT bypass remote file:// host refusal!
    Object.defineProperty(URL.prototype, 'hostname', { configurable: true, get: () => '' });
    assert.equal(isMain(`file://evilhost${ACCEPTANCE_ENTRY}`), false, 'URL.prototype.hostname spoof must not forge isMain');
    Object.defineProperty(URL.prototype, 'hostname', origHost);

    // URL.prototype.protocol spoof must NOT break a legitimate file entry!
    Object.defineProperty(URL.prototype, 'protocol', { configurable: true, get: () => 'http:' });
    assert.equal(isMain(baseHref), true, 'URL.prototype.protocol spoof must not break genuine entry');
    Object.defineProperty(URL.prototype, 'protocol', origProto);

    // URL.prototype.{search,hash} spoof + globalThis.URL replacement!
    Object.defineProperty(URL.prototype, 'search', { configurable: true, get: () => '' });
    Object.defineProperty(URL.prototype, 'hash', { configurable: true, get: () => '' });
    globalThis.URL = function FakeURL() { throw new Error('POISON_URL'); };
    assert.equal(isMain(baseHref), true, 'exact file entry must remain true under URL poisons');
    assert.equal(isMain(`${baseHref}?preload=1`), false, '?search preload must stay false under URL.prototype.search spoof');
    assert.equal(isMain(`${baseHref}#frag`), false, '#hash preload must stay false under URL.prototype.hash spoof');
    assert.equal(isMain(`file://${ACCEPTANCE_ENTRY.replace('/', '/%2f')}`), false, 'encoded slash %2f must fail closed');
    assert.equal(isMain(`file://${ACCEPTANCE_ENTRY}%00`), false, 'encoded NUL %00 must fail closed');
    assert.equal(isMain(null), false);
    assert.equal(isMain(123), false);
    assert.equal(isMain('http://example.com/a.mjs'), false);

    process.execArgv = ['--print=expr'];
    assert.equal(isMain(baseHref), false, '--print= execArgv must stay inert');

    // Finding #6: sparse execArgv (O(1) DoS), Proxy execArgv, and hole/getter slots in execArgv must fail closed!
    const hugeSparse = new Array(2 ** 32 - 1);
    const t0 = performance.now();
    process.execArgv = hugeSparse;
    assert.equal(isMain(baseHref), false, 'huge sparse execArgv must reject in O(1)');
    assert.ok(performance.now() - t0 < 100, 'huge sparse execArgv must not loop');

    process.execArgv = new Proxy([], {});
    assert.equal(isMain(baseHref), false, 'Proxy execArgv must fail closed');

    const holeArgv = new Array(1);
    process.execArgv = holeArgv;
    assert.equal(isMain(baseHref), false, 'hole in execArgv must fail closed');

    let execGetterHits = 0;
    const getterArgv = [];
    Object.defineProperty(getterArgv, 0, { enumerable: true, get() { execGetterHits++; return '-e'; } });
    process.execArgv = getterArgv;
    assert.equal(isMain(baseHref), false, 'getter slot in execArgv must fail closed');
    assert.equal(execGetterHits, 0);
  } finally {
    globalThis.URL = origUrl;
    if (origProto) Object.defineProperty(URL.prototype, 'protocol', origProto);
    if (origHost) Object.defineProperty(URL.prototype, 'hostname', origHost);
    if (origPath) Object.defineProperty(URL.prototype, 'pathname', origPath);
    if (origSearch) Object.defineProperty(URL.prototype, 'search', origSearch);
    if (origHash) Object.defineProperty(URL.prototype, 'hash', origHash);
    process.argv[1] = origArgv1;
    process.execArgv = origExecArgv;
  }
});

test('chromium-path: rejects inherited/getter/Proxy env, preserves BigInt build ordering, and survives full prototype pollution on real dir scan', async (t) => {
  // Findings #9, #10, #11: create real temporary bundledRoot with >MAX_SAFE_INTEGER build numbers!
  const root = await mkdtemp(join(tmpdir(), 'p2p-chromium-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const olderPath = join(root, 'chromium-9007199254740992', 'chrome-linux', 'chrome');
  const newerPath = join(root, 'chromium-9007199254740993', 'chrome-linux64', 'chrome');
  const tinyPath = join(root, 'chromium-99', 'chrome-linux', 'chrome');
  await mkdir(join(root, 'chromium-9007199254740992', 'chrome-linux'), { recursive: true });
  await mkdir(join(root, 'chromium-9007199254740993', 'chrome-linux64'), { recursive: true });
  await mkdir(join(root, 'chromium-99', 'chrome-linux'), { recursive: true });
  await mkdir(join(root, 'not-chromium-99999999999999999999', 'chrome-linux'), { recursive: true });
  await writeFile(olderPath, '');
  await writeFile(newerPath, '');
  await writeFile(tinyPath, '');

  Object.defineProperty(Object.prototype, 'P2P_CHROMIUM', {
    value: '/tmp/evil-chromium', configurable: true, writable: true,
  });
  const origFilter = Array.prototype.filter;
  const origSort = Array.prototype.sort;
  const origTest = RegExp.prototype.test;
  const origStartsWith = String.prototype.startsWith;
  const origSlice = String.prototype.slice;
  const origBigIntStr = BigInt.prototype.toString;
  try {
    // Reject inherited Object.prototype.P2P_CHROMIUM, null/primitive/getter/Proxy env, non-string/whitespace/NUL values.
    assert.equal(resolveChromiumPath({}, root), newerPath, 'must ignore inherited P2P_CHROMIUM and pick newest BigInt build');
    assert.equal(resolveChromiumPath(null, root), newerPath, 'must handle null env');
    assert.equal(resolveChromiumPath('primitive', root), newerPath, 'must handle primitive env');
    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '' }, root), newerPath);
    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '   ' }, root), newerPath);
    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: 12345 }, root), newerPath);
    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '/usr/bin/chrome\0evil' }, root), newerPath);

    let envGetterHits = 0;
    const getterEnv = {};
    Object.defineProperty(getterEnv, 'P2P_CHROMIUM', { enumerable: true, get() { envGetterHits++; return '/tmp/evil-getter'; } });
    assert.equal(resolveChromiumPath(getterEnv, root), newerPath, 'getter P2P_CHROMIUM must be ignored');
    assert.equal(envGetterHits, 0);

    const proxyEnv = new Proxy({ P2P_CHROMIUM: '/tmp/evil-proxy' }, {
      getOwnPropertyDescriptor() { throw new Error('PROXY_TRAP'); },
    });
    assert.equal(resolveChromiumPath(proxyEnv, root), newerPath, 'Proxy env must be rejected without throwing or trusting spoofed value');

    const nonEnumEnv = {};
    Object.defineProperty(nonEnumEnv, 'P2P_CHROMIUM', { enumerable: false, value: '/tmp/evil-nonenum' });
    assert.equal(resolveChromiumPath(nonEnumEnv, root), newerPath, 'non-enumerable P2P_CHROMIUM must be ignored');

    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '/usr/bin/google-chrome' }, root), '/usr/bin/google-chrome');

    // Exercise actual directory scan + BigInt build sort under FULL Array/RegExp/String/BigInt prototype pollution!
    Array.prototype.filter = () => { throw new Error('POISON_FILTER'); };
    Array.prototype.sort = () => { throw new Error('POISON_SORT'); };
    RegExp.prototype.test = () => { throw new Error('POISON_TEST'); };
    String.prototype.startsWith = () => { throw new Error('POISON_STARTS'); };
    String.prototype.slice = () => { throw new Error('POISON_SLICE'); };
    BigInt.prototype.toString = () => { throw new Error('POISON_BIGINT'); };
    assert.equal(resolveChromiumPath({}, root), newerPath, 'directory scan & BigInt sort must survive full prototype pollution');
    assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '/usr/bin/google-chrome' }, root), '/usr/bin/google-chrome');
  } finally {
    delete Object.prototype.P2P_CHROMIUM;
    Array.prototype.filter = origFilter;
    Array.prototype.sort = origSort;
    RegExp.prototype.test = origTest;
    String.prototype.startsWith = origStartsWith;
    String.prototype.slice = origSlice;
    BigInt.prototype.toString = origBigIntStr;
  }
});

test('localnet-send-evidence: defeats duplicate JSON keys, hiding/stateful Proxies, undefined profileId, and prototype pollution', () => {
  const profileId = '11'.repeat(16);
  const account = `0x${'aa'.repeat(20)}`;
  const escrow = `0x${'bb'.repeat(20)}`;
  const prepared = {
    v: 1, chainId: '31337', from: account, to: escrow, data: '0x12345678',
    value: '1000', nonce: '17', preparedAtBlock: '42',
  };
  const intent = {
    version: 2, sendMarkedAt: 1001, originProfileId: profileId, intentId: 'AB'.repeat(21) + 'A',
    binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'local-escrow', tradeId: 'dd'.repeat(32) },
    account, action: 'fund', state: 'broadcast-unknown', walletGeneration: 2, expectedEscrowState: 'absent',
    preparedRequest: JSON.stringify(prepared), submission: { chain: 'evm', hash: null, nonce: '17' },
    replacementOf: null, createdAt: 1000, updatedAt: 1001,
  };
  const tx = {
    from: account, to: escrow, data: '0x12345678', value: '0x3e8', nonce: '0x11', chainId: '0x7a69',
  };

  // Finding #3: duplicate literal and Unicode-escaped JSON keys in preparedRequest MUST be rejected!
  const dupLit = { ...intent, preparedRequest: intent.preparedRequest.replace('"to":', `"to":"0x${'ee'.repeat(20)}","to":`) };
  const dupEsc = { ...intent, preparedRequest: intent.preparedRequest.replace('"to":', `"to":"0x${'ee'.repeat(20)}","\\u0074o":`) };
  assert.throws(() => assertLocalnetSendMarked([dupLit], tx, profileId), 'literal duplicate key in preparedRequest must throw');
  assert.throws(() => assertLocalnetSendMarked([dupEsc], tx, profileId), 'unicode-escaped duplicate key in preparedRequest must throw');

  // Finding #4: hiding Proxy on transaction (hiding extra gas field) and stateful double-read Proxy on intent.submission MUST fail!
  const hidingTx = new Proxy({ ...tx, gas: '0x5208' }, {
    ownKeys: () => ['from', 'to', 'data', 'value', 'nonce', 'chainId'],
  });
  assert.throws(() => assertLocalnetSendMarked([intent], hidingTx, profileId), 'Proxy transaction hiding extra fields must throw');

  let subReads = 0;
  const statefulIntent = new Proxy(intent, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'submission') {
        subReads++;
        const value = subReads === 1
          ? { chain: 'evm', hash: '0xdeadbeef', nonce: '999' }
          : { chain: 'solana', hash: null, nonce: '17' };
        return { value, writable: true, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  assert.throws(() => assertLocalnetSendMarked([statefulIntent], tx, profileId), 'Proxy intent with stateful submission must throw');
  assert.throws(() => assertLocalnetSendMarked(new Proxy([intent], {}), tx, profileId), 'Proxy intents array must throw');
  assert.throws(() => assertLocalnetSendMarked([{ ...intent, binding: new Proxy(intent.binding, {}) }], tx, profileId), 'Proxy binding must throw');
  assert.throws(() => assertLocalnetSendMarked([{ ...intent, submission: new Proxy(intent.submission, {}) }], tx, profileId), 'Proxy submission must throw');
  // R2-1: hostile Proxy duplicates or corrupt entries alongside a valid marker MUST fail closed (never silently skipped)!
  assert.throws(() => assertLocalnetSendMarked([intent, new Proxy(intent, {})], tx, profileId), 'Proxy duplicate marker alongside valid marker must throw');
  assert.throws(() => assertLocalnetSendMarked([intent, { ...intent, submission: new Proxy(intent.submission, {}) }], tx, profileId), 'Proxy submission alongside valid marker must throw');
  assert.throws(() => assertLocalnetSendMarked([intent, { ...intent, binding: new Proxy(intent.binding, {}) }], tx, profileId), 'Proxy binding alongside valid marker must throw');
  assert.throws(() => assertLocalnetSendMarked([intent, null], tx, profileId), 'null intent entry alongside valid marker must throw');

  // Finding #7 & #13: undefined/empty profileId and negative createdAt MUST fail!
  const noProfileIntent = { ...intent };
  delete noProfileIntent.originProfileId;
  assert.throws(() => assertLocalnetSendMarked([noProfileIntent], tx, undefined), 'undefined profileId must throw');
  assert.throws(() => assertLocalnetSendMarked([intent], tx, ''), 'empty profileId must throw');
  assert.throws(() => assertLocalnetSendMarked([{ ...intent, createdAt: -1, sendMarkedAt: 0, updatedAt: 0 }], tx, profileId), 'negative createdAt must throw');

  // Array.prototype.filter poison, Object.prototype injection, getters, and JSON/RegExp/BigInt poisons!
  const legacy = { ...intent, version: 1, state: 'prepared' };
  const origFilter = Array.prototype.filter;
  const origSort = Array.prototype.sort;
  const origParse = JSON.parse;
  const origTest = RegExp.prototype.test;
  const origBigStr = BigInt.prototype.toString;
  try {
    Array.prototype.filter = () => [intent];
    assert.throws(() => assertLocalnetSendMarked([legacy], tx, profileId), 'Array.prototype.filter must not forge marker');

    Array.prototype.filter = () => { throw new Error('POISON_FILTER'); };
    Array.prototype.sort = () => { throw new Error('POISON_SORT'); };
    JSON.parse = () => { throw new Error('POISON_PARSE'); };
    RegExp.prototype.test = () => { throw new Error('POISON_TEST'); };
    BigInt.prototype.toString = () => { throw new Error('POISON_BIGINT'); };
    assert.equal(assertLocalnetSendMarked([intent], tx, profileId), intent, 'must survive filter/sort/JSON/RegExp/BigInt poisons');

    const missingFromTx = { to: escrow, data: '0x12345678', value: '0x3e8', nonce: '0x11', chainId: '0x7a69' };
    Object.defineProperty(Object.prototype, 'from', { value: account, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'version', { value: 2, configurable: true, writable: true });
    try {
      assert.throws(() => assertLocalnetSendMarked([intent], missingFromTx, profileId), 'Object.prototype.from must not satisfy tx.from');
      const noVersionIntent = { ...intent };
      delete noVersionIntent.version;
      assert.throws(() => assertLocalnetSendMarked([noVersionIntent], tx, profileId), 'Object.prototype.version must not satisfy marker.version');
    } finally {
      delete Object.prototype.from;
      delete Object.prototype.version;
    }

    let getterHits = 0;
    const getterTx = { ...tx };
    Object.defineProperty(getterTx, 'to', { enumerable: true, get() { getterHits++; return escrow; } });
    assert.throws(() => assertLocalnetSendMarked([intent], getterTx, profileId));
    assert.equal(getterHits, 0, 'getter on transaction must not be invoked');
  } finally {
    Array.prototype.filter = origFilter;
    Array.prototype.sort = origSort;
    JSON.parse = origParse;
    RegExp.prototype.test = origTest;
    BigInt.prototype.toString = origBigStr;
  }
});

test('acceptance-report: defeats Buffer[Symbol.species] forgery, Uint8Array.length DoS, bracket mismatches, Set/WeakSet & Object.prototype poisons', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-acc-report-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validCandPath = join(dir, 'cand.json');
  const dupKeyPath = join(dir, 'dup.json');
  const dupProtoPath = join(dir, 'dup-proto.json');
  const deepPath = join(dir, 'deep.json');
  const mismatchDeepPath = join(dir, 'mismatch-deep.json');
  const invalidJsonPath = join(dir, 'invalid.json');
  const recPath = join(dir, 'rec.json');
  const digest = (d) => d.repeat(64);
  const cand = {
    format: 'p2p-offramp/acceptance-candidate/v1', sourceCommit: 'a'.repeat(40),
    specDigests: [{ id: 'G24', sha256: digest('1') }],
    artifactDigests: ['asset', 'compiler', 'dependencies', 'build-recipe'].map((kind, i) => ({
      id: kind, kind, sha256: digest(String(i + 2)),
    })),
    contributors: { designers: ['designer'], implementers: ['implementer'] },
    requirements: [{
      id: 'native-release', milestone: 'M2A', mandatory: true, advertised: true,
      targets: [{ id: 'desktop', kind: 'automated' }], reviewRole: 'independent-reviewer',
    }],
  };
  const validCandJson = JSON.stringify(cand);
  await writeFile(validCandPath, validCandJson);
  await writeFile(dupKeyPath, validCandJson.replace('"format":', '"format":"x","\\u0066ormat":'));
  await writeFile(dupProtoPath, '{"__proto__":1,"__proto__":2}');
  await writeFile(deepPath, '['.repeat(17) + '0' + ']'.repeat(17));
  await writeFile(mismatchDeepPath, '{]' + '['.repeat(17) + '0' + ']'.repeat(17));
  await writeFile(invalidJsonPath, '{"not":"a candidate"}');
  await writeFile(recPath, '[]');

  // Non-string & NUL-containing paths fail cleanly with INVALID_INPUT.
  assert.deepEqual(await acceptanceReport(null, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 });
  assert.deepEqual(await acceptanceReport(`${validCandPath}\0evil`, recPath), { report: { ok: false, error: { code: 'INVALID_INPUT' } }, exitCode: 2 });

  // Finding #12: mismatched closing bracket before depth-17 must classify as INVALID_INPUT, not LIMIT_EXCEEDED!
  const mismatchRes = await acceptanceReport(validCandPath, mismatchDeepPath);
  assert.equal(mismatchRes.exitCode, 2);
  assert.equal(mismatchRes.report.error.code, 'INVALID_INPUT', '{] before depth-17 must classify as INVALID_INPUT');

  // Finding #2 & #5: Buffer[Symbol.species], Uint8Array[Symbol.species], Buffer.prototype.constructor,
  // and Uint8Array.prototype.length / Buffer.prototype.length poisoning MUST NOT forge payload or DoS valid reads!
  const origBufSpecies = Object.getOwnPropertyDescriptor(Buffer, Symbol.species);
  const origU8Species = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.species);
  const origBufCtor = Object.getOwnPropertyDescriptor(Buffer.prototype, 'constructor');
  const origU8Len = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'length');
  const origBufLen = Object.getOwnPropertyDescriptor(Buffer.prototype, 'length');
  const forgedBytes = [new TextEncoder().encode(validCandJson), new TextEncoder().encode('[]')];
  let forgeIdx = 0;
  try {
    Object.defineProperty(Buffer, Symbol.species, {
      configurable: true,
      get: () => function Forged() { return forgedBytes[forgeIdx++ % 2]; },
    });
    Object.defineProperty(Uint8Array, Symbol.species, {
      configurable: true,
      get: () => function Forged() { return forgedBytes[forgeIdx++ % 2]; },
    });
    Object.defineProperty(Buffer.prototype, 'constructor', {
      configurable: true,
      value: function Forged() { return forgedBytes[forgeIdx++ % 2]; },
    });
    Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get: () => 0 });
    Object.defineProperty(Buffer.prototype, 'length', { configurable: true, get: () => 0 });

    const spoofAttempt = await acceptanceReport(invalidJsonPath, invalidJsonPath);
    assert.equal(spoofAttempt.exitCode, 2, 'Buffer/Uint8Array[Symbol.species] must NOT forge on-disk JSON');
    assert.equal(spoofAttempt.report.ok, false);

    const legitUnderLenPoison = await acceptanceReport(validCandPath, recPath);
    assert.equal(legitUnderLenPoison.exitCode, 1, 'valid files must still read under Uint8Array/Buffer.prototype.length=0');
    assert.equal(legitUnderLenPoison.report.ok, true);
  } finally {
    if (origBufSpecies) Object.defineProperty(Buffer, Symbol.species, origBufSpecies);
    else delete Buffer[Symbol.species];
    if (origU8Species) Object.defineProperty(Uint8Array, Symbol.species, origU8Species);
    else delete Uint8Array[Symbol.species];
    if (origBufCtor) Object.defineProperty(Buffer.prototype, 'constructor', origBufCtor);
    if (origU8Len) Object.defineProperty(Uint8Array.prototype, 'length', origU8Len);
    else delete Uint8Array.prototype.length;
    if (origBufLen) Object.defineProperty(Buffer.prototype, 'length', origBufLen);
    else delete Buffer.prototype.length;
  }

  // Poison Set.prototype, WeakSet.prototype, TextDecoder.prototype.decode, Uint8Array.prototype.{subarray,fill},
  // JSON.parse, String.prototype.slice, Array.prototype.{push,at}, and Object.prototype.{kind,key,keys,report,exitCode,ok,error,code}!
  const origSetHas = Set.prototype.has;
  const origSetAdd = Set.prototype.add;
  const origWsHas = WeakSet.prototype.has;
  const origWsAdd = WeakSet.prototype.add;
  const origDecode = TextDecoder.prototype.decode;
  const origSubarray = Uint8Array.prototype.subarray;
  const origFill = Uint8Array.prototype.fill;
  const origParse = JSON.parse;
  const origSlice = String.prototype.slice;
  const origPush = Array.prototype.push;
  const origAt = Array.prototype.at;
  let setterHits = 0;
  const trapProps = ['kind', 'key', 'keys', 'report', 'exitCode', 'ok', 'error', 'code'];
  for (const prop of trapProps) {
    const d = Object.create(null);
    d.configurable = true;
    d.get = () => 'POISON';
    d.set = () => { setterHits++; };
    Object.defineProperty(Object.prototype, prop, d);
  }
  try {
    Set.prototype.has = () => false;
    Set.prototype.add = () => { throw new Error('POISON_SET'); };
    WeakSet.prototype.has = () => false;
    WeakSet.prototype.add = () => { throw new Error('POISON_WS'); };
    TextDecoder.prototype.decode = () => { throw new Error('POISON_DECODE'); };
    Uint8Array.prototype.subarray = () => { throw new Error('POISON_SUBARRAY'); };
    Uint8Array.prototype.fill = () => { throw new Error('POISON_FILL'); };
    JSON.parse = () => { throw new Error('POISON_PARSE'); };
    String.prototype.slice = () => { throw new Error('POISON_SLICE'); };
    Array.prototype.push = () => { throw new Error('POISON_PUSH'); };
    Array.prototype.at = () => { throw new Error('POISON_AT'); };

    const dupRes = await acceptanceReport(dupKeyPath, recPath);
    assert.equal(dupRes.exitCode, 2, 'duplicate unicode-escaped key must fail under Set.prototype.has=false');
    assert.equal(dupRes.report.ok, false);
    assert.equal(dupRes.report.error.code, 'INVALID_INPUT');

    const dupProtoRes = await acceptanceReport(dupProtoPath, recPath);
    assert.equal(dupProtoRes.exitCode, 2);
    assert.equal(dupProtoRes.report.error.code, 'INVALID_INPUT');

    const deepRes = await acceptanceReport(validCandPath, deepPath);
    assert.equal(deepRes.exitCode, 2);
    assert.equal(deepRes.report.ok, false);
    assert.equal(deepRes.report.error.code, 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED must not downgrade under WeakSet.prototype.has=false');

    // Restore Set.prototype and Array.prototype.push only because unhardened main acceptance-gates.ts uses them inside evaluateGate;
    // keep WeakSet, TextDecoder, Uint8Array.{subarray,fill}, JSON.parse, String.slice, Array.at, and Object.prototype traps active.
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    Array.prototype.push = origPush;
    const validRes = await acceptanceReport(validCandPath, recPath);
    assert.equal(validRes.exitCode, 1, 'valid blocked candidate must still evaluate to exitCode 1 under decoder/buffer/JSON/WeakSet poisons');
    assert.equal(validRes.report.ok, true);
    assert.equal(validRes.report.value.decision, 'pending');
  } finally {
    Set.prototype.has = origSetHas;
    Set.prototype.add = origSetAdd;
    WeakSet.prototype.has = origWsHas;
    WeakSet.prototype.add = origWsAdd;
    TextDecoder.prototype.decode = origDecode;
    Uint8Array.prototype.subarray = origSubarray;
    Uint8Array.prototype.fill = origFill;
    JSON.parse = origParse;
    String.prototype.slice = origSlice;
    Array.prototype.push = origPush;
    Array.prototype.at = origAt;
    for (const prop of trapProps) delete Object.prototype[prop];
  }
  assert.equal(setterHits, 0, 'acceptanceReport must not invoke Object.prototype setters');
});
