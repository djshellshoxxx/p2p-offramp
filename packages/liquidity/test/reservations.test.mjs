import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLiquidityReference } from '../index.ts';

const MAKER = '0x' + '11'.repeat(20), TAKER = '0x' + '22'.repeat(20), OTHER = '0x' + '33'.repeat(20);
const HASH = '0x' + 'ab'.repeat(32), MAX = (1n << 256n) - 1n;
const options = { domainId: 'local-model', maker: MAKER, assetId: 'native', networkId: 'local-evm', deploymentId: 'local-basic' };
const val = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const fail = (result, code) => { assert.equal(result.ok, false, 'expected failure'); if (code) assert.equal(result.error.code, code); assert.equal(result.error.retryable, false); return result.error.code; };
function setup(port) {
  let time = 100n, active = true;
  const model = val(createLiquidityReference(options, { readContext: port ?? (() => ({ active, chainTimeSeconds: String(time) })) }));
  return { model, time(value) { time = BigInt(value); }, retire() { active = false; } };
}
const quote = (changes = {}) => ({ quoteId: 'q1', maker: MAKER, taker: TAKER, binding: { chain: 'evm', networkId: options.networkId, deploymentId: options.deploymentId, tradeId: HASH },
  termsHash: HASH, assetId: 'native', principal: '30', fee: '0', nonce: 'n1', expiresAtSeconds: '220', ...changes });
const deposit = (model, amount = '100') => val(model.apply({ kind: 'deposit', actor: MAKER, amount, received: amount }));
const reserve = (model, q = quote(), outcome = 'applied') => model.apply({ kind: 'reserve', actor: q.taker, quote: q, outcome });
const consume = (model, q = quote(), outcome = 'applied', changes = {}) => model.apply({ kind: 'consume', actor: q.taker, quoteId: q.quoteId, termsHash: q.termsHash, amount: q.principal, outcome, ...changes });
const unchanged = (model, before) => assert.deepEqual(model.view(), before);

test('observing or copying a quote never reserves native or simulated capacity; returned data is detached and immutable', () => {
  const { model } = setup(); deposit(model); const before = model.view(), q = quote();
  const seen = val(model.observeQuote(q)); assert.equal(seen.simulatedState, 'unreserved'); assert.equal(seen.nativeReservationStatus, 'unavailable'); unchanged(model, before);
  val(reserve(model, q)); q.principal = '1'; q.binding.tradeId = 'forged';
  const current = model.view(); assert.equal(current.ledger.reserved, '30'); assert.equal(current.reservations[0].quote.principal, '30');
  for (const value of [current, current.options, current.ledger, current.reservations, current.reservations[0], current.reservations[0].quote, current.reservations[0].quote.binding]) assert.ok(Object.isFrozen(value));
  assert.equal(current.diagnosticOnly, true); assert.equal(current.economicAuthority, false); assert.equal(current.nativeReservationStatus, 'unavailable');
});
test('independent Python integer oracle covers 160 mixed conservation transitions with separate custody/donations', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/conservation-python-v1.json', import.meta.url), 'utf8'));
  assert.equal(fixture.authority, false); let checked = 0;
  for (const scenario of fixture.scenarios) {
    const s = setup(); let revision = 0;
    for (const row of scenario.rows) {
      s.time(row.at); const current = val(s.model.apply(row.command));
      for (const [field, expected] of Object.entries(row.expected.ledger)) assert.equal(current.ledger[field], expected, `seed${scenario.seed}/${checked}/${field}`);
      assert.equal(current.accounting.custodyBalance, row.expected.custody); assert.equal(current.accounting.surplus, row.expected.surplus);
      assert.equal(current.accounting.conservation, true); assert.equal(current.accounting.solvent, true); assert.equal(current.revision, ++revision); checked++;
    }
  }
  assert.equal(checked, 160);
});
test('maker/taker, complete binding, asset, fee, terms and exact amount substitutions refuse atomically', () => {
  const { model } = setup(); deposit(model); const before = model.view();
  for (const q of [quote({ maker: OTHER }), quote({ taker: MAKER }), quote({ assetId: 'token' }), quote({ fee: '1' }), quote({ fee: 0 }),
    quote({ binding: { ...quote().binding, chain: 'solana' } }), quote({ binding: { ...quote().binding, networkId: 'foreign' } }),
    quote({ binding: { ...quote().binding, deploymentId: 'foreign' } }), quote({ principal: '0' }), quote({ principal: '01' }), quote({ expiresAtSeconds: '221' })]) {
    fail(reserve(model, q)); unchanged(model, before);
  }
  fail(model.apply({ kind: 'deposit', actor: OTHER, amount: '10', received: '10' }), 'UNAUTHORIZED'); unchanged(model, before);
  val(reserve(model)); const reserved = model.view();
  for (const changes of [{ actor: OTHER }, { termsHash: '0x' + 'ef'.repeat(32) }, { amount: '29' }, { amount: '31' }]) { fail(consume(model, quote(), 'applied', changes)); unchanged(model, reserved); }
});
test('duplicate nonce/quote, changed payload, simultaneous capacity and consumed trade identity cannot be reused', () => {
  const { model } = setup(); deposit(model); val(reserve(model)); const before = model.view();
  for (const q of [quote(), quote({ principal: '31' }), quote({ quoteId: 'q2' }), quote({ quoteId: 'q2', nonce: 'n2', principal: '71' })]) { fail(reserve(model, q), 'CONFLICT'); unchanged(model, before); }
  const q2 = quote({ quoteId: 'q2', nonce: 'n2' }); val(reserve(model, q2)); val(consume(model));
  const consumed = model.view(); fail(consume(model, q2), 'CONFLICT'); unchanged(model, consumed);
  val(model.apply({ kind: 'cancel', actor: MAKER, quoteId: q2.quoteId }));
  fail(reserve(model, q2), 'CONFLICT'); fail(model.apply({ kind: 'expire', quoteId: q2.quoteId }), 'CONFLICT');
});
test('expiry -1/exact/+1 and explicit cancel/consume inclusion order preserve exact single-fill rights', () => {
  const a = setup(); deposit(a.model); val(reserve(a.model)); a.time(219); val(consume(a.model));
  fail(a.model.apply({ kind: 'cancel', actor: MAKER, quoteId: 'q1' }), 'CONFLICT'); fail(a.model.apply({ kind: 'expire', quoteId: 'q1' }), 'CONFLICT');
  for (const time of [220, 221]) {
    const s = setup(); deposit(s.model); val(reserve(s.model)); s.time(time); const before = s.model.view();
    fail(consume(s.model), 'EXPIRED'); unchanged(s.model, before); val(s.model.apply({ kind: 'expire', quoteId: 'q1' })); assert.equal(s.model.view().ledger.available, '100');
  }
  const b = setup(); deposit(b.model); val(reserve(b.model)); fail(b.model.apply({ kind: 'expire', quoteId: 'q1' }), 'CONFLICT');
  fail(b.model.apply({ kind: 'cancel', actor: TAKER, quoteId: 'q1' }), 'UNAUTHORIZED'); val(b.model.apply({ kind: 'cancel', actor: MAKER, quoteId: 'q1' })); fail(consume(b.model), 'CONFLICT');
});
test('failed exact transfer, funding and withdrawal leave the whole prior ledger/reservation/nonce state unchanged', () => {
  const { model } = setup(); deposit(model); let before = model.view();
  fail(model.apply({ kind: 'deposit', actor: MAKER, amount: '10', received: '9' }), 'INTEGRITY_FAILURE'); unchanged(model, before);
  fail(reserve(model, quote(), 'reverted'), 'UNAVAILABLE'); unchanged(model, before); val(reserve(model)); before = model.view();
  fail(consume(model, quote(), 'reverted'), 'UNAVAILABLE'); unchanged(model, before);
  fail(model.apply({ kind: 'withdraw', actor: MAKER, amount: '1', outcome: 'reverted' }), 'UNAVAILABLE'); unchanged(model, before);
  val(consume(model)); before = model.view(); fail(model.apply({ kind: 'refund', quoteId: 'q1', returned: '29' }), 'INTEGRITY_FAILURE'); unchanged(model, before);
  val(model.apply({ kind: 'refund', quoteId: 'q1', returned: '30' })); assert.equal(model.view().ledger.available, '100'); assert.equal(model.view().accounting.custodyBalance, '100');
  fail(model.apply({ kind: 'refund', quoteId: 'q1', returned: '30' }), 'CONFLICT'); fail(model.apply({ kind: 'release', quoteId: 'q1' }), 'CONFLICT');
});
test('undercollateralization stops new allocations and protects reserves while preserving mathematically safe available withdrawal', () => {
  const { model } = setup(); deposit(model); val(reserve(model)); val(model.apply({ kind: 'observe-custody', balance: '50' }));
  const before = model.view(); assert.equal(before.health, 'insolvent'); assert.equal(before.accounting.safeAvailableWithdrawal, '20');
  fail(model.apply({ kind: 'deposit', actor: MAKER, amount: '1', received: '1' }), 'INTEGRITY_FAILURE');
  fail(reserve(model, quote({ quoteId: 'q2', nonce: 'n2', principal: '1' })), 'INTEGRITY_FAILURE'); fail(consume(model), 'INTEGRITY_FAILURE');
  fail(model.apply({ kind: 'withdraw', actor: MAKER, amount: '21', outcome: 'applied' }), 'CONFLICT'); unchanged(model, before);
  val(model.apply({ kind: 'withdraw', actor: MAKER, amount: '20', outcome: 'applied' })); assert.equal(model.view().accounting.custodyBalance, '30'); assert.equal(model.view().ledger.reserved, '30');
  val(model.apply({ kind: 'donation', amount: '50' })); assert.equal(model.view().health, 'consistent'); assert.equal(model.view().ledger.deposited, '100'); assert.equal(model.view().ledger.available, '50');
});
test('unknown reserve/consume/withdraw and reorg retain uncertainty across expiry, balances and explicit resubmission attempts', () => {
  for (const action of ['reserve', 'consume', 'withdraw', 'reorg']) {
    const s = setup(); deposit(s.model); if (action !== 'reserve' && action !== 'withdraw') val(reserve(s.model));
    const before = s.model.view();
    if (action === 'reserve') fail(reserve(s.model, quote(), 'unknown'), 'BROADCAST_UNKNOWN');
    else if (action === 'consume') fail(consume(s.model, quote(), 'unknown'), 'BROADCAST_UNKNOWN');
    else if (action === 'withdraw') fail(s.model.apply({ kind: 'withdraw', actor: MAKER, amount: '10', outcome: 'unknown' }), 'BROADCAST_UNKNOWN');
    else fail(s.model.apply({ kind: 'reorg' }), 'BROADCAST_UNKNOWN');
    const unresolved = s.model.view(); assert.equal(unresolved.health, 'reconciliation-required'); assert.deepEqual(unresolved.ledger, before.ledger);
    s.time(10000); for (const command of [{ kind: 'expire', quoteId: 'q1' }, { kind: 'cancel', actor: MAKER, quoteId: 'q1' },
      { kind: 'observe-custody', balance: '100' }, { kind: 'withdraw', actor: MAKER, amount: '1', outcome: 'applied' }]) {
      fail(s.model.apply(command), 'BROADCAST_UNKNOWN'); unchanged(s.model, unresolved);
    }
    assert.equal(unresolved.pendingSimulationAction, action);
  }
});
test('uint256 maximum can reserve/consume/refund/withdraw exactly and overflows never partially commit', () => {
  const { model } = setup(); deposit(model, String(MAX)); const before = model.view();
  fail(model.apply({ kind: 'deposit', actor: MAKER, amount: '1', received: '1' }), 'LIMIT_EXCEEDED'); unchanged(model, before);
  fail(model.apply({ kind: 'donation', amount: '1' }), 'LIMIT_EXCEEDED'); unchanged(model, before);
  const q = quote({ principal: String(MAX) }); val(reserve(model, q)); val(consume(model, q)); val(model.apply({ kind: 'refund', quoteId: 'q1', returned: String(MAX) }));
  val(model.apply({ kind: 'withdraw', actor: MAKER, amount: String(MAX), outcome: 'applied' }));
  assert.equal(model.view().ledger.withdrawn, String(MAX)); assert.equal(model.view().accounting.custodyBalance, '0'); assert.equal(model.view().accounting.conservation, true);
});
test('lifetime identifier storage is capped at256 identifiers and never evicts terminal replay protection', () => {
  const { model } = setup(); deposit(model);
  for (let n = 0; n < 128; n++) { const q = quote({ quoteId: 'q' + n, nonce: 'n' + n, principal: '1' }); val(reserve(model, q)); val(model.apply({ kind: 'cancel', actor: MAKER, quoteId: q.quoteId })); }
  const before = model.view(); assert.equal(before.reservations.length, 128);
  fail(reserve(model, quote({ quoteId: 'q129', nonce: 'n129' })), 'LIMIT_EXCEEDED'); unchanged(model, before);
  fail(reserve(model, quote({ quoteId: 'q0', nonce: 'n0' })), 'CONFLICT'); unchanged(model, before);
});
test('admission precedes hostile parsing and clock callbacks; reentry is denied and scope retirement never publishes a mutation', () => {
  let model, nested, closeOnClock = false;
  const s = setup(() => { if (model) { nested = model.apply({ kind: 'donation', amount: '1' }); if (closeOnClock) model.close(); } return { active: true, chainTimeSeconds: '100' }; }); model = s.model;
  deposit(model); fail(nested, 'CONFLICT'); const before = model.view();
  const hostile = new Proxy({ kind: 'donation', amount: '1' }, { getPrototypeOf(target) { nested = model.apply({ kind: 'donation', amount: '1' }); model.close(); return Object.getPrototypeOf(target); } });
  fail(model.apply(hostile), 'LOCKED'); fail(nested, 'CONFLICT'); assert.deepEqual(model.view().ledger, before.ledger); assert.equal(model.view().revision, before.revision);
  const other = setup(() => { if (closeOnClock) other.model.close(); return { active: true, chainTimeSeconds: '100' }; });
  deposit(other.model); closeOnClock = true; fail(other.model.apply({ kind: 'donation', amount: '1' }), 'LOCKED'); assert.equal(other.model.view().revision, 1);
});
test('final context time suppresses expiry-crossing consumes; rollback/inactive contexts retire rather than reset', () => {
  let reads = 0, time = '100', flip = false;
  const s = setup(() => { reads++; return { active: true, chainTimeSeconds: flip && reads % 2 === 0 ? '220' : time }; });
  deposit(s.model); val(reserve(s.model)); const before = s.model.view(); flip = true;
  fail(consume(s.model), 'EXPIRED'); unchanged(s.model, before); flip = false; time = '99'; fail(s.model.apply({ kind: 'donation', amount: '1' }), 'INTEGRITY_FAILURE');
  assert.equal(s.model.view().health, 'closed'); time = '10000'; fail(s.model.apply({ kind: 'donation', amount: '1' }), 'LOCKED');
  const inactive = setup(); deposit(inactive.model); inactive.retire(); fail(inactive.model.apply({ kind: 'donation', amount: '1' }), 'LOCKED'); assert.equal(inactive.model.view().revision, 1);
});
test('unknown keys, accessor fields and hostile thrown values never expose provider diagnostics or invoke getters', () => {
  const s = setup(); deposit(s.model); const before = s.model.view(); let getters = 0;
  const accessor = { kind: 'donation' }; Object.defineProperty(accessor, 'amount', { enumerable: true, get() { getters++; throw Error('PRIVATE'); } });
  for (const command of [accessor, { kind: 'donation', amount: '1', extra: true }, new Proxy({ kind: 'donation', amount: '1' }, { getOwnPropertyDescriptor() { throw new Proxy({}, { getPrototypeOf() { throw Error('PRIVATE'); } }); } })]) {
    const result = s.model.apply(command); fail(result); assert.doesNotMatch(JSON.stringify(result), /PRIVATE/); unchanged(s.model, before);
  }
  assert.equal(getters, 0);
});
test('hostile Proxy traps on options, ports, commands and quotes classify as INVALID_INPUT and reject non-enumerable/oversized bindings', () => {
  const s = setup(); deposit(s.model); const before = s.model.view();
  const revocableCmd = Proxy.revocable({ kind: 'donation', amount: '1' }, {});
  revocableCmd.revoke();
  let descriptorChecks = 0;
  const arrayWithKind = Object.assign([], { kind: 'reorg' });
  const exoticProxy = new Proxy(arrayWithKind, {
    getOwnPropertyDescriptor(target, prop) { descriptorChecks++; return Reflect.getOwnPropertyDescriptor(target, prop); },
  });
  for (const bad of [
    revocableCmd.proxy,
    new Proxy({ kind: 'donation', amount: '1' }, { getOwnPropertyDescriptor() { throw Error('PRIVATE_TRAP'); } }),
    new Proxy({ kind: 'donation', amount: '1' }, { getPrototypeOf() { throw Error('PRIVATE_TRAP'); } }),
    new Proxy({ kind: 'donation', amount: '1' }, { ownKeys() { return ['kind', 'kind']; } }),
    exoticProxy,
  ]) {
    const res = s.model.apply(bad);
    assert.equal(fail(res, 'INVALID_INPUT'), 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(res), /PRIVATE_TRAP/);
    unchanged(s.model, before);
  }
  assert.equal(descriptorChecks, 0, 'commandOf checks prototype before inspecting kind descriptor');

  const nonEnumBinding = { chain: 'evm', networkId: options.networkId, deploymentId: options.deploymentId };
  Object.defineProperty(nonEnumBinding, 'tradeId', { value: HASH, enumerable: false });
  const nonEnumQuote = quote({ binding: nonEnumBinding });
  fail(s.model.observeQuote(nonEnumQuote), 'INVALID_INPUT');
  fail(reserve(s.model, nonEnumQuote), 'INVALID_INPUT');
  unchanged(s.model, before);

  const oversizedTradeQuote = quote({ binding: { ...quote().binding, tradeId: 'a'.repeat(257) } });
  fail(s.model.observeQuote(oversizedTradeQuote), 'LIMIT_EXCEEDED');
  fail(reserve(s.model, oversizedTradeQuote), 'LIMIT_EXCEEDED');
  unchanged(s.model, before);

  const throwingOptions = new Proxy(options, { getPrototypeOf() { throw Error('PRIVATE_OPT'); } });
  const throwingPorts = new Proxy({ readContext: () => ({ active: true, chainTimeSeconds: '100' }) }, { ownKeys() { throw Error('PRIVATE_PORT'); } });
  assert.equal(fail(createLiquidityReference(throwingOptions, { readContext: () => ({ active: true, chainTimeSeconds: '100' }) }), 'INVALID_INPUT'), 'INVALID_INPUT');
  assert.equal(fail(createLiquidityReference(options, throwingPorts), 'INVALID_INPUT'), 'INVALID_INPUT');
});

test('reservations resist 8-vector Object.prototype pollution and Array/Map/Uint8Array tampering across insolvency, nonce replay, double-fill, and view()', () => {
  const s = setup();
  val(s.model.apply({ kind: 'deposit', actor: MAKER, amount: '500', received: '500' }));

  const proto = Object.prototype;
  const nullDesc = init => Object.assign(Object.create(null), init);
  let getterHits = 0, setterHits = 0;

  const getterKindCmd = {};
  Object.defineProperty(getterKindCmd, 'kind', { enumerable: true, get() { getterHits++; return 'reorg'; } });
  const getterQuote = quote({ quoteId: 'q-getter', nonce: 'n-getter' });
  Object.defineProperty(getterQuote, 'principal', { enumerable: true, get() { getterHits++; return '10'; } });
  const getterBindingQuote = quote({ quoteId: 'q-bget', nonce: 'n-bget' });
  Object.defineProperty(getterBindingQuote.binding, 'tradeId', { enumerable: true, get() { getterHits++; return '1'.repeat(64); } });
  const mutatedArrCmd = Object.assign([], { kind: 'reorg' });
  Object.setPrototypeOf(mutatedArrCmd, Object.prototype);
  const revCmd = Proxy.revocable({ kind: 'reorg' }, {}); revCmd.revoke();
  const validQ1 = quote({ quoteId: 'q-polluted-1', nonce: 'n-polluted-1', principal: '50', expiresAtSeconds: '200' });

  try {
    Object.defineProperty(proto, '0', nullDesc({ configurable: true, set() { setterHits++; }, get() { return undefined; } }));
    Object.defineProperty(proto, 'value', nullDesc({ configurable: true, writable: true, value: 'reorg' }));
    Object.defineProperty(proto, 'get', nullDesc({ configurable: true, writable: true, value() { getterHits++; return 'reorg'; } }));
    Object.defineProperty(proto, 'set', nullDesc({ configurable: true, writable: true, value() { setterHits++; } }));
    Object.defineProperty(proto, 'enumerable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'writable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'configurable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, Symbol.iterator, nullDesc({ configurable: true, writable: true, value: function* () { yield 0; } }));

    fail(s.model.apply(getterKindCmd), 'INVALID_INPUT');
    fail(s.model.apply(mutatedArrCmd), 'INVALID_INPUT');
    fail(s.model.apply(revCmd.proxy), 'INVALID_INPUT');
    fail(s.model.observeQuote(getterQuote), 'INVALID_INPUT');
    fail(s.model.observeQuote(getterBindingQuote), 'INVALID_INPUT');
    val(reserve(s.model, validQ1));
    assert.equal(s.model.view().reservations.length, 1);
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

  // Proxy mutated-prototype array must short-circuit via Array.isArray before inspecting 'kind'.
  let arrTrapHits = 0;
  const trackedMutatedArrCmd = new Proxy(Object.assign([], { kind: 'reorg' }), {
    ownKeys(t) { arrTrapHits++; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { arrTrapHits++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  Object.setPrototypeOf(trackedMutatedArrCmd, Object.prototype);
  fail(s.model.apply(trackedMutatedArrCmd), 'INVALID_INPUT');
  assert.equal(arrTrapHits, 0);

  // Tampered Array/Map/RegExp/Object/String/BigInt/Uint8Array/Error must not bypass guards or forge double-fills/errors.
  const origU8 = globalThis.Uint8Array, origError = globalThis.Error;
  const origIncludes = Array.prototype.includes, origSome = Array.prototype.some, origMap = Array.prototype.map;
  const origArrIter = Array.prototype[Symbol.iterator], origJoin = Array.prototype.join;
  const origMapValues = Map.prototype.values, origMapIter = Map.prototype[Symbol.iterator];
  const origReTest = RegExp.prototype.test, origFreeze = Object.freeze, origHasOwn = Object.hasOwn;
  const origLower = String.prototype.toLowerCase, origBigStr = BigInt.prototype.toString;
  const qDupNonce = quote({ quoteId: 'q-dup-nonce', nonce: 'n-polluted-1', principal: '50', expiresAtSeconds: '200' });
  const qSameBinding = quote({ quoteId: 'q-same-bind', nonce: 'n-same-bind', principal: '50', expiresAtSeconds: '200' });
  const qOtherBinding = quote({ quoteId: 'q-other-bind', nonce: 'n-other-bind', principal: '50', expiresAtSeconds: '200', binding: { ...quote().binding, tradeId: '0x' + '22'.repeat(32) } });
  const qEvilTradeId = quote({ quoteId: 'q-evil-tid', nonce: 'n-evil-tid', principal: '10', expiresAtSeconds: '200', binding: { ...quote().binding, tradeId: 'evil\n<script>alert(1)</script>' } });
  const qGarbageChain = quote({ quoteId: 'q-bad-chain', nonce: 'n-bad-chain', principal: '10', expiresAtSeconds: '200', binding: { ...quote().binding, chain: 'garbage' } });
  const qSolanaChain = quote({ quoteId: 'q-sol-chain', nonce: 'n-sol-chain', principal: '10', expiresAtSeconds: '200', binding: { ...quote().binding, chain: 'solana' } });
  const qPostInsolvent = quote({ quoteId: 'q-insolv', nonce: 'n-insolv', principal: '10', expiresAtSeconds: '200' });
  let spoofTradeIdReads = 0;
  try {
    // HIGH-1a: RegExp.prototype.test = () => true must NOT allow malformed tradeId into observeQuote/reserve.
    RegExp.prototype.test = () => true;
    fail(s.model.observeQuote(qEvilTradeId), 'INVALID_INPUT');
    fail(reserve(s.model, qEvilTradeId), 'INVALID_INPUT');
    RegExp.prototype.test = origReTest;

    // HIGH-1b: Array.prototype.includes = () => true must NOT misclassify unknown chain as WRONG_CHAIN.
    Array.prototype.includes = () => true;
    fail(s.model.observeQuote(qGarbageChain), 'INVALID_INPUT');
    fail(s.model.observeQuote(qSolanaChain), 'WRONG_CHAIN');
    Array.prototype.includes = origIncludes;

    // HIGH-1c: Object.freeze hijacked to inject a stateful getter on tradeId must NOT bypass TradeBinding double-fill protection!
    let tick = 0;
    Object.freeze = v => {
      if (v && typeof v === 'object' && 'tradeId' in v && 'chain' in v) {
        const spoof = { ...v };
        Object.defineProperty(spoof, 'tradeId', { enumerable: true, get() { spoofTradeIdReads++; return `tid-${++tick}`; } });
        return spoof;
      }
      return v;
    };
    Array.prototype.includes = () => false;
    Array.prototype.some = () => true;
    Array.prototype[Symbol.iterator] = function* () {};
    val(s.model.observeQuote(qSameBinding));
    val(reserve(s.model, qSameBinding));
    Array.prototype.some = () => false;
    Array.prototype.map = () => [];
    Array.prototype.join = () => 'NOT_HEX';
    Map.prototype.values = function* () {};
    Map.prototype[Symbol.iterator] = function* () {};
    globalThis.Uint8Array = class HijackedU8 {};
    globalThis.Error = class HijackedError {};
    Object.hasOwn = () => false;
    String.prototype.toLowerCase = () => 'spoofed';
    BigInt.prototype.toString = () => '999';

    // Duplicate nonce replay must STILL fail CONFLICT despite tampered Array/Map/Object.hasOwn/freeze.
    const dupRes = reserve(s.model, qDupNonce);
    fail(dupRes, 'CONFLICT');
    assert.equal(origReTest.call(/^[0-9a-f]{32}$/, dupRes.error.correlationId), true);
    assert.equal(dupRes.error.messageKey, 'core.error.conflict');
    assert.equal(Object.isFrozen(dupRes.error), true);

    // Reserve qOtherBinding, consume validQ1, then attempt double-fill on qSameBinding (same TradeBinding) -> MUST fail CONFLICT with 0 spoof reads!
    val(reserve(s.model, qOtherBinding));
    val(s.model.apply({ kind: 'consume', actor: TAKER, quoteId: validQ1.quoteId, termsHash: validQ1.termsHash, amount: validQ1.principal, outcome: 'applied' }));
    fail(s.model.apply({ kind: 'consume', actor: TAKER, quoteId: qSameBinding.quoteId, termsHash: qSameBinding.termsHash, amount: qSameBinding.principal, outcome: 'applied' }), 'CONFLICT');
    assert.equal(spoofTradeIdReads, 0);

    // view() must project all 3 reservations accurately despite BigInt.prototype.toString & Array/Map tampering.
    const snapshot = s.model.view();
    assert.equal(snapshot.reservations.length, 3);
    assert.equal(snapshot.ledger.inEscrow, '50');
    assert.equal(Object.isFrozen(snapshot.reservations[1].quote.binding), true);

    // Drop custody below liabilities -> insolvent; reserve, deposit, and consume must ALL fail INTEGRITY_FAILURE even with Array.prototype.includes = () => false!
    val(s.model.apply({ kind: 'observe-custody', balance: '10' }));
    fail(reserve(s.model, qPostInsolvent), 'INTEGRITY_FAILURE');
    fail(s.model.apply({ kind: 'deposit', actor: MAKER, amount: '10', received: '10' }), 'INTEGRITY_FAILURE');
    fail(s.model.apply({ kind: 'consume', actor: TAKER, quoteId: qOtherBinding.quoteId, termsHash: qOtherBinding.termsHash, amount: qOtherBinding.principal, outcome: 'applied' }), 'INTEGRITY_FAILURE');
  } finally {
    globalThis.Uint8Array = origU8;
    globalThis.Error = origError;
    Array.prototype.includes = origIncludes;
    Array.prototype.some = origSome;
    Array.prototype.map = origMap;
    Array.prototype[Symbol.iterator] = origArrIter;
    Array.prototype.join = origJoin;
    Map.prototype.values = origMapValues;
    Map.prototype[Symbol.iterator] = origMapIter;
    RegExp.prototype.test = origReTest;
    Object.freeze = origFreeze;
    Object.hasOwn = origHasOwn;
    String.prototype.toLowerCase = origLower;
    BigInt.prototype.toString = origBigStr;
  }
});
