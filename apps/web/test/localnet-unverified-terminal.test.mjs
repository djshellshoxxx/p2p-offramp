import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLocalnetFundState } from '../src/localnet/fund-state.ts';
import { localnetTradeStatus } from '../src/localnet/trade-status.ts';
import { classifyLocalnetTrade } from '../src/localnet/market-filter.ts';
import { evaluateDisputeEligibility } from '../src/localnet/evidence-pack.ts';
import { PASS, negotiate, world } from './support/localnet-resumption-fixture.mjs';

const word = value => BigInt(value).toString(16).padStart(64, '0');
const NOW = 1_700_000_000_000;
const trade = (patch = {}) => ({ settlement: null, recipientCredit: null, id: 'ab'.repeat(32), sessionId: 's1', role: 'seller', restored: false,
  seller: `0x${'1'.repeat(40)}`, buyer: `0x${'2'.repeat(40)}`, assetId: 'native', amountBaseUnits: '1', fiatCurrency: 'USD', fiatMinorUnits: '1', fiatScale: 2,
  canCheckPayment: false, payment: null, acceptBeforeSeconds: '1700003600', escrowExpirySeconds: '1700086400', peerAcceptance: 'both-verified',
  resumption: 'not-required', manualRiskAcknowledged: true, canResume: false, canArchive: false, chainState: 'released', chainObservedAtMs: NOW, chainFresh: true,
  chainTimeSeconds: '1700000000', chainLagSeconds: 0, intents: [], chat: [], chatUnavailable: false, chatRefusal: null, approval: null, tokenReadError: false,
  canApprove: false, canFund: false, canRelease: false, canRefund: false, ...patch });
const labelled = (state, unsettled) => [{ id: 'i', action: 'release', state, hash: null, ...(unsettled ? { unsettled: true } : {}) }];

for (const state of ['failed', 'expired', 'replaced', 'finalized']) test(`an unverified ${state} label is never displayed as settled`, () => {
  const sessions = [], view = (unsettled, patch) => trade({ intents: labelled(state, unsettled), ...patch });
  assert.equal(classifyLocalnetFundState(view(false), sessions, NOW).terminal, true);
  const fund = classifyLocalnetFundState(view(true), sessions, NOW);
  assert.equal(fund.state, 'unresolved'); assert.equal(fund.terminal, false); assert.match(fund.nextStep, /Refresh/); assert.match(fund.summary, /not verified/);
  assert.equal(localnetTradeStatus(view(false), sessions, NOW).status, 'completed');
  assert.notEqual(localnetTradeStatus(view(true), sessions, NOW).status, 'completed');
  const unfunded = { chainState: 'absent', peerAcceptance: 'withdrawn' };
  assert.equal(classifyLocalnetTrade(view(false, unfunded)).expiredOrUnfunded, true);
  assert.equal(classifyLocalnetTrade(view(true, unfunded)).expiredOrUnfunded, false); assert.equal(classifyLocalnetTrade(view(true, unfunded)).active, true);
  assert.equal(evaluateDisputeEligibility(view(false, unfunded), NOW).ineligibleCode, 'CANCELLED_OR_WITHDRAWN');
  assert.notEqual(evaluateDisputeEligibility(view(true, unfunded), NOW).ineligibleCode, 'CANCELLED_OR_WITHDRAWN');
});

async function reopened(w) {
  const { seller } = w, { profileId } = seller.snapshot;
  await seller.command({ type: 'profile.lock' }); await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  assert.equal(seller.snapshot.trades[0].intents[0].unsettled, true, 'a saved label is unverified until it was checked in this session');
  await seller.command({ type: 'wallet.connect' });
}

test('a saved failed release is flagged and holds the actions of its trade closed until it is verified', async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w), [own] = seller.snapshot.trades, view = () => seller.snapshot.trades[0];
  chain.escrows.set(tradeId, '0x' + [own.seller, own.escrowExpirySeconds, 1, own.buyer, 0, own.amountBaseUnits].map(word).join(''));
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true });
  await seller.command({ type: 'review.cancel' });
  assert.equal(view().intents[0].state, 'failed'); assert.equal(view().intents[0].unsettled, undefined); assert.equal(view().canRelease, true);
  await reopened(w);
  assert.equal(view().intents[0].state, 'failed'); assert.equal(view().intents[0].unsettled, true);
  assert.equal(view().chainState, 'funded'); assert.equal(view().canRelease, false); assert.equal(view().canArchive, false);
});

test('a saved failed funding attempt that is not verified refuses to resume the trade', async t => {
  const w = await world(t), { seller, chain } = w, tradeId = await negotiate(w);
  await seller.command({ type: 'refresh' });
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId });
  await seller.command({ type: 'review.cancel' });
  await reopened(w);
  assert.equal(seller.snapshot.trades[0].intents[0].state, 'failed'); assert.equal(seller.snapshot.trades[0].canResume, false);
  assert.equal((await seller.command({ type: 'trade.resume', tradeId }, false)).code, 'RECOVERY_SELECTION_REQUIRED');
  assert.equal(chain.counts.sends, 0);
});
