import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCreateAtaIdempotent, buildSystemTransfer } from '../src/auxiliary.ts';
import {
  bindSolanaTrade,
  bindTrade,
  deepFreeze,
  isBoundSolanaTrade,
  parseSolanaBinding,
  resolveDeployment,
} from '../src/bind.ts';
import { fundingWindow, settlementWindow } from '../src/window.ts';
import {
  ata,
  bindingOf,
  CHAIN_TIME,
  error as expectErr,
  key,
  makeRegistry,
  makeTerms,
  MINT,
  NETWORK_ID,
  DEPLOYMENT_ID,
  ok,
  PROGRAM,
  SYSTEM,
} from './support.mjs';

const code = expected => err => err?.code === expected;
const PAYER = key('bau-payer');
const OWNER = key('bau-owner');
const DEST = key('bau-dest');
const U64_MAX = (1n << 64n) - 1n;

test('bind: deepFreeze handles cycles, skips getters, and ignores spoofed Uint8Array.hasInstance', () => {
  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.equal(deepFreeze(cyc), cyc);
  assert.ok(Object.isFrozen(cyc));

  let getterCalls = 0;
  const withGetter = { plain: { x: 1 } };
  Object.defineProperty(withGetter, 'lazy', {
    enumerable: true,
    get() {
      getterCalls++;
      return { y: 2 };
    },
  });
  deepFreeze(withGetter);
  assert.equal(getterCalls, 0, 'deepFreeze must never invoke accessor getters');
  assert.ok(Object.isFrozen(withGetter) && Object.isFrozen(withGetter.plain));

  const bytes = new Uint8Array([1, 2, 3]);
  const container = { bytes, inner: { ok: true } };
  const origHasInst = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);
  try {
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { configurable: true, value: () => true });
    deepFreeze(container);
  } finally {
    if (origHasInst) Object.defineProperty(Uint8Array, Symbol.hasInstance, origHasInst);
    else delete Uint8Array[Symbol.hasInstance];
  }
  assert.ok(Object.isFrozen(container) && Object.isFrozen(container.inner));
  // Uint8Array remains unfrozen (typed arrays cannot be frozen).
  bytes[0] = 9;
  assert.equal(bytes[0], 9);
});

test('bind: parseSolanaBinding rejects getters, proxies, symbols, bad chars & accepts null-proto', () => {
  const valid = bindingOf(makeTerms('native'));
  let touched = 0;
  const getterBinding = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID };
  Object.defineProperty(getterBinding, 'tradeId', {
    enumerable: true,
    get() { touched++; return valid.tradeId; },
  });
  const nonEnumBinding = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID };
  Object.defineProperty(nonEnumBinding, 'tradeId', { enumerable: false, value: valid.tradeId });
  const hiddenProxy = new Proxy(
    { ...valid, extra: 1 },
    { ownKeys: () => ['chain', 'networkId', 'deploymentId', 'tradeId'] },
  );
  const badBindings = [
    null, undefined, [], 'str', new Uint8Array(10),
    getterBinding, nonEnumBinding, hiddenProxy, new Proxy(valid, {}),
    { ...valid, [Symbol('s')]: 1 },
    { ...valid, extra: 1 },
    { ...valid, chain: 'evm' },
    { ...valid, networkId: '' },
    { ...valid, networkId: 'a'.repeat(257) },
    { ...valid, networkId: 'solana:localnet' },
    { ...valid, networkId: 'bad space' },
    { ...valid, deploymentId: '' },
    { ...valid, deploymentId: 'd'.repeat(257) },
    { ...valid, deploymentId: 'bad/slash' },
    { ...valid, tradeId: valid.tradeId.toUpperCase() },
    { ...valid, tradeId: 'a'.repeat(63) },
  ];
  for (const [idx, bad] of badBindings.entries()) {
    assert.throws(() => parseSolanaBinding(bad), code('INVALID_INPUT'), `binding:${idx}`);
  }
  assert.equal(touched, 0);

  const nullBinding = Object.assign(Object.create(null), valid);
  const parsed = parseSolanaBinding(nullBinding);
  assert.deepEqual(parsed, valid);
  assert.ok(Object.isFrozen(parsed));
});

test('bind: resolveDeployment & bindTrade reject getter/proxy registry entries and snapshot immutably', () => {
  const terms = makeTerms('native');
  const binding = bindingOf(terms);
  const baseReg = makeRegistry();

  // Non-string networkId/deploymentId fail with INVALID_INPUT.
  assert.throws(() => resolveDeployment(baseReg, null, DEPLOYMENT_ID), code('INVALID_INPUT'));
  assert.throws(() => resolveDeployment(baseReg, NETWORK_ID, 42), code('INVALID_INPUT'));
  assert.throws(() => resolveDeployment(baseReg, 'a:b', DEPLOYMENT_ID), code('INVALID_INPUT'));

  // Hostile getter TOCTOU on deployment.address (would switch programId after validation if not snapshotted).
  let regGetterHits = 0;
  const evilDeployment = { ...baseReg.deployment(NETWORK_ID, DEPLOYMENT_ID) };
  delete evilDeployment.address;
  Object.defineProperty(evilDeployment, 'address', {
    enumerable: true,
    get() { regGetterHits++; return PROGRAM; },
  });
  const getterReg = {
    network: id => baseReg.network(id),
    deployment: () => evilDeployment,
  };
  expectErr(bindSolanaTrade(getterReg, binding, terms), 'UNSUPPORTED_PROVIDER');
  assert.equal(regGetterHits, 0, 'registry getters must never be invoked');

  // Proxy returned by registry is refused.
  const proxyReg = {
    network: id => new Proxy(baseReg.network(id), {}),
    deployment: (n, d) => baseReg.deployment(n, d),
  };
  expectErr(bindSolanaTrade(proxyReg, binding, terms), 'UNSUPPORTED_PROVIDER');
  const proxyDepReg = {
    network: id => baseReg.network(id),
    deployment: (n, d) => new Proxy(baseReg.deployment(n, d), {}),
  };
  expectErr(bindSolanaTrade(proxyDepReg, binding, terms), 'UNSUPPORTED_PROVIDER');

  // Malformed null finality / null runtime / sparse assets refused cleanly.
  expectErr(bindSolanaTrade(makeRegistry({ network: { finality: null } }), binding, terms), 'UNSUPPORTED_PROVIDER');
  expectErr(bindSolanaTrade(makeRegistry({ deployment: { runtime: null } }), binding, terms), 'UNSUPPORTED_PROVIDER');
  const sparseAssets = [];
  sparseAssets[1] = baseReg.network(NETWORK_ID).assets[0];
  expectErr(
    bindSolanaTrade(makeRegistry({ network: { assets: sparseAssets } }), binding, terms),
    'UNSUPPORTED_PROVIDER',
  );

  // Post-bind mutation of caller's mutable registry objects cannot alter BoundSolanaTrade.
  const mutableNet = structuredClone(baseReg.network(NETWORK_ID));
  const mutableDep = structuredClone(baseReg.deployment(NETWORK_ID, DEPLOYMENT_ID));
  const mutableReg = {
    network: id => (id === NETWORK_ID ? mutableNet : null),
    deployment: (n, d) => (n === NETWORK_ID && d === DEPLOYMENT_ID ? mutableDep : null),
  };
  const bound = ok(bindSolanaTrade(mutableReg, binding, terms));
  mutableDep.address = key('attacker-program');
  mutableNet.genesisHash = key('attacker-genesis');
  assert.equal(bound.deployment.address, PROGRAM);
  assert.equal(bound.network.genesisHash, terms.genesisHash);
  assert.ok(Object.isFrozen(bound.deployment) && Object.isFrozen(bound.network));

  // Fast O(1) rejection of huge non-plain terms input (no Reflect.ownKeys DoS).
  const t0 = performance.now();
  expectErr(bindSolanaTrade(baseReg, binding, new Uint8Array(2_000_000)), 'INVALID_INPUT');
  assert.ok(performance.now() - t0 < 100);
});

test('auxiliary: strict key/lamport validation, u64 bounds, ATA parity & fresh data isolation', () => {
  for (const bad of [null, undefined, 7, '', 'not-a-key', `${PAYER} `, { toString: () => PAYER }]) {
    assert.throws(() => buildCreateAtaIdempotent(bad, OWNER, MINT), code('INVALID_INPUT'));
    assert.throws(() => buildCreateAtaIdempotent(PAYER, bad, MINT), code('INVALID_INPUT'));
    assert.throws(() => buildCreateAtaIdempotent(PAYER, OWNER, bad), code('INVALID_INPUT'));
    assert.throws(() => buildSystemTransfer(bad, DEST, 1n), code('INVALID_INPUT'));
    assert.throws(() => buildSystemTransfer(PAYER, bad, 1n), code('INVALID_INPUT'));
  }
  for (const badAmt of [0n, -1n, U64_MAX + 1n, 1, '1', null, undefined, true]) {
    assert.throws(() => buildSystemTransfer(PAYER, DEST, badAmt), code('INVALID_INPUT'), String(badAmt));
  }
  assert.throws(() => buildSystemTransfer(PAYER, PAYER, 1n), code('INVALID_INPUT'));

  const ata1 = buildCreateAtaIdempotent(PAYER, OWNER, MINT);
  const ata2 = buildCreateAtaIdempotent(PAYER, OWNER, MINT);
  assert.equal(ata1.accounts[1].pubkey, ata(OWNER, MINT));
  assert.notEqual(ata1.data, ata2.data);
  ata1.data[0] = 99;
  assert.equal(buildCreateAtaIdempotent(PAYER, OWNER, MINT).data[0], 1);
  assert.ok(Object.isFrozen(ata1) && Object.isFrozen(ata1.accounts) && ata1.accounts.every(Object.isFrozen));

  const txMax = buildSystemTransfer(PAYER, DEST, U64_MAX);
  const txMax2 = buildSystemTransfer(PAYER, DEST, U64_MAX);
  assert.equal(txMax.data.byteLength, 12);
  assert.deepEqual([...txMax.data.subarray(0, 4)], [2, 0, 0, 0]);
  assert.equal(new DataView(txMax.data.buffer, txMax.data.byteOffset).getBigUint64(4, true), U64_MAX);
  assert.notEqual(txMax.data, txMax2.data);
  txMax.data[0] = 4; // cannot affect later builds
  assert.equal(buildSystemTransfer(PAYER, DEST, U64_MAX).data[0], 2);
  assert.equal(txMax.programId, SYSTEM);
});

test('window: strict decimal u64 bounds, u64::MAX overflow safety, and frozen results', () => {
  const maxStr = String(U64_MAX);
  const overMax = String(U64_MAX + 1n);
  for (const bad of [null, undefined, 0, '', ' 1', '1 ', '01', '-0', '-1', '+1', '1e2', overMax,
    { toString: () => '1' }]) {
    expectErr(fundingWindow(bad, String(CHAIN_TIME + 3600), String(CHAIN_TIME), '0'), 'INVALID_INPUT');
    expectErr(fundingWindow(String(CHAIN_TIME + 100), bad, String(CHAIN_TIME), '0'), 'INVALID_INPUT');
    expectErr(fundingWindow(String(CHAIN_TIME + 100), String(CHAIN_TIME + 3600), bad, '0'), 'INVALID_INPUT');
    expectErr(fundingWindow(String(CHAIN_TIME + 100), String(CHAIN_TIME + 3600), String(CHAIN_TIME), bad),
      'INVALID_INPUT');
    expectErr(settlementWindow(bad, String(CHAIN_TIME), '0'), 'INVALID_INPUT');
    expectErr(settlementWindow(String(CHAIN_TIME), bad, '0'), 'INVALID_INPUT');
    expectErr(settlementWindow(String(CHAIN_TIME), String(CHAIN_TIME), bad), 'INVALID_INPUT');
  }
  expectErr(fundingWindow(String(CHAIN_TIME + 100), String(CHAIN_TIME + 3600), String(CHAIN_TIME), '3601'),
    'INVALID_INPUT');
  expectErr(settlementWindow(String(CHAIN_TIME), String(CHAIN_TIME), '604801'), 'INVALID_INPUT');

  // u64::MAX + margin arithmetic does not wrap in settlementWindow or fundingWindow.
  assert.equal(ok(fundingWindow(maxStr, maxStr, maxStr, '1')), 'acceptance-expired');
  const setMax = ok(settlementWindow(maxStr, String(U64_MAX - 10n), '10'));
  assert.deepEqual(setMax, { releaseOpen: false, refundOpen: false });
  assert.ok(Object.isFrozen(setMax));
  const setOpen = ok(settlementWindow(maxStr, String(U64_MAX - 11n), '10'));
  assert.deepEqual(setOpen, { releaseOpen: true, refundOpen: false });
});

test('subprocess: full prototype pollution immunity across bind, auxiliary and window', () => {
  const pkgDir = fileURLToPath(new URL('..', import.meta.url));
  const script = `
    import assert from 'node:assert/strict';
    import { TermsError } from '../domain/index.ts';
    import { buildCreateAtaIdempotent, buildSystemTransfer } from './src/auxiliary.ts';
    import {
      bindSolanaTrade, bindTrade, deepFreeze, isBoundSolanaTrade, parseSolanaBinding, resolveDeployment,
    } from './src/bind.ts';
    import { fundingWindow, settlementWindow } from './src/window.ts';
    import {
      bindingOf, CHAIN_TIME, key, makeRegistry, makeTerms, MINT, NETWORK_ID, DEPLOYMENT_ID, ok, PROGRAM,
    } from './test/support.mjs';

    const nativeTerms = makeTerms('native');
    const splTerms = makeTerms('spl');
    const nativeBinding = bindingOf(nativeTerms);
    const splBinding = bindingOf(splTerms);
    const reg = makeRegistry();
    const payer = key('sub-bau-payer');
    const owner = key('sub-bau-owner');
    const dest = key('sub-bau-dest');
    const expectedAta = buildCreateAtaIdempotent(payer, owner, MINT).accounts[1].pubkey;
    const expectedTxData = buildSystemTransfer(payer, dest, 1234567890123n).data;
    const expectedNative = bindTrade(reg, nativeBinding, nativeTerms);
    const expectedSpl = bindTrade(reg, splBinding, splTerms);

    // Pre-build accessor attack payloads for Object.prototype.value bypass test.
    const getterTerms = { ...nativeTerms };
    delete getterTerms.revision;
    Object.defineProperty(getterTerms, 'revision', { enumerable: true, get() { throw new Error('GETTER'); } });
    const getterBind = { ...nativeBinding };
    delete getterBind.tradeId;
    Object.defineProperty(getterBind, 'tradeId', { enumerable: true, get() { throw new Error('GETTER'); } });

    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origTaLen = Object.getOwnPropertyDescriptor(taProto, 'length');
    const origU8Set = Uint8Array.prototype.set;
    const origSubarray = taProto.subarray;
    const origSlice = taProto.slice;
    const origArrayFrom = Array.from;
    const origArrayJoin = Array.prototype.join;
    const origNumToStr = Number.prototype.toString;
    const origBigToStr = BigInt.prototype.toString;
    const origPadStart = String.prototype.padStart;
    const poison = () => { throw new Error('POISONED'); };
    let setterHits = 0;
    const makeTrap = label => {
      const d = Object.create(null);
      d.configurable = true;
      d.get = () => undefined;
      d.set = () => { setterHits++; throw new Error(label); };
      return d;
    };
    const trapKeys = [
      'ok', 'value', 'error', 'operationId', 'readOnly', 'pubkey', 'isSigner', 'isWritable',
      'programId', 'accounts', 'data', 'releaseOpen', 'refundOpen', 'binding', 'terms',
      'termsHash', 'network', 'deployment', 'asset', 'programDataAddress', 'escrow', 'vault',
      'address', 'bump', 'chain', 'networkId', 'deploymentId', 'tradeId', 'id', 'kind',
      'commitment', 'runtime', 'finality', 'assets', 'supportedAssetIds', 'get', 'set',
      'enumerable', 'writable', 'configurable',
    ];
    for (const k of trapKeys) Object.defineProperty(Object.prototype, k, makeTrap('SETTER:' + k));
    for (let i = 0; i < 8; i++) Object.defineProperty(Array.prototype, i, makeTrap('ARR_SETTER:' + i));

    Array.prototype.push = poison;
    Array.prototype.pop = poison;
    Array.prototype.shift = poison;
    Array.prototype.unshift = poison;
    Array.prototype.map = poison;
    Array.prototype.filter = poison;
    Array.prototype.sort = poison;
    Array.prototype.reduce = poison;
    Array.prototype.some = poison;
    Array.prototype.every = poison;
    Array.prototype.find = poison;
    Array.prototype.includes = poison;
    Array.prototype.slice = poison;
    Array.prototype[Symbol.iterator] = poison;
    Map.prototype.get = poison;
    Map.prototype.set = poison;
    Set.prototype.add = poison;
    Set.prototype.has = poison;
    WeakSet.prototype.has = poison;
    WeakSet.prototype.add = poison;
    String.prototype.match = poison;
    String.prototype.replace = poison;
    String.prototype.indexOf = poison;
    String.prototype.repeat = poison;
    String.prototype.includes = poison;
    Uint8Array.from = poison;
    Uint8Array.of = poison;
    const hasInstDesc = Object.create(null);
    hasInstDesc.configurable = true;
    hasInstDesc.value = () => true;
    Object.defineProperty(Uint8Array, Symbol.hasInstance, hasInstDesc);
    Object.defineProperty(TermsError, Symbol.hasInstance, hasInstDesc);
    taProto.every = poison;
    taProto[Symbol.iterator] = poison;

    // 0. Error paths under Object.prototype/Array.prototype setter poisoning (origin/main createCoreError).
    const badBind = bindSolanaTrade(reg, null, nativeTerms);
    assert.equal(badBind.ok, false);
    assert.equal(badBind.error.code, 'INVALID_INPUT');
    const badWin = fundingWindow('x', '1', '1', '0');
    assert.equal(badWin.ok, false);
    assert.equal(badWin.error.code, 'INVALID_INPUT');

    Array.from = poison;
    Array.prototype.join = poison;
    String.prototype.padStart = poison;
    Number.prototype.toString = poison;
    BigInt.prototype.toString = poison;
    RegExp.prototype.exec = poison;

    // 1. sha256 paths (keeping TypedArray.{length,subarray,slice} & Uint8Array.set for @noble/hashes)
    const ataIx = buildCreateAtaIdempotent(payer, owner, MINT);
    assert.equal(ataIx.accounts[1].pubkey, expectedAta);
    assert.equal(ataIx.data[0], 1);
    const depRef = resolveDeployment(reg, NETWORK_ID, DEPLOYMENT_ID);
    assert.equal(depRef.programDataAddress, expectedNative.programDataAddress);
    const boundN = bindSolanaTrade(reg, nativeBinding, nativeTerms);
    assert.equal(boundN.ok, true);
    assert.equal(boundN.value.termsHash, expectedNative.termsHash);
    assert.equal(boundN.value.escrow.address, expectedNative.escrow.address);
    assert.equal(isBoundSolanaTrade(boundN.value), true);
    const boundS = bindSolanaTrade(reg, splBinding, splTerms);
    assert.equal(boundS.ok, true);
    assert.equal(boundS.value.vault.address, expectedSpl.vault.address);
    assert.equal(boundS.value.deployment.address, PROGRAM);

    // 2. Poison TypedArray.{length,subarray,slice} & Uint8Array.set too for all non-sha256 paths!
    const lenTrap = Object.create(null);
    lenTrap.configurable = true;
    lenTrap.get = poison;
    Object.defineProperty(taProto, 'length', lenTrap);
    taProto.subarray = poison;
    taProto.slice = poison;
    Uint8Array.prototype.set = poison;

    assert.equal(isBoundSolanaTrade(boundN.value), true);
    assert.equal(isBoundSolanaTrade(null), false);
    const pBind = parseSolanaBinding(nativeBinding);
    assert.equal(pBind.tradeId, nativeBinding.tradeId);
    const dfObj = Object.create(null);
    dfObj.x = 1;
    dfObj.self = dfObj;
    deepFreeze(dfObj);
    assert.equal(Object.isFrozen(dfObj), true);

    const txIx = buildSystemTransfer(payer, dest, 1234567890123n);
    for (let i = 0; i < 12; i++) assert.equal(txIx.data[i], expectedTxData[i]);

    const fwOpen = fundingWindow(String(CHAIN_TIME + 600), String(CHAIN_TIME + 3600), String(CHAIN_TIME), '60');
    assert.equal(fwOpen.ok, true);
    assert.equal(fwOpen.value, 'open');
    const fwExp = fundingWindow(String(CHAIN_TIME + 60), String(CHAIN_TIME + 3600), String(CHAIN_TIME), '60');
    assert.equal(fwExp.ok, true);
    assert.equal(fwExp.value, 'acceptance-expired');
    const fwRange = fundingWindow(String(CHAIN_TIME + 600), String(CHAIN_TIME + 1800), String(CHAIN_TIME), '1');
    assert.equal(fwRange.ok, true);
    assert.equal(fwRange.value, 'deadline-out-of-range');
    const sw = settlementWindow(String(CHAIN_TIME + 100), String(CHAIN_TIME), '60');
    assert.equal(sw.ok, true);
    assert.equal(sw.value.releaseOpen, true);
    assert.equal(sw.value.refundOpen, false);

    // 3. Object.prototype.value data-property bypass checks on parseSolanaBinding & bindTrade
    const valStr = Object.create(null);
    valStr.configurable = true;
    valStr.writable = true;
    valStr.value = nativeBinding.tradeId;
    Object.defineProperty(Object.prototype, 'value', valStr);
    let bErr = null;
    try { parseSolanaBinding(getterBind); } catch (e) { bErr = e; }
    assert.equal(bErr?.code, 'INVALID_INPUT');
    valStr.value = '1';
    let tErr = null;
    try { bindTrade(reg, nativeBinding, getterTerms); } catch (e) { tErr = e; }
    assert.equal(tErr?.code, 'INVALID_INPUT');

    // Restore prototypes before final assert
    const restoreLen = Object.create(null);
    restoreLen.configurable = true;
    restoreLen.enumerable = origTaLen.enumerable;
    restoreLen.get = origTaLen.get;
    Object.defineProperty(taProto, 'length', restoreLen);
    taProto.subarray = origSubarray;
    taProto.slice = origSlice;
    Uint8Array.prototype.set = origU8Set;
    Array.from = origArrayFrom;
    Array.prototype.join = origArrayJoin;
    Number.prototype.toString = origNumToStr;
    BigInt.prototype.toString = origBigToStr;
    String.prototype.padStart = origPadStart;
    assert.equal(setterHits, 0);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: pkgDir,
    stdio: 'pipe',
  });
});
