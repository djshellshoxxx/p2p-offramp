import test from 'node:test';
import assert from 'node:assert/strict';
import { solanaPayoutBlock } from '../src/compose.ts';
import { decodeBase64 } from '../src/codec.ts';
import { planPayout, readNativeRecipient, readTrustedSnapshot, compilePlan, verifyPlanMessage } from '../src/plan.ts';
import { SolanaChainReader } from '../src/reader.ts';
import { BUYER, connected, SELLER, setupClient } from './lifecycle-support.mjs';
import { account, ata, error, makeRegistry, MINT, ok, RENT, rentBytes, request, RENT_MIN, SYSTEM, SYSVAR } from './support.mjs';

// Rent for a data-less wallet under the fixture's Rent sysvar (6960 lamports per byte, threshold 1.0).
const WALLET_RENT = 128 * 6960;
const SMALL = 500_000;
const NO_BYTES = new Uint8Array(0);
const outcomes = [[1, BUYER, 'released'], [2, SELLER, 'refunded']];

function fixture(t, { state = 1, amount = SMALL, ...options } = {}) {
  const env = setupClient('native', { termsChanges: { amountBaseUnits: String(amount) },
    clusterOptions: { world: { escrow: { state } } }, ...options });
  t.after(() => env.client.dispose());
  const wallet = (pair, lamports, o = {}) =>
    env.cluster.world.accounts.set(pair.address, account(o.data ?? NO_BYTES, SYSTEM, { ...o, lamports }));
  const untouched = () => {
    assert.equal(env.walletFake.calls.sign.length, 0);
    assert.deepEqual(env.journalFake.writes, []);
    assert.equal(env.cluster.sendCalls.length, 0);
  };
  return { ...env, wallet, untouched };
}
const shortfall = (recipient, lamports, minimum = WALLET_RENT) => ({ reason: 'recipient-rent-shortfall',
  recipient: recipient.address, shortfallLamports: String(lamports), rentExemptMinimum: String(minimum) });
function refused(result, block) {
  error(result, 'LIMIT_EXCEEDED');
  assert.deepEqual(solanaPayoutBlock(result.error), block);
}

test('an empty recipient is refused with the exact shortfall before any intent, signature or send', async t => {
  for (const [state, recipient] of outcomes) for (const role of ['seller', 'buyer']) {
    const env = fixture(t, { state }), session = await connected(env, role);
    const block = shortfall(recipient, WALLET_RENT - SMALL);
    refused(await env.client.payout(env.trade, session), block);
    refused(await env.client.prepare(env.trade, session, 'payout'), block);
    // No caller limit buys a recipient top-up: the message shape has none.
    refused(await env.client.payout(env.trade, session, { maxRentTopUpLamports: '18446744073709551615' }), block);
    env.untouched();
    env.wallet(recipient, WALLET_RENT);
    assert.equal(ok(await env.client.payout(env.trade, session)).state, 'sent');
    assert.equal(env.walletFake.calls.sign.length, 1);
    assert.equal(env.cluster.sendCalls.length, 1);
  }
});

test('the rent boundary is exact, and scales with the recipient account size', async t => {
  for (const [state, recipient] of outcomes) for (const size of [0, 80]) {
    const minimum = (128 + size) * 6960, data = new Uint8Array(size);
    const env = fixture(t, { state }), session = await connected(env, 'seller');
    env.wallet(recipient, minimum - SMALL - 1, { data });
    refused(await env.client.prepare(env.trade, session, 'payout'), shortfall(recipient, 1, minimum));
    env.untouched();
    env.wallet(recipient, minimum - SMALL, { data });
    const prepared = ok(await env.client.prepare(env.trade, session, 'payout'));
    assert.equal(prepared.shape.rentTopUpLamports, null);
  }
});

test('an executable recipient is refused whatever its balance', async t => {
  for (const [state, recipient] of outcomes) {
    const env = fixture(t, { state, amount: 500_000_000 }), session = await connected(env, 'buyer');
    env.wallet(recipient, 10_000_000_000, { executable: true });
    const block = { reason: 'recipient-executable', recipient: recipient.address };
    refused(await env.client.payout(env.trade, session), block);
    refused(await env.client.prepare(env.trade, session, 'payout'), block);
    env.untouched();
  }
});

test('only the stored recipient decides: an empty or executable counterparty does not matter', async t => {
  for (const [state, recipient] of outcomes) {
    const env = fixture(t, { state }), other = recipient === BUYER ? SELLER : BUYER;
    env.wallet(recipient, WALLET_RENT);
    env.wallet(other, 1, { executable: true });
    assert.equal(ok(await env.client.payout(env.trade, await connected(env, 'seller'))).state, 'sent');
  }
});

test('a recipient drained after review is refused before the wallet opens, and pays out once funded', async t => {
  for (const [state, recipient] of outcomes) {
    const env = fixture(t, { state }), session = await connected(env, 'buyer');
    env.wallet(recipient, WALLET_RENT);
    const prepared = ok(await env.client.prepare(env.trade, session, 'payout'));
    env.cluster.world.accounts.delete(recipient.address);
    refused(await env.client.confirm(prepared, session), shortfall(recipient, WALLET_RENT - SMALL));
    assert.equal(env.walletFake.calls.sign.length, 0);
    assert.equal(env.cluster.sendCalls.length, 0);
    assert.deepEqual(env.journalFake.records(env.binding).map(record => record.state), ['cancelled']);
    env.wallet(recipient, WALLET_RENT);
    assert.equal(ok(await env.client.payout(env.trade, session)).state, 'sent');
  }
});

test('a recipient drained while the wallet is open is caught after signing: no marker and no send', async t => {
  for (const direct of [false, true]) {
    const env = fixture(t), session = await connected(env, 'buyer');
    env.wallet(BUYER, WALLET_RENT);
    const feature = env.walletFake.wallet.features['solana:signTransaction'], original = feature.signTransaction;
    feature.signTransaction = async (...inputs) => {
      const signed = await original(...inputs);
      env.cluster.world.accounts.delete(BUYER.address);
      return signed;
    };
    const result = direct ? await env.client.payout(env.trade, session)
      : await env.client.confirm(ok(await env.client.prepare(env.trade, session, 'payout')), session);
    refused(result, shortfall(BUYER, WALLET_RENT - SMALL));
    assert.equal(env.walletFake.calls.sign.length, 1);
    assert.equal(env.cluster.sendCalls.length, 0);
    const [record] = env.journalFake.records(env.binding);
    assert.equal(record.state, 'signed', 'the signature stays on record until expiry is proven');
    assert.equal(record.sendMarkedAt, null);
  }
});

test('an unreadable recipient fails closed, without a payout reason or any prompt', async t => {
  const malformed = { ...account(NO_BYTES, SYSTEM), space: 7 };
  const offline = input => { if (input.method === 'getMultipleAccounts') throw Error('SECRET provider detail'); };
  for (const [handle, entry, code] of [
    [offline, null, 'UNAVAILABLE'],
    [undefined, malformed, 'INTEGRITY_FAILURE'],
  ]) {
    const env = fixture(t), session = await connected(env, 'buyer');
    env.cluster.handle = handle;
    if (entry) env.cluster.world.accounts.set(BUYER.address, entry);
    for (const result of [await env.client.payout(env.trade, session),
      await env.client.prepare(env.trade, session, 'payout')]) {
      error(result, code);
      assert.equal(solanaPayoutBlock(result.error), null);
    }
    env.untouched();
    env.cluster.handle = undefined;
    env.wallet(BUYER, WALLET_RENT);
    assert.equal(ok(await env.client.payout(env.trade, session)).state, 'sent');
  }
});

test('an unreadable or oversized counterparty never blocks the payout of the other party', async t => {
  const REPLY_LIMIT = 2 * 1024 * 1024; // The browser transport refuses a larger JSON-RPC reply.
  const limited = cluster => input => {
    if (input.method !== 'getMultipleAccounts') return undefined;
    const accounts = input.params[0].map(key => cluster.world.accounts.get(key) ?? null);
    if (JSON.stringify(accounts).length > REPLY_LIMIT) throw Error('RPC_UNAVAILABLE');
    return undefined;
  };
  for (const [state, recipient] of outcomes) for (const role of ['seller', 'buyer']) for (const short of [0, 1000]) {
    for (const entry of [account(new Uint8Array(1_600_000), SYSTEM, { lamports: 20_000_000_000 }),
      { ...account(NO_BYTES, SYSTEM), space: 7 }]) {
      const env = fixture(t, { state }), session = await connected(env, role);
      const other = recipient === BUYER ? SELLER : BUYER, options = { maxRentTopUpLamports: String(short) };
      env.cluster.setEscrow({ state }, SMALL + RENT_MIN - short);
      env.cluster.world.accounts.set(other.address, entry);
      env.cluster.handle = limited(env.cluster);
      // The recipient itself is still checked, so an unpayable one stays refused.
      refused(await env.client.prepare(env.trade, session, 'payout', options),
        shortfall(recipient, WALLET_RENT - SMALL));
      env.untouched();
      env.wallet(recipient, WALLET_RENT);
      const prepared = ok(await env.client.prepare(env.trade, session, 'payout', options));
      assert.equal(prepared.shape.rentTopUpLamports, short === 0 ? null : String(short));
      assert.equal(ok(await env.client.confirm(prepared, session)).state, 'sent');
      assert.equal(env.cluster.sendCalls.length, 1);
      const reads = env.cluster.calls.filter(call => call.method === 'getMultipleAccounts');
      assert.equal(reads.some(call => call.params[0].includes(other.address)), false);
      assert.equal(reads.some(call => call.params[0].includes(recipient.address)), true);
    }
  }
});

test('release and refund never read or wait for a payout recipient', async t => {
  for (const action of ['release', 'refund']) for (const direct of [true, false]) {
    const env = fixture(t, { state: 0 }), session = await connected(env, 'seller');
    const unreadable = { ...account(NO_BYTES, SYSTEM), space: 7 };
    env.cluster.world.accounts.set(BUYER.address, unreadable);
    env.cluster.world.accounts.set(SELLER.address, unreadable);
    if (action === 'refund') env.cluster.advance(1, Number(env.terms.escrowExpirySeconds) - env.cluster.time);
    const sent = direct ? await env.client[action](env.trade, session)
      : await env.client.confirm(ok(await env.client.prepare(env.trade, session, action)), session);
    assert.equal(ok(sent).state, 'sent');
    for (const call of env.cluster.calls.filter(entry => entry.method === 'getMultipleAccounts')) {
      assert.equal(call.params[0].includes(BUYER.address), false);
      assert.equal(call.params[0].includes(SELLER.address), false);
    }
  }
});

test('an escrow rent shortfall does not hide a recipient that cannot be paid', async t => {
  for (const [state, recipient] of outcomes) {
    const env = fixture(t, { state }), session = await connected(env, 'seller');
    env.cluster.setEscrow({ state }, SMALL + RENT_MIN - 1000);
    const options = { maxRentTopUpLamports: '1000' };
    refused(await env.client.payout(env.trade, session, options), shortfall(recipient, WALLET_RENT - SMALL));
    env.wallet(recipient, 10_000_000, { executable: true });
    refused(await env.client.prepare(env.trade, session, 'payout', options),
      { reason: 'recipient-executable', recipient: recipient.address });
    env.untouched();
    env.wallet(recipient, WALLET_RENT);
    // The caller's own top-up limit keeps its earlier meaning and carries no recipient reason.
    const capped = await env.client.payout(env.trade, session);
    error(capped, 'LIMIT_EXCEEDED');
    assert.equal(solanaPayoutBlock(capped.error), null);
    const prepared = ok(await env.client.prepare(env.trade, session, 'payout', options));
    assert.equal(prepared.shape.rentTopUpLamports, '1000');
    assert.equal(ok(await env.client.confirm(prepared, session)).state, 'sent');
  }
});

test('payout message bytes are the ones the planner compiled before this check', async t => {
  for (const [state, recipient, outcome] of outcomes) {
    const env = fixture(t, { state });
    env.wallet(recipient, WALLET_RENT);
    const prepared = ok(await env.client.prepare(env.trade, await connected(env, 'buyer'), 'payout'));
    const reader = new SolanaChainReader({ rpc: env.cluster.rpc, registry: makeRegistry(), now: () => 1 });
    const snapshot = ok(await readTrustedSnapshot(reader, env.trade, request()));
    const message = decodeBase64(prepared.message, 1644);
    assert.deepEqual(message, compilePlan(ok(planPayout(env.trade, snapshot, 'buyer')), prepared.blockhash));
    assert.deepEqual(verifyPlanMessage(env.trade, 'payout', outcome, BUYER.address, message),
      { action: 'payout', outcome, createAta: false, rentTopUpLamports: null });
  }
});

test('recipient advice is available before funding, gates nothing and touches neither journal nor wallet', async t => {
  const env = fixture(t, { clusterOptions: { absent: true } }), session = await connected(env, 'seller');
  const buyer = shortfall(BUYER, WALLET_RENT - SMALL);
  env.wallet(SELLER, WALLET_RENT);
  assert.deepEqual(ok(await env.client.payoutRecipients(env.trade)), { buyer, seller: null });
  env.untouched();
  assert.equal(ok(await env.client.prepareFunding(env.trade, session)).action, 'fund');
  env.wallet(BUYER, WALLET_RENT);
  assert.deepEqual(ok(await env.client.payoutRecipients(env.trade)), { buyer: null, seller: null });
  env.cluster.setEscrow({ state: 1, paid: 1 });
  env.cluster.world.accounts.delete(BUYER.address);
  assert.deepEqual(ok(await env.client.payoutRecipients(env.trade)), { buyer: null, seller: null });
  const spl = setupClient('spl');
  t.after(() => spl.client.dispose());
  error(await spl.client.payoutRecipients(spl.trade), 'INVALID_INPUT');
});

test('recipient advice looks past an escrow rent shortfall, and unknown rent is a failure, never a clear answer', async t => {
  for (const [state] of outcomes) {
    const env = fixture(t, { state });
    env.cluster.setEscrow({ state }, SMALL + RENT_MIN - 1000);
    env.wallet(SELLER, WALLET_RENT);
    assert.deepEqual(ok(await env.client.payoutRecipients(env.trade)),
      { buyer: shortfall(BUYER, WALLET_RENT - SMALL), seller: null });
    env.wallet(BUYER, WALLET_RENT, { executable: true });
    assert.deepEqual(ok(await env.client.payoutRecipients(env.trade)),
      { buyer: { reason: 'recipient-executable', recipient: BUYER.address }, seller: null });
    env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
    error(await env.client.payoutRecipients(env.trade), 'CONFLICT');
    env.untouched();
  }
});

test('the single recipient read refuses a token trade before any request', async t => {
  const env = setupClient('spl', { clusterOptions: { world: { escrow: { state: 1 } } } });
  t.after(() => env.client.dispose());
  const reader = new SolanaChainReader({ rpc: env.cluster.rpc, registry: makeRegistry(), now: () => 1 });
  const snapshot = ok(await readTrustedSnapshot(reader, env.trade, request())), reads = env.cluster.calls.length;
  await assert.rejects(readNativeRecipient(reader, env.trade, snapshot, 'buyer', request()), { code: 'INVALID_INPUT' });
  assert.equal(env.cluster.calls.length, reads);
});

test('SPL payouts keep the ordinary snapshot read', async t => {
  const env = setupClient('spl', { clusterOptions: { world: { escrow: { state: 1 } } } });
  t.after(() => env.client.dispose());
  assert.equal(ok(await env.client.payout(env.trade, await connected(env, 'buyer'))).state, 'sent');
  const destination = ata(BUYER.address, MINT);
  assert.equal(env.cluster.calls.some(call =>
    call.method === 'getMultipleAccounts' && call.params[0].includes(destination)), false);
});

test('a refusal reason belongs to the exact error object and cannot be supplied by a caller', async t => {
  const env = fixture(t), result = await env.client.payout(env.trade, await connected(env, 'buyer'));
  assert.deepEqual(Object.keys(result.error).sort(),
    ['action', 'code', 'correlationId', 'messageKey', 'retryable'], 'the public error shape is unchanged');
  assert.equal(Object.isFrozen(solanaPayoutBlock(result.error)), true);
  for (const other of [structuredClone(result.error), { ...result.error }, null, undefined, 'x']) {
    assert.equal(solanaPayoutBlock(other), null);
  }
});
