import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalnetTradeStatus } from '../src/localnet/LocalnetTradeStatus.tsx';
import {
  formatReviewFactRows,
  formatTradeFactRows,
  LocalnetAssetsContext,
  LocalnetReviewReading,
  LocalnetTradeFacts,
} from '../src/localnet/LocalnetTradeFacts.tsx';
import { reconcileLocalnetSettlement, SettlementReceipt } from '../src/localnet/SettlementReceipt.tsx';

const NOW_SECONDS = 1_767_225_600; // 2026-01-01 00:00:00 UTC
const OBSERVED_MS = NOW_SECONDS * 1000;
const FRESH_MS = OBSERVED_MS + 5_000;
const TRADE_ID = 'ab'.repeat(32);
const TX_HASH = `0x${'cd'.repeat(32)}`;
const BLOCK_HASH = `0x${'ef'.repeat(32)}`;
const OBS_HASH = `0x${'fe'.repeat(32)}`;
const SELLER = `0x${'1'.repeat(40)}`;
const BUYER = `0x${'2'.repeat(40)}`;
const THIRD_PARTY = `0x${'9'.repeat(40)}`;
const ASSETS = [
  { id: 'native', decimals: 18 },
  { id: 'test-usd', decimals: 6 },
];

const sessions = [{
  id: 's1',
  role: 'buyer',
  state: 'accepted',
  selected: true,
  endId: null,
  buyerAddress: BUYER,
  tradeId: TRADE_ID,
  adKey: 'ad-1',
  assetId: 'native',
  amountBaseUnits: '1000000000000000000',
  currency: 'USD',
  refusedOffer: null,
  deliveryPending: null,
}];

const makeTrade = (patch = {}) => ({
  settlement: null,
  recipientCredit: null,
  id: TRADE_ID,
  sessionId: 's1',
  role: 'buyer',
  restored: false,
  seller: SELLER,
  buyer: BUYER,
  assetId: 'native',
  amountBaseUnits: '1000000000000000000',
  fiatCurrency: 'USD',
  fiatMinorUnits: '2500',
  fiatScale: 2,
  canCheckPayment: false,
  payment: null,
  acceptBeforeSeconds: String(NOW_SECONDS + 900),
  escrowExpirySeconds: String(NOW_SECONDS + 3600),
  peerAcceptance: 'both-verified',
  manualRiskAcknowledged: true,
  resumption: 'not-required',
  canResume: false,
  canArchive: false,
  chainState: 'absent',
  chainObservedAtMs: OBSERVED_MS,
  chainFresh: true,
  chainTimeSeconds: String(NOW_SECONDS),
  chainLagSeconds: 0,
  intents: [],
  chatUnavailable: false,
  chatRefusal: null,
  chat: [],
  approval: null,
  tokenReadError: false,
  canApprove: false,
  canFund: false,
  canRelease: false,
  canRefund: false,
  ...patch,
});

const makeReceipt = (patch = {}) => ({
  state: 'released',
  recipient: BUYER,
  deferred: false,
  hash: TX_HASH,
  payer: SELLER,
  feeWei: '21000000000000',
  block: '77',
  blockHash: BLOCK_HASH,
  aggregateCredit: '0',
  observedBlock: '80',
  observedHash: OBS_HASH,
  ...patch,
});

const plainText = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();

test('LocalnetTradeStatus renders the wired 9-state fund-status badge and summary beside TradeStatusCard', () => {
  const renderStatus = (tradePatch, nowMs = FRESH_MS, renderReceipt) => renderToStaticMarkup(
    createElement(LocalnetTradeStatus, { trade: makeTrade(tradePatch), sessions, now: () => nowMs, renderReceipt }),
  );

  // Awaiting funding
  const awaiting = renderStatus({ chainState: 'absent' });
  assert.match(awaiting, /data-testid="fund-status"/);
  assert.match(awaiting, /data-fund-state="awaiting-funding"/);
  assert.match(awaiting, /Awaiting funding/);
  assert.match(awaiting, /data-trade-status="accepted"/);

  // Awaiting confirmation (pending fund tx)
  const confirming = renderStatus({
    chainState: 'absent',
    intents: [{ id: 'f1', action: 'fund', state: 'pending', hash: TX_HASH }],
  });
  assert.match(confirming, /data-fund-state="awaiting-confirmation"/);
  assert.match(confirming, /Awaiting confirmation/);

  // Awaiting release (seller funded)
  const awaitingRelease = renderStatus({ role: 'seller', chainState: 'funded' });
  assert.match(awaitingRelease, /data-fund-state="awaiting-release"/);
  assert.match(awaitingRelease, /Awaiting release/);

  // Locked (expired refund eligible)
  const expiredLocked = renderStatus(
    {
      role: 'seller',
      chainState: 'funded',
      chainTimeSeconds: String(NOW_SECONDS + 3600),
      chainObservedAtMs: (NOW_SECONDS + 3600) * 1000,
    },
    (NOW_SECONDS + 3600) * 1000 + 2_000,
  );
  assert.match(expiredLocked, /data-fund-state="locked"/);
  assert.match(expiredLocked, /data-fund-expired-refund-eligible="true"/);

  // Released with deferred payout flag + receipt
  const releasedDeferred = renderStatus(
    { chainState: 'released', settlement: makeReceipt({ deferred: true, aggregateCredit: '1000000000000000000' }) },
    FRESH_MS,
    () => createElement('div', { 'data-testid': 'receipt-slot' }, 'Receipt mounted'),
  );
  assert.match(releasedDeferred, /data-fund-state="released"/);
  assert.match(releasedDeferred, /data-fund-terminal="true"/);
  assert.match(releasedDeferred, /data-fund-deferred="true"/);
  assert.match(releasedDeferred, /data-testid="receipt-slot"/);

  // Unresolved on stale observation (vetoes terminal label and hides receipt)
  const stale = renderStatus(
    { chainState: 'released' },
    OBSERVED_MS + 60_000,
    () => createElement('div', { 'data-testid': 'receipt-slot' }, 'Receipt mounted'),
  );
  assert.match(stale, /data-fund-state="unresolved"/);
  assert.doesNotMatch(stale, /data-testid="receipt-slot"/);

  // Disputed / Held on blocked resumption
  const disputed = renderStatus({ chainState: 'funded', resumption: 'blocked' });
  assert.match(disputed, /data-fund-state="disputed"/);
  assert.match(disputed, /Disputed \/ Held/);
  assert.match(disputed, /no on-chain arbitration/i);
});

test('LocalnetTradeFacts and LocalnetReviewReading wire review-field-format for lossless BigInt decimals and UTC deadlines', () => {
  // Value far beyond Number.MAX_SAFE_INTEGER (9007199254740991) that float formatting would corrupt.
  const hugeUnits = '9007199254740993000000000000000001';
  const trade = makeTrade({
    amountBaseUnits: hugeUnits,
    fiatMinorUnits: '123456',
    fiatScale: 2,
    fiatCurrency: 'EUR',
  });

  const rows = Object.fromEntries(formatTradeFactRows(trade, ASSETS).map(row => [row.label, row.lines]));
  assert.deepEqual(rows['Crypto amount'], [`9007199254740993.000000000000000001 native (${hugeUnits} base units at 18 decimals)`]);
  assert.deepEqual(rows['Fiat amount'], ['1234.56 EUR (123456 minor units at 2 decimal places)']);
  assert.deepEqual(rows['Accept terms before'], ['2026-01-01 00:15:00 UTC · in 15m by the last chain time read (1767226500 Unix seconds)']);
  assert.deepEqual(rows['Refund available after'], ['2026-01-01 01:00:00 UTC · in 1h by the last chain time read (1767229200 Unix seconds)']);

  const html = plainText(renderToStaticMarkup(
    createElement(LocalnetAssetsContext.Provider, { value: ASSETS }, createElement(LocalnetTradeFacts, { trade })),
  ));
  assert.match(html, /9007199254740993\.000000000000000001 native/);
  assert.match(html, /2026-01-01 00:15:00 UTC · in 15m by the last chain time read \(1767226500 Unix seconds\)/);
  assert.match(html, /2026-01-01 01:00:00 UTC · in 1h by the last chain time read \(1767229200 Unix seconds\)/);

  // Missing chain time still renders exact UTC timestamp without invented countdown
  const noChainRows = Object.fromEntries(
    formatTradeFactRows(makeTrade({ chainTimeSeconds: null }), ASSETS).map(row => [row.label, row.lines]),
  );
  assert.deepEqual(
    noChainRows['Accept terms before'],
    ['2026-01-01 00:15:00 UTC · chain time not read yet (1767226500 Unix seconds)'],
  );

  // Wallet review reading with exact BigInt decimals and UTC deadlines (+ optional nowSeconds)
  const fields = [
    { label: 'Asset', value: 'test-usd' },
    { label: 'Crypto base units', value: '1234567890123456789' },
    { label: 'Fiat currency', value: 'USD' },
    { label: 'Fiat minor units', value: '50000' },
    { label: 'Fiat decimal places', value: '2' },
    { label: 'Accept before (unix seconds)', value: String(NOW_SECONDS + 900) },
    { label: 'Refund after (unix seconds)', value: String(NOW_SECONDS + 3600) },
    { label: 'New allowance in base units', value: '2000000000' },
  ];
  const reviewRows = Object.fromEntries(formatReviewFactRows(fields, ASSETS, String(NOW_SECONDS)).map(r => [r.label, r.lines]));
  assert.deepEqual(reviewRows['Crypto amount'], ['1234567890123.456789 test-usd (1234567890123456789 base units at 6 decimals)']);
  assert.deepEqual(reviewRows['Fiat amount'], ['500.00 USD (50000 minor units at 2 decimal places)']);
  assert.deepEqual(reviewRows['Accept terms before'], ['2026-01-01 00:15:00 UTC (in 15m) (1767226500 Unix seconds)']);
  assert.deepEqual(reviewRows['Refund available after'], ['2026-01-01 01:00:00 UTC (in 1h) (1767229200 Unix seconds)']);
  assert.deepEqual(reviewRows['New token allowance'], ['2000 test-usd (2000000000 base units at 6 decimals)']);

  const reviewHtml = plainText(renderToStaticMarkup(
    createElement(LocalnetReviewReading, { fields, assets: ASSETS, nowSeconds: String(NOW_SECONDS) }),
  ));
  assert.match(reviewHtml, /1234567890123\.456789 test-usd/);
  assert.match(reviewHtml, /2026-01-01 00:15:00 UTC \(in 15m\)/);
});

test('SettlementReceipt wires deferred-payout reconciliation separating fee, trade credit, and aggregate credit', () => {
  const renderReceipt = (tradePatch, extraProps = {}) => renderToStaticMarkup(
    createElement(SettlementReceipt, {
      trade: makeTrade({
        chainState: 'released',
        amountBaseUnits: '1000',
        intents: [{ id: 'r1', action: 'release', state: 'finalized', hash: TX_HASH }],
        ...tradePatch,
      }),
      busy: false,
      check: () => {},
      ...extraProps,
    }),
  );

  // 1. Direct push settlement with non-zero aggregate credit from OTHER trades
  const pushHtml = renderReceipt({
    settlement: makeReceipt({ deferred: false, aggregateCredit: '5000' }),
  });
  assert.match(pushHtml, /data-testid="deferred-payout-reconciliation"/);
  assert.match(pushHtml, /data-reconciliation-status="push-settled"/);
  assert.match(pushHtml, /data-credit-delta-insufficient="true"/);
  assert.match(pushHtml, /None \(direct push settlement; not deferred\)/);
  assert.match(pushHtml, /belongs exclusively to other trades/i);
  assert.match(pushHtml, /21000000000000 wei \(0\.000021 ETH\)/);
  assert.doesNotMatch(pushHtml, /prepare-withdraw|CANONICAL-EVM/);

  // 2. Deferred credit awaiting withdrawal, aggregate > single trade principal
  const deferredHtml = renderReceipt({
    settlement: makeReceipt({ deferred: true, aggregateCredit: '3500' }),
  });
  assert.match(deferredHtml, /data-reconciliation-status="deferred-pending"/);
  assert.match(deferredHtml, /1000 base units · native \(released at block 77\)/);
  assert.match(deferredHtml, /3500 base units · native at finalized block 80/);
  assert.match(deferredHtml, /includes 2500 base units from other trades/i);
  assert.match(deferredHtml, /prepare-withdraw/);

  // 3. CRITICAL INVARIANT: aggregate credit dropped to 0 without verified Withdrawn receipt -> credit-change-unproven!
  const droppedHtml = renderReceipt({
    settlement: makeReceipt({ deferred: true, aggregateCredit: '0' }),
  });
  assert.match(droppedHtml, /data-reconciliation-status="credit-change-unproven"/);
  assert.match(droppedHtml, /data-reconciliation-reason="aggregate-credit-dropped-without-withdrawn-receipt"/);
  assert.match(droppedHtml, /never proves this individual trade was withdrawn/i);

  // 4. Verified finalized Withdrawn receipt paid by a third party draining aggregate balance
  const withdrawalReceipt = {
    recipient: BUYER,
    caller: THIRD_PARTY,
    asset: `0x${'0'.repeat(40)}`,
    withdrawnAmount: '3500',
    withdrawalBlock: '85',
    withdrawalTxHash: `0x${'99'.repeat(32)}`,
    executionGasFeeWei: '42000000000000',
    finality: 'finalized',
  };
  const withdrawnTrade = makeTrade({
    chainState: 'released',
    amountBaseUnits: '1000',
    intents: [{ id: 'r1', action: 'release', state: 'finalized', hash: TX_HASH }],
    settlement: makeReceipt({ deferred: true, aggregateCredit: '0', observedBlock: '86' }),
  });
  const reconciled = reconcileLocalnetSettlement(withdrawnTrade, withdrawnTrade.settlement, { withdrawalReceipt });
  assert.equal(reconciled.status, 'withdrawn-finalized');
  assert.equal(reconciled.canClaimIndividualTradeWithdrawn, true);
  assert.equal(reconciled.callerExecutionFee.callerIsThirdParty, true);
  assert.equal(reconciled.callerExecutionFee.separateFromPrincipal, true);
  assert.equal(reconciled.withdrawalEvidence.otherTradesPortionBaseUnits, '2500');

  const withdrawnHtml = renderReceipt(
    { settlement: makeReceipt({ deferred: true, aggregateCredit: '0', observedBlock: '86' }) },
    { withdrawalReceipt },
  );
  assert.match(withdrawnHtml, /data-reconciliation-status="withdrawn-finalized"/);
  assert.match(withdrawnHtml, /42000000000000 wei \(0\.000042 ETH\)/);
  assert.match(withdrawnHtml, /third-party caller/);
  assert.match(withdrawnHtml, /2500 base units from other trades/);
});
