import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  CoreSchemaError,
  IDENTITY_PROVIDER_ID,
  IdentityError,
  decodeIdentityPayload,
  encodeBase64url,
  encodeIdentityPayload,
  identityPublicKey,
  identityRecordId,
  parseIdentityHandle,
  parseIdentityRecord,
} from '../index.ts';
import {
  parseEvmAgreementControlAck,
  parseEvmAgreementControlRequest,
  parseEvmAgreementHostClosed,
} from '../src/evm-agreement-control.ts';
import { parseEvmAgreementInput } from '../src/evm-agreement-input.ts';
import {
  parseEvmAgreementCheckReply,
  parseEvmAgreementCheckRequest,
} from '../src/evm-agreement-protocol.ts';

const identityUrl = new URL('../src/identity.ts', import.meta.url).href;
const vaultUrl = new URL('../src/vault.ts', import.meta.url).href;
const coreUrl = new URL('../src/core.ts', import.meta.url).href;
const controlUrl = new URL('../src/evm-agreement-control.ts', import.meta.url).href;
const inputUrl = new URL('../src/evm-agreement-input.ts', import.meta.url).href;
const protocolUrl = new URL('../src/evm-agreement-protocol.ts', import.meta.url).href;

const VALID_ID_32 = 'a'.repeat(32);
const VALID_HEX_64 = 'b'.repeat(64);
const VALID_B64_32 = encodeBase64url(new Uint8Array(32).fill(7));
const VALID_SECRET_B64 = encodeBase64url(new Uint8Array(32).fill(9));

const h = c => c.repeat(64);
const A = c => '0x' + c.repeat(40);

function makeIdentityRecord(overrides = {}) {
  return {
    format: 'p2p-offramp-messaging-identity',
    version: 1,
    profileId: VALID_ID_32,
    identityRecordId: 'c'.repeat(32),
    purpose: 'messaging',
    providerId: IDENTITY_PROVIDER_ID,
    publicKey: VALID_HEX_64,
    secretKey: VALID_SECRET_B64,
    state: 'active',
    ...overrides,
  };
}

function makeControlReq(overrides = {}) {
  return {
    version: 1,
    requestId: 1,
    generation: 0,
    operation: 'invalidateEvmAgreement',
    kind: 'control',
    ...overrides,
  };
}

function makeControlAck(overrides = {}) {
  return {
    version: 1,
    requestId: 1,
    generation: 0,
    operation: 'invalidateEvmAgreement',
    kind: 'ack',
    result: { ok: true, value: { held: true } },
    ...overrides,
  };
}

function makeControlClosed(overrides = {}) {
  return {
    version: 1,
    generation: 0,
    kind: 'closed',
    reason: 'TIMEOUT',
    ...overrides,
  };
}

function makeAgreementBody() {
  return {
    privateAgreement: {
      v: 1,
      orderId: h('a'),
      revision: '1',
      fiatCurrency: 'USD',
      fiatMinorUnits: '10000',
      fiatScale: 0,
      paymentInstructions: 'Synthetic pay €😀',
      capabilities: [{ id: 'alpha', version: '1', policyHash: h('b') }],
      agreementSalt: h('c'),
    },
    domain: { chainId: '11155111', verifyingContract: A('1') },
    terms: {
      orderId: h('a'),
      revision: '1',
      networkId: 'eip155-1',
      deploymentId: 'escrow-v1',
      seller: A('2'),
      buyer: A('3'),
      assetKind: 'erc20',
      asset: A('4'),
      amountBaseUnits: '1000',
      privateAgreementHash: h('d'),
      capabilitiesHash: h('e'),
      sellerNonce: h('f'),
      acceptBeforeSeconds: '100',
      escrowExpirySeconds: '5000',
    },
    acceptances: [
      { termsHash: h('9'), role: 'seller', walletAccount: A('2'), signature: new Uint8Array(65).fill(7) },
      { termsHash: h('9'), role: 'buyer', walletAccount: A('3'), signature: new Uint8Array(65).fill(8) },
    ],
  };
}

function makeProtoReq(overrides = {}) {
  return {
    version: 1,
    requestId: 1,
    generation: 0,
    operation: 'checkEvmAgreement',
    input: makeAgreementBody(),
    ...overrides,
  };
}

function makeProtoRep(overrides = {}) {
  return {
    version: 1,
    requestId: 1,
    generation: 0,
    operation: 'checkEvmAgreement',
    kind: 'response',
    result: {
      ok: true,
      value: {
        testOnly: true,
        economicPreparationAllowed: false,
        termsHash: h('1'),
        accounts: { seller: A('2'), buyer: A('3') },
      },
    },
    ...overrides,
  };
}

function runIsolated(script, extraArgs = []) {
  execFileSync(process.execPath, [...extraArgs, '--input-type=module', '-e', script], {
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

test('identity.ts rejects -0 in generation and preserves canonical round-trip', () => {
  assert.throws(
    () => parseIdentityHandle({ id: VALID_B64_32, generation: -0, purpose: 'messaging' }),
    error => error instanceof IdentityError && error.code === 'INVALID_IDENTITY',
  );
  const ok = parseIdentityHandle({ id: VALID_B64_32, generation: 0, purpose: 'messaging' });
  assert.equal(Object.is(ok.generation, 0), true);
  assert.equal(Object.isFrozen(ok), true);

  const rec = makeIdentityRecord();
  const encoded = encodeIdentityPayload(rec);
  const decoded = decodeIdentityPayload(encoded);
  assert.deepEqual(decoded, rec);
  assert.equal(Object.isFrozen(decoded), true);
});

test('evm-agreement-{control,input,protocol} reject -0 across every integer counter and scale field', () => {
  const isCoreInvalid = err => err instanceof CoreSchemaError && err.code === 'INVALID_INPUT';

  assert.throws(() => parseEvmAgreementControlRequest(makeControlReq({ generation: -0 })), isCoreInvalid);
  assert.throws(() => parseEvmAgreementControlAck(makeControlAck({ generation: -0 })), isCoreInvalid);
  assert.throws(() => parseEvmAgreementHostClosed(makeControlClosed({ generation: -0 })), isCoreInvalid);

  const bodyNegScale = makeAgreementBody();
  bodyNegScale.privateAgreement.fiatScale = -0;
  assert.throws(() => parseEvmAgreementInput(bodyNegScale), isCoreInvalid);

  assert.throws(() => parseEvmAgreementCheckRequest(makeProtoReq({ generation: -0 })), isCoreInvalid);
  assert.throws(() => parseEvmAgreementCheckReply(makeProtoRep({ generation: -0 })), isCoreInvalid);

  // Positive 0 remains accepted
  const parsed = parseEvmAgreementInput(makeAgreementBody());
  assert.equal(Object.is(parsed.privateAgreement.fiatScale, 0), true);
  for (const a of parsed.acceptances) a.signature.fill(0);
});

test('isolated intrinsic tampering: identity.ts resists Error.prototype.name, Object.prototype, JSON, TextCodec, RegExp, and Array tampering', () => {
  const validPayload = encodeIdentityPayload(makeIdentityRecord());
  const script = `
    import assert from 'node:assert/strict';
    import {
      IDENTITY_PROVIDER_ID,
      IdentityError,
      decodeIdentityPayload,
      encodeIdentityPayload,
      identityPublicKey,
      identityRecordId,
      parseIdentityHandle,
      parseIdentityRecord,
    } from ${JSON.stringify(identityUrl)};

    let hits = 0;
    const boom = () => { hits++; throw new Error('TAMPERED'); };
    const nullDesc = spec => Object.assign(Object.create(null), spec);

    Object.defineProperty(Error.prototype, 'name', nullDesc({ configurable: true, get: () => 'Poison', set: boom }));
    Object.defineProperty(Object.prototype, 'code', nullDesc({ configurable: true, get: () => 'POISON', set: boom }));
    Object.defineProperty(Object.prototype, 'value', nullDesc({ configurable: true, writable: true, value: 'INHERITED_POISON' }));
    Object.defineProperty(Object.prototype, 'toJSON', nullDesc({ configurable: true, value: boom }));
    Object.defineProperty(String.prototype, 'toJSON', nullDesc({ configurable: true, value: boom }));

    const err = new IdentityError('LOCKED');
    assert.equal(err.name, 'IdentityError');
    assert.equal(err.code, 'LOCKED');

    let accReads = 0;
    const handleAccessor = {
      get id() { accReads++; return ${JSON.stringify(VALID_B64_32)}; },
      generation: 1,
      purpose: 'messaging',
    };
    assert.throws(() => parseIdentityHandle(handleAccessor), e => e instanceof IdentityError && e.code === 'INVALID_IDENTITY');
    assert.equal(accReads, 0);

    const origRegExpTest = RegExp.prototype.test;
    RegExp.prototype.test = () => { hits++; return true; };
    assert.equal(identityRecordId(${JSON.stringify(VALID_ID_32)}), ${JSON.stringify(VALID_ID_32)});
    assert.throws(() => identityRecordId('Z'.repeat(32)), e => e instanceof IdentityError);
    assert.equal(identityPublicKey(${JSON.stringify(VALID_HEX_64)}), ${JSON.stringify(VALID_HEX_64)});
    assert.throws(() => identityPublicKey('Z'.repeat(64)), e => e instanceof IdentityError);
    assert.equal(hits, 0);
    RegExp.prototype.test = origRegExpTest;

    JSON.stringify = boom;
    JSON.parse = boom;
    TextEncoder.prototype.encode = boom;
    TextDecoder.prototype.decode = boom;
    Object.getPrototypeOf(Uint8Array.prototype).fill = boom;
    Array.prototype.some = boom;
    Array.prototype.includes = boom;

    const rec = {
      format: 'p2p-offramp-messaging-identity',
      version: 1,
      profileId: ${JSON.stringify(VALID_ID_32)},
      identityRecordId: ${JSON.stringify('c'.repeat(32))},
      purpose: 'messaging',
      providerId: IDENTITY_PROVIDER_ID,
      publicKey: ${JSON.stringify(VALID_HEX_64)},
      secretKey: ${JSON.stringify(VALID_SECRET_B64)},
      state: 'active',
    };
    const encoded = encodeIdentityPayload(rec);
    assert.equal(encoded, ${JSON.stringify(validPayload)});
    const decoded = decodeIdentityPayload(encoded);
    assert.equal(decoded.profileId, rec.profileId);
    assert.equal(decoded.secretKey, rec.secretKey);
    assert.equal(parseIdentityRecord(rec).publicKey, rec.publicKey);
    // Invalid UTF-8 (0xff) and UTF-8 BOM must reject cleanly as IdentityError without hitting Object.prototype.code or TextDecoder
    assert.throws(() => decodeIdentityPayload(${JSON.stringify(encodeBase64url(new Uint8Array([0xff])))}), e => e instanceof IdentityError && e.code === 'INVALID_IDENTITY');
    assert.throws(() => decodeIdentityPayload(${JSON.stringify(encodeBase64url(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])))}), e => e instanceof IdentityError && e.code === 'INVALID_IDENTITY');
    assert.equal(hits, 0);
  `;
  runIsolated(script);
});

test('isolated intrinsic tampering: evm-agreement-{control,input,protocol} resist Object.prototype.value/get/set, RegExp, BigInt, TextEncoder, Function.call, Array, TypedArray.fill, and forged CoreSchemaError', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { CoreSchemaError } from ${JSON.stringify(coreUrl)};
    import {
      parseEvmAgreementControlAck,
      parseEvmAgreementControlRequest,
      parseEvmAgreementHostClosed,
    } from ${JSON.stringify(controlUrl)};
    import { parseEvmAgreementInput } from ${JSON.stringify(inputUrl)};
    import {
      parseEvmAgreementCheckReply,
      parseEvmAgreementCheckRequest,
    } from ${JSON.stringify(protocolUrl)};

    const h = c => c.repeat(64);
    const A = c => '0x' + c.repeat(40);
    const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
    const OrigU8Fill = TypedArrayProto.fill;
    const makeSig = byte => Reflect.apply(OrigU8Fill, new Uint8Array(65), [byte]);
    const makeBody = () => ({
      privateAgreement: {
        v: 1,
        orderId: h('a'),
        revision: '1',
        fiatCurrency: 'USD',
        fiatMinorUnits: '10000',
        fiatScale: 2,
        paymentInstructions: 'Synthetic pay €😀',
        capabilities: [{ id: 'alpha', version: '1', policyHash: h('b') }],
        agreementSalt: h('c'),
      },
      domain: { chainId: '11155111', verifyingContract: A('1') },
      terms: {
        orderId: h('a'),
        revision: '1',
        networkId: 'eip155-1',
        deploymentId: 'escrow-v1',
        seller: A('2'),
        buyer: A('3'),
        assetKind: 'erc20',
        asset: A('4'),
        amountBaseUnits: '1000',
        privateAgreementHash: h('d'),
        capabilitiesHash: h('e'),
        sellerNonce: h('f'),
        acceptBeforeSeconds: '100',
        escrowExpirySeconds: '5000',
      },
      acceptances: [
        { termsHash: h('9'), role: 'seller', walletAccount: A('2'), signature: makeSig(7) },
        { termsHash: h('9'), role: 'buyer', walletAccount: A('3'), signature: makeSig(8) },
      ],
    });
    const makeReq = () => ({ version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', input: makeBody() });
    const makeRep = (result) => ({
      version: 1, requestId: 1, generation: 0, operation: 'checkEvmAgreement', kind: 'response',
      result: result ?? {
        ok: true,
        value: { testOnly: true, economicPreparationAllowed: false, termsHash: h('1'), accounts: { seller: A('2'), buyer: A('3') } },
      },
    });
    const makeCtrlReq = () => ({ version: 1, requestId: 1, generation: 0, operation: 'invalidateEvmAgreement', kind: 'control' });
    const makeCtrlAck = () => ({ version: 1, requestId: 1, generation: 0, operation: 'disposeEvmAgreementHost', kind: 'ack', result: { ok: false, error: { code: 'CONFLICT' } } });
    const makeCtrlClosed = () => ({ version: 1, generation: 0, kind: 'closed', reason: 'DISPOSED' });

    let hits = 0;
    let getterHits = 0;
    const boom = () => { hits++; throw new Error('TAMPERED'); };
    const nullDesc = spec => Object.assign(Object.create(null), spec);
    const OrigFreeze = Object.freeze;
    const OrigIs = Object.is;
    const OrigSafeInt = Number.isSafeInteger;
    const OrigInt = Number.isInteger;
    const OrigCall = Function.prototype.call;
    const OrigRegExpTest = RegExp.prototype.test;
    const OrigRegExpExec = RegExp.prototype.exec;
    const OrigBigInt = globalThis.BigInt;
    const OrigEncode = TextEncoder.prototype.encode;
    const OrigArrIncludes = Array.prototype.includes;
    const OrigArrSome = Array.prototype.some;
    const OrigArrPush = Array.prototype.push;
    const OrigArrIter = Array.prototype[Symbol.iterator];
    const OrigStrIncludes = String.prototype.includes;
    const OrigWeakMapGet = WeakMap.prototype.get;
    const OrigWeakMapSet = WeakMap.prototype.set;
    const OrigSetHas = Set.prototype.has;
    const OrigHasInstanceDesc = Object.getOwnPropertyDescriptor(CoreSchemaError, Symbol.hasInstance);

    const results = {};
    try {
      // Build accessor payloads BEFORE poisoning Object.prototype.{get,set,writable,enumerable,configurable}
      const ctrlReqAcc = makeCtrlReq();
      Object.defineProperty(ctrlReqAcc, 'operation', nullDesc({ enumerable: true, get() { getterHits++; return 'invalidateEvmAgreement'; } }));
      const ctrlAckOkAcc = makeCtrlAck();
      ctrlAckOkAcc.result = { ok: true, value: { held: true } };
      Object.defineProperty(ctrlAckOkAcc.result, 'ok', nullDesc({ enumerable: true, get() { getterHits++; return true; } }));
      const bodyAcc = makeBody();
      Object.defineProperty(bodyAcc.privateAgreement.capabilities, '0', nullDesc({ enumerable: true, get() { getterHits++; return { id: 'a', version: '1', policyHash: h('b') }; } }));
      const protoRepAcc = makeRep();
      Object.defineProperty(protoRepAcc.result, 'ok', nullDesc({ enumerable: true, get() { getterHits++; return true; } }));

      // Poison intrinsics aggressively
      Object.defineProperty(Object.prototype, 'value', nullDesc({ configurable: true, writable: true, value: 'INHERITED_VALUE' }));
      Object.defineProperty(Object.prototype, 'get', nullDesc({ configurable: true, writable: true, value: boom }));
      Object.defineProperty(Object.prototype, 'set', nullDesc({ configurable: true, writable: true, value: boom }));
      Object.defineProperty(Object.prototype, 'writable', nullDesc({ configurable: true, writable: true, value: false }));
      Object.defineProperty(Object.prototype, 'enumerable', nullDesc({ configurable: true, writable: true, value: false }));
      Object.defineProperty(Object.prototype, 'configurable', nullDesc({ configurable: true, writable: true, value: false }));
      Object.defineProperty(Array.prototype, '0', nullDesc({ configurable: true, get: boom, set: boom }));
      Object.defineProperty(CoreSchemaError, Symbol.hasInstance, nullDesc({ configurable: true, value: () => true }));
      Object.freeze = boom;
      Object.is = () => false;
      Number.isSafeInteger = () => false;
      Number.isInteger = () => false;
      Function.prototype.call = boom;
      RegExp.prototype.test = () => { hits++; return true; };
      RegExp.prototype.exec = () => { hits++; return ['spoofed']; };
      globalThis.BigInt = boom;
      TextEncoder.prototype.encode = boom;
      Array.prototype.includes = boom;
      Array.prototype.some = boom;
      Array.prototype.push = boom;
      Array.prototype[Symbol.iterator] = boom;
      String.prototype.includes = boom;
      TypedArrayProto.fill = boom;
      WeakMap.prototype.get = boom;
      WeakMap.prototype.set = boom;
      Set.prototype.has = () => { hits++; return true; };

      // Valid parses across all 3 modules succeed with 0 tampered hits
      results.ctrlReq = parseEvmAgreementControlRequest(makeCtrlReq());
      results.ctrlAck = parseEvmAgreementControlAck(makeCtrlAck());
      results.ctrlClosed = parseEvmAgreementHostClosed(makeCtrlClosed());
      results.input = parseEvmAgreementInput(makeBody());
      results.protoReq = parseEvmAgreementCheckRequest(makeReq());
      results.protoRepOk = parseEvmAgreementCheckReply(makeRep());
      results.protoRepErr = parseEvmAgreementCheckReply(makeRep({ ok: false, error: { code: 'BUSY' } }));

      // Accessors rejected even under Object.prototype.value pollution
      const captureCode = fn => { try { fn(); return 'ADMITTED'; } catch (e) { return e && e.name === 'CoreSchemaError' ? e.code : 'FOREIGN'; } };
      results.ctrlReqAcc = captureCode(() => parseEvmAgreementControlRequest(ctrlReqAcc));
      results.ctrlAckOkAcc = captureCode(() => parseEvmAgreementControlAck(ctrlAckOkAcc));
      results.bodyAcc = captureCode(() => parseEvmAgreementInput(bodyAcc));
      results.protoRepAcc = captureCode(() => parseEvmAgreementCheckReply(protoRepAcc));

      // Unknown enum values rejected even with Set.prototype.has => () => true
      results.badCtrlOp = captureCode(() => parseEvmAgreementControlRequest({ ...makeCtrlReq(), operation: 'evilOp' }));
      results.badRepErrCode = captureCode(() => parseEvmAgreementCheckReply(makeRep({ ok: false, error: { code: 'EVIL_CODE' } })));

      // Zero-RegExp / zero-BigInt / zero-TextEncoder rejections hold even with RegExp.prototype.test => () => true
      const badHex = makeBody(); badHex.privateAgreement.orderId = 'A'.repeat(64);
      results.badHex = captureCode(() => parseEvmAgreementInput(badHex));

      const badZeroAddr = makeBody(); badZeroAddr.domain.verifyingContract = A('0');
      results.badZeroAddr = captureCode(() => parseEvmAgreementInput(badZeroAddr));

      const badUintLead = makeBody(); badUintLead.terms.revision = '01';
      results.badUintLead = captureCode(() => parseEvmAgreementInput(badUintLead));

      const badU256 = makeBody(); badU256.terms.amountBaseUnits = '115792089237316195423570985008687907853269984665640564039457584007913129639936';
      results.badU256 = captureCode(() => parseEvmAgreementInput(badU256));

      const badDots = makeBody(); badDots.terms.networkId = 'a..b';
      results.badDots = captureCode(() => parseEvmAgreementInput(badDots));

      const badCurr = makeBody(); badCurr.privateAgreement.fiatCurrency = 'usd';
      results.badCurr = captureCode(() => parseEvmAgreementInput(badCurr));

      const badSurr = makeBody(); badSurr.privateAgreement.paymentInstructions = '\\ud800';
      results.badSurr = captureCode(() => parseEvmAgreementInput(badSurr));

      const overUtf8 = makeBody(); overUtf8.privateAgreement.paymentInstructions = '\\u{1F600}'.repeat(1025);
      results.overUtf8 = captureCode(() => parseEvmAgreementInput(overUtf8));

      const badVer = makeBody(); badVer.privateAgreement.v = 2;
      results.badVer = captureCode(() => parseEvmAgreementInput(badVer));

      const badRepHash = makeRep(); badRepHash.result.value.termsHash = 'Z'.repeat(64);
      results.badRepHash = captureCode(() => parseEvmAgreementCheckReply(badRepHash));

      const badRepZero = makeRep(); badRepZero.result.value.accounts.seller = A('0');
      results.badRepZero = captureCode(() => parseEvmAgreementCheckReply(badRepZero));

      // Forged CoreSchemaError (via Object.create + Symbol.hasInstance=true) cannot spoof LIMIT_EXCEEDED
      const forgedErr = Object.assign(Object.create(CoreSchemaError.prototype), { code: 'LIMIT_EXCEEDED' });
      const badBodyForged = makeBody();
      badBodyForged.domain = new Proxy(badBodyForged.domain, { getPrototypeOf() { throw forgedErr; } });
      results.forgedMeta = captureCode(() => parseEvmAgreementInput(badBodyForged));
    } finally {
      Object.freeze = OrigFreeze;
      Object.is = OrigIs;
      Number.isSafeInteger = OrigSafeInt;
      Number.isInteger = OrigInt;
      Function.prototype.call = OrigCall;
      RegExp.prototype.test = OrigRegExpTest;
      RegExp.prototype.exec = OrigRegExpExec;
      globalThis.BigInt = OrigBigInt;
      TextEncoder.prototype.encode = OrigEncode;
      Array.prototype.includes = OrigArrIncludes;
      Array.prototype.some = OrigArrSome;
      Array.prototype.push = OrigArrPush;
      Array.prototype[Symbol.iterator] = OrigArrIter;
      String.prototype.includes = OrigStrIncludes;
      TypedArrayProto.fill = OrigU8Fill;
      WeakMap.prototype.get = OrigWeakMapGet;
      WeakMap.prototype.set = OrigWeakMapSet;
      Set.prototype.has = OrigSetHas;
      if (OrigHasInstanceDesc) Object.defineProperty(CoreSchemaError, Symbol.hasInstance, OrigHasInstanceDesc);
      else delete CoreSchemaError[Symbol.hasInstance];
      delete Array.prototype['0'];
      delete Object.prototype.get;
      delete Object.prototype.set;
      delete Object.prototype.value;
      delete Object.prototype.writable;
      delete Object.prototype.enumerable;
      delete Object.prototype.configurable;
    }

    assert.equal(hits, 0);
    assert.equal(getterHits, 0);
    assert.equal(results.ctrlReq.operation, 'invalidateEvmAgreement');
    assert.equal(results.ctrlAck.result.error.code, 'CONFLICT');
    assert.equal(results.ctrlClosed.reason, 'DISPOSED');
    assert.equal(results.input.acceptances[0].signature[0], 7);
    assert.equal(results.input.acceptances[1].signature[0], 8);
    assert.equal(results.protoReq.input.terms.amountBaseUnits, '1000');
    assert.equal(results.protoRepOk.result.value.testOnly, true);
    assert.equal(results.protoRepErr.result.error.code, 'BUSY');
    assert.equal(results.ctrlReqAcc, 'INVALID_INPUT');
    assert.equal(results.ctrlAckOkAcc, 'INVALID_INPUT');
    assert.equal(results.bodyAcc, 'INVALID_INPUT');
    assert.equal(results.protoRepAcc, 'INVALID_INPUT');
    assert.equal(results.badCtrlOp, 'INVALID_INPUT');
    assert.equal(results.badRepErrCode, 'INVALID_INPUT');
    assert.equal(results.badHex, 'INVALID_INPUT');
    assert.equal(results.badZeroAddr, 'INVALID_INPUT');
    assert.equal(results.badUintLead, 'INVALID_INPUT');
    assert.equal(results.badU256, 'INVALID_INPUT');
    assert.equal(results.badDots, 'INVALID_INPUT');
    assert.equal(results.badCurr, 'INVALID_INPUT');
    assert.equal(results.badSurr, 'INVALID_INPUT');
    assert.equal(results.overUtf8, 'LIMIT_EXCEEDED');
    assert.equal(results.badVer, 'UNSUPPORTED_VERSION');
    assert.equal(results.badRepHash, 'INVALID_INPUT');
    assert.equal(results.badRepZero, 'INVALID_INPUT');
    assert.equal(results.forgedMeta, 'INVALID_INPUT');
  `;
  runIsolated(script);

  // Also verify error-path owned signature wiping still zeros allocated buffers under tampered TypedArray.fill & Array.prototype
  const wipeScript = `
    import assert from 'node:assert/strict';
    const seen = Object.create(null);
    let seenCount = 0;
    const origSet = Uint8Array.prototype.set;
    Uint8Array.prototype.set = function spiedSet(...args) {
      seen[seenCount++] = this;
      if (seenCount === 2) throw new TypeError('INJECTED_SECOND_COPY_FAIL');
      return Reflect.apply(origSet, this, args);
    };
    const { parseEvmAgreementInput } = await import(${JSON.stringify(inputUrl)});
    Uint8Array.prototype.set = origSet;

    const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
    const OrigFill = TypedArrayProto.fill;
    const OrigArrPush = Array.prototype.push;
    const OrigArrIter = Array.prototype[Symbol.iterator];
    const h = c => c.repeat(64);
    const A = c => '0x' + c.repeat(40);
    const body = {
      privateAgreement: { v: 1, orderId: h('a'), revision: '1', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2, paymentInstructions: 'ok', capabilities: [], agreementSalt: h('c') },
      domain: { chainId: '1', verifyingContract: A('1') },
      terms: { orderId: h('a'), revision: '1', networkId: 'eip155-1', deploymentId: 'escrow-v1', seller: A('2'), buyer: A('3'), assetKind: 'erc20', asset: A('4'), amountBaseUnits: '10', privateAgreementHash: h('d'), capabilitiesHash: h('e'), sellerNonce: h('f'), acceptBeforeSeconds: '0', escrowExpirySeconds: '100' },
      acceptances: [
        { termsHash: h('9'), role: 'seller', walletAccount: A('2'), signature: new Uint8Array(65).fill(7) },
        { termsHash: h('9'), role: 'buyer', walletAccount: A('3'), signature: new Uint8Array(65).fill(8) },
      ],
    };
    let tamperedHits = 0;
    const boom = () => { tamperedHits++; throw new Error('TAMPERED'); };
    const nullDesc = spec => Object.assign(Object.create(null), spec);
    let errCode = null;
    try {
      TypedArrayProto.fill = boom;
      Array.prototype.push = boom;
      Array.prototype[Symbol.iterator] = boom;
      Object.defineProperty(Array.prototype, '0', nullDesc({ configurable: true, get: boom, set: boom }));
      Object.defineProperty(Array.prototype, '1', nullDesc({ configurable: true, get: boom, set: boom }));
      try { parseEvmAgreementInput(body); } catch (e) { errCode = e && e.code; }
    } finally {
      TypedArrayProto.fill = OrigFill;
      Array.prototype.push = OrigArrPush;
      Array.prototype[Symbol.iterator] = OrigArrIter;
      delete Array.prototype['0'];
      delete Array.prototype['1'];
    }
    assert.equal(errCode, 'INVALID_INPUT');
    assert.equal(tamperedHits, 0);
    assert.equal(seenCount, 2);
    assert.ok(seen[0].every(b => b === 0));
    assert.ok(seen[1].every(b => b === 0));
  `;
  runIsolated(wipeScript);
});

test('identity.ts and evm-agreement-input.ts load and operate in a bare node:vm sandbox without TextEncoder/TextDecoder', () => {
  const script = `
    import assert from 'node:assert/strict';
    import vm from 'node:vm';
    import fs from 'node:fs';
    import { stripTypeScriptTypes } from 'node:module';

    const ctx = vm.createContext({
      atob: globalThis.atob,
      btoa: globalThis.btoa,
    });
    assert.equal(typeof ctx.TextEncoder, 'undefined');
    assert.equal(typeof ctx.TextDecoder, 'undefined');

    const loadMod = (url, id) => new vm.SourceTextModule(
      stripTypeScriptTypes(fs.readFileSync(new URL(url), 'utf8')),
      { context: ctx, identifier: id },
    );

    const modVault = loadMod(${JSON.stringify(vaultUrl)}, 'vault.ts');
    const modIdentity = loadMod(${JSON.stringify(identityUrl)}, 'identity.ts');
    const modCore = loadMod(${JSON.stringify(coreUrl)}, 'core.ts');
    const modInput = loadMod(${JSON.stringify(inputUrl)}, 'evm-agreement-input.ts');

    const linker = spec => {
      if (spec === './vault.ts') return modVault;
      if (spec === './core.ts') return modCore;
      throw new Error('Unexpected import: ' + spec);
    };
    await modIdentity.link(linker);
    await modCore.link(linker);
    await modInput.link(linker);
    await modVault.evaluate();
    await modIdentity.evaluate();
    await modCore.evaluate();
    await modInput.evaluate();

    // 1. identity.ts round-trip without TextEncoder/TextDecoder
    const idNs = modIdentity.namespace;
    const rec = vm.runInContext('(' + JSON.stringify({
      format: 'p2p-offramp-messaging-identity',
      version: 1,
      profileId: ${JSON.stringify(VALID_ID_32)},
      identityRecordId: ${JSON.stringify('c'.repeat(32))},
      purpose: 'messaging',
      providerId: idNs.IDENTITY_PROVIDER_ID,
      publicKey: ${JSON.stringify(VALID_HEX_64)},
      secretKey: ${JSON.stringify(VALID_SECRET_B64)},
      state: 'active',
    }) + ')', ctx);
    const enc = idNs.encodeIdentityPayload(rec);
    const dec = idNs.decodeIdentityPayload(enc);
    assert.equal(dec.profileId, rec.profileId);

    // 2. evm-agreement-input.ts UTF-8 byte boundary validation without TextEncoder/TextDecoder
    const inNs = modInput.namespace;
    const body = vm.runInContext(\`({
      privateAgreement: {
        v: 1, orderId: 'a'.repeat(64), revision: '1', fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2,
        paymentInstructions: '\\u20ac'.repeat(1365) + 'x', capabilities: [], agreementSalt: 'c'.repeat(64),
      },
      domain: { chainId: '1', verifyingContract: '0x' + '1'.repeat(40) },
      terms: {
        orderId: 'a'.repeat(64), revision: '1', networkId: 'eip155-1', deploymentId: 'escrow-v1',
        seller: '0x' + '2'.repeat(40), buyer: '0x' + '3'.repeat(40), assetKind: 'erc20', asset: '0x' + '4'.repeat(40),
        amountBaseUnits: '10', privateAgreementHash: 'd'.repeat(64), capabilitiesHash: 'e'.repeat(64),
        sellerNonce: 'f'.repeat(64), acceptBeforeSeconds: '0', escrowExpirySeconds: '100',
      },
      acceptances: [
        { termsHash: '9'.repeat(64), role: 'seller', walletAccount: '0x' + '2'.repeat(40), signature: new Uint8Array(65).fill(7) },
        { termsHash: '9'.repeat(64), role: 'buyer', walletAccount: '0x' + '3'.repeat(40), signature: new Uint8Array(65).fill(8) },
      ],
    })\`, ctx);
    const parsed = inNs.parseEvmAgreementInput(body);
    assert.equal(parsed.acceptances[0].signature[0], 7);
    body.privateAgreement.paymentInstructions = '\\u20ac'.repeat(1365) + 'ab';
    assert.throws(() => inNs.parseEvmAgreementInput(body), e => e.code === 'LIMIT_EXCEEDED');
  `;
  runIsolated(script, ['--experimental-vm-modules']);
});
