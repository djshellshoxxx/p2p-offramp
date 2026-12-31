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
  PROGRAM,
  programDataBytes,
  rentBytes,
  SPL_PROGRAM,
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

function proxyCopy(src) {
  return new Proxy(Uint8Array.from(src), {});
}

function fakeObj(src) {
  const o = { length: src.length };
  for (let i = 0; i < src.length; i++) o[i] = src[i];
  return o;
}

function hostileBytes(src, { allowSubclass = false } = {}) {
  const list = [
    ['null', null],
    ['undef', undefined],
    ['string', 'bytes'],
    ['plain', fakeObj(src)],
    ['int8', new Int8Array(src.byteLength)],
    ['sab', sharedCopy(src)],
    ['detached', detachedCopy(src)],
    ['resizable', resizableCopy(src)],
    ['proxy', proxyCopy(src)],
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

function makeOversizedMessage() {
  // Build raw valid 1200-byte message directly (1 signer => wire = 1 + 64 + 1200 = 1265 > 1232).
  const raw = new Uint8Array(1200);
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
  const dataLen = 1200 - 106; // 1094 bytes, compact-u16 is 2 bytes
  raw[104] = (dataLen & 0x7f) | 0x80;
  raw[105] = dataLen >> 7;
  return raw;
}

test('layout: rejects SAB, detached, resizable, subclass, proxy and non-Uint8Array', () => {
  const native = makeTerms('native');
  const spl = makeTerms('spl');
  const owner = escrowPda(spl.seller, spl.sellerNonce).address;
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
    for (const [kind, bad] of hostileBytes(valid)) {
      assert.throws(() => fn(bad), code(expected), `${name}:${kind}`);
    }
  }
  // rentExemptMinimum bad dataLength values
  const rent = rentBytes();
  for (const badLen of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '222', null, undefined]) {
    assert.throws(() => rentExemptMinimum(rent, badLen), code('INTEGRITY_FAILURE'), String(badLen));
  }
  // decodeProgramData refuses option=1 without mutating or crashing on detached/bad
  assert.throws(() => decodeProgramData(programDataBytes({ option: 1 })), code('INTEGRITY_FAILURE'));
  assert.throws(() => decodeProgramAccount(new Uint8Array(36)), code('INTEGRITY_FAILURE'));
});

test('instructions: rejects non-canonical inputs and preserves isolation', () => {
  const native = makeBound('native');
  const spl = makeBound('spl');
  expectErr(buildPayout(native, { toString: () => 'released' }), 'INVALID_INPUT');
  expectErr(buildPayout(spl, 'RELEASED'), 'INVALID_INPUT');
  expectErr(buildFundSpl(spl, { toString: () => SELLER_TOKEN }), 'INVALID_INPUT');
  expectErr(buildFundSpl(spl, `${SELLER_TOKEN} `), 'INVALID_INPUT');
  const r1 = ok(buildRelease(native));
  const r2 = ok(buildRelease(native));
  assert.notEqual(r1.data, r2.data);
  r1.data[0] ^= 0xff;
  assert.notEqual(r1.data[0], r2.data[0]);
});

test('message: compact-u16 rejects bad numbers, offsets and hostile byte views', () => {
  for (const bad of [-1, 0x10000, 1.5, Number.NaN, Infinity, -Infinity, '1', null, undefined]) {
    assert.throws(() => encodeCompactU16(bad), code('INVALID_INPUT'), String(bad));
  }
  const one = Uint8Array.of(0x7f);
  for (const [kind, bad] of hostileBytes(one)) {
    assert.throws(() => decodeCompactU16(bad, 0), code('INTEGRITY_FAILURE'), `compact:${kind}`);
  }
  for (const badOff of [-1, 1, 1.5, Number.NaN, Infinity, '0', null, undefined]) {
    assert.throws(() => decodeCompactU16(one, badOff), code('INTEGRITY_FAILURE'), `off:${String(badOff)}`);
  }
});

test('message: compileLegacyMessage enforces strict shapes, booleans, bytes and no getters', () => {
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
  const sparseIxs = [];
  sparseIxs[0] = baseIx;
  sparseIxs.length = 2;
  const sparseAccounts = [];
  sparseAccounts[1] = meta(PAYER, true, true);
  const subIxs = new SubArray(baseIx);
  const extraIxs = [baseIx];
  extraIxs.extra = 1;
  const extraAccounts = [meta(PAYER, true, true)];
  extraAccounts.extra = 1;

  const badIxLists = [
    null, {}, 'x', [], sparseIxs, subIxs, extraIxs,
    [null], [ixGetter], [{ ...baseIx, extra: 1 }], [{ programId: SYSTEM, accounts: baseIx.accounts }],
    [{ ...baseIx, accounts: null }], [{ ...baseIx, accounts: sparseAccounts }],
    [{ ...baseIx, accounts: new SubArray(meta(PAYER, true, true)) }],
    [{ ...baseIx, accounts: extraAccounts }],
    [{ ...baseIx, accounts: [metaGetter] }],
    [{ ...baseIx, accounts: [{ pubkey: PAYER, isSigner: true, isWritable: true, extra: 1 }] }],
    // Non-boolean flags must NEVER coerce truthy strings/numbers into signer privileges.
    [{ ...baseIx, accounts: [meta(PAYER, 'false', true)] }],
    [{ ...baseIx, accounts: [meta(PAYER, 1, true)] }],
    [{ ...baseIx, accounts: [meta(PAYER, true, 0)] }],
    [{ ...baseIx, accounts: [meta(PAYER, true, 'yes')] }],
  ];
  for (const [idx, badList] of badIxLists.entries()) {
    assert.throws(() => compileLegacyMessage(PAYER, badList, BLOCKHASH), code('INVALID_INPUT'), `ixList:${idx}`);
  }
  assert.equal(touched, 0, 'getters on instructions or metas must never be invoked');

  for (const [kind, badData] of hostileBytes(Uint8Array.of(1, 2))) {
    const ix = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: badData };
    assert.throws(() => compileLegacyMessage(PAYER, [ix], BLOCKHASH), code('INVALID_INPUT'), `data:${kind}`);
  }

  // Oversized sparse accounts array fails INVALID_INPUT (not LIMIT_EXCEEDED), and programId === feePayer is refused.
  const hugeSparse = new Array(2000);
  assert.throws(
    () => compileLegacyMessage(PAYER, [{ ...baseIx, accounts: hugeSparse }], BLOCKHASH),
    code('INVALID_INPUT'),
  );
  assert.throws(
    () => compileLegacyMessage(PAYER, [{ ...baseIx, programId: PAYER }], BLOCKHASH),
    code('INVALID_INPUT'),
  );

  // Invalid feePayer or blockhash still throws INVALID_INPUT before LIMIT_EXCEEDED on huge data.
  const huge = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: new Uint8Array(5000) };
  assert.throws(() => compileLegacyMessage('bad', [huge], BLOCKHASH), code('INVALID_INPUT'));
  assert.throws(() => compileLegacyMessage(PAYER, [huge], 'bad'), code('INVALID_INPUT'));
  assert.throws(() => compileLegacyMessage(PAYER, [huge], BLOCKHASH), code('LIMIT_EXCEEDED'));
});

test('message: parse/decompile/tx/base64 reject hostile inputs, TOCTOU and wire overflow', () => {
  const ix = { programId: SYSTEM, accounts: [meta(PAYER, true, true)], data: Uint8Array.of(9, 8) };
  const msg = compileLegacyMessage(PAYER, [ix], BLOCKHASH);
  const parsed = parseLegacyMessage(msg);
  const sig = new Uint8Array(64).fill(7);
  const wire = encodeTransaction([sig], msg);

  for (const [kind, bad] of hostileBytes(msg)) {
    assert.throws(() => parseLegacyMessage(bad), code('INTEGRITY_FAILURE'), `parse:${kind}`);
    assert.throws(() => unsignedTransaction(bad), code('INTEGRITY_FAILURE'), `unsigned:${kind}`);
    assert.throws(() => encodeTransaction([sig], bad), code('INTEGRITY_FAILURE'), `encodeTxMsg:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(wire)) {
    assert.throws(() => decodeTransaction(bad), code('INTEGRITY_FAILURE'), `decodeTx:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(sig)) {
    assert.throws(() => encodeTransaction([bad], msg), code('INVALID_INPUT'), `encodeTxSig:${kind}`);
  }
  for (const [kind, bad] of hostileBytes(Uint8Array.of(1, 2, 3), { allowSubclass: true })) {
    assert.throws(() => encodeBase64(bad), code('INVALID_INPUT'), `b64:${kind}`);
  }
  // Buffer subclass remains accepted by encodeBase64 (message.test.mjs contract).
  const buf = Buffer.from([1, 2, 3, 255]);
  assert.equal(encodeBase64(buf), buf.toString('base64'));

  // Oversized resulting wire transaction refused by unsignedTransaction & encodeTransaction.
  const msg1200 = makeOversizedMessage();
  assert.equal(parseLegacyMessage(msg1200).header.numRequiredSignatures, 1);
  assert.throws(() => unsignedTransaction(msg1200), code('LIMIT_EXCEEDED'));
  assert.throws(() => encodeTransaction([sig], msg1200), code('LIMIT_EXCEEDED'));

  // encodeTransaction rejects sparse/subclass/extra-prop signature arrays and Proxy TOCTOU.
  const sparseSigs = [];
  sparseSigs.length = 1;
  const subSigs = new SubArray(sig);
  const extraSigs = [sig];
  extraSigs.extra = 1;
  for (const badSigs of [null, {}, sparseSigs, subSigs, extraSigs, [new Uint8Array(63)]]) {
    assert.throws(() => encodeTransaction(badSigs, msg), code('INVALID_INPUT'));
  }
  let reads = 0;
  const toctouSigs = new Proxy([sig], {
    get(target, prop, receiver) {
      if (prop === '0') {
        reads++;
        return reads === 1 ? sig : new Uint8Array(0);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const encodedToctou = encodeTransaction(toctouSigs, msg);
  assert.deepEqual(decodeTransaction(encodedToctou).signatures[0], sig);

  // decompileInstructions rejects malformed, out-of-range, getter, duplicate and hostile LegacyMessageV1.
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
  const badMessages = [
    null, {}, getterMsg, { ...parsed, extra: 1 },
    { ...parsed, header: null },
    { ...parsed, header: { numRequiredSignatures: 0, numReadonlySigned: 0, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 1, numReadonlyUnsigned: 0 } },
    { ...parsed, header: { numRequiredSignatures: 1, numReadonlySigned: 0, numReadonlyUnsigned: 2 } },
    { ...parsed, header: { numRequiredSignatures: 1.5, numReadonlySigned: 0, numReadonlyUnsigned: 0 } },
    { ...parsed, recentBlockhash: 'bad' },
    { ...parsed, accountKeys: [PAYER, PAYER] },
    { ...parsed, accountKeys: ['not-a-key', SYSTEM] },
    { ...parsed, instructions: [{ programIdIndex: 0, accounts: [0], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 9, accounts: [0], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [9], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [-1], data: Uint8Array.of(1) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: detachedCopy(Uint8Array.of(1)) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: sharedCopy(Uint8Array.of(1)) }] },
    { ...parsed, instructions: [{ programIdIndex: 1, accounts: [0], data: resizableCopy(Uint8Array.of(1)) }] },
  ];
  for (const [idx, badMsg] of badMessages.entries()) {
    assert.throws(() => decompileInstructions(badMsg), code('INVALID_INPUT'), `decompile:${idx}`);
  }
  assert.equal(decompileTouched, 0);

  // decompileInstructions copies data cleanly
  const dec = decompileInstructions(parsed);
  dec[0].data[0] ^= 0xff;
  assert.equal(parsed.instructions[0].data[0], 9);
});

test('subprocess: full prototype pollution immunity across layout, instructions and message', () => {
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

    // Prepare inputs cleanly before poisoning prototypes.
    const nativeTerms = makeTerms('native');
    const splTerms = makeTerms('spl');
    const boundNative = ok(bindSolanaTrade(makeRegistry(), bindingOf(nativeTerms), nativeTerms));
    const boundSpl = ok(bindSolanaTrade(makeRegistry(), bindingOf(splTerms), splTerms));
    const owner = escrowPda(splTerms.seller, splTerms.sellerNonce).address;
    const sellerTok = key('sub-seller-tok');
    const payer = key('sub-payer');
    const bh = key('sub-blockhash');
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
    const sig = new Uint8Array(64).fill(0x5a);
    const sampleBuf = Buffer.from([1, 2, 3, 4, 250]);
    const expectedB64 = sampleBuf.toString('base64');
    const expectedPdHash = programDataSha256(pdBytes);
    const expectedElfHash = programDataSha256FromElf(elfCopy, pdBytes.length);
    const expectedFund = ok(buildFundNative(boundNative)).data;
    const expectedFundSpl = ok(buildFundSpl(boundSpl, sellerTok)).data;
    const expectedPayoutNative = ok(buildPayout(boundNative, 'released')).data;
    const expectedMsg = compileLegacyMessage(
      payer,
      [{ programId: SYSTEM, accounts: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Uint8Array.of(4) }],
      bh,
    );
    const ixArr = [
      { programId: SYSTEM, accounts: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Uint8Array.of(4) },
    ];
    const sigArr = [sig];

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
    //    (origin/main domain/errors.ts uses Array.from/join/padStart/toString/RegExp.test).
    const badRes = buildFundNative(null);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error.code, 'INVALID_INPUT');

    // Now poison Array.from, join, padStart, toString and RegExp.exec for all remaining tests.
    Array.from = poison;
    Array.prototype.join = poison;
    String.prototype.padStart = poison;
    Number.prototype.toString = poison;
    BigInt.prototype.toString = poison;
    RegExp.prototype.exec = poison;

    // 1. sha256 functions (keeping TypedArray.{length,subarray,slice} & Uint8Array.set for @noble/hashes)
    assert.equal(programDataSha256(pdBytes), expectedPdHash);
    assert.equal(programDataSha256FromElf(elfCopy, pdBytes.length), expectedElfHash);
    const decPd = decodeProgramData(pdBytes);
    assert.equal(decPd.deploySlot, 10n);
    assert.equal(decPd.sha256, expectedPdHash);

    // 2. Now poison TypedArray.{length,subarray,slice} and Uint8Array.set too for all non-sha256 paths!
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

    // message.ts
    const enc16 = encodeCompactU16(0x4001);
    const dec16 = decodeCompactU16(enc16, 0);
    assert.equal(dec16.value, 0x4001);
    assert.equal(dec16.next, 3);
    const compiled = compileLegacyMessage(payer, ixArr, bh);
    assert.equal(compiled.byteLength, expectedMsg.byteLength);
    for (let i = 0; i < compiled.byteLength; i++) assert.equal(compiled[i], expectedMsg[i]);
    const parsed = parseLegacyMessage(compiled);
    assert.equal(parsed.header.numRequiredSignatures, 1);
    assert.equal(parsed.recentBlockhash, bh);
    const decomp = decompileInstructions(parsed);
    assert.equal(decomp[0].programId, SYSTEM);
    assert.equal(decomp[0].accounts[0].pubkey, payer);
    assert.equal(decomp[0].data[0], 4);
    const uns = unsignedTransaction(compiled);
    assert.equal(uns[0], 1);
    const wire = encodeTransaction(sigArr, compiled);
    const decTx = decodeTransaction(wire);
    assert.equal(decTx.signatures[0][0], 0x5a);
    assert.equal(decTx.message.byteLength, compiled.byteLength);
    assert.equal(encodeBase64(sampleBuf), expectedB64);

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
