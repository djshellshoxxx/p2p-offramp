import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeSolanaTerms } from '../../domain/index.ts';
import { buildCreateAtaIdempotent, buildSystemTransfer } from '../src/auxiliary.ts';
import {
  bindSolanaTrade,
  bindTrade,
  deepFreeze,
  isBoundSolanaTrade,
  parseSolanaBinding,
  resolveDeployment,
} from '../src/bind.ts';
import { SolanaFailure } from '../src/codec.ts';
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
  PIN,
  PROGRAM,
  shaHex,
  SPL_PROGRAM,
  SYSTEM,
} from './support.mjs';

const code = expected => err => err?.code === expected;
const PAYER = key('bau-payer');
const OWNER = key('bau-owner');
const DEST = key('bau-dest');
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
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
  bytes[0] = 9;
  assert.equal(bytes[0], 9);
});

test('bind: parseSolanaBinding strict validation, colon deploymentId, and O(1) exotic/string bounds', () => {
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

  // Valid deploymentId containing ':' and null-prototype binding accepted.
  const colonBinding = { ...valid, deploymentId: 'escrow:v1' };
  assert.deepEqual(parseSolanaBinding(colonBinding), colonBinding);
  const nullBinding = Object.assign(Object.create(null), valid);
  const parsed = parseSolanaBinding(nullBinding);
  assert.deepEqual(parsed, valid);
  assert.ok(Object.isFrozen(parsed));

  // Finding 2 & 5: reparented Uint8Array, reparented boxed String, and 20 MB invalid string reject in O(1).
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const hugeNet = { ...valid, networkId: 'a'.repeat(20_000_000) };
  const t0 = performance.now();
  assert.throws(() => parseSolanaBinding(repU8), code('INVALID_INPUT'));
  assert.throws(() => parseSolanaBinding(repStr), code('INVALID_INPUT'));
  assert.throws(() => parseSolanaBinding(hugeNet), code('INVALID_INPUT'));
  assert.ok(performance.now() - t0 < 100, 'exotic/huge binding inputs must reject fast');
});

test('bind: resolveDeployment, bindTrade, registry snapshot bounds, terms parity & Symbol.hasInstance', () => {
  const terms = makeTerms('native');
  const binding = bindingOf(terms);
  const baseReg = makeRegistry();

  // Verify G16 vector & domain encodeSolanaTerms parity via bindTrade.
  const vectors = JSON.parse(
    readFileSync(new URL('../../../packages/domain/test/fixtures/g16-vectors.json', import.meta.url), 'utf8'),
  );
  for (const vec of vectors.solanaTerms ?? []) {
    const t = vec.input;
    const expectedHash = shaHex(encodeSolanaTerms(t));
    assert.equal(expectedHash, vec.termsHash);
    const vecReg = makeRegistry({
      network: {
        genesisHash: t.genesisHash,
        chainIdentity: t.genesisHash,
        assets: [
          { id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
          ...(t.mint ? [{ id: 'tok', kind: 'spl', address: t.mint, decimals: 6, transferPolicy: 'exact-transfer' }]
            : []),
        ],
      },
      deployment: { address: t.programId, supportedAssetIds: ['sol', 'tok'] },
    });
    const vecBind = { chain: 'solana', networkId: NETWORK_ID, deploymentId: DEPLOYMENT_ID, tradeId: vec.termsHash };
    if (t.assetKind === 'spl' && t.tokenProgram !== SPL_PROGRAM) {
      // Exact termsHash passes step 3 and reaches step 6 (UNSUPPORTED_PROVIDER); a flipped hash fails INVALID_INPUT.
      expectErr(bindSolanaTrade(vecReg, vecBind, t), 'UNSUPPORTED_PROVIDER');
      expectErr(bindSolanaTrade(vecReg, { ...vecBind, tradeId: '0'.repeat(64) }, t), 'INVALID_INPUT');
    } else {
      assert.equal(ok(bindSolanaTrade(vecReg, vecBind, t)).termsHash, vec.termsHash);
    }
  }
  const splTerms = makeTerms('spl');
  assert.equal(ok(bindSolanaTrade(baseReg, bindingOf(splTerms), splTerms)).termsHash,
    shaHex(encodeSolanaTerms(splTerms)));

  // Non-string networkId/deploymentId fail with INVALID_INPUT.
  assert.throws(() => resolveDeployment(baseReg, null, DEPLOYMENT_ID), code('INVALID_INPUT'));
  assert.throws(() => resolveDeployment(baseReg, NETWORK_ID, 42), code('INVALID_INPUT'));
  assert.throws(() => resolveDeployment(baseReg, 'a:b', DEPLOYMENT_ID), code('INVALID_INPUT'));

  // Hostile getter TOCTOU on deployment.address.
  let regGetterHits = 0;
  const evilDeployment = { ...baseReg.deployment(NETWORK_ID, DEPLOYMENT_ID) };
  delete evilDeployment.address;
  Object.defineProperty(evilDeployment, 'address', {
    enumerable: true,
    get() { regGetterHits++; return PROGRAM; },
  });
  expectErr(
    bindSolanaTrade({ network: id => baseReg.network(id), deployment: () => evilDeployment }, binding, terms),
    'UNSUPPORTED_PROVIDER',
  );
  assert.equal(regGetterHits, 0, 'registry getters must never be invoked');

  // Registry JSON snapshot rejects Proxies (top-level & nested), -0, NaN, Infinity, cycles, depth>8,
  // nodes>2048, keys>64, key len>256, array len>128, strings>4096, reparented Uint8Array & boxed String.
  const cycNet = { ...baseReg.network(NETWORK_ID) };
  cycNet.self = cycNet;
  let deep = { leaf: 1 };
  for (let i = 0; i < 10; i++) deep = { next: deep };
  const manyKeys = {};
  for (let i = 0; i < 65; i++) manyKeys[`k${i}`] = i;
  const manyNodes = Array.from({ length: 40 }, () => Array.from({ length: 60 }, (_, j) => j));
  const repU8 = new Uint8Array(2_000_000);
  Object.setPrototypeOf(repU8, Object.prototype);
  const repStr = new String('a'.repeat(500_000));
  Object.setPrototypeOf(repStr, Object.prototype);
  const sparseAssets = [];
  sparseAssets[1] = baseReg.network(NETWORK_ID).assets[0];
  const badNets = [
    new Proxy(baseReg.network(NETWORK_ID), {}),
    { ...baseReg.network(NETWORK_ID), finality: new Proxy({ kind: 'solana-commitment', commitment: 'finalized' }, {}) },
    { ...baseReg.network(NETWORK_ID), finality: null },
    { ...baseReg.network(NETWORK_ID), assets: sparseAssets },
    { ...baseReg.network(NETWORK_ID), extra: -0 },
    { ...baseReg.network(NETWORK_ID), extra: Number.NaN },
    { ...baseReg.network(NETWORK_ID), extra: Infinity },
    { ...baseReg.network(NETWORK_ID), extra: 'x'.repeat(4097) },
    { ...baseReg.network(NETWORK_ID), ['k'.repeat(257)]: 1 },
    { ...baseReg.network(NETWORK_ID), ['k'.repeat(20_000_000)]: 1 },
    { ...baseReg.network(NETWORK_ID), extra: deep },
    { ...baseReg.network(NETWORK_ID), extra: manyKeys },
    { ...baseReg.network(NETWORK_ID), extra: manyNodes },
    { ...baseReg.network(NETWORK_ID), endpoints: Array.from({ length: 129 }, () => ({ id: 'e', url: 'x' })) },
    cycNet,
    repU8,
    repStr,
  ];
  const tReg = performance.now();
  for (const [idx, badNet] of badNets.entries()) {
    const r = { network: () => badNet, deployment: (n, d) => baseReg.deployment(n, d) };
    expectErr(bindSolanaTrade(r, binding, terms), 'UNSUPPORTED_PROVIDER', `badNet:${idx}`);
  }
  expectErr(
    bindSolanaTrade(
      { network: id => baseReg.network(id), deployment: (n, d) => new Proxy(baseReg.deployment(n, d), {}) },
      binding, terms,
    ),
    'UNSUPPORTED_PROVIDER',
  );
  expectErr(bindSolanaTrade(makeRegistry({ deployment: { runtime: null } }), binding, terms), 'UNSUPPORTED_PROVIDER');
  assert.ok(performance.now() - tReg < 250, 'hostile registry inputs must reject fast');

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

  // Finding 2 & 5 on terms: reparented Uint8Array, reparented boxed String, and 20 MB term string reject fast.
  const tTerms = performance.now();
  expectErr(bindSolanaTrade(baseReg, binding, repU8), 'INVALID_INPUT');
  expectErr(bindSolanaTrade(baseReg, binding, repStr), 'INVALID_INPUT');
  expectErr(bindSolanaTrade(baseReg, binding, { ...terms, revision: '9'.repeat(20_000_000) }), 'INVALID_INPUT');
  assert.ok(performance.now() - tTerms < 100);

  // Finding 3: SolanaFailure[Symbol.hasInstance] poisoning cannot corrupt Spec §5 error codes or forge codes.
  const origHasInst = Object.getOwnPropertyDescriptor(SolanaFailure, Symbol.hasInstance);
  try {
    Object.defineProperty(SolanaFailure, Symbol.hasInstance, { configurable: true, value: () => false });
    expectErr(bindSolanaTrade(baseReg, bindingOf(makeTerms('native', { genesisHash: key('wrong') })),
      makeTerms('native', { genesisHash: key('wrong') })), 'WRONG_CHAIN');
    expectErr(bindSolanaTrade(makeRegistry({ deployment: { protocolVersion: 2 } }), binding, terms),
      'UNSUPPORTED_PROVIDER');
    const bigTerms = makeTerms('native', { amountBaseUnits: String(2 ** 53) });
    expectErr(bindSolanaTrade(baseReg, bindingOf(bigTerms), bigTerms), 'LIMIT_EXCEEDED');

    Object.defineProperty(SolanaFailure, Symbol.hasInstance, { configurable: true, value: () => true });
    let forgedGetterHits = 0;
    const forgedErr = {};
    Object.defineProperty(forgedErr, 'code', {
      enumerable: true,
      get() { forgedGetterHits++; return 'UNAUTHORIZED'; },
    });
    const hostileThrowReg = {
      network() { throw forgedErr; },
      deployment() { return null; },
    };
    expectErr(bindSolanaTrade(hostileThrowReg, binding, terms), 'UNSUPPORTED_PROVIDER');
    assert.equal(forgedGetterHits, 0, 'foreign thrown error getters must never be read');
  } finally {
    if (origHasInst) Object.defineProperty(SolanaFailure, Symbol.hasInstance, origHasInst);
    else delete SolanaFailure[Symbol.hasInstance];
  }
});

test('auxiliary: strict key/lamport validation, full metas, 1n & u64::MAX bounds & data isolation', () => {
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
  assert.equal(ata1.programId, ATA_PROGRAM);
  assert.equal(ata1.data.byteLength, 1);
  assert.equal(ata1.data[0], 1);
  assert.deepEqual(
    ata1.accounts.map(m => [m.pubkey, m.isSigner, m.isWritable]),
    [
      [PAYER, true, true],
      [ata(OWNER, MINT), false, true],
      [OWNER, false, false],
      [MINT, false, false],
      [SYSTEM, false, false],
      [SPL_PROGRAM, false, false],
    ],
  );
  assert.notEqual(ata1.data, ata2.data);
  ata1.data[0] = 99;
  assert.equal(buildCreateAtaIdempotent(PAYER, OWNER, MINT).data[0], 1);
  assert.ok(Object.isFrozen(ata1) && Object.isFrozen(ata1.accounts) && ata1.accounts.every(Object.isFrozen));

  const txOne = buildSystemTransfer(PAYER, DEST, 1n);
  assert.equal(txOne.programId, SYSTEM);
  assert.deepEqual(txOne.accounts.map(m => [m.pubkey, m.isSigner, m.isWritable]), [
    [PAYER, true, true],
    [DEST, false, true],
  ]);
  assert.equal(new DataView(txOne.data.buffer, txOne.data.byteOffset).getBigUint64(4, true), 1n);

  const txMax = buildSystemTransfer(PAYER, DEST, U64_MAX);
  const txMax2 = buildSystemTransfer(PAYER, DEST, U64_MAX);
  assert.equal(txMax.data.byteLength, 12);
  assert.deepEqual([...txMax.data.subarray(0, 4)], [2, 0, 0, 0]);
  assert.equal(new DataView(txMax.data.buffer, txMax.data.byteOffset).getBigUint64(4, true), U64_MAX);
  assert.notEqual(txMax.data, txMax2.data);
  txMax.data[0] = 4;
  assert.equal(buildSystemTransfer(PAYER, DEST, U64_MAX).data[0], 2);
});

test('window: strict decimal u64 bounds, real u64::MAX + margin overflow safety, and frozen results', () => {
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

  // True u64::MAX + margin overflow cases (first fundingAt is open; second overflows U64_MAX).
  assert.equal(ok(fundingWindow(maxStr, maxStr, String(U64_MAX - 2000n), '3600')), 'acceptance-expired');
  const setOver1 = ok(settlementWindow(maxStr, maxStr, '604800'));
  assert.deepEqual(setOver1, { releaseOpen: false, refundOpen: true });
  assert.ok(Object.isFrozen(setOver1));
  const setOver2 = ok(settlementWindow(maxStr, String(U64_MAX - 10n), '100'));
  assert.deepEqual(setOver2, { releaseOpen: false, refundOpen: false });
  const setOpen = ok(settlementWindow(maxStr, String(U64_MAX - 11n), '10'));
  assert.deepEqual(setOpen, { releaseOpen: true, refundOpen: false });
});

test('subprocess: full prototype pollution immunity (Findings 1-4: ownProp, hasInstance, error paths)', () => {
  const pkgDir = fileURLToPath(new URL('..', import.meta.url));
  const script = `
    import assert from 'node:assert/strict';
    import { TermsError } from '../domain/index.ts';
    import { buildCreateAtaIdempotent, buildSystemTransfer } from './src/auxiliary.ts';
    import {
      bindSolanaTrade, bindTrade, deepFreeze, isBoundSolanaTrade, parseSolanaBinding, resolveDeployment,
    } from './src/bind.ts';
    import { SolanaFailure } from './src/codec.ts';
    import { fundingWindow, settlementWindow } from './src/window.ts';
    import {
      bindingOf, CHAIN_TIME, key, makeRegistry, makeTerms, MINT, NETWORK_ID, DEPLOYMENT_ID, PIN, PROGRAM,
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

    // Pre-build attack payloads before poisoning.
    const getterTerms = { ...nativeTerms };
    delete getterTerms.revision;
    Object.defineProperty(getterTerms, 'revision', { enumerable: true, get() { throw new Error('GETTER'); } });
    const getterBind = { ...nativeBinding };
    delete getterBind.tradeId;
    Object.defineProperty(getterBind, 'tradeId', { enumerable: true, get() { throw new Error('GETTER'); } });
    const regObjGetter = { ...reg.deployment(NETWORK_ID, DEPLOYMENT_ID) };
    delete regObjGetter.address;
    Object.defineProperty(regObjGetter, 'address', { enumerable: true, get() { throw new Error('GETTER'); } });
    const regArrGetter = [];
    Object.defineProperty(regArrGetter, 0, { enumerable: true, get() { throw new Error('GETTER'); } });
    const regArrGetterReg = makeRegistry({ network: { assets: regArrGetter } });
    let dfGetterHits = 0;
    const dfWithGetter = { inner: { a: 1 } };
    Object.defineProperty(dfWithGetter, 'lazy', { enumerable: true, get() { dfGetterHits++; return { b: 2 }; } });
    const badFinalityReg = makeRegistry({
      network: { finality: { foo: 1, bar: 2 } },
      deployment: { runtime: { kind: 'solana-program', programDataSha256: PIN } },
    });
    const primAssetReg = makeRegistry({ network: { assets: [1] } });
    const emptyAssetReg = makeRegistry({ network: { assets: [{}] } });
    const wrongChainTerms = makeTerms('native', { genesisHash: key('wrong-gen') });
    const wrongChainBind = bindingOf(wrongChainTerms);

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
    let getterHits = 0;
    const makeTrap = label => {
      const d = Object.create(null);
      d.configurable = true;
      d.get = () => { getterHits++; return undefined; };
      d.set = () => { setterHits++; throw new Error(label); };
      return d;
    };
    const trapKeys = [
      'ok', 'value', 'error', 'operationId', 'readOnly', 'pubkey', 'isSigner', 'isWritable',
      'programId', 'accounts', 'data', 'releaseOpen', 'refundOpen', 'binding', 'terms',
      'termsHash', 'network', 'deployment', 'asset', 'programDataAddress', 'escrow', 'vault',
      'address', 'bump', 'chain', 'networkId', 'deploymentId', 'tradeId', 'id', 'kind',
      'commitment', 'runtime', 'finality', 'assets', 'supportedAssetIds', 'upgradeAuthority',
      'code', 'retryable', 'action', 'correlationId', 'messageKey', 'get', 'set',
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
    Array.prototype.join = poison;
    Array.prototype[Symbol.iterator] = poison;
    Array.from = poison;
    Map.prototype.get = poison;
    Map.prototype.set = poison;
    Set.prototype.add = poison;
    Set.prototype.has = poison;
    WeakSet.prototype.has = poison;
    WeakSet.prototype.add = poison;
    WeakMap.prototype.get = poison;
    WeakMap.prototype.set = poison;
    String.prototype.match = poison;
    String.prototype.replace = poison;
    String.prototype.indexOf = poison;
    String.prototype.repeat = poison;
    String.prototype.includes = poison;
    String.prototype.padStart = poison;
    Number.prototype.toString = poison;
    BigInt.prototype.toString = poison;
    RegExp.prototype.exec = poison;
    Uint8Array.from = poison;
    Uint8Array.of = poison;
    const hasInstTrue = Object.create(null);
    hasInstTrue.configurable = true;
    hasInstTrue.value = () => true;
    const hasInstFalse = Object.create(null);
    hasInstFalse.configurable = true;
    hasInstFalse.value = () => false;
    Object.defineProperty(Uint8Array, Symbol.hasInstance, hasInstTrue);
    Object.defineProperty(TermsError, Symbol.hasInstance, hasInstTrue);
    Object.defineProperty(SolanaFailure, Symbol.hasInstance, hasInstFalse);
    taProto.every = poison;
    taProto[Symbol.iterator] = poison;

    // 1. ALL sha256 paths & Finding 3/4 error paths UNDER FULL POISONING (keeping @noble/hashes methods).
    const ataIx = buildCreateAtaIdempotent(payer, owner, MINT);
    assert.equal(ataIx.accounts[1].pubkey, expectedAta);
    assert.equal(ataIx.data[0], 1);
    const depRef = resolveDeployment(reg, NETWORK_ID, DEPLOYMENT_ID);
    assert.equal(depRef.programDataAddress, expectedNative.programDataAddress);
    const boundN = bindSolanaTrade(reg, nativeBinding, nativeTerms);
    assert.equal(boundN.ok, true);
    assert.equal(boundN.value.termsHash, expectedNative.termsHash);
    assert.equal(boundN.value.escrow.address, expectedNative.escrow.address);
    const boundS = bindSolanaTrade(reg, splBinding, splTerms);
    assert.equal(boundS.ok, true);
    assert.equal(boundS.value.vault.address, expectedSpl.vault.address);
    assert.equal(boundS.value.deployment.address, PROGRAM);

    // Error paths under full poisoning (Finding 3 & Finding 4): no uncaught throw, exact Spec §5 codes!
    const badBind = bindSolanaTrade(reg, null, nativeTerms);
    assert.equal(badBind.ok, false);
    assert.equal(badBind.error.code, 'INVALID_INPUT');
    assert.equal(badBind.error.correlationId.length, 32);
    const wrongRes = bindSolanaTrade(reg, wrongChainBind, wrongChainTerms);
    assert.equal(wrongRes.ok, false);
    assert.equal(wrongRes.error.code, 'WRONG_CHAIN');
    assert.equal(wrongRes.error.action, 'reconnect');

    // Finding 1: polluted Object.prototype data values MUST NOT bypass finality, runtime, or asset checks!
    const setProtoVal = (k, v) => {
      const d = Object.create(null);
      d.configurable = true;
      d.writable = true;
      d.value = v;
      Object.defineProperty(Object.prototype, k, d);
    };
    setProtoVal('kind', 'solana-commitment');
    setProtoVal('commitment', 'finalized');
    setProtoVal('upgradeAuthority', null);
    assert.equal(bindSolanaTrade(badFinalityReg, nativeBinding, nativeTerms).error.code, 'UNSUPPORTED_PROVIDER');
    setProtoVal('kind', 'native');
    setProtoVal('id', 'sol');
    assert.equal(bindSolanaTrade(primAssetReg, nativeBinding, nativeTerms).error.code, 'UNSUPPORTED_PROVIDER');
    setProtoVal('kind', 'spl');
    setProtoVal('address', MINT);
    setProtoVal('id', 'usd6');
    assert.equal(bindSolanaTrade(emptyAssetReg, splBinding, splTerms).error.code, 'UNSUPPORTED_PROVIDER');
    // Throwing getter on Object.prototype.kind must still return UNSUPPORTED_PROVIDER (not INVALID_INPUT).
    const throwKind = Object.create(null);
    throwKind.configurable = true;
    throwKind.get = () => { getterHits++; throw new Error('PROTO_KIND_READ'); };
    Object.defineProperty(Object.prototype, 'kind', throwKind);
    assert.equal(bindSolanaTrade(emptyAssetReg, splBinding, splTerms).error.code, 'UNSUPPORTED_PROVIDER');
    Object.defineProperty(Object.prototype, 'kind', makeTrap('SETTER:kind'));

    // Object.prototype.value data-property bypass checks on registry (obj+arr) while sha256 is active.
    setProtoVal('value', PROGRAM);
    assert.equal(
      bindSolanaTrade({ network: id => reg.network(id), deployment: () => regObjGetter }, nativeBinding, nativeTerms)
        .error.code,
      'UNSUPPORTED_PROVIDER',
    );
    assert.equal(
      bindSolanaTrade(regArrGetterReg, nativeBinding, nativeTerms).error.code,
      'UNSUPPORTED_PROVIDER',
    );
    Object.defineProperty(Object.prototype, 'value', makeTrap('SETTER:value'));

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
    const fwBad = fundingWindow('x', '1', '1', '0');
    assert.equal(fwBad.ok, false);
    assert.equal(fwBad.error.code, 'INVALID_INPUT');
    assert.equal(fwBad.error.correlationId.length, 32);
    const sw = settlementWindow(String(CHAIN_TIME + 100), String(CHAIN_TIME), '60');
    assert.equal(sw.ok, true);
    assert.equal(sw.value.releaseOpen, true);
    const swBad = settlementWindow('x', '1', '0');
    assert.equal(swBad.ok, false);
    assert.equal(swBad.error.code, 'INVALID_INPUT');

    // 3. Object.prototype.value data-property bypass checks on binding, terms & deepFreeze (non-sha256).
    setProtoVal('value', nativeBinding.tradeId);
    let bErr = null;
    try { parseSolanaBinding(getterBind); } catch (e) { bErr = e; }
    assert.equal(bErr?.code, 'INVALID_INPUT');
    setProtoVal('value', '1');
    let tErr = null;
    try { bindTrade(reg, nativeBinding, getterTerms); } catch (e) { tErr = e; }
    assert.equal(tErr?.code, 'INVALID_INPUT');
    deepFreeze(dfWithGetter);
    assert.equal(dfGetterHits, 0);

    // Restore prototypes before final assertions.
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
    for (let i = 0; i < trapKeys.length; i++) delete Object.prototype[trapKeys[i]];
    for (let i = 0; i < 8; i++) delete Array.prototype[i];
    assert.equal(setterHits, 0);
    assert.equal(getterHits, 0);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: pkgDir,
    stdio: 'pipe',
  });
});
