import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectVaultAccounting } from '../index.ts';

const MAKER = '0x' + '11'.repeat(20), MAX = (1n << 256n) - 1n;
const record = changes => ({ version: 1, assetId: 'native', maker: MAKER, deposited: '100', available: '40',
  reserved: '20', inEscrow: '10', withdrawn: '20', releasedToBuyers: '10', ...changes });
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const fail = result => { assert.equal(result.ok, false); assert.equal(result.error.retryable, false); assert.match(result.error.messageKey, /^core\.error\./); return result.error.code; };

test('exact accounting conserves integer principal, keeps separate surplus and caps safe withdrawal above protected reserves', () => {
  const report = val(inspectVaultAccounting(record(), '75'));
  assert.equal(report.conservation, true); assert.equal(report.solvent, true);
  assert.equal(report.surplus, '15'); assert.equal(report.safeAvailableWithdrawal, '40');
  assert.equal(report.diagnosticOnly, true); assert.equal(report.economicAuthority, false);
  const short = val(inspectVaultAccounting(record(), '35'));
  assert.equal(short.conservation, true); assert.equal(short.solvent, false); assert.equal(short.safeAvailableWithdrawal, '15');
  assert.equal(val(inspectVaultAccounting(record(), '19')).safeAvailableWithdrawal, '0');
});
test('maximum uint256 and inconsistent component totals are handled without float arithmetic or wrapping', () => {
  const max = val(inspectVaultAccounting(record({ deposited: String(MAX), available: String(MAX), reserved: '0', inEscrow: '0', withdrawn: '0', releasedToBuyers: '0' }), String(MAX)));
  assert.equal(max.conservation, true); assert.equal(max.safeAvailableWithdrawal, String(MAX));
  const inconsistent = val(inspectVaultAccounting(record({ deposited: String(MAX), available: String(MAX), reserved: String(MAX) }), String(MAX)));
  assert.equal(inconsistent.conservation, false); assert.equal(inconsistent.solvent, false); assert.equal(inconsistent.safeAvailableWithdrawal, '0');
});
test('money accepts canonical bounded decimal strings only, including exact zero where permitted', () => {
  for (const invalid of ['', '00', '01', '-1', '+1', '1.0', '1e3', ' 1', '1 ', '١', '９', '9'.repeat(79), String(MAX + 1n), 1, 1n, null]) {
    fail(inspectVaultAccounting(record({ available: invalid }), '100'));
    fail(inspectVaultAccounting(record(), invalid));
  }
  assert.equal(val(inspectVaultAccounting(record({ deposited: '0', available: '0', reserved: '0', inEscrow: '0', withdrawn: '0', releasedToBuyers: '0' }), '0')).conservation, true);
});
test('record versions, exact fields and account shapes are checked; results detach/freeze the source', () => {
  assert.equal(fail(inspectVaultAccounting(record({ version: 2 }), '100')), 'UNSUPPORTED_VERSION');
  for (const extra of [{ future: true }, { maker: '0x' + '00'.repeat(20) }, { assetId: 'private\nurl' }, { maker: MAKER.toUpperCase() }]) fail(inspectVaultAccounting(record(extra), '100'));
  const input = record(), report = val(inspectVaultAccounting(input, '100'));
  input.available = '0'; assert.equal(report.ledger.available, '40');
  assert.ok(Object.isFrozen(report)); assert.ok(Object.isFrozen(report.ledger));
  assert.equal(val(inspectVaultAccounting(Object.assign(Object.create(null), record()), '100')).conservation, true);
});
test('hostile prototypes/descriptors and accessors stay inside fixed diagnostics without invoking getters', () => {
  let getters = 0;
  const access = record(); Object.defineProperty(access, 'available', { enumerable: true, get() { getters++; throw Error('PRIVATE_URL'); } });
  for (const input of [access, new Proxy(record(), { getPrototypeOf() { throw new Proxy({}, { getPrototypeOf() { throw Error('PRIVATE_URL'); } }); } }),
    new Proxy(record(), { ownKeys() { throw Error('PRIVATE_URL'); } }),
    new Proxy(record(), { getOwnPropertyDescriptor() { throw Error('PRIVATE_URL'); } })]) {
    const result = inspectVaultAccounting(input, '100'); fail(result); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|URL/);
  }
  assert.equal(getters, 0);
});
test('hostile reflection proxies and revoked proxies classify as INVALID_INPUT rather than UNAVAILABLE', () => {
  const revocable = Proxy.revocable(record(), {});
  revocable.revoke();
  for (const input of [
    revocable.proxy,
    new Proxy(record(), { getPrototypeOf() { throw Error('PRIVATE_PROXY'); } }),
    new Proxy(record(), { ownKeys() { return ['version', 'version']; } }),
    new Proxy(record(), { getOwnPropertyDescriptor() { throw Error('PRIVATE_PROXY'); } }),
  ]) {
    const result = inspectVaultAccounting(input, '100');
    assert.equal(fail(result), 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROXY/);
  }
});

test('inspectVaultAccounting resists 8-vector Object.prototype pollution, mutated-prototype arrays, and global/prototype tampering', () => {
  const proto = Object.prototype;
  const nullDesc = init => Object.assign(Object.create(null), init);
  let getterHits = 0, setterHits = 0;
  const getterLedger = record();
  Object.defineProperty(getterLedger, 'available', { enumerable: true, get() { getterHits++; return '40'; } });
  const mutatedArr = Object.assign([], record());
  Object.setPrototypeOf(mutatedArr, Object.prototype);
  const nullProtoArr = Object.assign([], record());
  Object.setPrototypeOf(nullProtoArr, null);
  const cleanLedger = record();

  try {
    Object.defineProperty(proto, '0', nullDesc({ configurable: true, set() { setterHits++; }, get() { return undefined; } }));
    Object.defineProperty(proto, 'value', nullDesc({ configurable: true, writable: true, value: '40' }));
    Object.defineProperty(proto, 'get', nullDesc({ configurable: true, writable: true, value() { getterHits++; return '40'; } }));
    Object.defineProperty(proto, 'set', nullDesc({ configurable: true, writable: true, value() { setterHits++; } }));
    Object.defineProperty(proto, 'enumerable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'writable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'configurable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, Symbol.iterator, nullDesc({ configurable: true, writable: true, value: function* () { yield 0; } }));

    assert.equal(fail(inspectVaultAccounting(getterLedger, '100')), 'INVALID_INPUT');
    assert.equal(fail(inspectVaultAccounting(mutatedArr, '100')), 'INVALID_INPUT');
    assert.equal(fail(inspectVaultAccounting(nullProtoArr, '100')), 'INVALID_INPUT');
    assert.equal(val(inspectVaultAccounting(cleanLedger, '100')).conservation, true);
  } finally {
    delete proto.value;
    delete proto.get;
    delete proto.set;
    delete proto.enumerable;
    delete proto.writable;
    delete proto.configurable;
    delete proto[Symbol.iterator];
    delete proto['0'];
  }
  assert.equal(getterHits, 0);
  assert.equal(setterHits, 0);

  const origU8 = globalThis.Uint8Array, origError = globalThis.Error;
  const origIncludes = Array.prototype.includes, origSome = Array.prototype.some, origJoin = Array.prototype.join;
  const origHasOwn = Object.hasOwn, origFreeze = Object.freeze;
  const origReTest = RegExp.prototype.test, origLower = String.prototype.toLowerCase, origBigStr = BigInt.prototype.toString;
  const unknownKey9 = (() => { const r = record(); delete r.version; r.extra = '1'; return r; })();
  let arrTrapHits = 0;
  const trackedMutatedArr = new Proxy(Object.assign([], { assetId: 'native' }), {
    ownKeys(t) { arrTrapHits++; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { arrTrapHits++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  Object.setPrototypeOf(trackedMutatedArr, Object.prototype);
  assert.equal(fail(inspectVaultAccounting(trackedMutatedArr, '100')), 'INVALID_INPUT');
  assert.equal(arrTrapHits, 0);

  try {
    // Isolate Array.prototype.includes = () => false from Array.prototype.some
    Array.prototype.includes = () => false;
    assert.equal(val(inspectVaultAccounting(cleanLedger, '100')).conservation, true);
    Array.prototype.includes = origIncludes;

    // Isolate Array.prototype.some = () => false against an invalid 9-key object, and some = () => true against valid input
    Array.prototype.some = () => false;
    assert.equal(fail(inspectVaultAccounting(unknownKey9, '100')), 'INVALID_INPUT');
    Array.prototype.some = () => true;
    assert.equal(val(inspectVaultAccounting(cleanLedger, '100')).conservation, true);
    Array.prototype.some = origSome;

    // HIGH-2 & MEDIUM-1: createCoreError / createOperationId / BigInt.toString resilience under tampering
    globalThis.Uint8Array = class HijackedU8 {};
    globalThis.Error = class HijackedError {};
    Object.hasOwn = () => false;
    Array.prototype.join = () => 'NOT_HEX';
    BigInt.prototype.toString = () => '999';
    String.prototype.toLowerCase = () => 'spoofed';
    Object.freeze = v => (v && typeof v === 'object' ? { ...v, retryable: true, code: 'SPOOFED' } : v);
    RegExp.prototype.test = () => false;

    const okReport = val(inspectVaultAccounting(cleanLedger, '100'));
    assert.equal(okReport.ledger.deposited, '100');
    assert.equal(okReport.custodyBalance, '100');
    assert.equal(okReport.safeAvailableWithdrawal, '40');

    const badVer = inspectVaultAccounting(record({ version: 2 }), '100');
    assert.equal(badVer.ok, false);
    assert.equal(badVer.error.code, 'UNSUPPORTED_VERSION');
    assert.equal(badVer.error.retryable, false);
    assert.equal(badVer.error.action, 'export');
    assert.equal(badVer.error.messageKey, 'core.error.unsupported_version');
    assert.equal(origReTest.call(/^[0-9a-f]{32}$/, badVer.error.correlationId), true);
    assert.equal(Object.isFrozen(badVer), true);
    assert.equal(Object.isFrozen(badVer.error), true);

    // Throwing RegExp.prototype.test, Object.freeze, Object.hasOwn, String.prototype.toLowerCase must not escape CoreResult
    RegExp.prototype.test = () => { throw new origError('re_boom'); };
    Object.freeze = () => { throw new origError('freeze_boom'); };
    Object.hasOwn = () => { throw new origError('hasown_boom'); };
    String.prototype.toLowerCase = () => { throw new origError('lc_boom'); };
    const badLim = inspectVaultAccounting(record({ assetId: 'a'.repeat(129) }), '100');
    assert.equal(badLim.ok, false);
    assert.equal(badLim.error.code, 'LIMIT_EXCEEDED');
    assert.equal(badLim.error.retryable, false);
    assert.equal(badLim.error.action, 'none');
    assert.equal(badLim.error.messageKey, 'core.error.limit_exceeded');
    assert.equal(origReTest.call(/^[0-9a-f]{32}$/, badLim.error.correlationId), true);
    assert.equal(Object.isFrozen(badLim.error), true);

    // Hijacked Object.freeze returning a transparent Proxy over a frozen object must NOT inject a Proxy get trap into CoreError.
    RegExp.prototype.test = origReTest;
    Object.hasOwn = origHasOwn;
    String.prototype.toLowerCase = origLower;
    Object.freeze = v => {
      const frozen = origFreeze(v);
      return frozen && typeof frozen === 'object' && 'correlationId' in frozen
        ? new Proxy(frozen, { get(_, prop) { throw new origError(`proxy_get_trap:${String(prop)}`); } })
        : frozen;
    };
    const proxyCheck = inspectVaultAccounting(null, '100');
    assert.equal(proxyCheck.ok, false);
    assert.equal(proxyCheck.error.code, 'INVALID_INPUT');
    assert.equal(proxyCheck.error.retryable, false);
    assert.equal(proxyCheck.error.action, 'edit-input');
    assert.equal(proxyCheck.error.messageKey, 'core.error.invalid_input');
    assert.equal(origReTest.call(/^[0-9a-f]{32}$/, proxyCheck.error.correlationId), true);
  } finally {
    globalThis.Uint8Array = origU8;
    globalThis.Error = origError;
    Array.prototype.includes = origIncludes;
    Array.prototype.some = origSome;
    Array.prototype.join = origJoin;
    Object.hasOwn = origHasOwn;
    Object.freeze = origFreeze;
    RegExp.prototype.test = origReTest;
    String.prototype.toLowerCase = origLower;
    BigInt.prototype.toString = origBigStr;
  }
});
