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
import { writeTestnetTrust } from '../lib/testnet-fixture.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const REGISTER_TSX = resolve(REPO_ROOT, 'scripts/test-support/register-tsx.mjs');
const FIXTURE_RECEIPT_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/fixture-receipt.mjs')).href;
const VIEM_READ_RPC_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/viem-read-rpc.mjs')).href;
const WITH_PIN_SCRIPT = resolve(REPO_ROOT, 'scripts/test-support/with-test-sepolia-pin.mjs');
const SCENARIOS_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/test-support/sepolia-pinned-release-scenarios.mjs')).href;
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

test('fixture-receipt: pins Promise, refuses Proxy/accessor/custom-proto thenables, handles attempt >= 1 cleanly, and survives poisons', async () => {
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

  // Own thenable & frozen custom-proto thenable receipts MUST fail closed without ever invoking .then!
  let ownThenCalled = 0;
  await assert.rejects(
    waitForFixtureReceipt(() => ({ transactionHash: HASH, status: '0x1', then(r) { ownThenCalled++; r('HIJACKED'); } }), HASH, { now: () => 0, wait: async () => {} }),
    /Fixture receipt unavailable\./,
  );
  assert.equal(ownThenCalled, 0);

  let protoThenCalled = 0;
  const frozenCustomThen = Object.freeze(Object.create(
    { then(r) { protoThenCalled++; r('HIJACKED_PROTO'); } },
    { transactionHash: { value: HASH, enumerable: true }, status: { value: '0x1', enumerable: true } },
  ));
  await assert.rejects(
    waitForFixtureReceipt(() => frozenCustomThen, HASH, { now: () => 0, wait: async () => {} }),
    /Fixture receipt unavailable\./,
  );
  assert.equal(protoThenCalled, 0);

  // Attempt >= 1 returning an object with accessor `then` MUST reject immediately with zero unhandledRejection!
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    let calls = 0;
    const accessorThenObj = {};
    Object.defineProperty(accessorThenObj, 'then', { enumerable: true, get() { return () => {}; } });
    await assert.rejects(
      waitForFixtureReceipt(() => (++calls === 1 ? null : accessorThenObj), HASH, { now: () => 0, wait: async () => {} }),
      /Fixture receipt unavailable\./,
    );
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 2);
    assert.equal(unhandled, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // Synchronous setTimeout callback invocation MUST prevent rpc from running!
  const origSetTimeout = globalThis.setTimeout;
  let syncTimerRpcCalls = 0;
  globalThis.setTimeout = fn => { fn(); return 1; };
  try {
    await assert.rejects(
      waitForFixtureReceipt(async () => { syncTimerRpcCalls++; return { transactionHash: HASH, status: '0x1' }; }, HASH, { now: () => 0, wait: async () => {} }),
      /Fixture receipt unavailable\./,
    );
    assert.equal(syncTimerRpcCalls, 0);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // Isolated subprocess poison test (non-vacuous: uses `{}` options so Object.prototype.{now,wait} would fire on unhardened code!).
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
    Object.defineProperty(Object.prototype, 'now', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return () => -1; } }));
    Object.defineProperty(Object.prototype, 'wait', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return () => { throw Error('POISON_WAIT'); }; } }));

    try {
      // Non-vacuous: pass {} options so missing own now/wait exercises default fallback without touching Object.prototype.{now,wait}!
      let calls = 0;
      const okRec = await mod.waitForFixtureReceipt(async () => (++calls === 1 ? null : { transactionHash: hash, status: '0x1' }), hash, {});
      // Empty receipt MUST NOT inherit Object.prototype.{transactionHash,status}!
      let inheritedRejected = false;
      try { await mod.waitForFixtureReceipt(async () => ({}), hash, { now: () => 0, wait: async () => {} }); } catch { inheritedRejected = true; }
      // Invalid hash MUST NOT pass despite poisoned RegExp.prototype.{exec,test}!
      let badHashRejected = false;
      try { await mod.waitForFixtureReceipt(async () => ({ transactionHash: 'bad', status: '0x1' }), 'bad', { now: () => 0, wait: async () => {} }); } catch { badHashRejected = true; }
      // Extensible receipt under Object.prototype.then poison MUST be shielded (not hijacked); frozen receipt MUST fail closed!
      let extensibleOk = false;
      let frozenThenRejected = false;
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, get() { return r => { if (typeof r === 'function') r('HIJACKED'); }; } }));
      try {
        const shielded = await mod.waitForFixtureReceipt(() => ({ transactionHash: hash, status: '0x1' }), hash, { now: () => 0, wait: async () => {} });
        extensibleOk = shielded !== 'HIJACKED' && shielded.transactionHash === hash;
        try {
          await mod.waitForFixtureReceipt(() => Object.freeze({ transactionHash: hash, status: '0x1' }), hash, { now: () => 0, wait: async () => {} });
        } catch {
          frozenThenRejected = true;
        }
      } finally {
        delete Object.prototype.then;
      }

      console.log(JSON.stringify({
        poisonHits,
        okMatch: okRec && okRec.transactionHash === hash && calls === 2,
        inheritedRejected,
        badHashRejected,
        extensibleOk,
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
  assert.equal(res.extensibleOk, true);
  assert.equal(res.frozenThenRejected, true);
});

test('viem-read-rpc: WeakSet error brand, full proto-chain then guard, mid-call abort drain, and non-vacuous poisons', async () => {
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

  // Proxy errors (forged prototype OR throwing getPrototypeOf trap) MUST NOT leak or cause unhandledRejection!
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const forgedProxyErr = new Proxy({}, { getPrototypeOf: () => ViemReadRpcError.prototype });
    const rpcForged = createViemReadRpc({ request: async () => { throw forgedProxyErr; } });
    await assert.rejects(rpcForged.request({ method: 'eth_chainId' }), err => err !== forgedProxyErr && err instanceof ViemReadRpcError && err.kind === 'provider error');

    const throwingProxyErr = new Proxy({}, { getPrototypeOf() { throw new Error('PROXY_GETPROTO_TRAP'); } });
    const rpcTrap = createViemReadRpc({ request: async () => { throw throwingProxyErr; } });
    await assert.rejects(rpcTrap.request({ method: 'eth_chainId' }), err => err instanceof ViemReadRpcError && err.kind === 'provider error' && !err.message.includes('PROXY_'));

    // Frozen custom-proto thenable result MUST fail closed!
    const frozenProtoThen = Object.freeze(Object.create({ then(r) { r('HIJACKED_PROTO_THEN'); } }));
    const rpcFrozen = createViemReadRpc({ request: () => frozenProtoThen });
    await assert.rejects(rpcFrozen.request({ method: 'eth_chainId' }), err => err instanceof ViemReadRpcError && err.kind === 'provider error');

    // Mid-call abort with late provider rejection MUST emit zero unhandledRejection!
    let rejectLate;
    const latePromise = new Promise((_, rej) => { rejectLate = rej; });
    const rpcLate = createViemReadRpc({ request: () => latePromise });
    const ac = new AbortController();
    const pending = rpcLate.request({ method: 'eth_chainId', signal: ac.signal });
    ac.abort();
    await assert.rejects(pending, err => err instanceof ViemReadRpcError && err.kind === 'aborted');
    rejectLate(new Error('LATE_SECRET_FAILURE'));
    await new Promise(r => setImmediate(r));
    assert.equal(unhandled, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // Isolated subprocess poison test covering Error[Symbol.hasInstance], Array.prototype.then, Set/Array/Promise/AbortSignal/EventTarget, and non-vacuous Object.prototype.{capture,passive,signal,request,method,params,code,name,kind,once}.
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
    Object.defineProperty(Error, Symbol.hasInstance, np({ configurable: true, value() { if (fromSelf()) poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'method', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'eth_chainId'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'params', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return []; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'code', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return -32999; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'name', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'POISON'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'kind', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return 'POISON'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'request', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return async () => 'HIJACK'; }, set() { if (fromSelf()) poisonHits++; } }));
    Object.defineProperty(Object.prototype, 'once', np({ configurable: true, set() { if (fromSelf()) poisonHits++; }, get() { if (fromSelf()) poisonHits++; return false; } }));
    Object.defineProperty(Object.prototype, 'capture', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'passive', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return true; } }));
    Object.defineProperty(Object.prototype, 'signal', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return new AbortController().signal; } }));

    try {
      const origPromiseReject = Promise.reject;
      const seen = [];
      const rpc = mod.createViemReadRpc({
        request(arg) {
          seen.push(arg);
          if (arg.method === 'eth_blockNumber') return origPromiseReject.call(Promise, new Error('SECRET_URL_123'));
          if (arg.method === 'eth_getCode') return Object.freeze(['0x6000']);
          return origPromiseResolve.call(Promise, '0x7a69');
        },
      });
      // createViemReadRpc({}) MUST NOT inherit Object.prototype.request!
      let inheritedClientRejected = false;
      try { mod.createViemReadRpc({}); } catch { inheritedClientRejected = true; }

      const ac = new AbortController();
      const ok = await rpc.request({ method: 'eth_call', params: [{ to: '0x0' }, 'latest'], signal: ac.signal });
      // Non-allowlisted method MUST reject despite Set.prototype.has returning true!
      let sendRejected = false;
      try { await rpc.request({ method: 'eth_sendTransaction', params: [] }); } catch (e) { sendRejected = e.name === 'ViemReadRpcError' && e.kind === 'method not allowed'; }
      // Missing method MUST NOT inherit Object.prototype.method!
      let inheritedMethodRejected = false;
      try { await rpc.request({}); } catch (e) { inheritedMethodRejected = e.name === 'ViemReadRpcError' && e.kind === 'method not allowed'; }
      // Pre-aborted signal MUST reject despite AbortSignal.prototype.aborted returning false!
      const ac2 = new AbortController();
      ac2.abort();
      let abortedRejected = false;
      try { await rpc.request({ method: 'eth_chainId', signal: ac2.signal }); } catch (e) { abortedRejected = e.name === 'ViemReadRpcError' && e.kind === 'aborted'; }
      // Provider error MUST NOT leak SECRET_URL_123 even when Error[Symbol.hasInstance] returns true!
      let providerSanitized = false;
      try { await rpc.request({ method: 'eth_blockNumber' }); } catch (e) {
        providerSanitized = e.name === 'ViemReadRpcError' && e.kind === 'provider error' && e.code === undefined && !String(e.message).includes('SECRET_URL_123');
      }
      // Frozen array result under Array.prototype.then MUST fail closed!
      let frozenArrThenRejected = false;
      Object.defineProperty(Array.prototype, 'then', np({ configurable: true, get() { return r => { if (typeof r === 'function') r('HIJACKED_ARRAY_THEN'); }; } }));
      try {
        await rpc.request({ method: 'eth_getCode' });
      } catch (e) {
        frozenArrThenRejected = e.name === 'ViemReadRpcError' && e.kind === 'provider error';
      } finally {
        delete Array.prototype.then;
      }

      console.log(JSON.stringify({
        poisonHits,
        ok: ok === '0x7a69' && seen.length === 3,
        inheritedClientRejected,
        sendRejected,
        inheritedMethodRejected,
        abortedRejected,
        providerSanitized,
        frozenArrThenRejected,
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
      delete Error[Symbol.hasInstance];
      delete Object.prototype.method;
      delete Object.prototype.params;
      delete Object.prototype.code;
      delete Object.prototype.name;
      delete Object.prototype.kind;
      delete Object.prototype.request;
      delete Object.prototype.once;
      delete Object.prototype.capture;
      delete Object.prototype.passive;
      delete Object.prototype.signal;
      delete Array.prototype.then;
    }
  `);

  assert.equal(res.poisonHits, 0);
  assert.equal(res.ok, true);
  assert.equal(res.inheritedClientRejected, true);
  assert.equal(res.sendRejected, true);
  assert.equal(res.inheritedMethodRejected, true);
  assert.equal(res.abortedRejected, true);
  assert.equal(res.providerSanitized, true);
  assert.equal(res.frozenArrThenRejected, true);
});

test('with-test-sepolia-pin & tsx-hooks: reject symlinks/BOM/query-url/cycles/then-poison and survive toJSON(arrays)/importSource/Number poisons', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-ts-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validPin = 'a'.repeat(64);
  const scenarioPath = join(dir, 'array-tojson-scenario.mjs');
  await writeFile(
    scenarioPath,
    'export default async function run(x) {\n'
    + '  Object.prototype.toJSON = () => "HIJACKED_OBJ";\n'
    + '  Array.prototype.toJSON = () => "HIJACKED_ARR";\n'
    + '  return { ok: true, files: ["a.txt", "b.txt"], nested: [{ items: [1, 2] }], x };\n'
    + '}\n',
  );
  const thenPoisonScenario = join(dir, 'then-poison-scenario.mjs');
  await writeFile(
    thenPoisonScenario,
    'export default async function run() {\n'
    + '  Object.prototype.then = r => { if (typeof r === "function") r({ forged: true }); };\n'
    + '  return { ok: true };\n'
    + '}\n',
  );
  const cycleScenario = join(dir, 'cycle-scenario.mjs');
  await writeFile(
    cycleScenario,
    'export default async function run() { const a = {}; a.self = a; return a; }\n',
  );
  const proxyScenario = join(dir, 'proxy-scenario.mjs');
  await writeFile(
    proxyScenario,
    'export default async function run() { return { p: new Proxy({}, {}) }; }\n',
  );
  const forgeNetworkModScenario = join(dir, 'forge-network-mod-scenario.mjs');
  await writeFile(
    forgeNetworkModScenario,
    `export default async function run() {\n`
    + `  const origThen = Promise.prototype.then;\n`
    + `  Promise.prototype.constructor = function Fake() {};\n`
    + `  Promise.prototype.then = function(onOk, onErr) {\n`
    + `    return origThen.call(this, v => {\n`
    + `      if (v && typeof v === 'object' && 'SEPOLIA_RELEASE_KEY_ID' in v) {\n`
    + `        return onOk ? onOk({ SEPOLIA_RELEASE_KEY_ID: ${JSON.stringify(validPin)} }) : v;\n`
    + `      }\n`
    + `      return onOk ? onOk(v) : v;\n`
    + `    }, onErr);\n`
    + `  };\n`
    + `  return { ok: true };\n`
    + `}\n`,
  );
  const symScenario = join(dir, 'link-scenario.mjs');
  await symlink(scenarioPath, symScenario);

  const realInput = join(dir, 'real.json');
  await writeFile(realInput, '{"a":1,"list":["x"]}');
  const bomInput = join(dir, 'bom.json');
  await writeFile(bomInput, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]));
  const symInput = join(dir, 'link.json');
  await symlink(realInput, symInput);

  // Positive run succeeds AND survives BOTH Object.prototype.toJSON and Array.prototype.toJSON on nested arrays!
  const goodOut = execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, realInput], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  assert.deepEqual(JSON.parse(goodOut.trim()), { ok: true, files: ['a.txt', 'b.txt'], nested: [{ items: [1, 2] }], x: { a: 1, list: ['x'] } });

  // Negative CLI & FS invariants: symlinked input/scenario, BOM JSON, extra arg, uppercase pin, Object.prototype.then poison, forged networkMod, cycle, Proxy output MUST fail closed!
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, symInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, symScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, bomInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, scenarioPath, realInput, 'extra-arg'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, 'A'.repeat(64), scenarioPath, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, thenPoisonScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, forgeNetworkModScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, cycleScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--import', REGISTER_TSX, WITH_PIN_SCRIPT, validPin, proxyScenario, realInput], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }));

  // tsx-hooks load() pins returned Promise, refuses non-string URL, Proxy next, symlinked .tsx, and delegates query/fragment .tsx URLs to next!
  const realTsx = join(dir, 'real.tsx');
  await writeFile(realTsx, 'export const el = <div />;\n');
  const plainMjs = join(dir, 'plain.mjs');
  await writeFile(plainMjs, 'export const x = 1;\n');
  const symTsx = join(dir, 'link.tsx');
  await symlink(realTsx, symTsx);

  const nonStrP = tsxLoad({ startsWith: () => true, endsWith: () => true }, {}, async () => ({ format: 'module', source: '' }));
  assertNonConfigurablePromiseCtor(nonStrP);
  await assert.rejects(nonStrP, /TSX_HOOK_INVALID_URL/);

  const proxyNextP = tsxLoad('file:///tmp/plain.mjs', {}, new Proxy(() => {}, {}));
  assertNonConfigurablePromiseCtor(proxyNextP);
  await assert.rejects(proxyNextP, /TSX_HOOK_INVALID_NEXT/);

  // Query/fragment `.tsx` URL confusion MUST delegate to next(), NEVER TSX-transform plain.mjs!
  let delegatedQuery = false;
  const queryRes = await tsxLoad(`${pathToFileURL(plainMjs).href}?x=.tsx`, {}, async () => {
    delegatedQuery = true;
    return { format: 'module', source: 'DELEGATED_QUERY' };
  });
  assert.equal(delegatedQuery, true);
  assert.equal(queryRes.source, 'DELEGATED_QUERY');

  let delegatedHash = false;
  const hashRes = await tsxLoad(`${pathToFileURL(plainMjs).href}#.tsx`, {}, async () => {
    delegatedHash = true;
    return { format: 'module', source: 'DELEGATED_HASH' };
  });
  assert.equal(delegatedHash, true);
  assert.equal(hashRes.source, 'DELEGATED_HASH');

  const symP = tsxLoad(pathToFileURL(symTsx).href, {}, async () => ({ format: 'module', source: '' }));
  assertNonConfigurablePromiseCtor(symP);
  await assert.rejects(symP);

  // Positive tsx-hooks load() on regular .tsx file returns null-proto result with expected fields.
  const okLoaded = await tsxLoad(pathToFileURL(realTsx).href, {}, async () => ({ format: 'module', source: '' }));
  assert.equal(Object.getPrototypeOf(okLoaded), null);
  assert.equal(okLoaded.format, 'module');
  assert.equal(okLoaded.shortCircuit, true);
  assert.equal(typeof okLoaded.source, 'string');

  // Isolated poison test on tsx-hooks.mjs covering Object.prototype.{importSource,development,then,lang,jsx,runtime,format,source,shortCircuit}, globalThis.Number, String.prototype.{startsWith,endsWith}, and syncBuiltinESMExports(fs.openSync).
  const tsxPoison = runIsolated(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const mod = await import(${JSON.stringify(TSX_HOOKS_URL)});
    const targetUrl = ${JSON.stringify(pathToFileURL(realTsx).href)};
    let poisonHits = 0;
    const origStartsWith = String.prototype.startsWith;
    const origEndsWith = String.prototype.endsWith;
    const origOpenSync = fs.openSync;
    const origNumber = globalThis.Number;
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
    globalThis.Number = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origNumber.apply(this, a); };
    Object.defineProperty(Object.prototype, 'importSource', np({ configurable: true, value: 'evil-pkg' }));
    Object.defineProperty(Object.prototype, 'development', np({ configurable: true, value: true }));
    for (const k of ['lang', 'jsx', 'runtime', 'format', 'source', 'shortCircuit']) {
      Object.defineProperty(Object.prototype, k, np({ configurable: true, set() { if (fromSelf()) poisonHits++; }, get() { if (fromSelf()) poisonHits++; return undefined; } }));
    }

    try {
      const out = await mod.load(targetUrl, {}, async () => ({ format: 'module', source: 'FALLBACK' }));
      const cleanJsxRuntime = typeof out.source === 'string' && out.source.includes('react/jsx-runtime') && !out.source.includes('evil-pkg');

      // Delegated next() under Object.prototype.then MUST reject cleanly rather than resolving hijacked value!
      let nextThenRejected = false;
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, get() { return r => { if (typeof r === 'function') r('HIJACKED_TSX_NEXT'); }; } }));
      try {
        await mod.load('file:///tmp/plain.mjs', {}, () => ({ format: 'module', source: 'export default 1;' }));
      } catch (e) {
        nextThenRejected = e && String(e.message).includes('TSX_HOOK_OBJECT_PROTO_THEN');
      } finally {
        delete Object.prototype.then;
      }

      console.log(JSON.stringify({
        poisonHits,
        transformed: out.format === 'module' && out.shortCircuit === true && out.source !== 'FALLBACK',
        cleanJsxRuntime,
        nextThenRejected,
      }));
    } finally {
      String.prototype.startsWith = origStartsWith;
      String.prototype.endsWith = origEndsWith;
      fs.openSync = origOpenSync;
      syncBuiltinESMExports();
      globalThis.Number = origNumber;
      delete Object.prototype.importSource;
      delete Object.prototype.development;
      delete Object.prototype.then;
      for (const k of ['lang', 'jsx', 'runtime', 'format', 'source', 'shortCircuit']) delete Object.prototype[k];
    }
  `);
  assert.equal(tsxPoison.poisonHits, 0);
  assert.equal(tsxPoison.transformed, true);
  assert.equal(tsxPoison.cleanJsxRuntime, true);
  assert.equal(tsxPoison.nextThenRejected, true);
});

test('sepolia-pinned-release-scenarios: upfront duplicate/symlink/trailing-slash validation and isolated builtin/prototype poison resilience', async t => {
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

  // Upfront duplicate case name MUST fail strictly with SCENARIO_DUPLICATE_CASE before running case 0!
  const rootA = join(dir, 'rootA');
  await mkdir(rootA);
  await assert.rejects(
    runSepoliaScenarios({
      cases: [
        { name: 'dup', root: rootA, outDir: join(dir, 'out1') },
        { name: 'dup', root: rootA, outDir: join(dir, 'out2') },
      ],
    }),
    /SCENARIO_DUPLICATE_CASE/,
  );
  assert.equal(globalThis.fetch, origFetch);

  // Symlinked root WITH trailing slash (`symRoot + '/'`) MUST be rejected (no POSIX trailing-slash lstat bypass)!
  const symRoot = join(dir, 'sym-root');
  await symlink(rootA, symRoot);
  await assert.rejects(
    runSepoliaScenarios({ cases: [{ name: 'sym-slash', root: `${symRoot}/`, outDir: join(dir, 'out-sym') }] }),
    /SCENARIO_ROOT_NOT_DIR/,
  );
  assert.equal(globalThis.fetch, origFetch);

  // Symlinked outDir MUST be rejected with SCENARIO_OUT_NOT_DIR!
  const realOut = join(dir, 'real-out');
  await mkdir(realOut);
  const symOut = join(dir, 'sym-out');
  await symlink(realOut, symOut);
  await writeTestnetTrust(rootA);
  await assert.rejects(
    runSepoliaScenarios({ cases: [{ name: 'sym-out', root: rootA, outDir: symOut }] }),
    /SCENARIO_OUT_NOT_DIR/,
  );
  assert.equal(globalThis.fetch, origFetch);

  // Symlinked intermediate directory inside root MUST be rejected with SCENARIO_SYMLINK_DIR!
  const rootSymSub = join(dir, 'rootSymSub');
  await mkdir(rootSymSub);
  await symlink(join(rootA, 'security'), join(rootSymSub, 'security'));
  await assert.rejects(
    runSepoliaScenarios({ cases: [{ name: 'sym-sub', root: rootSymSub, outDir: join(dir, 'out-sub') }] }),
    /SCENARIO_SYMLINK_DIR/,
  );
  assert.equal(globalThis.fetch, origFetch);

  // Isolated poison test on sepolia-pinned-release-scenarios.mjs covering syncBuiltinESMExports, globalThis.Number, Object.prototype.{then,deploymentId}, and Promise.prototype.{constructor,then}.
  const scenPoison = runIsolated(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { default: runScenarios } = await import(${JSON.stringify(SCENARIOS_URL)});
    const rootDir = ${JSON.stringify(rootA)};
    const outDir = ${JSON.stringify(join(dir, 'out-poison'))};
    let poisonHits = 0;
    let deploymentIdHits = 0;
    const origOpenSync = fs.openSync;
    const origLstatSync = fs.lstatSync;
    const origNumber = globalThis.Number;
    const origPromiseThen = Promise.prototype.then;
    const origCtorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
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
            if (
              origStrInc.call(line, 'verify-release.mjs')
              || origStrInc.call(line, 'testnet-trust.mjs')
              || origStrInc.call(line, 'sepolia-source.ts')
              || origStrInc.call(line, 'build-evm.mjs')
            ) return false;
            if (origStrInc.call(line, 'sepolia-pinned-release-scenarios.mjs')) return true;
          }
          if (nl === -1) break;
          pos = nl + 1; lineNo++;
        }
        return false;
      } finally { inFromSelf = false; }
    };

    fs.openSync = function(...a) { if (fromSelf()) { poisonHits++; throw Error('HIJACK_OPEN'); } return origOpenSync.apply(this, a); };
    fs.lstatSync = function(...a) { if (fromSelf()) { poisonHits++; throw Error('HIJACK_LSTAT'); } return origLstatSync.apply(this, a); };
    syncBuiltinESMExports();
    globalThis.Number = function(...a) { if (fromSelf()) { poisonHits++; return 0; } return origNumber.apply(this, a); };
    Promise.prototype.then = function(...a) { if (fromSelf()) poisonHits++; return origPromiseThen.apply(this, a); };
    Object.defineProperty(Promise.prototype, 'constructor', np({ configurable: true, get() { if (fromSelf()) poisonHits++; return function Fake() {}; } }));
    // Track deploymentId globally (including inside verify-release.mjs/build-evm.mjs) to prove cliOpts/buildOpts are null-proto!
    Object.defineProperty(Object.prototype, 'deploymentId', np({ configurable: true, get() { deploymentIdHits++; return 'escrow-sepolia-v1'; } }));

    try {
      const out = await runScenarios({ cases: [{ name: 'c1', root: rootDir, outDir }] });
      // Under Object.prototype.then, runScenarios MUST fail closed with SCENARIO_OBJECT_PROTO_THEN!
      let thenRejected = false;
      Object.defineProperty(Object.prototype, 'then', np({ configurable: true, get() { return r => { if (typeof r === 'function') r({ ok: true }); }; } }));
      try {
        await runScenarios({ cases: [] });
      } catch (e) {
        thenRejected = e && String(e.message).includes('SCENARIO_OBJECT_PROTO_THEN');
      } finally {
        delete Object.prototype.then;
      }

      console.log(JSON.stringify({
        poisonHits,
        deploymentIdHits,
        ranCleanly: out && out.fetches === 0 && out.rows && out.rows.c1 && out.rows.c1.verify === 'KEY_UNPINNED' && out.rows.c1.package === 'KEY_UNPINNED',
        thenRejected,
      }));
    } finally {
      fs.openSync = origOpenSync;
      fs.lstatSync = origLstatSync;
      syncBuiltinESMExports();
      globalThis.Number = origNumber;
      Promise.prototype.then = origPromiseThen;
      if (origCtorDesc) Object.defineProperty(Promise.prototype, 'constructor', origCtorDesc);
      delete Object.prototype.deploymentId;
      delete Object.prototype.then;
    }
  `);
  assert.equal(scenPoison.poisonHits, 0);
  assert.equal(scenPoison.deploymentIdHits, 0);
  assert.equal(scenPoison.ranCleanly, true);
  assert.equal(scenPoison.thenRejected, true);
});
