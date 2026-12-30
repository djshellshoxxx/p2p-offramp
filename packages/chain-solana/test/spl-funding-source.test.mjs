// L10-1: the unwired, advisory SPL funding-source assessor. Nothing in the product imports it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as facade from '../localnet.ts';
import { bindSolanaTrade } from '../src/bind.ts';
import { buildFundSpl } from '../src/instructions.ts';
import { compilePlan, planFund, readTrustedSnapshot } from '../src/plan.ts';
import { SolanaChainReader } from '../src/reader.ts';
import { assessSplFundingSource } from '../src/spl-funding-source.ts';
import { BUYER, makeCluster, MARGINS, SELLER } from './lifecycle-support.mjs';
import {
  ata, bindingOf, error, key, makeRegistry, makeTerms, MINT, ok, request, shaHex, SPL_2022_PROGRAM, SPL_PROGRAM, SYSTEM,
  tokenBytes, u32, WSOL,
} from './support.mjs';

const bind = (kind = 'spl', changes = {}) => {
  const terms = makeTerms(kind, { seller: SELLER.address, buyer: BUYER.address, ...changes });
  return ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
};
const TRADE = bind(), AMOUNT = BigInt(TRADE.terms.amountBaseUnits);
const SOURCE = ata(SELLER.address, MINT);
const bytesOf = (changes = {}) => tokenBytes({ owner: SELLER.address, amount: AMOUNT, ...changes });
const shallow = (data, changes = {}) => ({
  owner: SPL_PROGRAM, executable: false, lamports: 2_039_280, dataLength: data.length, data, ...changes,
});
const read = (account, address = SOURCE) => ({ address, account });
const token = (changes = {}) => read(shallow(bytesOf(changes)));
const NOT_ASSESSED = ['mint-freeze-authority-policy', 'client-deadline-margin'];
const blocked = (reason, source = SOURCE) => ({ kind: 'blocked', source, reason, notAssessed: NOT_ASSESSED });
const ready = (source = SOURCE) => ({ kind: 'ready', source, notAssessed: NOT_ASSESSED });
const assess = (input, trade = TRADE) => ok(assessSplFundingSource(trade, input));

test('each-source-restriction-has-one-named-blocker', () => {
  const full = bytesOf();
  const table = [
    ['source-absent', read(null)],
    ['source-not-spl-token', read(shallow(full, { owner: SPL_2022_PROGRAM }))],
    ['source-not-spl-token', read(shallow(full, { owner: SPL_2022_PROGRAM, data: null }))],
    ['source-not-spl-token', read(shallow(new Uint8Array(182), { owner: SPL_2022_PROGRAM }))],
    ['source-not-spl-token', read(shallow(full, { owner: key('other-program') }))],
    ['source-not-spl-token', read(shallow(full, { executable: true }))],
    ['source-not-spl-token', read(shallow(new Uint8Array(82)))],
    ['source-not-spl-token', read(shallow(new Uint8Array(355)))],
    ['source-not-spl-token', read(shallow(new Uint8Array(0), { owner: SYSTEM }))],
    ['source-uninitialized', token({ state: 0 })],
    ['source-uninitialized', read(shallow(new Uint8Array(165)))],
    ['source-wrong-mint', token({ mint: key('other-mint') })],
    ['source-wrong-mint', token({ mint: WSOL, isNative: 1 })],
    ['source-wrong-authority', token({ owner: BUYER.address })],
    ['source-wrong-authority', token({ owner: TRADE.escrow.address })],
    ['source-frozen', token({ state: 2 })],
    ['source-delegated', token({ delegate: 1, delegated: 1 })],
    ['source-delegated', token({ delegate: 1 })],
    ['source-delegated', token({ delegated: 1 })],
    ['source-insufficient-balance', token({ amount: 0 })],
  ];
  for (const [reason, input] of table) assert.deepEqual(assess(input), blocked(reason), reason);
});

test('blocker-precedence-is-fixed', () => {
  // Every entry carries its own defect and all later ones, so only the first one may be reported.
  const defects = [
    ['source-uninitialized', { state: 0 }],
    ['source-wrong-mint', { mint: key('other-mint') }],
    ['source-wrong-authority', { owner: key('stranger') }],
    ['source-frozen', { state: 2 }],
    ['source-delegated', { delegate: 1, delegated: 9 }],
    ['source-insufficient-balance', { amount: 0 }],
  ];
  defects.forEach(([reason], index) => {
    const changes = Object.assign({}, ...defects.slice(index).map(([, change]) => change).reverse());
    assert.deepEqual(assess(token(changes)), blocked(reason), reason);
  });
  const worst = tokenBytes({ owner: key('stranger'), mint: key('other-mint'), state: 0, delegate: 1 });
  assert.deepEqual(assess(read(shallow(worst, { owner: SPL_2022_PROGRAM }))), blocked('source-not-spl-token'));
});

test('balance-boundary-is-exact-u64', () => {
  assert.deepEqual(assess(token({ amount: AMOUNT })), ready());
  assert.deepEqual(assess(token({ amount: AMOUNT + 1n })), ready());
  assert.deepEqual(assess(token({ amount: AMOUNT - 1n })), blocked('source-insufficient-balance'));
  const max = (1n << 64n) - 1n, trade = bind('spl', { amountBaseUnits: String(max) });
  assert.deepEqual(assess(token({ amount: max }), trade), ready());
  assert.deepEqual(assess(token({ amount: max - 1n }), trade), blocked('source-insufficient-balance'));
});

test('seller-owned-non-ata-override-is-allowed-as-in-the-program', () => {
  const other = key('seller-auxiliary-token-account');
  assert.notEqual(other, SOURCE);
  assert.deepEqual(assess(read(shallow(bytesOf()), other)), ready(other));
  assert.deepEqual(assess(read(null, other)), blocked('source-absent', other));
  // The canonical ATA address gives no pass once its authority was reassigned.
  assert.deepEqual(assess(token({ owner: key('new-owner') })), blocked('source-wrong-authority'));
  // fund.rs does not restrict a close authority on the source.
  assert.deepEqual(assess(token({ close: 1 })), ready());
});

test('addresses-the-funding-builder-refuses-are-never-ready', () => {
  for (const address of [TRADE.escrow.address, TRADE.vault.address, TRADE.terms.mint]) {
    error(buildFundSpl(TRADE, address), 'INVALID_INPUT');
    for (const account of [shallow(bytesOf()), null]) {
      error(assessSplFundingSource(TRADE, read(account, address)), 'INVALID_INPUT');
    }
  }
});

test('token-account-without-lamports-cannot-exist', () => {
  error(assessSplFundingSource(TRADE, read(shallow(bytesOf(), { lamports: 0 }))), 'INTEGRITY_FAILURE');
  // Rent is not judged here: any funded read is assessed on its token fields alone.
  assert.deepEqual(assess(read(shallow(bytesOf(), { lamports: 1 }))), ready());
});

test('impossible-token-bytes-are-errors-not-advice', () => {
  for (const changes of [{ state: 3 }, { state: 255 }, { delegate: 2 }, { isNative: 2 }, { close: 2 }]) {
    error(assessSplFundingSource(TRADE, token(changes)), 'INTEGRITY_FAILURE');
  }
  error(assessSplFundingSource(TRADE, token({ isNative: 1 })), 'INTEGRITY_FAILURE');
});

test('only-a-bound-spl-trade-is-assessed', () => {
  for (const trade of [null, undefined, 'SECRET', {}, { ...TRADE }, structuredClone(TRADE), new Proxy(TRADE, {}),
    TRADE.terms, bind('native')]) error(assessSplFundingSource(trade, token()), 'INVALID_INPUT');
});

test('malformed-reads-are-refused', () => {
  const good = shallow(bytesOf());
  const accounts = [
    undefined, 0, 'SECRET', [], new Map(), {}, { ...good, extra: 1 }, { ...good, [Symbol('x')]: 1 },
    { ...good, owner: 'SECRET' }, { ...good, owner: `${SPL_PROGRAM} ` }, { ...good, owner: null },
    { ...good, executable: 0 }, { ...good, lamports: -1 }, { ...good, lamports: 1.5 }, { ...good, lamports: '1' },
    { ...good, dataLength: 164 }, { ...good, dataLength: -1 }, { ...good, dataLength: NaN },
    { ...good, dataLength: '165' }, { ...good, data: undefined }, { ...good, data: [...good.data] },
    { ...good, data: good.data.buffer }, { ...good, data: new Int8Array(good.data) },
    { ...good, data: good.data.subarray(1) }, { ...good, data: new Proxy(good.data, {}) },
    { ...good, data: Object.create(Uint8Array.prototype) },
    // Token bytes the caller did not supply are missing evidence, never a finding about the account.
    { ...good, data: null },
    Object.assign(Object.create({ inherited: 1 }), good),
  ];
  accounts.forEach((account, index) => {
    const result = assessSplFundingSource(TRADE, read(account));
    assert.equal(result.ok, false, `account ${index}`);
    error(result, 'INVALID_INPUT');
  });
  const { owner, ...missing } = good;
  assert.equal(owner, SPL_PROGRAM);
  error(assessSplFundingSource(TRADE, read(missing)), 'INVALID_INPUT');
  for (const input of [null, undefined, [], 'SECRET', {}, { address: SOURCE }, { account: good },
    read(good, 'SECRET'), read(good, `1${SOURCE}`), read(good, null), read(good, [SOURCE])]) {
    error(assessSplFundingSource(TRADE, input), 'INVALID_INPUT');
  }
});

test('open-owner-policies-are-refused-as-inputs-never-defaulted', () => {
  for (const extra of [{ submitMarginSeconds: '60' }, { freezeAuthority: null }, { freezeAuthorityPermits: [] }]) {
    error(assessSplFundingSource(TRADE, { ...token(), ...extra }), 'INVALID_INPUT');
  }
});

test('accessors-are-never-evaluated-and-hostile-objects-fail-closed', () => {
  let touched = 0;
  const getter = value => ({ enumerable: true, configurable: true, get() { touched++; return value; } });
  const good = shallow(bytesOf());
  for (const name of Object.keys(good)) {
    const account = Object.defineProperty({ ...good }, name, getter(good[name]));
    error(assessSplFundingSource(TRADE, read(account)), 'INVALID_INPUT');
  }
  for (const [name, value] of Object.entries(read(good))) {
    error(assessSplFundingSource(TRADE, Object.defineProperty(read(good), name, getter(value))), 'INVALID_INPUT');
  }
  assert.equal(touched, 0);
  const hostile = new Proxy({}, new Proxy({}, { get() { throw Error('SECRET trap'); } }));
  error(assessSplFundingSource(TRADE, hostile), 'INVALID_INPUT');
  error(assessSplFundingSource(TRADE, read(hostile)), 'INVALID_INPUT');
  error(assessSplFundingSource(hostile, token()), 'INVALID_INPUT');
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  error(assessSplFundingSource(TRADE, proxy), 'INVALID_INPUT');
  // Own properties that shadow the typed-array API cannot disguise the bytes.
  const forged = bytesOf({ amount: 0 });
  Object.defineProperty(forged, 'subarray', { value: () => { touched++; return bytesOf(); } });
  Object.defineProperty(forged, 'length', { value: 165 });
  assert.deepEqual(assess(read(shallow(forged, { dataLength: 165 }))), blocked('source-insufficient-balance'));
  assert.equal(touched, 0);
});

test('pure: inputs unchanged, result frozen and detached', () => {
  const input = token(), before = structuredClone(input), first = assess(input);
  assert.deepEqual(input, before);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.notAssessed));
  assert.deepEqual(assess(input), first);
  input.account.data.set(u32(1), 72);
  assert.deepEqual(first, ready(), 'an earlier result is not a live view');
  assert.deepEqual(assess(input), blocked('source-delegated'), 'a later read is judged on its own');
});

test('prepared-funding-bytes-are-unchanged-and-ignore-the-assessor', async () => {
  const cluster = makeCluster(TRADE.terms, { absent: true });
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry: makeRegistry(), now: () => 7 });
  const snapshot = ok(await readTrustedSnapshot(reader, TRADE, request()));
  const message = options =>
    shaHex(compilePlan(ok(planFund(TRADE, snapshot, 'seller', MARGINS, options)), key('plan-blockhash')));
  const other = key('seller-auxiliary-token-account'), before = [message(), message({ sellerTokenAccount: other })];
  assert.deepEqual(assess(read(null)), blocked('source-absent'));
  assert.deepEqual(assess(read(shallow(bytesOf({ state: 2 })), other)), blocked('source-frozen', other));
  assert.deepEqual([message(), message({ sellerTokenAccount: other })], before);
  // Captured from the planner at the lane base, before the assessor existed.
  assert.deepEqual(before, [
    '779da1ff022c9fbea0efce031be1897b59452acebd96dadfe32b9b99410469aa',
    '5a9414ae4309fe13bb37a658b69b75679842dac9bd20098f70486c5ae16e1183',
  ]);
});

test('assessor-is-unwired', () => {
  assert.ok(!Object.keys(facade).some(name => /fundingsource/i.test(name)));
  const root = new URL('../../../', import.meta.url), own = 'packages/chain-solana/src/spl-funding-source.ts';
  const product = ['packages/', 'apps/'].flatMap(top => readdirSync(new URL(top, root), { recursive: true })
    .map(name => top + name.replaceAll('\\', '/')))
    .filter(name => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) && name !== own &&
      !/(?:^|\/)(?:node_modules|dist|tests?)\/|\.test\.[^/]+$/.test(name));
  for (const known of ['packages/chain-solana/localnet.ts', 'packages/chain-solana/src/plan.ts',
    'packages/exchange/index.ts', 'apps/web/src/solana-localnet/controller.ts']) {
    assert.ok(product.includes(known), known);
  }
  assert.ok(product.length > 300);
  for (const name of product) {
    assert.doesNotMatch(readFileSync(new URL(name, root), 'utf8'), /spl-funding-source|SplFundingSource/, name);
  }
});
