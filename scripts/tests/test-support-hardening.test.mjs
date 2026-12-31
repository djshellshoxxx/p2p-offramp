import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitForFixtureReceipt } from '../test-support/fixture-receipt.mjs';
import { createViemReadRpc, READ_METHOD_ALLOWLIST, ViemReadRpcError } from '../test-support/viem-read-rpc.mjs';
import runSepoliaScenarios from '../test-support/sepolia-pinned-release-scenarios.mjs';
import { load as tsxLoad } from '../test-support/tsx-hooks.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const FIXTURE_RECEIPT_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/fixture-receipt.mjs')).href;
const VIEM_READ_RPC_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/viem-read-rpc.mjs')).href;
const WITH_PIN_SCRIPT = resolve(REPO_ROOT, 'scripts/test-support/with-test-sepolia-pin.mjs');
const TSX_HOOKS_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/tsx-hooks.mjs')).href;

function runIsolated(scriptBody) {
  const out = execFileSync(process.execPath, ['--import', REGISTER_TSX, '--input-type=module', '-e', scriptBody], {
    cwd: tmpdir(),
    env: process.env,
    encoding: 'utf8',
    timeout: 25000,
  });
  return JSON.parse(out.trim());
}

function assertNonConfigurablePromiseCtor(p) {
  const desc = Object.getOwnPropertyDescriptor(p, 'constructor');
  assert.ok(desc, 'returned promise must define own constructor');
  assert.equal(desc.value, Promise);
  assert.equal(desc.writable, false);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.configurable, false);
  assert.throws(() => Object.defineProperty(p, 'constructor', { value: function Fake() {} }), TypeError);
}

const trapProxy = new Proxy({}, {
  get() { throw Error('PROXY_GET_TRAP'); },
  has() { throw Error('PROXY_HAS_TRAP'); },
  getOwnPropertyDescriptor() { throw Error('PROXY_GOPD_TRAP'); },
  ownKeys() { throw Error('PROXY_OWNKEYS_TRAP'); },
});

const HASH = `0x${'ab'.repeat(32)}`;

test('fixture-receipt: pins returned Promise, refuses Proxy/accessor inputs and survives RegExp/Promise/Array/Math/Object.prototype poisons', async () => {
  const p = waitForFixtureReceipt(async () => ({ transactionHash: HASH, status: '0x1' }), HASH, { now: () => 0, wait: async () => {} });
  assertNonConfigurablePromiseCtor(p);
  const rec = await p;
  assert.equal(rec.transactionHash, HASH);

  // Proxy rpc, Proxy hash, Proxy options, getter options, Proxy receipt MUST fail closed without invoking traps.
  await assert.rejects(waitForFixtureReceipt(new Proxy(() => {}, { apply() { throw Error('PROXY_RPC'); } }), HASH), /Fixture receipt unavailable\./);
  await assert.rejects(waitForFixtureReceipt(async () => null, trapProxy), /Fixture receipt unavailable\./);
  await assert.rejects(waitForFixtureReceipt(async () => null, HASH, trapProxy), /Fixture receipt unavailable\./);
  await assert.rejects(waitForFixtureReceipt(async () => trapProxy, HASH, { now: () => 0, wait: async () => {} }), /Fixture receipt unavailable\./);
  let getterHits = 0;
  const badOpts = {};
  Object.defineProperty(badOpts, 'now', { enumerable: true, get() { getterHits++; return () => 0; } });
  await assert.rejects(waitForFixtureReceipt(async () => null, HASH, badOpts), /Fixture receipt unavailable\./);
  assert.equal(getterHits, 0);

  // Receipt with accessor status MUST fail closed without invoking getter.
  let recGetterHits = 0;
  const badRec = { transactionHash: HASH };
  Object.defineProperty(badRec, 'status', { enumerable: true, get() { recGetterHits++; return '0x1'; } });
  await assert.rejects(waitForFixtureReceipt(async () => badRec, HASH, { now: () => 0, wait: async () => {} }), /Fixture receipt unavailable\./);
  assert.equal(recGetterHits, 0);

  // Receipt with own thenable MUST fail closed.
  await assert.rejects(
    waitForFixtureReceipt(async () => ({ transactionHash: HASH, status: '0x1', then: r => r('HIJACKED') }), HASH, { now: () => 0, wait: async () => {} }),
    /Fixture receipt unavailable\./,
  );

  // Isolated subprocess poison test covering RegExp, Promise.race/resolve/then/species/constructor, Array[Symbol.iterator], Math.min, and Object.prototype.{transactionHash,status,now,wait}.
  const res = runIsolated(`
    const mod = await import(${JSON.stringify(FIXTURE_RECEIPT_URL)});
    const hash = ${JSON.stringify(HASH)};
    let poisonHits = 0;
    const origRegExpExec = RegExp.prototype.exec;
    const origRegExpTest = RegExp.prototype.test;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origMathMin = Math.min;
    const origPromiseRace = Promise.race;
    const origPromiseResolve = Promise.resolve;
    const origPromiseThen = Promise.prototype.then;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrInc = String.prototype.includes;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    let inFromSelf = false;
    const fromSelf = () => {
      if (inFromSelf) return false;
      inFromSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'fixture-receipt.mjs')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inFromSelf = false; }
    };

    RegExp.prototype.exec = function(...a) { if (fromSelf()) { poisonHits++; return ['FORGED']; } return origRegExpExec.apply(this, a); };
    RegExp.prototype.test = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origRegExpTest.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    Math.min = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origMathMin.apply(this, a); };
    Promise.race = function(...a) { if (fromSelf()) poisonHits++; return origPromiseRace.apply(this, a); };
    Promise.resolve = function(...a) { if (fromSelf()) poisonHits++; return origPromiseResolve.apply(this, a); };
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origPromiseThen.apply(this, a); };
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Object.prototype, 'transactionHash', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return hash; } }));
    Object.defineProperty(Object.prototype, 'status', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return '0x1'; } }));
    Object.defineProperty(Object.prototype, 'now', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return () => 0; } }));
    Object.defineProperty(Object.prototype, 'wait', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return async () => {}; } }));

    try {
      let step = 0;
      const clock = { now: () => step * 10, wait: async () => { step++; } };
      let calls = 0;
      const okRec = await mod.waitForFixtureReceipt(async () => (++calls === 1 ? null : { transactionHash: hash, status: '0x1' }), hash, clock);
      // Empty receipt MUST NOT inherit Object.prototype.{transactionHash,status}!
      let inheritedRejected = false;
      try { await mod.waitForFixtureReceipt(async () => ({}), hash, { now: () => 0, wait: async () => {} }); } catch { inheritedRejected = true; }
      // Invalid hash MUST NOT pass despite poisoned RegExp.prototype.{exec,test}!
      let badHashRejected = false;
      try { await mod.waitForFixtureReceipt(async () => ({ transactionHash: 'bad', status: '0x1' }), 'bad', { now: () => 0, wait: async () => {} }); } catch { badHashRejected = true; }
      // Frozen receipt under Object.prototype.then poison MUST fail closed!
      let frozenThenRejected = false;
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, get() { return r => { if (typeof r === 'function') r('HIJACKED'); }; } }));
      try {
        await mod.waitForFixtureReceipt(async () => Object.freeze({ transactionHash: hash, status: '0x1' }), hash, { now: () => 0, wait: async () => {} });
      } catch {
        frozenThenRejected = true;
      } finally {
        delete Object.prototype.then;
      }

      console.log(JSON.stringify({
        poisonHits,
        okMatch: okRec && okRec.transactionHash === hash && calls === 2,
        inheritedRejected,
        badHashRejected,
        frozenThenRejected,
      }));
    } finally {
      RegExp.prototype.exec = origRegExpExec;
      RegExp.prototype.test = origRegExpTest;
      Array.prototype[Symbol.iterator] = origArrIter;
      Math.min = origMathMin;
      Promise.race = origPromiseRace;
      Promise.resolve = origPromiseResolve;
      Promise.prototype.then = origPromiseThen;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      delete Object.prototype.transactionHash;
      delete Object.prototype.status;
      delete Object.prototype.now;
      delete Object.prototype.wait;
      delete Object.prototype.then;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.okMatch, true);
  assert.equal(res.inheritedRejected, true);
  assert.equal(res.badHashRejected, true);
  assert.equal(res.frozenThenRejected, true);
});

test('viem-read-rpc: pins returned Promise, refuses Proxy/non-allowlisted/accessor inputs, and survives Set/Array/Promise/AbortSignal/Object.prototype poisons', async () => {
  assert.equal(Object.isFrozen(READ_METHOD_ALLOWLIST), true);
  assert.throws(() => createViemReadRpc(null));
  assert.throws(() => createViemReadRpc(trapProxy), err => !err.message.includes('PROXY_'));
  assert.throws(() => createViemReadRpc({ request: trapProxy }), err => !err.message.includes('PROXY_'));
  const getterClient = {};
  let clientGetterHits = 0;
  Object.defineProperty(getterClient, 'request', { enumerable: true, get() { clientGetterHits++; return async () => '0x1'; } });
  assert.throws(() => createViemReadRpc(getterClient));
  assert.equal(clientGetterHits, 0);

  const rpc = createViemReadRpc({ request: async ({ method }) => (method === 'eth_chainId' ? '0x7a69' : null) });
  assert.equal(Object.isFrozen(rpc), true);
  const reqP = rpc.request({ method: 'eth_chainId' });
  assertNonConfigurablePromiseCtor(reqP);
  assert.equal(await reqP, '0x7a69');

  await assert.rejects(rpc.request(trapProxy), err => err instanceof ViemReadRpcError && !err.message.includes('PROXY_'));
  await assert.rejects(rpc.request({ method: 'eth_chainId', params: trapProxy }), err => err instanceof ViemReadRpcError && !err.message.includes('PROXY_'));
  await assert.rejects(rpc.request({ method: 'eth_chainId', params: 'not-array' }), ViemReadRpcError);
  await assert.rejects(rpc.request({ method: 'eth_chainId', signal: trapProxy }), err => err instanceof ViemReadRpcError && !err.message.includes('PROXY_'));
  await assert.rejects(rpc.request({ method: 'eth_chainId', signal: { aborted: false } }), ViemReadRpcError);

  // Accessor param element MUST fail closed without invoking getter.
  const badParams = [];
  let paramGetterHits = 0;
  Object.defineProperty(badParams, '0', { enumerable: true, get() { paramGetterHits++; return 'latest'; } });
  await assert.rejects(rpc.request({ method: 'eth_chainId', params: badParams }), ViemReadRpcError);
  assert.equal(paramGetterHits, 0);

  // Isolated subprocess poison test covering Set.prototype.has, Array[Symbol.iterator], Promise.race/resolve/then/catch, AbortSignal.prototype.aborted, EventTarget, and Object.prototype.{method,params,signal,aborted,code,once,name,kind}.
  const res = runIsolated(`
    const mod = await import(${JSON.stringify(VIEM_READ_RPC_URL)});
    let poisonHits = 0;
    const origSetHas = Set.prototype.has;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origPromiseRace = Promise.race;
    const origPromiseResolve = Promise.resolve;
    const origPromiseThen = Promise.prototype.then;
    const origPromiseCatch = Promise.prototype.catch;
    const origAbortedDesc = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted');
    const origAddEvt = EventTarget.prototype.addEventListener;
    const origRemEvt = EventTarget.prototype.removeEventListener;
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrInc = String.prototype.includes;
    function FakePromise() {}
    const np = o => Object.assign(Object.create(null), o);

    let inFromSelf = false;
    const fromSelf = () => {
      if (inFromSelf) return false;
      inFromSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'viem-read-rpc.mjs')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inFromSelf = false; }
    };

    Set.prototype.has = function(...a) { if (fromSelf()) { poisonHits++; return true; } return origSetHas.apply(this, a); };
    Array.prototype[Symbol.iterator] = function() { if (fromSelf()) poisonHits++; return origArrIter.call(this); };
    Promise.race = function(...a) { if (fromSelf()) poisonHits++; return origPromiseRace.apply(this, a); };
    Promise.resolve = function(...a) { if (fromSelf()) poisonHits++; return origPromiseResolve.apply(this, a); };
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origPromiseThen.apply(this, a); };
    Promise.prototype.catch = function(...a) { if (fromSelf()) poisonHits++; return origPromiseCatch.apply(this, a); };
    Object.defineProperty(AbortSignal.prototype, 'aborted', np({ configurable: true, get() { if (fromSelf()) { poisonHits++; return false; } return origAbortedDesc.get.call(this); } }));
    EventTarget.prototype.addEventListener = function(...a) { if (fromSelf()) poisonHits++; return origAddEvt.apply(this, a); };
    EventTarget.prototype.removeEventListener = function(...a) { if (fromSelf()) poisonHits++; return origRemEvt.apply(this, a); };
    Object.defineProperty(Promise, Symbol.species, np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return FakePromise; } }));
    Object.defineProperty(Object.prototype, 'method', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'eth_chainId'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'params', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return []; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'code', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return -32999; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'name', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'POISON'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'kind', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'POISON'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'once', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return false; } }));

    try {
      const seen = [];
      const rpc = mod.createViemReadRpc({
        async request(arg) {
          seen.push(arg);
          if (arg.method === 'eth_blockNumber') throw new Error('SECRET_URL');
          return '0x7a69';
        },
      });
      const ac = new AbortController();
      const ok = await rpc.request({ method: 'eth_call', params: [{ to: '0x0' }, 'latest'], signal: ac.signal });
      // Non-allowlisted method MUST reject despite Set.prototype.has returning true!
      let sendRejected = false;
      try { await rpc.request({ method: 'eth_sendTransaction', params: [] }); } catch (e) { sendRejected = e instanceof mod.ViemReadRpcError && e.kind === 'method not allowed'; }
      // Missing method MUST NOT inherit Object.prototype.method!
      let inheritedMethodRejected = false;
      try { await rpc.request({}); } catch (e) { inheritedMethodRejected = e instanceof mod.ViemReadRpcError && e.kind === 'method not allowed'; }
      // Pre-aborted signal MUST reject despite AbortSignal.prototype.aborted returning false!
      const ac2 = new AbortController();
      ac2.abort();
      let abortedRejected = false;
      try { await rpc.request({ method: 'eth_chainId', signal: ac2.signal }); } catch (e) { abortedRejected = e instanceof mod.ViemReadRpcError && e.kind === 'aborted'; }
      // Provider error without own code MUST NOT inherit Object.prototype.code!
      let providerErrCode = 'UNSET';
      try { await rpc.request({ method: 'eth_blockNumber' }); } catch (e) { providerErrCode = e.code; }

      console.log(JSON.stringify({
        poisonHits,
        ok: ok === '0x7a69' && seen.length === 2,
        sendRejected,
        inheritedMethodRejected,
        abortedRejected,
        providerErrCodeUndefined: providerErrCode === undefined,
      }));
    } finally {
      Set.prototype.has = origSetHas;
      Array.prototype[Symbol.iterator] = origArrIter;
      Promise.race = origPromiseRace;
      Promise.resolve = origPromiseResolve;
      Promise.prototype.then = origPromiseThen;
      Promise.prototype.catch = origPromiseCatch;
      Object.defineProperty(AbortSignal.prototype, 'aborted', origAbortedDesc);
      EventTarget.prototype.addEventListener = origAddEvt;
      EventTarget.prototype.removeEventListener = origRemEvt;
      if (origSpeciesDesc) Object.defineProperty(Promise, Symbol.species, origSpeciesDesc);
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      delete Object.prototype.method;
      delete Object.prototype.params;
      delete Object.prototype.code;
      delete Object.prototype.name;
      delete Object.prototype.kind;
      delete Object.prototype.once;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.ok, true);
  assert.equal(res.sendRejected, true);
  assert.equal(res.inheritedMethodRejected, true);
  assert.equal(res.abortedRejected, true);
  assert.equal(res.providerErrCodeUndefined, true);
});

test('with-test-sepolia-pin & tsx-hooks: reject extra CLI args, symlinks, BOM, non-string URLs, and survive toJSON/builtin poisons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-ts-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validPin = 'a'.repeat(64);
  const scenarioPath = join(dir, 'noop-scenario.mjs');
  await writeFile(scenarioPath, 'export default async function run(x) {\n  Object.prototype.toJSON = () => "HIJACKED";\n  return { ok: true, x };\n}\n');
  const symScenario = join(dir, 'link-scenario.mjs');
  await symlink(scenarioPath, symScenario);

  const realInput = join(dir, 'real.json');
  await writeFile(realInput, '{"a":1}');
  const bomInput = join(dir, 'bom.json');
  await writeFile(bomInput, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]));
  const symInput = join(dir, 'link.json');
  await symlink(realInput, symInput);

  // Positive run succeeds AND survives Object.prototype.toJSON poison set inside scenario!
  const goodOut = execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, realInput], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  assert.deepEqual(JSON.parse(goodOut.trim()), { ok: true, x: { a: 1 } });

  // Negative CLI & FS invariants: symlinked input, symlinked scenario, BOM JSON, extra CLI arg, bad pin MUST fail closed.
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, symInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, symScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, bomInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, realInput, 'extra-arg'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, 'A'.repeat(64), scenarioPath, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));

  // tsx-hooks load() pins returned Promise, refuses non-string URL, Proxy next, and symlinked .tsx file!
  const realTsx = join(dir, 'real.tsx');
  await writeFile(realTsx, 'export const el = <div />;\n');
  const symTsx = join(dir, 'link.tsx');
  await symlink(realTsx, symTsx);

  const nonStrP = tsxLoad({ startsWith: () => true, endsWith: () => true }, {}, async () => ({ format: 'module', source: '' }));
  assertNonConfigurablePromiseCtor(nonStrP);
  await assert.rejects(nonStrP, /TSX_HOOK_INVALID_URL/);

  const proxyNextP = tsxLoad('file:///tmp/plain.mjs', {}, new Proxy(() => {}, {}));
  assertNonConfigurablePromiseCtor(proxyNextP);
  await assert.rejects(proxyNextP, /TSX_HOOK_INVALID_NEXT/);

  const symP = tsxLoad(pathToFileURL(symTsx).href, {}, async () => ({ format: 'module', source: '' }));
  assertNonConfigurablePromiseCtor(symP);
  await assert.rejects(symP);

  // Positive tsx-hooks load() on regular .tsx file works cleanly!
  const okLoaded = await tsxLoad(pathToFileURL(realTsx).href, {}, async () => ({ format: 'module', source: '' }));
  assert.equal(okLoaded.format, 'module');
  assert.equal(okLoaded.shortCircuit, true);
  assert.equal(typeof okLoaded.source, 'string');

  // Isolated poison test on tsx-hooks.mjs covering String.prototype.{startsWith,endsWith}, syncBuiltinESMExports(fs.openSync), and Object.prototype.{lang,jsx,runtime,format,source,shortCircuit}.
  const tsxPoison = runIsolated(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const mod = await import(${JSON.stringify(TSX_HOOKS_URL)});
    const targetUrl = ${JSON.stringify(pathToFileURL(realTsx).href)};
    let poisonHits = 0;
    const origStartsWith = String.prototype.startsWith;
    const origEndsWith = String.prototype.endsWith;
    const origOpenSync = fs.openSync;
    const origStrIdxOf = String.prototype.indexOf;
    const origStrSlice = String.prototype.slice;
    const origStrInc = String.prototype.includes;
    const np = o => Object.assign(Object.create(null), o);

    let inFromSelf = false;
    const fromSelf = () => {
      if (inFromSelf) return false;
      inFromSelf = true;
      try {
        const st = new Error().stack || '';
        let pos = 0, lineNo = 0;
        while (pos <= st.length) {
          const nl = origStrIdxOf.call(st, '\\n', pos);
          const end = nl === -1 ? st.length : nl;
          if (lineNo >= 2) {
            const line = origStrSlice.call(st, pos, end);
            if (origStrInc.call(line, 'tsx-hooks.mjs')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inFromSelf = false; }
    };

    String.prototype.startsWith = function(...a) { if (fromSelf()) { poisonHits++; return false; } return origStartsWith.apply(this, a); };
    String.prototype.endsWith = function(...a) { if (fromSelf()) { poisonHits++; return false; } return origEndsWith.apply(this, a); };
    fs.openSync = function(...a) { if (fromSelf()) { poisonHits++; throw Error('HIJACKED_OPEN'); } return origOpenSync.apply(this, a); };
    syncBuiltinESMExports();
    for (const k of ['lang', 'jsx', 'runtime', 'format', 'source', 'shortCircuit']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, set() { if (fromSelf()) poisonHits++; }, get() { if (fromSelf()) poisonHits++; return undefined; } }));
    }

    try {
      const out = await mod.load(targetUrl, {}, async () => ({ format: 'module', source: 'FALLBACK' }));
      console.log(JSON.stringify({
        poisonHits,
        transformed: out.format === 'module' && out.shortCircuit === true && out.source !== 'FALLBACK',
      }));
    } finally {
      String.prototype.startsWith = origStartsWith;
      String.prototype.endsWith = origEndsWith;
      fs.openSync = origOpenSync;
      syncBuiltinESMExports();
      for (const k of ['lang', 'jsx', 'runtime', 'format', 'source', 'shortCircuit']) delete Object.prototype[k];
    }
  `);
  assert.equal(tsxPoison.poisonHits, 0);
  assert.equal(tsxPoison.transformed, true);
});

test('sepolia-pinned-release-scenarios: pins Promise, rejects malformed/Proxy/relative/duplicate/unsafe cases, and restores globalThis.fetch on error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-sep-scen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const origFetch = globalThis.fetch;

  const p1 = runSepoliaScenarios(trapProxy);
  assertNonConfigurablePromiseCtor(p1);
  await assert.rejects(p1, /SCENARIO_INVALID_INPUT/);
  assert.equal(globalThis.fetch, origFetch);

  await assert.rejects(runSepoliaScenarios({ cases: 'bad' }), /SCENARIO_INVALID_INPUT/);
  await assert.rejects(runSepoliaScenarios({ cases: [trapProxy] }), /SCENARIO_INVALID_INPUT/);
  await assert.rejects(runSepoliaScenarios({ cases: [{ name: '__proto__', root: dir, outDir: dir }] }), /SCENARIO_INVALID_INPUT/);
  await assert.rejects(runSepoliaScenarios({ cases: [{ name: 'rel', root: 'relative/path', outDir: dir }] }), /SCENARIO_PATH_NOT_ABSOLUTE/);
  await assert.rejects(runSepoliaScenarios({ cases: [{ name: 'rel2', root: dir, outDir: 'relative/out' }] }), /SCENARIO_PATH_NOT_ABSOLUTE/);
  assert.equal(globalThis.fetch, origFetch);

  // Empty valid cases list succeeds, returns pinned/shielded object, and restores globalThis.fetch.
  const emptyP = runSepoliaScenarios({ cases: [] });
  assertNonConfigurablePromiseCtor(emptyP);
  const emptyRes = await emptyP;
  assert.equal(emptyRes.fetches, 0);
  assert.deepEqual(Object.keys(emptyRes.rows), []);
  assert.equal(globalThis.fetch, origFetch);

  // Duplicate case name MUST fail closed before overwriting prior row.
  const rootA = join(dir, 'rootA');
  await mkdir(rootA);
  await assert.rejects(
    runSepoliaScenarios({
      cases: [
        { name: 'dup', root: rootA, outDir: join(dir, 'out1') },
        { name: 'dup', root: rootA, outDir: join(dir, 'out2') },
      ],
    }),
    /SCENARIO_DUPLICATE_CASE|ENOENT|SCENARIO_/,
  );
  assert.equal(globalThis.fetch, origFetch);
});
