import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bindSolanaTrade } from '../src/bind.ts';
import {
  buildFundNative,
  buildFundSpl,
  buildPayout,
  buildRefund,
  buildRelease,
} from '../src/instructions.ts';
import {
  decodeClock,
  decodeEscrow,
  decodeMint,
  decodeProgramAccount,
  decodeProgramData,
  decodeTokenAccount,
  escrowRentMinimum,
  programDataSha256,
  programDataSha256FromElf,
  rentExemptMinimum,
} from '../src/layout.ts';
import {
  compileLegacyMessage,
  decodeCompactU16,
  decodeTransaction,
  decompileInstructions,
  encodeBase64,
  encodeCompactU16,
  encodeTransaction,
  MAX_TRANSACTION_BYTES,
  parseLegacyMessage,
  unsignedTransaction,
} from '../src/message.ts';
import {
  bindingOf,
  clockBytes,
  decodeKey,
  ELF,
  error as expectErr,
  escrowBytes,
  escrowPda,
  key,
  makeRegistry,
  makeTerms,
  mintBytes,
  ok,
  programDataBytes,
  rentBytes,
  SYSTEM,
  tokenBytes,
  u32,
} from './support.mjs';

const code = expected => err => err?.code === expected;
const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const PAYER = key('hardening-payer');
const BLOCKHASH = key('hardening-blockhash');
const RECIPIENT = key('hardening-recipient');
const SELLER_TOKEN = key('hardening-seller-token');

class SubUint8 extends Uint8Array {}
class SubArray extends Array {}

function sharedCopy(src) {
  const sab = new SharedArrayBuffer(src.byteLength);
  const view = new Uint8Array(sab);
  view.set(src);
  return view;
}

function spoofedSharedCopy(src) {
  const sab = new SharedArrayBuffer(src.byteLength);
  const view = new Uint8Array(sab);
  view.set(src);
  Object.setPrototypeOf(sab, ArrayBuffer.prototype);
  return view;
}

function detachedCopy(src) {
  const ab = new ArrayBuffer(src.byteLength);
  const view = new Uint8Array(ab);
  view.set(src);
  ab.transfer();
  return view;
}

function resizableCopy(src) {
  const ab = new ArrayBuffer(src.byteLength, { maxByteLength: src.byteLength + 16 });
  const view = new Uint8Array(ab);
  view.set(src);
  return view;
}

function subCopy(src) {
  const out = new SubUint8(src.byteLength);
  out.set(src);
  return out;
}

function countingProxy(src, onTrap) {
  const handler = new Proxy({}, {
    get(_target, trapName) {
      return (...args) => {
        onTrap(String(trapName));
        return Reflect[trapName](...args);
      };
    },
  });
  return new Proxy(src, handler);
}

function fakeObj(src) {
  const o = { length: src.length };
  for (let i = 0; i < src.length; i++) o[i] = src[i];
  return o;
}

function sliceWithOffset(src, offset = 17) {
  const outer = new Uint8Array(offset + src.byteLength + 19).fill(0xaa);
  outer.set(src, offset);
  return outer.subarray(offset, offset + src.byteLength);
}

function hostileBytes(src, { allowSubclass = false, onProxyTrap = () => {} } = {}) {
  const list = [
    ['null', null],
    ['undef', undefined],
    ['string', 'bytes'],
    ['plain', fakeObj(src)],
    ['int8', new Int8Array(src.byteLength)],
    ['sab', sharedCopy(src)],
    ['spoofed-sab', spoofedSharedCopy(src)],
    ['detached', detachedCopy(src)],
    ['resizable', resizableCopy(src)],
    ['proxy', countingProxy(Uint8Array.from(src), onProxyTrap)],
  ];
  if (!allowSubclass) list.push(['subclass', subCopy(src)]);
  return list;
}

function makeProgramAccountBytes() {
  const out = new Uint8Array(36);
  out.set(u32(2), 0);
  out.set(decodeKey(key('prog-data')), 4);
  return out;
}

function makeBound(kind) {
  const terms = makeTerms(kind);
  return ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
}

function makeSizedMessage(targetLen) {
  // Single-signer legacy message of exact byte length `targetLen` (>= 106).
  const raw = new Uint8Array(targetLen);
  raw[0] = 1;
  raw[1] = 0;
  raw[2] = 1;
  raw[3] = 2;
  raw.set(decodeKey(PAYER), 4);
  raw.set(decodeKey(SYSTEM), 36);
  raw.set(decodeKey(BLOCKHASH), 68);
  raw[100] = 1; // 1 instruction
  raw[101] = 1; // programIdIndex = 1
  raw[102] = 1; // 1 account
  raw[103] = 0; // account 0
  const dataLen = targetLen - 106; // >= 128 => 2-byte compact-u16
  assert.ok(dataLen >= 0x80 && dataLen < 0x4000);
  raw[104] = (dataLen & 0x7f) | 0x80;
  raw[105] = dataLen >> 7;
  return raw;
}

test('layout: rejects hostile views (0 proxy traps), -0, bad lengths, and handles offsets & extremes', () => {
  const native = makeTerms('native');
  const spl = makeTerms('spl');
  const owner = escrowPda(spl.seller, spl.sellerNonce).address;
  let proxyTraps = 0;
  const decoders = [
    ['programDataSha256', programDataBytes(), b => programDataSha256(b), 'INTEGRITY_FAILURE'],
    ['programDataSha256FromElf', ELF, b => programDataSha256FromElf(b, 45 + ELF.length), 'INVALID_INPUT'],
    ['decodeProgramData', programDataBytes(), b => decodeProgramData(b), 'INTEGRITY_FAILURE'],
    ['decodeProgramAccount', makeProgramAccountBytes(), b => decodeProgramAccount(b), 'INTEGRITY_FAILURE'],
    ['decodeClock', clockBytes(8, 1_793_784_218), b => decodeClock(b), 'INTEGRITY_FAILURE'],
    ['escrowRentMinimum', rentBytes(), b => escrowRentMinimum(b), 'INTEGRITY_FAILURE'],
    ['rentExemptMinimum', rentBytes(), b => rentExemptMinimum(b, 222), 'INTEGRITY_FAILURE'],
    ['decodeTokenAccount', tokenBytes({ owner, amount: 5 }), b => decodeTokenAccount(b), 'INTEGRITY_FAILURE'],
    ['decodeMint', mintBytes(), b => decodeMint(b), 'INTEGRITY_FAILURE'],
    ['decodeEscrow', escrowBytes(native), b => decodeEscrow(b), 'INTEGRITY_FAILURE'],
  ];
  for (const [name, valid, fn, expected] of decoders) {
    for (const [kind, bad] of hostileBytes(valid, { onProxyTrap: () => { proxyTraps++; } })) {
      assert.throws(() => fn(bad), code(expected), `${name}:${kind}`);
    }
  }
  assert.equal(proxyTraps, 0, 'byte-view validation must reject Proxy without invoking traps');

  // rentExemptMinimum bad dataLength values including -0 (F-7).
  const rent = rentBytes();
  for (const badLen of [-0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '222', null, undefined]) {
    assert.throws(() => rentExemptMinimum(rent, badLen), code('INTEGRITY_FAILURE'), String(badLen));
  }
  assert.throws(() => decodeProgramData(programDataBytes({ option: 1 })), code('INTEGRITY_FAILURE'));
  assert.throws(() => decodeProgramAccount(new Uint8Array(36)), code('INTEGRITY_FAILURE'));

  // Non-zero byteOffset subarrays work accurately across decoders.
  assert.equal(programDataSha256(sliceWithOffset(programDataBytes())), programDataSha256(programDataBytes()));
  assert.deepEqual(decodeClock(sliceWithOffset(clockBytes(42, -1n))), { slot: 42n, unixTimestamp: -1n });
  assert.deepEqual(
    decodeClock(sliceWithOffset(clockBytes(1, -(1n << 63n)))),
    { slot: 1n, unixTimestamp: -(1n << 63n) },
  );
  assert.deepEqual(
    decodeClock(sliceWithOffset(clockBytes(2, (1n << 63n) - 1n))),
    { slot: 2n, unixTimestamp: (1n << 63n) - 1n },
  );
  assert.equal(decodeTokenAccount(sliceWithOffset(tokenBytes({ owner, amount: 77 }))).amount, 77n);
  assert.equal(decodeMint(sliceWithOffset(mintBytes({ decimals: 9 }))).decimals, 9);
  const maxU64 = String((1n << 64n) - 1n);
  const decMax = decodeEscrow(sliceWithOffset(escrowBytes(native, { amount: maxU64, deadline: maxU64 })));
  assert.equal(decMax.amountBaseUnits, maxU64);
  assert.equal(decMax.deadlineSeconds, maxU64);
});

test('instructions: rejects non-canonical inputs and isolates data across all five builders', () => {
  const native = makeBound('native');
  const spl = makeBound('spl');
  expectErr(buildPayout(native, { toString: () => 'released' }), 'INVALID_INPUT');
  expectErr(buildPayout(spl, 'RELEASED'), 'INVALID_INPUT');
  expectErr(buildFundSpl(spl, { toString: () => SELLER_TOKEN }), 'INVALID_INPUT');
  expectErr(buildFundSpl(spl, `${SELLER_TOKEN} `), 'INVALID_INPUT');

  const builders = [
    ['fundNative', () => ok(buildFundNative(native))],
    ['fundSpl', () => ok(buildFundSpl(spl, SELLER_TOKEN))],
    ['release', () => ok(buildRelease(native))],
    ['refund', () => ok(buildRefund(native))],
    ['payoutNative', () => ok(buildPayout(native, 'released'))],
    ['payoutSpl', () => ok(buildPayout(spl, 'refunded'))],
  ];
  for (const [name, run] of builders) {
    const a = run();
    const b = run();
    assert.notEqual(a.data, b.data, `${name}: fresh Uint8Array`);
    const before = b.data[0];
    a.data[0] ^= 0xff;
    assert.equal(run().data[0], before, `${name}: mutation isolated`);
  }
});

test('message: compact-u16 rejects -0, bad offsets, aliases, hostile views (0 traps), handles offsets', () => {
  for (const bad of [-0, -1, 0x10000, 1.5, Number.NaN, Infinity, -Infinity, '1', null, undefined]) {
    assert.throws(() => encodeCompactU16(bad), code('INVALID_INPUT'), String(bad));
  }
  let proxyTraps = 0;
  const one = Uint8Array.of(0x7f);
  for (const [kind, bad] of hostileBytes(one, { onProxyTrap: () => { proxyTraps++; } })) {
    assert.throws(() => decodeCompactU16(bad, 0), code('INTEGRITY_FAILURE'), `compact:${kind}`);
  }
  assert.equal(proxyTraps, 0);
  for (const badOff of [-0, -1, 1, 1.5, Number.NaN, Infinity, '0', null, undefined]) {
    assert.throws(() => decodeCompactU16(one, badOff), code('INTEGRITY_FAILURE'), `off:${String(badOff)}`);
  }
  // 3-byte alias refused; valid middle-0x80 3-byte value & non-zero offset & subarray accepted & frozen.
  assert.throws(() => decodeCompactU16(Uint8Array.of(0x80, 0x80, 0x00), 0), code('INTEGRITY_FAILURE'));
  const mid80 = decodeCompactU16(sliceWithOffset(Uint8Array.of(0x00, 0xff, 0x80, 0x01)), 1);
  assert.deepEqual(mid80, { value: 16511, next: 4 });
  assert.ok(Object.isFrozen(mid80));
});

test('message: compileLegacyMessage enforces strict shapes, proxies, symbols, null-proto, bounds & DoS', () => {
  const baseIx = {
    programId: SYSTEM,
    accounts: [meta(PAYER, true, true), meta(RECIPIENT, false, true)],
    data: Uint8Array.of(1, 2, 3),
  };
  let touched = 0;
  const ixGetter = { programId: SYSTEM, accounts: baseIx.accounts };
  Object.defineProperty(ixGetter, 'data', {
    enumerable: true,
    get() { touched++; return Uint8Array.of(1); },
  });
  const metaGetter = { pubkey: PAYER, isSigner: true };
  Object.defineProperty(metaGetter, 'isWritable', {
    enumerable: true,
    get() { touched++; return true; },
  });
  const arrGetter = [];
  Object.defineProperty(arrGetter, 0, {
    enumerable: true,
    get() { touched++; return baseIx; },
  });
  const nonEnumIx = { programId: SYSTEM, accounts: baseIx.accounts };
  Object.defineProperty(nonEnumIx, 'data', { enumerable: false, value: Uint8Array.of(1) });
  const symIx = { ...baseIx, [Symbol('s')]: 1 };
  const symMeta = { pubkey: PAYER, isSigner: true, isWritable: true, [Symbol('s')]: 1 };
  const hiddenExtraProxy = new Proxy(
    { ...baseIx, extraEvil: 42 },
    { ownKeys: () => ['programId', 'accounts', 'data'] },
  );
  const sparseIxs = [];
  sparseIxs[0] = baseIx;
  sparseIxs.length = 2;
  const sparseAccounts = [];
  sparseAccounts[1] = meta(PAYER, true, true);
  const extraIxs = [baseIx];
  extraIxs.extra = 1;
  const extraAccounts = [meta(PAYER, true, true)];
  extraAccounts.extra = 1;

  const badIxLists = [
    null, {}, 'x', [], sparseIxs, new SubArray(baseIx), extraIxs, arrGetter,
    new Proxy([baseIx], {}),
    [null], [ixGetter], [nonEnumIx], [symIx], [hiddenExtraProxy],
    [{ ...baseIx, extra: 1 }], [{ programId: SYSTEM, accounts: baseIx.accounts }],
    [{ ...baseIx, accounts: null }], [{ ...baseIx, accounts: sparseAccounts }],
    [{ ...baseIx, accounts: new SubArray(meta(PAYER, true, true)) }],
    [{ ...baseIx, accounts: extraAccounts }],
    [{ ...baseIx, accounts: new Proxy([meta(PAYER, true, true)], {}) }],
    [{ ...baseIx, accounts: [metaGetter] }],
    [{ ...baseIx, accounts: [symMeta] }],
    [{ ...baseIx, accounts: [new Proxy(meta(PAYER, true, true), {})] }],
    [{ ...baseIx, accounts: [{ pubkey: PAYER, isSigner: true, isWritable: true, extra: 1 }] }],
    [{ ...baseIx, accounts: [meta(PAYER, 'false', true)] }],
    [{ ...baseIx, accounts: [meta(PAYER, 1, true)] }],
    [{ ...baseIx, accounts: [meta(PAYER, true, 0)] }],
    [{ ...baseIx, accounts: [meta(PAYER, true, 'yes')] }],
    [{ ...baseIx, accounts: new Array(2000) }],
    [{ ...baseIx, programId: PAYER }],
    Array.from({ length: 65 }, () => ({ programId: SYSTEM, accounts: [], data: new Uint8Array(0) })),
  ];
  for (const [idx, badList] of badIxLists.entries()) {
    assert.throws(() => compileLegacyMessage(PAYER, badList, BLOCKHASH), code('INVALID_INPUT'), `ixList:${idx}`);
  }
  assert.equal(touched, 0, 'getters on instructions, arrays or metas must never be invoked');

  let proxyTraps = 0;
  for (const [kind, badData] of hostileBytes(Uint8Array.of(1, 2), { onProxyTrap: () => { proxyTraps++; } })) {
    const ix = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: badData };
    assert.throws(() => compileLegacyMessage(PAYER, [ix], BLOCKHASH), code('INVALID_INPUT'), `data:${kind}`);
  }
  assert.equal(proxyTraps, 0);

  // Valid null-prototype objects accepted cleanly.
  const nullMeta = Object.assign(Object.create(null), { pubkey: PAYER, isSigner: true, isWritable: true });
  const nullIx = Object.assign(Object.create(null), {
    programId: SYSTEM,
    accounts: [nullMeta],
    data: sliceWithOffset(Uint8Array.of(7, 8)),
  });
  const nullCompiled = compileLegacyMessage(PAYER, [nullIx], BLOCKHASH);
  assert.deepEqual([...decompileInstructions(parseLegacyMessage(nullCompiled))[0].data], [7, 8]);

  // Exact boundaries: 64 instructions accepted; 256 unique keys -> LIMIT_EXCEEDED; 1232B vs 1233B.
  const ixs64 = Array.from({ length: 64 }, () => ({ programId: SYSTEM, accounts: [], data: new Uint8Array(0) }));
  assert.equal(parseLegacyMessage(compileLegacyMessage(PAYER, ixs64, BLOCKHASH)).instructions.length, 64);
  const manyMetas = Array.from({ length: 256 }, (_, i) => meta(key(`u-${i}`), false, false));
  assert.throws(
    () => compileLegacyMessage(PAYER, [{ programId: SYSTEM, accounts: manyMetas, data: new Uint8Array(0) }], BLOCKHASH),
    code('LIMIT_EXCEEDED'),
  );
  // 1 signer => sig header 1 + 64 = 65 => max message = 1167B => dataLen = 1167 - 106 = 1061B.
  const exact1232 = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: new Uint8Array(1061) };
  const exactMsg = compileLegacyMessage(PAYER, [exact1232], BLOCKHASH);
  assert.equal(unsignedTransaction(exactMsg).byteLength, MAX_TRANSACTION_BYTES);
  const over1233 = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: new Uint8Array(1062) };
  assert.throws(() => compileLegacyMessage(PAYER, [over1233], BLOCKHASH), code('LIMIT_EXCEEDED'));

  // Invalid feePayer or blockhash still throws INVALID_INPUT before LIMIT_EXCEEDED on huge data.
  const huge = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: new Uint8Array(5000) };
  assert.throws(() => compileLegacyMessage('bad', [huge], BLOCKHASH), code('INVALID_INPUT'));
  assert.throws(() => compileLegacyMessage(PAYER, [huge], 'bad'), code('INVALID_INPUT'));
  assert.throws(() => compileLegacyMessage(PAYER, [huge], BLOCKHASH), code('LIMIT_EXCEEDED'));

  // F-3 & F-4 DoS guards: large non-arrays, oversized arrays, and repeated-key amplification reject fast.
  const t0 = performance.now();
  assert.throws(() => compileLegacyMessage(PAYER, new Uint8Array(2_000_000), BLOCKHASH), code('INVALID_INPUT'));
  assert.throws(() => compileLegacyMessage(PAYER, new Array(500_000).fill(null), BLOCKHASH), code('INVALID_INPUT'));
  assert.throws(
    () => compileLegacyMessage(PAYER, [{ ...baseIx, accounts: new Array(500_000) }], BLOCKHASH),
    code('INVALID_INPUT'),
  );
  const keys30 = Array.from({ length: 30 }, (_, i) => meta(key(`amp-${i}`), false, false));
  const acc1232 = Array.from({ length: 1232 }, (_, i) => keys30[i % 30]);
  const ampIxs = Array.from({ length: 64 }, () => ({ programId: SYSTEM, accounts: acc1232, data: new Uint8Array(0) }));
  assert.throws(() => compileLegacyMessage(PAYER, ampIxs, BLOCKHASH), code('LIMIT_EXCEEDED'));
  assert.ok(performance.now() - t0 < 500, 'DoS inputs must reject quickly');
});

test('message: parse/decompile/tx/base64 reject hostile views (0 traps), proxies, -0, DoS & wire caps', () => {
  const ix = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: Uint8Array.of(9, 8) };
  const msg = compileLegacyMessage(PAYER, [ix], BLOCKHASH);
  const parsed = parseLegacyMessage(msg);
  const sig = new Uint8Array(64).fill(7);
  const wire = encodeTransaction([sig], msg);

  let proxyTraps = 0;
  for (const [kind, bad] of hostileBytes(msg, { onProxyTrap: () => { proxyTraps++; } })) {
    assert.throws(() => parseLegacyMessage(bad), code('INTEGRITY_FAILURE'), `parse:${kind}`);
    assert.throws(() => unsignedTransaction(bad), code('INTEGRITY_FAILURE'), `unsigned:${kind}`);
    assert.throws(() => encodeTransaction([sig], bad), code('INTEGRITY_FAILURE'), `encodeTxMsg:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(wire, { onProxyTrap: () => { proxyTraps++; } })) {
    assert.throws(() => decodeTransaction(bad), code('INTEGRITY_FAILURE'), `decodeTx:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(sig, { onProxyTrap: () => { proxyTraps++; } })) {
    assert.throws(() => encodeTransaction([bad], msg), code('INVALID_INPUT'), `encodeTxSig:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(Uint8Array.of(1, 2, 3), {
    allowSubclass: true,
    onProxyTrap: () => { proxyTraps++; },
  })) {
    assert.throws(() => encodeBase64(bad), code('INVALID_INPUT'), `b64:${kind}`);
  }
  assert.equal(proxyTraps, 0, 'byte-view validation must reject Proxy without invoking traps');

  // Non-zero byteOffset views & Buffer subclass work cleanly.
  assert.deepEqual(parseLegacyMessage(sliceWithOffset(msg)).recentBlockhash, BLOCKHASH);
  assert.deepEqual(decodeTransaction(sliceWithOffset(wire)).signatures[0], sig);
  const bufSub = Buffer.from(sliceWithOffset(Uint8Array.of(1, 2, 3, 255)).buffer, 17, 4);
  assert.equal(encodeBase64(bufSub), bufSub.toString('base64'));
  assert.equal(encodeBase64(sliceWithOffset(Uint8Array.of(1, 2, 3, 255))), bufSub.toString('base64'));

  // Exact wire cap: 1167B msg => 1232B wire OK; 1168B msg => 1233B wire LIMIT_EXCEEDED / INTEGRITY_FAILURE.
  const msg1167 = makeSizedMessage(1167);
  const wire1232 = encodeTransaction([sig], msg1167);
  assert.equal(wire1232.byteLength, MAX_TRANSACTION_BYTES);
  assert.equal(decodeTransaction(wire1232).message.byteLength, 1167);
  const msg1168 = makeSizedMessage(1168);
  assert.equal(parseLegacyMessage(msg1168).header.numRequiredSignatures, 1);
  assert.throws(() => unsignedTransaction(msg1168), code('LIMIT_EXCEEDED'));
  assert.throws(() => encodeTransaction([sig], msg1168), code('LIMIT_EXCEEDED'));
  const overWire = new Uint8Array(MAX_TRANSACTION_BYTES + 1);
  overWire.set(wire1232, 0);
  assert.throws(() => decodeTransaction(overWire), code('INTEGRITY_FAILURE'));

  // encodeTransaction rejects sparse, subclass, extra-prop, getter, and Proxy TOCTOU signature arrays.
  const sparseSigs = [];
  sparseSigs.length = 1;
  const extraSigs = [sig];
  extraSigs.extra = 1;
  let sigGetterHits = 0;
  const getterSigs = [];
  Object.defineProperty(getterSigs, 0, {
    enumerable: true,
    get() { sigGetterHits++; return sig; },
  });
  let descReads = 0;
  const toctouSigs = new Proxy([sig], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') {
        descReads++;
        return {
          value: descReads === 1 ? sig : new Uint8Array(0),
          enumerable: true,
          writable: true,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  for (const badSigs of [null, {}, sparseSigs, new SubArray(sig), extraSigs, getterSigs, toctouSigs,
    [new Uint8Array(63)]]) {
    assert.throws(() => encodeTransaction(badSigs, msg), code('INVALID_INPUT'));
  }
  assert.equal(sigGetterHits, 0);
  assert.equal(descReads, 1, 'toctouSigs descriptor read once before Proxy rejection');

  // R2-1: tiny views backed by oversized ArrayBuffers fail closed without cloning megabytes.
  const bigBacking = new ArrayBuffer(8 << 20);
  const tinyView = new Uint8Array(bigBacking, 0, 4);
  const tinySig = new Uint8Array(bigBacking, 0, 64);
  const tBacking = performance.now();
  assert.throws(
    () => compileLegacyMessage(PAYER, [{ programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: tinyView }],
      BLOCKHASH),
    code('LIMIT_EXCEEDED'),
  );
  assert.throws(
    () => decompileInstructions({ ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: tinyView }] }),
    code('INVALID_INPUT'),
  );
  assert.throws(() => encodeTransaction([tinySig], msg), code('LIMIT_EXCEEDED'));
  // Cumulative distinct backing buffers > 64 KiB also fail closed; shared 4 KiB backing succeeds.
  const distinctIxs = Array.from({ length: 10 }, () => ({
    programId: SYSTEM,
    accounts: [meta(PAYER, true, true)],
    data: new Uint8Array(new ArrayBuffer(8192), 0, 1),
  }));
  assert.throws(() => compileLegacyMessage(PAYER, distinctIxs, BLOCKHASH), code('LIMIT_EXCEEDED'));
  const shared4k = new ArrayBuffer(4096);
  const sharedIxs = Array.from({ length: 20 }, (_, i) => ({
    programId: SYSTEM,
    accounts: [meta(PAYER, true, true)],
    data: new Uint8Array(shared4k, i * 4, 2),
  }));
  assert.equal(parseLegacyMessage(compileLegacyMessage(PAYER, sharedIxs, BLOCKHASH)).instructions.length, 20);
  assert.ok(performance.now() - tBacking < 100, 'oversized backing buffers must reject without cloning');

  // decompileInstructions rejects malformed, -0, getter, symbol, Proxy and quadratic DoS inputs.
  let decompileTouched = 0;
  const getterMsg = {
    header: parsed.header,
    accountKeys: parsed.accountKeys,
    recentBlockhash: parsed.recentBlockhash,
  };
  Object.defineProperty(getterMsg, 'instructions', {
    enumerable: true,
    get() { decompileTouched++; return parsed.instructions; },
  });
  const getterHeader = { numRequiredSignatures: 1, numReadonlySigned: 0 };
  Object.defineProperty(getterHeader, 'numReadonlyUnsigned', {
    enumerable: true,
    get() { decompileTouched++; return 1; },
  });
  const symHeader = { ...parsed.header, [Symbol('h')]: 1 };
  const sharedAccs = Array.from({ length: 1232 }, () => 0);
  const quadIxs = Array.from({ length: 1232 }, () => ({
    programIdIndex: 1,
    accounts: sharedAccs,
    data: new Uint8Array(1232),
  }));
  const over388Ixs = Array.from({ length: 388 }, () => ({
    programIdIndex: 1,
    accounts: [],
    data: new Uint8Array(0),
  }));
  const wireOverIxs = [
    { programIdIndex: 1, accounts: [0], data: new Uint8Array(600) },
    { programIdIndex: 1, accounts: [0], data: new Uint8Array(600) },
  ];
  const badMessages = [
    null, {}, getterMsg, { ...parsed, extra: 1 }, { ...parsed, [Symbol('m')]: 1 },
    new Proxy(parsed, {}),
    { ...parsed, header: null },
    { ...parsed, header: getterHeader },
    { ...parsed, header: symHeader },
    { ...parsed, header: new Proxy(parsed.header, {}) },
    { ...parsed, header: { ...parsed.header, extra: 1 } },
    { ...parsed, header: { numRequiredSignatures: 0, numReadonlySigned: 0, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 128, numReadonlySigned: 0, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: -0, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 0, numReadonlyUnsigned: -0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: -1, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 0, numReadonlyUnsigned: -1 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 1, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 0, numReadonlyUnsigned: 2 } },
    { ...parsed, header: { numRequiredSignatures: 1.5, numReadonlySigned: 0, numReadonlyUnsigned: 0 } },
    { ...parsed, recentBlockhash: 'bad' },
    { ...parsed, accountKeys: [PAYER, PAYER] },
    { ...parsed, accountKeys: new Proxy([...parsed.accountKeys], {}) },
    { ...parsed, accountKeys: ['not-a-key', SYSTEM] },
    { ...parsed, instructions: new Proxy([...parsed.instructions], {}) },
    { ...parsed, instructions: [new Proxy(parsed.instructions[0], {})] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: new Proxy([0], {}), data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 0, accounts: [0], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 9, accounts: [0], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [9], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [-0], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [-1], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: detachedCopy(Uint8Array.of(1)) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: sharedCopy(Uint8Array.of(1)) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: resizableCopy(Uint8Array.of(1)) }] },
    { ...parsed, instructions: over388Ixs },
    { ...parsed, instructions: wireOverIxs },
  ];
  for (const [idx, badMsg] of badMessages.entries()) {
    assert.throws(() => decompileInstructions(badMsg), code('INVALID_INPUT'), `decompile:${idx}`);
  }
  assert.equal(decompileTouched, 0);

  // F-3 & F-4 DoS timing checks on decompileInstructions.
  const tDecomp = performance.now();
  assert.throws(() => decompileInstructions(new Uint8Array(2_000_000)), code('INVALID_INPUT'));
  assert.throws(() => decompileInstructions({ ...parsed, instructions: quadIxs }), code('INVALID_INPUT'));
  assert.ok(performance.now() - tDecomp < 250, 'decompileInstructions DoS must reject quickly');

  // Valid null-prototype LegacyMessageV1 accepted & data isolated.
  const nullMsg = Object.assign(Object.create(null), {
    header: Object.assign(Object.create(null), parsed.header),
    accountKeys: [...parsed.accountKeys],
    recentBlockhash: parsed.recentBlockhash,
    instructions: [Object.assign(Object.create(null), {
      programIdIndex: parsed.instructions[0].programIdIndex,
      accounts: [...parsed.instructions[0].accounts],
      data: sliceWithOffset(parsed.instructions[0].data),
    })],
  });
  const dec = decompileInstructions(nullMsg);
  dec[0].data[0] ^= 0xff;
  assert.equal(parsed.instructions[0].data[0], 9);
});

test('subprocess: full prototype pollution immunity (F-1 value bypass, F-2 SPL payout, multi-ix sort)', () => {
  const pkgDir = fileURLToPath(new URL('..', import.meta.url));
  const script = `
    import assert from 'node:assert/strict';
    import { bindSolanaTrade } from './src/bind.ts';
    import {
      buildFundNative, buildFundSpl, buildPayout, buildRefund, buildRelease,
    } from './src/instructions.ts';
    import {
      decodeClock, decodeEscrow, decodeMint, decodeProgramAccount, decodeProgramData,
      decodeTokenAccount, escrowRentMinimum, programDataSha256, programDataSha256FromElf,
    } from './src/layout.ts';
    import {
      compileLegacyMessage, decodeCompactU16, decodeTransaction, decompileInstructions,
      encodeBase64, encodeCompactU16, encodeTransaction, parseLegacyMessage, unsignedTransaction,
    } from './src/message.ts';
    import {
      bindingOf, clockBytes, decodeKey, ELF, escrowBytes, escrowPda, key, makeRegistry,
      makeTerms, mintBytes, ok, programDataBytes, rentBytes, SYSTEM, tokenBytes, u32,
    } from './test/support.mjs';

    const nativeTerms = makeTerms('native');
    const splTerms = makeTerms('spl');
    const boundNative = ok(bindSolanaTrade(makeRegistry(), bindingOf(nativeTerms), nativeTerms));
    const boundSpl = ok(bindSolanaTrade(makeRegistry(), bindingOf(splTerms), splTerms));
    const owner = escrowPda(splTerms.seller, splTerms.sellerNonce).address;
    const sellerTok = key('sub-seller-tok');
    const payer = key('sub-payer');
    const bh = key('sub-blockhash');
    const progA = key('sub-prog-a');
    const progB = key('sub-prog-b');
    const k1 = key('sub-k1');
    const k2 = key('sub-k2');
    const k3 = key('sub-k3');
    const expectedProgData = key('sub-progdata');
    const expectedFreezer = key('sub-freezer');
    const progAcc = new Uint8Array(36);
    progAcc.set(u32(2), 0);
    progAcc.set(decodeKey(expectedProgData), 4);
    const pdBytes = programDataBytes();
    const clkBytes = clockBytes(8, 1_793_784_218);
    const rBytes = rentBytes();
    const tBytes = tokenBytes({ owner, amount: 55 });
    const mBytes = mintBytes({ freeze: expectedFreezer });
    const eNative = escrowBytes(nativeTerms);
    const eSpl = escrowBytes(splTerms, { state: 1, paid: 1 });
    const elfCopy = Uint8Array.from(ELF);
    const sig1 = new Uint8Array(64).fill(0x5a);
    const sig2 = new Uint8Array(64).fill(0x6b);
    const sig3 = new Uint8Array(64).fill(0x7c);
    const sampleBuf = Buffer.from([1, 2, 3, 4, 250]);
    const expectedB64 = sampleBuf.toString('base64');
    const expectedPdHash = programDataSha256(pdBytes);
    const expectedElfHash = programDataSha256FromElf(elfCopy, pdBytes.length);
    const expectedFund = ok(buildFundNative(boundNative)).data;
    const expectedFundSpl = ok(buildFundSpl(boundSpl, sellerTok)).data;
    const expectedPayoutNative = ok(buildPayout(boundNative, 'released')).data;
    const expectedPayoutSplRel = ok(buildPayout(boundSpl, 'released'));
    const expectedPayoutSplRef = ok(buildPayout(boundSpl, 'refunded'));

    // Multi-instruction, multi-group message exercising insertion sort, compareKeyBytes & flag OR-ing.
    const multiIxArr = [
      {
        programId: progA,
        accounts: [
          { pubkey: payer, isSigner: true, isWritable: true },
          { pubkey: k1, isSigner: true, isWritable: false },
          { pubkey: k2, isSigner: false, isWritable: true },
          { pubkey: k3, isSigner: false, isWritable: false },
        ],
        data: Uint8Array.of(4, 5),
      },
      {
        programId: progB,
        accounts: [
          { pubkey: k1, isSigner: false, isWritable: true },
          { pubkey: k3, isSigner: true, isWritable: false },
          { pubkey: SYSTEM, isSigner: false, isWritable: false },
        ],
        data: Uint8Array.of(9),
      },
    ];
    const expectedMsg = compileLegacyMessage(payer, multiIxArr, bh);
    const sigArr = [sig1, sig2, sig3];

    // Pre-build F-1 accessor attack payloads before poisoning.
    const accMeta = { pubkey: progA, isWritable: false };
    Object.defineProperty(accMeta, 'isSigner', { enumerable: true, get() { throw new Error('GETTER_CALLED'); } });
    const f1IxArr = [{ programId: progA, accounts: [accMeta], data: new Uint8Array(0) }];
    const f1SigArr = [];
    Object.defineProperty(f1SigArr, 0, { enumerable: true, get() { throw new Error('GETTER_CALLED'); } });
    const singleMsg = compileLegacyMessage(payer, [{ programId: progA, accounts: [], data: new Uint8Array(0) }], bh);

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
      'deploySlot', 'sha256', 'slot', 'unixTimestamp', 'mint', 'owner', 'amount', 'frozen',
      'decimals', 'freezeAuthority', 'escrowBump', 'vaultBump', 'state', 'paidOut', 'assetKind',
      'seller', 'buyer', 'tokenProgram', 'amountBaseUnits', 'deadlineSeconds', 'termsHash',
      'sellerNonce', 'ok', 'value', 'error', 'operationId', 'readOnly', 'programId', 'accounts',
      'data', 'pubkey', 'isSigner', 'isWritable', 'next', 'header', 'numRequiredSignatures',
      'numReadonlySigned', 'numReadonlyUnsigned', 'accountKeys', 'recentBlockhash', 'instructions',
      'programIdIndex', 'signatures', 'message', 'get', 'set', 'enumerable', 'writable', 'configurable',
    ];
    for (const k of trapKeys) {
      Object.defineProperty(Object.prototype, k, makeTrap('SETTER:' + k));
    }
    for (let i = 0; i < 8; i++) {
      Object.defineProperty(Array.prototype, i, makeTrap('ARR_SETTER:' + i));
    }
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
    Array.prototype.slice = poison;
    Array.prototype[Symbol.iterator] = poison;
    Map.prototype.get = poison;
    Map.prototype.set = poison;
    Map.prototype.entries = poison;
    Set.prototype.add = poison;
    Set.prototype.has = poison;
    String.prototype.match = poison;
    String.prototype.replace = poison;
    String.prototype.indexOf = poison;
    String.prototype.repeat = poison;
    Uint8Array.from = poison;
    Uint8Array.of = poison;
    const hasInstDesc = Object.create(null);
    hasInstDesc.configurable = true;
    hasInstDesc.value = () => true;
    Object.defineProperty(Uint8Array, Symbol.hasInstance, hasInstDesc);
    taProto.every = poison;
    taProto[Symbol.iterator] = poison;

    // 0. Error path of instructions.ts under Object.prototype/Array.prototype setter poisoning
    const badRes = buildFundNative(null);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error.code, 'INVALID_INPUT');

    Array.from = poison;
    Array.prototype.join = poison;
    String.prototype.padStart = poison;
    Number.prototype.toString = poison;
    BigInt.prototype.toString = poison;
    RegExp.prototype.exec = poison;

    // 1. sha256 functions & F-2 buildPayout(SPL) (keeping TypedArray.{length,subarray,slice} & set for @noble/hashes)
    assert.equal(programDataSha256(pdBytes), expectedPdHash);
    assert.equal(programDataSha256FromElf(elfCopy, pdBytes.length), expectedElfHash);
    const decPd = decodeProgramData(pdBytes);
    assert.equal(decPd.deploySlot, 10n);
    assert.equal(decPd.sha256, expectedPdHash);
    const splRelRes = buildPayout(boundSpl, 'released');
    assert.equal(splRelRes.ok, true);
    assert.equal(splRelRes.value.accounts[3].pubkey, expectedPayoutSplRel.accounts[3].pubkey);
    const splRefRes = buildPayout(boundSpl, 'refunded');
    assert.equal(splRefRes.ok, true);
    assert.equal(splRefRes.value.accounts[3].pubkey, expectedPayoutSplRef.accounts[3].pubkey);

    // 2. Poison TypedArray.{length,subarray,slice} and Uint8Array.set too for all non-sha256 paths!
    const lenTrap = Object.create(null);
    lenTrap.configurable = true;
    lenTrap.get = poison;
    Object.defineProperty(taProto, 'length', lenTrap);
    taProto.subarray = poison;
    taProto.slice = poison;
    Uint8Array.prototype.set = poison;

    assert.equal(decodeProgramAccount(progAcc), expectedProgData);
    const clk = decodeClock(clkBytes);
    assert.equal(clk.slot, 8n);
    assert.equal(clk.unixTimestamp, 1_793_784_218n);
    assert.equal(escrowRentMinimum(rBytes), 2_436_000n);
    const tok = decodeTokenAccount(tBytes);
    assert.equal(tok.amount, 55n);
    assert.equal(tok.frozen, false);
    const m = decodeMint(mBytes);
    assert.equal(m.decimals, 6);
    assert.equal(m.freezeAuthority, expectedFreezer);
    const en = decodeEscrow(eNative);
    assert.equal(en.state, 'funded');
    assert.equal(en.amountBaseUnits, nativeTerms.amountBaseUnits);
    const es = decodeEscrow(eSpl);
    assert.equal(es.state, 'released');
    assert.equal(es.paidOut, true);

    // instructions.ts
    const fnRes = buildFundNative(boundNative);
    assert.equal(fnRes.ok, true);
    assert.equal(fnRes.value.data.byteLength, 200);
    for (let i = 0; i < 200; i++) assert.equal(fnRes.value.data[i], expectedFund[i]);
    const fsRes = buildFundSpl(boundSpl, sellerTok);
    assert.equal(fsRes.ok, true);
    for (let i = 0; i < 200; i++) assert.equal(fsRes.value.data[i], expectedFundSpl[i]);
    assert.equal(buildRelease(boundNative).ok, true);
    assert.equal(buildRefund(boundNative).ok, true);
    const pnRes = buildPayout(boundNative, 'released');
    assert.equal(pnRes.ok, true);
    for (let i = 0; i < 8; i++) assert.equal(pnRes.value.data[i], expectedPayoutNative[i]);

    // message.ts (multi-instruction multi-group sort/dedupe + wire roundtrip)
    const enc16 = encodeCompactU16(0x4001);
    const dec16 = decodeCompactU16(enc16, 0);
    assert.equal(dec16.value, 0x4001);
    assert.equal(dec16.next, 3);
    const compiled = compileLegacyMessage(payer, multiIxArr, bh);
    assert.equal(compiled.byteLength, expectedMsg.byteLength);
    for (let i = 0; i < compiled.byteLength; i++) assert.equal(compiled[i], expectedMsg[i]);
    const parsed = parseLegacyMessage(compiled);
    assert.equal(parsed.header.numRequiredSignatures, 3);
    assert.equal(parsed.header.numReadonlySigned, 1);
    assert.equal(parsed.recentBlockhash, bh);
    const decomp = decompileInstructions(parsed);
    assert.equal(decomp[0].programId, progA);
    assert.equal(decomp[1].programId, progB);
    assert.equal(decomp[0].data[0], 4);
    const uns = unsignedTransaction(compiled);
    assert.equal(uns[0], 3);
    const wire = encodeTransaction(sigArr, compiled);
    const decTx = decodeTransaction(wire);
    assert.equal(decTx.signatures[0][0], 0x5a);
    assert.equal(decTx.signatures[2][0], 0x7c);
    assert.equal(decTx.message.byteLength, compiled.byteLength);
    assert.equal(encodeBase64(sampleBuf), expectedB64);

    // 3. F-1 regression: Object.prototype.value data property must NOT bypass accessor rejection!
    const valBool = Object.create(null);
    valBool.configurable = true;
    valBool.writable = true;
    valBool.value = true;
    Object.defineProperty(Object.prototype, 'value', valBool);
    let f1MetaErr = null;
    try { compileLegacyMessage(payer, f1IxArr, bh); } catch (e) { f1MetaErr = e; }
    assert.equal(f1MetaErr?.code, 'INVALID_INPUT');
    const valSig = Object.create(null);
    valSig.configurable = true;
    valSig.writable = true;
    valSig.value = sig1;
    Object.defineProperty(Object.prototype, 'value', valSig);
    let f1SigErr = null;
    try { encodeTransaction(f1SigArr, singleMsg); } catch (e) { f1SigErr = e; }
    assert.equal(f1SigErr?.code, 'INVALID_INPUT');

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
