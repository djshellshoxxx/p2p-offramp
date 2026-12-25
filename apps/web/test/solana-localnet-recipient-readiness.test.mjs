import test from 'node:test';
import assert from 'node:assert/strict';
import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import { createRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { BUYER, makeCluster, SELLER } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { account, makeTerms, SYSTEM } from '../../../packages/chain-solana/test/support.mjs';
import { fixture, success, value } from './solana-funding-flow-support.mjs';
import { mounted, nodes, words, helpers } from './solana-funding-flow-ui-support.mjs';

const WALLET_RENT = 128 * 6960, SMALL = 500_000;
const shortfall = pair => ({ reason: 'recipient-rent-shortfall', recipient: pair.address,
  shortfallLamports: String(WALLET_RENT - SMALL), rentExemptMinimum: String(WALLET_RENT) });

async function settled(t, { role = 'buyer', state = 1 } = {}) {
  const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address, amountBaseUnits: String(SMALL) });
  const f = await fixture(t, { terms, cluster: makeCluster(terms, { world: { escrow: { state } } }) });
  const document = value(createRecoveryDocument(f.env.trade)), tradeId = document.termsHash;
  success(await f.controller.dispatch({ type: 'recovery.import', text: JSON.stringify(document), role }));
  success(await acknowledgeAndConnect(f.controller, { tradeId }));
  const { world, sent } = f.env.cluster, { sign } = f.env.walletFake.calls;
  return { ...f, sent, sign, trade: () => f.controller.snapshot().trades[0],
    fund: (pair, options) => world.accounts.set(pair.address, account(new Uint8Array(0), SYSTEM, { lamports: WALLET_RENT, ...options })),
    drain: pair => world.accounts.delete(pair.address),
    prepare: (extra = {}) => f.controller.dispatch({ type: 'review.prepare', tradeId, action: 'payout', ...extra }) };
}

test('payout review for an unpayable recipient is refused with exact lamports, an open profile and no prompt', async t => {
  for (const [state, recipient] of [[1, BUYER], [2, SELLER]]) for (const role of ['seller', 'buyer']) {
    const f = await settled(t, { role, state });
    assert.equal(f.trade().payoutRecipientBlock, null, 'nothing is claimed before a payout review');
    const refused = await f.prepare();
    assert.equal(refused.ok, false); assert.equal(refused.code, 'PAYOUT_RECIPIENT_RENT_SHORTFALL');
    assert.equal(refused.snapshot.profileId, f.id, 'a refusal never locks the profile');
    assert.equal(refused.snapshot.review, null);
    assert.deepEqual(refused.snapshot.trades[0].payoutRecipientBlock, shortfall(recipient));
    assert.deepEqual(f.trade().intents, []); assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
    assert.equal(f.trade().canPayout, true, 'the same explicit review stays reachable after the wallet is funded');
    f.fund(recipient);
    const prepared = success(await f.prepare());
    assert.equal(prepared.snapshot.trades[0].payoutRecipientBlock, null);
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prepared.snapshot.review.id }));
    assert.equal(f.sign.length, 1); assert.equal(f.sent.length, 1);
  }
});

test('an executable recipient has its own reason, and a refresh retires the observation', async t => {
  const f = await settled(t); f.fund(BUYER, { executable: true });
  const refused = await f.prepare();
  assert.equal(refused.code, 'PAYOUT_RECIPIENT_EXECUTABLE');
  assert.deepEqual(f.trade().payoutRecipientBlock, { reason: 'recipient-executable', recipient: BUYER.address });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.trade().payoutRecipientBlock, null);
  f.advanceNow(60_000);
  await f.prepare(); assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
  assert.equal(f.trade().payoutRecipientBlock, null, 'a stale escrow read shows no recipient claim');
});

test('a recipient drained between review and confirmation is refused before signing', async t => {
  const f = await settled(t); f.fund(BUYER);
  const review = success(await f.prepare()).snapshot.review; f.drain(BUYER);
  const refused = await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id });
  assert.equal(refused.code, 'PAYOUT_RECIPIENT_RENT_SHORTFALL');
  assert.equal(refused.snapshot.profileId, f.id);
  assert.deepEqual(refused.snapshot.trades[0].payoutRecipientBlock, shortfall(BUYER));
  assert.deepEqual(refused.snapshot.trades[0].intents.map(intent => intent.state), ['cancelled']);
  assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
});

test('an unreadable recipient fails closed without locking the profile or naming a shortfall', async t => {
  const f = await settled(t);
  f.env.cluster.handle = input => { if (input.method === 'getMultipleAccounts') throw Error('offline'); };
  const refused = await f.prepare();
  assert.equal(refused.code, 'UNAVAILABLE'); assert.equal(refused.snapshot.profileId, f.id);
  assert.equal(refused.snapshot.trades[0].payoutRecipientBlock, null);
  assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
});

/** The size rule of the browser RPC (`rpc.ts`): a reply above 2 MiB is refused as a whole. */
function limitReplies({ cluster }) {
  cluster.handle = input => {
    if (input.method !== 'getMultipleAccounts') return undefined;
    const accounts = input.params[0].map(key => cluster.world.accounts.get(key) ?? null);
    if (JSON.stringify(accounts).length > 2 * 1024 * 1024) throw Error('RPC_UNAVAILABLE');
    return undefined;
  };
}
const OVERSIZED = account(new Uint8Array(1_600_000), SYSTEM, { lamports: 20_000_000_000 });
test('a counterparty account too large to read never blocks a payout by either role', async t => {
  for (const [state, recipient, other] of [[1, BUYER, SELLER], [2, SELLER, BUYER]]) for (const role of ['seller', 'buyer']) {
    const f = await settled(t, { role, state }); f.fund(recipient);
    f.env.cluster.world.accounts.set(other.address, OVERSIZED); limitReplies(f.env);
    assert.equal(f.trade().canPayout, true);
    const { review } = success(await f.prepare()).snapshot;
    assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
    assert.equal(f.sign.length, 1); assert.equal(f.sent.length, 1);
  }
});

test('release and refund reviews ignore payout recipients', async t => {
  for (const action of ['release', 'refund']) {
    const f = await settled(t, { role: 'seller', state: 0 });
    if (action === 'refund') f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time);
    success(await f.controller.dispatch({ type: 'refresh' }));
    assert.equal(f.trade()[action === 'release' ? 'canRelease' : 'canRefund'], true);
    const review = success(await f.prepare({ action, ...(action === 'release' ? { fiatReceiptConfirmed: true } : {}) })).snapshot.review;
    success(await f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }));
    assert.equal(f.sent.length, 1); assert.equal(f.trade().payoutRecipientBlock, null);
  }
});

test('the trade view names the recipient, the exact shortfall and the minimum balance', async t => {
  const page = await mounted(t), text = () => words(nodes(page.render(), n => n.props['data-payout-recipient-block'])[0]);
  assert.equal(nodes(page.render(), n => n.props['data-payout-recipient-block']).length, 0);
  page.changeTrade({ state: 'released', payoutRecipientBlock: shortfall(BUYER) });
  assert.match(text(), /No payout was sent/);
  for (const part of [BUYER.address, '390880', '890880']) assert.ok(text().includes(part), part);
  page.changeTrade({ payoutRecipientBlock: { reason: 'recipient-executable', recipient: BUYER.address } });
  assert.match(text(), /No payout was sent/); assert.match(text(), /program account/); assert.ok(text().includes(BUYER.address));
  assert.doesNotMatch(text(), /lamports/);
});

const LABEL = 'Buyer payout readiness';
/** A connected seller with an absent escrow, so the next command is an explicit funding review. */
async function funding(t, amountBaseUnits = String(SMALL)) {
  const f = await fixture(t), terms = { ...f.env.terms, amountBaseUnits };
  const [{ id: proposalId }] = success(await f.save({ ...f.proposal(), terms })).snapshot.proposals;
  success(await acknowledgeAndConnect(f.controller, { proposalId }));
  const { world, calls, sent } = f.env.cluster;
  return { ...f, sent, sign: f.env.walletFake.calls.sign, calls,
    buyer: options => options === null ? world.accounts.delete(BUYER.address)
      : world.accounts.set(BUYER.address, account(new Uint8Array(0), SYSTEM, { lamports: WALLET_RENT, ...options })),
    async review() {
      const { review } = success(await f.controller.dispatch({ type: 'funding.prepare', proposalId })).snapshot;
      return { review, line: review.fields.find(field => field.label === LABEL)?.value, labels: review.fields.map(field => field.label) };
    },
    confirm: review => f.controller.dispatch({ type: 'review.confirm', reviewId: review.id }) };
}
test('funding review warns beside the seller balance when the principal is too small for the buyer wallet, and blocks nothing', async t => {
  const f = await funding(t); f.buyer(null);
  const { review, line, labels } = await f.review();
  assert.equal(labels.indexOf(LABEL), labels.indexOf('Seller balance check') + 1);
  assert.match(line, /^Warning: the principal is too small/); assert.match(line, /390880 lamports below the 890880 lamports/); assert.match(line, /Funding is not blocked\.$/);
  assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
  success(await f.confirm(review)); assert.equal(f.sign.length, 1); assert.equal(f.sent.length, 1);
});
test('the readiness line follows the exact rent boundary and never changes the message', async t => {
  const messages = [];
  for (const [lamports, expected] of [[WALLET_RENT - SMALL - 1, /^Warning: .* 1 lamports below/], [WALLET_RENT - SMALL, /^The buyer wallet could receive/], [WALLET_RENT, /^The buyer wallet could receive/]]) {
    const f = await funding(t); f.buyer({ lamports });
    const { review, line } = await f.review(); assert.match(line, expected); messages.push(review.walletRequest.transaction);
  }
  assert.equal(new Set(messages).size, 1);
  const large = await funding(t, String(WALLET_RENT)); large.buyer(null);
  assert.match((await large.review()).line, /^The buyer wallet could receive/, 'a principal at the minimum opens an empty wallet');
  const program = await funding(t); program.buyer({ executable: true });
  const { review, line } = await program.review();
  assert.match(line, /^Warning: the buyer address is a program account.* Funding is not blocked\.$/); assert.doesNotMatch(line, /lamports/);
  success(await program.confirm(review)); assert.equal(program.sent.length, 1);
});
test('an unreadable or oversized buyer wallet shows Unknown and funding still proceeds', async t => {
  for (const break_ of [() => { throw Error('offline'); }, reply => ({ ...reply, value: [...reply.value.slice(0, 5), { lamports: 'many' }, ...reply.value.slice(6)] })]) {
    const f = await funding(t), { cluster } = f.env;
    cluster.handle = input => {
      if (input.method !== 'getMultipleAccounts' || !input.params[0].includes(BUYER.address)) return undefined;
      return break_({ context: { apiVersion: '4.1.2', slot: cluster.world.slot }, value: input.params[0].map(key => structuredClone(cluster.world.accounts.get(key) ?? null)) });
    };
    const { review, line } = await f.review();
    assert.equal(line, 'Unknown: the buyer wallet could not be checked. Funding is not blocked. After a release, this app refuses the payout while that wallet cannot be read.');
    assert.equal(review.balanceCheck.status === 'unknown', false, 'the seller check does not depend on this read');
    success(await f.confirm(review)); assert.equal(f.sent.length, 1);
  }
});
test('the seller balance is still read once and the readiness read is display only', async t => {
  const f = await funding(t); f.buyer({}); const before = f.calls.length; await f.review();
  const reads = f.calls.slice(before).filter(call => call.method === 'getMultipleAccounts');
  assert.equal(reads.filter(call => call.params[0][0] === SELLER.address).length, 1);
  assert.equal(reads.filter(call => call.params[0].includes(BUYER.address)).length, 1);
});
test('locking or changing the wallet during the buyer read prepares nothing', async t => {
  for (const interrupt of ['lock', 'wallet']) {
    const f = await funding(t), entered = Promise.withResolvers(), held = Promise.withResolvers();
    f.env.cluster.handle = async input => {
      if (input.method === 'getMultipleAccounts' && input.params[0].includes(BUYER.address)) { entered.resolve(); await held.promise; }
    };
    const { proposals: [{ id: proposalId }] } = f.controller.snapshot();
    const result = f.controller.dispatch({ type: 'funding.prepare', proposalId }); await entered.promise;
    if (interrupt === 'lock') success(await f.controller.dispatch({ type: 'profile.lock' })); else f.controller.walletChanged();
    held.resolve(); assert.equal((await result).ok, false); assert.equal(f.controller.snapshot().review, null);
    assert.equal(f.sign.length, 0); assert.equal(f.sent.length, 0);
  }
});
test('each payout refusal has its own sentence that says nothing was sent', () => {
  for (const [code, reason] of [['PAYOUT_RECIPIENT_RENT_SHORTFALL', /below the balance the network requires/], ['PAYOUT_RECIPIENT_EXECUTABLE', /program account/]])
    for (const type of ['review.prepare', 'review.confirm']) {
      const shown = helpers.describeFailure(code, { type, target: 'x', action: 'payout' }, null);
      assert.equal(shown.code, code); assert.equal(shown.tone, 'action');
      assert.match(shown.text, reason); assert.match(shown.text, /No payout was sent/); assert.doesNotMatch(shown.text, /may already have been sent|request was refused|\u2014/);
    }
});
