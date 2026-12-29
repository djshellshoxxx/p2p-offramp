import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import {
  buildRepublishDraft,
  classifyLocalnetTrade,
  collectMarketFacets,
  filterLocalnetAds,
  filterLocalnetTrades,
  parseBaseUnitBound,
  REPUBLISH_HELPER_NOTE,
} from '../src/localnet/market-filter.ts';

const NOW_SECONDS = 1_767_225_600;
const NOW_MS = NOW_SECONDS * 1000;

const makeAd = (overrides = {}) => ({
  key: 'ad-1',
  maker: 'aa'.repeat(32),
  assetId: 'native',
  amountBaseUnits: '1000000000000000000',
  currency: 'USD',
  expiresAtSeconds: String(NOW_SECONDS + 3600),
  own: false,
  withdrawEventId: null,
  ...overrides,
});

const makeTrade = (overrides = {}) => ({
  settlement: null,
  recipientCredit: null,
  id: '11'.repeat(32),
  sessionId: 'sess-1',
  role: 'seller',
  restored: false,
  seller: '0x' + 'aa'.repeat(20),
  buyer: '0x' + 'bb'.repeat(20),
  assetId: 'native',
  amountBaseUnits: '10000000000000000',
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
  chainObservedAtMs: NOW_MS,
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
  ...overrides,
});

test('filterLocalnetAds excludes expired and malformed-expiry offers at exact millisecond cutoffs without mutating inputs', () => {
  const ads = Object.freeze([
    makeAd({ key: 'expired-past', expiresAtSeconds: String(NOW_SECONDS - 1) }),
    makeAd({ key: 'expired-exact', expiresAtSeconds: String(NOW_SECONDS) }),
    makeAd({ key: 'bad-expiry', expiresAtSeconds: 'not-a-timestamp' }),
    makeAd({ key: 'active-soon', expiresAtSeconds: String(NOW_SECONDS + 60) }),
    makeAd({ key: 'active-later', expiresAtSeconds: String(NOW_SECONDS + 1800) }),
  ]);
  const res = filterLocalnetAds(ads, {}, NOW_MS);
  assert.deepEqual(res.offers.map(ad => ad.key), ['active-soon', 'active-later']);
  assert.equal(res.activeCount, 2);
  assert.equal(res.expiredCount, 3);
  assert.equal(res.boundsError, null);
  assert.equal(res.hasInvalidBounds, false);
  // Original array order untouched.
  assert.equal(ads[0].key, 'expired-past');
});

test('filterLocalnetAds filters by assetId, currency (case-insensitive), scope, and exact uint256 BigInt bounds', () => {
  const ads = [
    makeAd({ key: 'a-own-native-usd', own: true, withdrawEventId: 'ev1', assetId: 'native', currency: 'USD', amountBaseUnits: '9007199254740993000001' }),
    makeAd({ key: 'b-other-native-eur', own: false, assetId: 'native', currency: 'EUR', amountBaseUnits: '9007199254740993000002' }),
    makeAd({ key: 'c-other-erc20-usd', own: false, assetId: 'test-usd', currency: 'USD', amountBaseUnits: '25000000' }),
    makeAd({ key: 'd-own-erc20-cad', own: true, withdrawEventId: 'ev2', assetId: 'test-usd', currency: 'CAD', amountBaseUnits: '50000000' }),
  ];

  assert.deepEqual(filterLocalnetAds(ads, { assetId: 'test-usd' }, NOW_MS).offers.map(a => a.key), ['c-other-erc20-usd', 'd-own-erc20-cad']);
  assert.deepEqual(filterLocalnetAds(ads, { currency: 'usd' }, NOW_MS).offers.map(a => a.key), ['a-own-native-usd', 'c-other-erc20-usd']);
  assert.deepEqual(filterLocalnetAds(ads, { scope: 'own' }, NOW_MS).offers.map(a => a.key), ['a-own-native-usd', 'd-own-erc20-cad']);
  assert.deepEqual(filterLocalnetAds(ads, { scope: 'others' }, NOW_MS).offers.map(a => a.key), ['b-other-native-eur', 'c-other-erc20-usd']);

  // Exact BigInt bounds beyond Number.MAX_SAFE_INTEGER distinguish adjacent integers accurately.
  const precise = filterLocalnetAds(
    ads,
    { minAmountBaseUnits: '9007199254740993000002', maxAmountBaseUnits: '9007199254740993000002' },
    NOW_MS,
  );
  assert.deepEqual(precise.offers.map(a => a.key), ['b-other-native-eur']);
  assert.equal(precise.activeFilterCount, 2);

  // Facets include only distinct sorted assets and currencies from active listings.
  const facets = collectMarketFacets([...ads, makeAd({ key: 'expired', assetId: 'old', currency: 'JPY', expiresAtSeconds: '1' })], NOW_MS);
  assert.deepEqual(facets.assetIds, ['native', 'test-usd']);
  assert.deepEqual(facets.currencies, ['CAD', 'EUR', 'USD']);
});

test('filterLocalnetAds rejects invalid or inverted BigInt bounds gracefully without throwing', () => {
  const ads = [makeAd({ key: 'one', amountBaseUnits: '1000' })];
  for (const invalid of ['-1', '1.5', '01', '1e6', 'abc', '10_000', '0x10', '9'.repeat(80)]) {
    assert.equal(parseBaseUnitBound(invalid).ok, false, invalid);
    const minRes = filterLocalnetAds(ads, { minAmountBaseUnits: invalid }, NOW_MS);
    assert.equal(minRes.hasInvalidBounds, true, `min:${invalid}`);
    assert.ok(minRes.boundsError);
    assert.deepEqual(minRes.offers, []);

    const maxRes = filterLocalnetAds(ads, { maxAmountBaseUnits: invalid }, NOW_MS);
    assert.equal(maxRes.hasInvalidBounds, true, `max:${invalid}`);
    assert.ok(maxRes.boundsError);
    assert.deepEqual(maxRes.offers, []);
  }
  assert.deepEqual(parseBaseUnitBound('   '), { ok: true, value: null });
  assert.deepEqual(parseBaseUnitBound('0'), { ok: true, value: 0n });

  const inverted = filterLocalnetAds(ads, { minAmountBaseUnits: '5000', maxAmountBaseUnits: '1000' }, NOW_MS);
  assert.equal(inverted.hasInvalidBounds, true);
  assert.match(inverted.boundsError, /cannot exceed/i);
  assert.deepEqual(inverted.offers, []);
});

test('filterLocalnetAds sorts deterministically across all four sort modes using BigInt comparisons', () => {
  const ads = [
    makeAd({ key: 'mid-late', expiresAtSeconds: String(NOW_SECONDS + 3000), amountBaseUnits: '100000000000000000000' }),
    makeAd({ key: 'big-soon', expiresAtSeconds: String(NOW_SECONDS + 1000), amountBaseUnits: '900000000000000000000' }),
    makeAd({ key: 'small-mid', expiresAtSeconds: String(NOW_SECONDS + 2000), amountBaseUnits: '20' }),
    makeAd({ key: 'tie-b', expiresAtSeconds: String(NOW_SECONDS + 2000), amountBaseUnits: '20' }),
  ];

  assert.deepEqual(
    filterLocalnetAds(ads, { sort: 'soonest-expiry' }, NOW_MS).offers.map(a => a.key),
    ['big-soon', 'small-mid', 'tie-b', 'mid-late'],
  );
  assert.deepEqual(
    filterLocalnetAds(ads, { sort: 'latest-expiry' }, NOW_MS).offers.map(a => a.key),
    ['mid-late', 'small-mid', 'tie-b', 'big-soon'],
  );
  assert.deepEqual(
    filterLocalnetAds(ads, { sort: 'amount-asc' }, NOW_MS).offers.map(a => a.key),
    ['small-mid', 'tie-b', 'mid-late', 'big-soon'],
  );
  assert.deepEqual(
    filterLocalnetAds(ads, { sort: 'amount-desc' }, NOW_MS).offers.map(a => a.key),
    ['big-soon', 'mid-late', 'small-mid', 'tie-b'],
  );
});

test('filterLocalnetTrades categorizes trades, computes live counts, and filters by search query', () => {
  const fundedRelease = makeTrade({
    id: 'aa'.repeat(32),
    chainState: 'funded',
    canRelease: true,
    fiatCurrency: 'EUR',
    assetId: 'native',
    buyer: '0x' + '12'.repeat(20),
  });
  const fundedWaiting = makeTrade({
    id: 'bb'.repeat(32),
    role: 'buyer',
    chainState: 'funded',
    fiatCurrency: 'USD',
    assetId: 'test-usd',
    intents: [{ id: 'i1', action: 'fund', state: 'finalized', hash: '0x' + '99'.repeat(32) }],
  });
  const settledReleased = makeTrade({
    id: 'cc'.repeat(32),
    chainState: 'released',
    fiatCurrency: 'CAD',
    canArchive: true,
  });
  const expiredUnfunded = makeTrade({
    id: 'dd'.repeat(32),
    chainState: 'absent',
    peerAcceptance: 'expired',
    canArchive: true,
    fiatCurrency: 'EUR',
  });
  const pendingUnknown = makeTrade({
    id: 'ee'.repeat(32),
    chainState: 'absent',
    peerAcceptance: 'expired',
    intents: [{ id: 'i2', action: 'approve', state: 'broadcast-unknown', hash: null, canRecoverApproval: true }],
  });

  const all = [fundedRelease, fundedWaiting, settledReleased, expiredUnfunded, pendingUnknown];

  // Unresolved intent stays active and needs action even if acceptance expired.
  assert.deepEqual(classifyLocalnetTrade(pendingUnknown), {
    settled: false,
    expiredOrUnfunded: false,
    active: true,
    actionNeeded: true,
  });

  const overview = filterLocalnetTrades(all, { category: 'all' });
  assert.equal(overview.total, 5);
  assert.deepEqual(overview.counts, {
    all: 5,
    active: 3,
    'action-needed': 2,
    settled: 1,
    'expired-or-unfunded': 1,
  });

  assert.deepEqual(filterLocalnetTrades(all, { category: 'active' }).trades.map(t => t.id), [fundedRelease.id, fundedWaiting.id, pendingUnknown.id]);
  assert.deepEqual(filterLocalnetTrades(all, { category: 'action-needed' }).trades.map(t => t.id), [fundedRelease.id, pendingUnknown.id]);
  assert.deepEqual(filterLocalnetTrades(all, { category: 'settled' }).trades.map(t => t.id), [settledReleased.id]);
  assert.deepEqual(filterLocalnetTrades(all, { category: 'expired-or-unfunded' }).trades.map(t => t.id), [expiredUnfunded.id]);

  // Search query matches currency, counterparty address, assetId, and tx hash case-insensitively.
  const eurOnly = filterLocalnetTrades(all, { category: 'all', query: 'eur' });
  assert.deepEqual(eurOnly.trades.map(t => t.id), [fundedRelease.id, expiredUnfunded.id]);
  assert.deepEqual(eurOnly.counts, { all: 2, active: 1, 'action-needed': 1, settled: 0, 'expired-or-unfunded': 1 });
  assert.deepEqual(filterLocalnetTrades(all, { query: '121212' }).trades.map(t => t.id), [fundedRelease.id]);
  assert.deepEqual(filterLocalnetTrades(all, { query: 'test-usd' }).trades.map(t => t.id), [fundedWaiting.id]);
  assert.deepEqual(filterLocalnetTrades(all, { query: '999999' }).trades.map(t => t.id), [fundedWaiting.id]);
});

test('buildRepublishDraft extracts safe pre-fill fields only from valid own offers without mutating inputs', () => {
  const own = Object.freeze(makeAd({
    key: 'own-ad',
    own: true,
    assetId: 'test-usd',
    amountBaseUnits: '25000000',
    currency: 'eur',
    withdrawEventId: 'ev1',
  }));
  const draft = buildRepublishDraft(own, ['native', 'test-usd']);
  assert.deepEqual(draft, {
    sourceAdKey: 'own-ad',
    assetId: 'test-usd',
    amountBaseUnits: '25000000',
    currency: 'EUR',
    note: REPUBLISH_HELPER_NOTE,
  });
  assert.equal(Object.isFrozen(draft), true);

  // Refuses counterparty offers, unsupported assets, and malformed values.
  assert.equal(buildRepublishDraft(makeAd({ own: false })), null);
  assert.equal(buildRepublishDraft(own, ['native']), null);
  assert.equal(buildRepublishDraft(makeAd({ own: true, amountBaseUnits: '0' })), null);
  assert.equal(buildRepublishDraft(makeAd({ own: true, amountBaseUnits: '0123' })), null);
  assert.equal(buildRepublishDraft(makeAd({ own: true, currency: 'EURO' })), null);
  assert.equal(buildRepublishDraft(null), null);
});

test('Market UI wires filter bar, Edit in form prefill, and empty-filtered notice cleanly', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Market('), source.indexOf('function OfferForm('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
  const nodes = (node, pred) => Array.isArray(node) ? node.flatMap(c => nodes(c, pred))
    : !node || typeof node !== 'object' ? [] : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
  const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
    : node?.props ? words(node.props.children) : '';

  const context = {
    Date: class extends Date { static now() { return NOW_MS; } },
    React: { Fragment: 'fragment' },
    jsx,
    setTimeout: () => 0,
    clearTimeout() {},
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
    useEffect() {},
  };
  runInNewContext(`${code}\nglobalThis.Market = Market;`, context);

  const config = {
    network: {
      chainIdentity: '31337',
      assets: [
        { id: 'native', kind: 'native', decimals: 18, transferPolicy: 'exact-transfer' },
        { id: 'test-usd', kind: 'erc20', decimals: 6, transferPolicy: 'exact-transfer' },
      ],
      deployments: [{ address: '0x' + 'aa'.repeat(20), supportedAssetIds: ['native', 'test-usd'] }],
    },
  };
  const ads = [
    makeAd({ key: 'mine', own: true, withdrawEventId: 'w1', assetId: 'test-usd', amountBaseUnits: '4200000', currency: 'CAD' }),
    makeAd({ key: 'other', own: false, assetId: 'native', amountBaseUnits: '10000000000000000', currency: 'USD' }),
  ];
  const render = () => {
    index = 0;
    return context.Market({
      config,
      snapshot: { ads, wallet: { account: '0x1', chainId: '31337' } },
      busy: false,
      send: async () => undefined,
      exact: () => null,
      filterAds: filterLocalnetAds,
      republishDraft: buildRepublishDraft,
    });
  };

  let tree = render();
  assert.equal(nodes(tree, n => n.type === 'article').length, 2);

  // Clicking "Edit in form" on own offer prefills Asset, Amount, Currency and shows republish note.
  const editBtn = nodes(tree, n => n.type === 'button' && words(n) === 'Edit in form')[0];
  assert.ok(editBtn);
  editBtn.props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.props?.id === 'localnet-asset')[0].props.value, 'test-usd');
  assert.equal(nodes(tree, n => n.props?.id === 'localnet-amount')[0].props.value, '4200000');
  assert.equal(nodes(tree, n => n.props?.id === 'localnet-currency')[0].props.value, 'CAD');
  assert.match(words(nodes(tree, n => n.props?.['data-testid'] === 'republish-note')[0]), /Existing private negotiations/);

  // Filtering to an unmatched currency shows the empty-filtered-result message and Clear filters restores all offers.
  nodes(tree, n => n.props?.id === 'localnet-market-filter-scope')[0].props.onChange({ target: { value: 'others' } });
  nodes(tree, n => n.props?.id === 'localnet-market-filter-currency')[0].props.onChange({ target: { value: 'CAD' } });
  tree = render();
  assert.equal(nodes(tree, n => n.type === 'article').length, 0);
  assert.match(words(nodes(tree, n => n.props?.['data-testid'] === 'market-filter-empty')[0]), /No offers match/);

  nodes(tree, n => n.type === 'button' && words(n) === 'Clear filters')[0].props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.type === 'article').length, 2);
});

test('TradeList UI renders category tabs with live counts and search input only when trades exist', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function TradeList('));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const slots = [];
  let index = 0;
  const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
  const nodes = (node, pred) => Array.isArray(node) ? node.flatMap(c => nodes(c, pred))
    : !node || typeof node !== 'object' ? [] : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
  const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ? String(node)
    : node?.props ? words(node.props.children) : '';

  function TradeStub() {}
  function StatusStub() {}
  const context = {
    React: { Fragment: 'fragment' },
    jsx,
    Trade: TradeStub,
    LocalnetTradeStatus: StatusStub,
    filterLocalnetTrades,
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = value; }];
    },
  };
  runInNewContext(`${code}\nglobalThis.TradeList = TradeList;`, context);

  const trades = [
    makeTrade({ id: 'aa'.repeat(32), chainState: 'funded', canRelease: true, fiatCurrency: 'EUR' }),
    makeTrade({ id: 'bb'.repeat(32), chainState: 'released', fiatCurrency: 'USD' }),
  ];
  const render = (list = trades) => {
    index = 0;
    return context.TradeList({ snapshot: { trades: list, sessions: [] }, busy: false, send: async () => undefined });
  };

  assert.equal(nodes(render([]), n => n.props?.id === 'localnet-trade-search').length, 0, 'no filter bar on empty trade list');

  let tree = render();
  const visibleTrades = t => nodes(t, n => n.type === 'div' && n.props?.hidden === false).flatMap(w => nodes(w, n => n.type === TradeStub));
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2);
  assert.equal(visibleTrades(tree).length, 2);
  const settledTab = nodes(tree, n => n.type === 'button' && words(n) === 'Settled (1)')[0];
  assert.ok(settledTab);
  settledTab.props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2, 'non-matching trades stay mounted so drafts and evidence survive filtering');
  assert.equal(visibleTrades(tree).length, 1);
  assert.equal(visibleTrades(tree)[0].props.trade.id, 'bb'.repeat(32));

  // Search query with no match in Settled hides all trades while keeping them mounted and shows empty-filtered notice.
  nodes(tree, n => n.props?.id === 'localnet-trade-search')[0].props.onChange({ target: { value: 'EUR' } });
  tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2);
  assert.equal(visibleTrades(tree).length, 0);
  assert.match(words(nodes(tree, n => n.props?.['data-testid'] === 'trades-filter-empty')[0]), /No trades match/);

  // Clear restores visibility of both trades.
  nodes(tree, n => n.type === 'button' && words(n) === 'Clear filters')[0].props.onClick();
  tree = render();
  assert.equal(nodes(tree, n => n.type === TradeStub).length, 2);
  assert.equal(visibleTrades(tree).length, 2);
});

