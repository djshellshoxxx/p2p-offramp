/**
 * Pure, deterministic marketplace offer & trade-history filtering, sorting, and republish-draft helpers.
 * Display/discovery organization only: never mutates inputs, never throws on user filter strings,
 * and never grants trade, signing, or settlement authority.
 */
import type { LocalnetAdView, LocalnetTradeView } from './protocol.ts';

export type MarketScopeFilter = 'all' | 'others' | 'own';
export type MarketSortOrder = 'soonest-expiry' | 'latest-expiry' | 'amount-asc' | 'amount-desc';

export interface MarketFilterCriteria {
  readonly assetId?: string | undefined;
  readonly currency?: string | undefined;
  readonly scope?: MarketScopeFilter | undefined;
  readonly minAmountBaseUnits?: string | undefined;
  readonly maxAmountBaseUnits?: string | undefined;
  readonly sort?: MarketSortOrder | undefined;
}

export interface MarketFilterResult {
  readonly offers: readonly LocalnetAdView[];
  readonly activeCount: number;
  readonly expiredCount: number;
  readonly activeFilterCount: number;
  readonly boundsError: string | null;
  readonly hasInvalidBounds: boolean;
}

export interface MarketFacets {
  readonly assetIds: readonly string[];
  readonly currencies: readonly string[];
}

export type BaseUnitBoundParse =
  | { readonly ok: true; readonly value: bigint | null }
  | { readonly ok: false; readonly error: string };

export type TradeCategoryFilter = 'all' | 'active' | 'action-needed' | 'settled' | 'expired-or-unfunded';

export interface TradeFilterCriteria {
  readonly category?: TradeCategoryFilter | undefined;
  readonly query?: string | undefined;
}

export interface TradeCategoryCounts {
  readonly all: number;
  readonly active: number;
  readonly 'action-needed': number;
  readonly settled: number;
  readonly 'expired-or-unfunded': number;
}

export interface TradeClassification {
  readonly settled: boolean;
  readonly expiredOrUnfunded: boolean;
  readonly active: boolean;
  readonly actionNeeded: boolean;
}

export interface TradeFilterResult {
  readonly trades: readonly LocalnetTradeView[];
  readonly counts: TradeCategoryCounts;
  readonly total: number;
}

export interface RepublishDraft {
  readonly sourceAdKey: string;
  readonly assetId: string;
  readonly amountBaseUnits: string;
  readonly currency: string;
  readonly note: string;
}

export const DEFAULT_MARKET_FILTER: MarketFilterCriteria = Object.freeze({
  assetId: undefined,
  currency: undefined,
  scope: 'all',
  minAmountBaseUnits: undefined,
  maxAmountBaseUnits: undefined,
  sort: 'soonest-expiry',
});

export const REPUBLISH_HELPER_NOTE =
  'Publishing creates or updates your public listing only. Existing private negotiations, signed terms, and funded escrows remain unchanged.';

const CANONICAL_UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const POSITIVE_UINT = /^[1-9][0-9]{0,77}$/;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const UNRESOLVED_INTENT_STATES = new Set(['prepared', 'broadcast-unknown', 'pending', 'confirmed', 'reorged']);

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const compareBigInts = (left: bigint, right: bigint): number => (left < right ? -1 : left > right ? 1 : 0);

function parseCanonicalUint(raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !CANONICAL_UINT.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/**
 * Validates an optional min/max base-unit filter bound without throwing.
 * Blank/whitespace-only values mean "no bound". Non-canonical numbers (decimals,
 * signs, leading zeros, scientific notation, non-digits) are rejected gracefully.
 */
export function parseBaseUnitBound(raw: string | undefined): BaseUnitBoundParse {
  if (raw === undefined) return Object.freeze({ ok: true, value: null });
  if (typeof raw !== 'string') {
    return Object.freeze({ ok: false, error: 'Enter whole-number base units without decimals or leading zeros.' });
  }
  const trimmed = raw.trim();
  if (trimmed === '') return Object.freeze({ ok: true, value: null });
  if (!CANONICAL_UINT.test(trimmed)) {
    return Object.freeze({ ok: false, error: 'Enter whole-number base units without decimals or leading zeros.' });
  }
  return Object.freeze({ ok: true, value: BigInt(trimmed) });
}

function isUnexpiredAd(ad: LocalnetAdView, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const expiresSeconds = parseCanonicalUint(ad.expiresAtSeconds);
  if (expiresSeconds === null) return false;
  const nowFloorMs = BigInt(Math.floor(nowMs));
  return expiresSeconds * 1000n > nowFloorMs;
}

/** Extracts sorted distinct asset IDs and fiat currencies from unexpired listings. */
export function collectMarketFacets(ads: readonly LocalnetAdView[], nowMs: number): MarketFacets {
  const assetSet = new Set<string>();
  const currencySet = new Set<string>();
  for (const ad of ads) {
    if (!isUnexpiredAd(ad, nowMs)) continue;
    if (typeof ad.assetId === 'string' && ad.assetId.trim() !== '') assetSet.add(ad.assetId);
    if (typeof ad.currency === 'string' && ad.currency.trim() !== '') currencySet.add(ad.currency.trim().toUpperCase());
  }
  return Object.freeze({
    assetIds: Object.freeze([...assetSet].sort(compareStrings)),
    currencies: Object.freeze([...currencySet].sort(compareStrings)),
  });
}

/**
 * Filters out expired ads and applies asset, currency, scope, BigInt amount bounds,
 * and deterministic sorting without mutating the input array or throwing on bad filter input.
 */
export function filterLocalnetAds(
  ads: readonly LocalnetAdView[],
  criteria: MarketFilterCriteria = DEFAULT_MARKET_FILTER,
  nowMs: number = Date.now(),
): MarketFilterResult {
  const safeAds = Array.isArray(ads) ? ads : [];
  const active: LocalnetAdView[] = [];
  for (const ad of safeAds) {
    if (isUnexpiredAd(ad, nowMs)) active.push(ad);
  }
  const activeCount = active.length;
  const expiredCount = safeAds.length - activeCount;

  const assetFilter = typeof criteria.assetId === 'string' ? criteria.assetId.trim() : '';
  const useAsset = assetFilter !== '' && assetFilter !== 'all';
  const currencyFilter = typeof criteria.currency === 'string' ? criteria.currency.trim().toUpperCase() : '';
  const useCurrency = currencyFilter !== '' && currencyFilter !== 'ALL';
  const scope: MarketScopeFilter = criteria.scope === 'others' || criteria.scope === 'own' ? criteria.scope : 'all';
  const sort: MarketSortOrder =
    criteria.sort === 'latest-expiry' || criteria.sort === 'amount-asc' || criteria.sort === 'amount-desc'
      ? criteria.sort
      : 'soonest-expiry';

  const minParsed = parseBaseUnitBound(criteria.minAmountBaseUnits);
  const maxParsed = parseBaseUnitBound(criteria.maxAmountBaseUnits);
  const minRawSet = typeof criteria.minAmountBaseUnits === 'string' && criteria.minAmountBaseUnits.trim() !== '';
  const maxRawSet = typeof criteria.maxAmountBaseUnits === 'string' && criteria.maxAmountBaseUnits.trim() !== '';

  let activeFilterCount = 0;
  if (useAsset) activeFilterCount++;
  if (useCurrency) activeFilterCount++;
  if (scope !== 'all') activeFilterCount++;
  if (minRawSet) activeFilterCount++;
  if (maxRawSet) activeFilterCount++;

  if (!minParsed.ok) {
    return Object.freeze({
      offers: Object.freeze([]),
      activeCount,
      expiredCount,
      activeFilterCount,
      boundsError: minParsed.error,
      hasInvalidBounds: true,
    });
  }
  if (!maxParsed.ok) {
    return Object.freeze({
      offers: Object.freeze([]),
      activeCount,
      expiredCount,
      activeFilterCount,
      boundsError: maxParsed.error,
      hasInvalidBounds: true,
    });
  }
  if (minParsed.value !== null && maxParsed.value !== null && minParsed.value > maxParsed.value) {
    return Object.freeze({
      offers: Object.freeze([]),
      activeCount,
      expiredCount,
      activeFilterCount,
      boundsError: 'Minimum amount cannot exceed maximum amount.',
      hasInvalidBounds: true,
    });
  }

  const minBound = minParsed.value;
  const maxBound = maxParsed.value;
  const matched = active.filter(ad => {
    if (useAsset && ad.assetId !== assetFilter) return false;
    if (useCurrency && (typeof ad.currency !== 'string' || ad.currency.trim().toUpperCase() !== currencyFilter)) return false;
    if (scope === 'own' && !ad.own) return false;
    if (scope === 'others' && ad.own) return false;
    if (minBound !== null || maxBound !== null) {
      const amount = parseCanonicalUint(ad.amountBaseUnits);
      if (amount === null) return false;
      if (minBound !== null && amount < minBound) return false;
      if (maxBound !== null && amount > maxBound) return false;
    }
    return true;
  });

  matched.sort((left, right) => {
    const leftExpiry = parseCanonicalUint(left.expiresAtSeconds) ?? 0n;
    const rightExpiry = parseCanonicalUint(right.expiresAtSeconds) ?? 0n;
    if (sort === 'soonest-expiry') {
      return compareBigInts(leftExpiry, rightExpiry) || compareStrings(left.key, right.key);
    }
    if (sort === 'latest-expiry') {
      return compareBigInts(rightExpiry, leftExpiry) || compareStrings(left.key, right.key);
    }
    const leftAmount = parseCanonicalUint(left.amountBaseUnits);
    const rightAmount = parseCanonicalUint(right.amountBaseUnits);
    if (leftAmount === null && rightAmount === null) {
      return compareBigInts(leftExpiry, rightExpiry) || compareStrings(left.key, right.key);
    }
    if (leftAmount === null) return 1;
    if (rightAmount === null) return -1;
    const byAmount = sort === 'amount-asc' ? compareBigInts(leftAmount, rightAmount) : compareBigInts(rightAmount, leftAmount);
    return byAmount || compareBigInts(leftExpiry, rightExpiry) || compareStrings(left.key, right.key);
  });

  return Object.freeze({
    offers: Object.freeze(matched),
    activeCount,
    expiredCount,
    activeFilterCount,
    boundsError: null,
    hasInvalidBounds: false,
  });
}

/** Classifies a single localnet trade view into display categories for history filtering. */
export function classifyLocalnetTrade(trade: LocalnetTradeView): TradeClassification {
  const settled = trade.chainState === 'released' || trade.chainState === 'refunded';
  const intents = Array.isArray(trade.intents) ? trade.intents : [];
  const hasUnresolvedIntent = intents.some(intent => UNRESOLVED_INTENT_STATES.has(intent.state) || intent.unsettled === true);
  const hasApprovalRecovery = intents.some(intent => intent.canRecoverApproval === true);

  const acceptBefore = parseCanonicalUint(trade.acceptBeforeSeconds);
  const chainTime = trade.chainTimeSeconds === null ? null : parseCanonicalUint(trade.chainTimeSeconds);
  const acceptancePassedOnChain =
    trade.chainState === 'absent' && acceptBefore !== null && chainTime !== null && chainTime >= acceptBefore;

  const terminalUnfunded =
    !settled &&
    !hasUnresolvedIntent &&
    (trade.chainState === 'absent' || trade.chainState === null) &&
    (trade.peerAcceptance === 'expired' ||
      trade.peerAcceptance === 'withdrawn' ||
      trade.peerAcceptance === 'invalid' ||
      trade.resumption === 'unavailable' ||
      trade.resumption === 'blocked' ||
      (trade.chainState === 'absent' && trade.canArchive === true) ||
      acceptancePassedOnChain);

  const active = !settled && !terminalUnfunded;
  const actionNeeded =
    trade.canApprove === true ||
    trade.canFund === true ||
    trade.canRelease === true ||
    trade.canRefund === true ||
    trade.canResume === true ||
    trade.canCheckPayment === true ||
    hasApprovalRecovery ||
    (trade.restored === true && trade.chainState === 'absent' && trade.resumption === 'required');

  return Object.freeze({
    settled,
    expiredOrUnfunded: terminalUnfunded,
    active,
    actionNeeded,
  });
}

function matchesTradeQuery(trade: LocalnetTradeView, normalizedQuery: string): boolean {
  if (normalizedQuery === '') return true;
  const fields: string[] = [
    trade.id,
    trade.seller,
    trade.buyer,
    trade.fiatCurrency,
    trade.assetId,
    trade.role,
    trade.chainState ?? 'unverified',
    trade.peerAcceptance,
  ];
  if (Array.isArray(trade.intents)) {
    for (const intent of trade.intents) {
      if (intent.hash) fields.push(intent.hash);
    }
  }
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(normalizedQuery));
}

/**
 * Filters trades by search query and category while reporting live counts per category
 * across the query-matched set (so UI tabs always show accurate live counts).
 */
export function filterLocalnetTrades(
  trades: readonly LocalnetTradeView[],
  filter: TradeFilterCriteria = {},
): TradeFilterResult {
  const safeTrades = Array.isArray(trades) ? trades : [];
  const normalizedQuery = typeof filter.query === 'string' ? filter.query.trim().toLowerCase() : '';
  const category: TradeCategoryFilter =
    filter.category === 'active' ||
    filter.category === 'action-needed' ||
    filter.category === 'settled' ||
    filter.category === 'expired-or-unfunded'
      ? filter.category
      : 'all';

  let activeCount = 0;
  let actionNeededCount = 0;
  let settledCount = 0;
  let expiredOrUnfundedCount = 0;
  const queryMatched: { readonly trade: LocalnetTradeView; readonly cls: TradeClassification }[] = [];

  for (const trade of safeTrades) {
    if (!matchesTradeQuery(trade, normalizedQuery)) continue;
    const cls = classifyLocalnetTrade(trade);
    if (cls.active) activeCount++;
    if (cls.actionNeeded) actionNeededCount++;
    if (cls.settled) settledCount++;
    if (cls.expiredOrUnfunded) expiredOrUnfundedCount++;
    queryMatched.push({ trade, cls });
  }

  const filtered = queryMatched
    .filter(({ cls }) => {
      if (category === 'all') return true;
      if (category === 'active') return cls.active;
      if (category === 'action-needed') return cls.actionNeeded;
      if (category === 'settled') return cls.settled;
      return cls.expiredOrUnfunded;
    })
    .map(({ trade }) => trade);

  return Object.freeze({
    trades: Object.freeze(filtered),
    counts: Object.freeze({
      all: queryMatched.length,
      active: activeCount,
      'action-needed': actionNeededCount,
      settled: settledCount,
      'expired-or-unfunded': expiredOrUnfundedCount,
    }),
    total: safeTrades.length,
  });
}

/**
 * Extracts validated pre-fill values from an own active offer so sellers can edit
 * and republish a listing without touching existing private negotiations or accepted trades.
 * Returns null for non-own offers or malformed listing fields.
 */
export function buildRepublishDraft(
  ad: LocalnetAdView | null | undefined,
  allowedAssetIds?: readonly string[],
): RepublishDraft | null {
  if (!ad || ad.own !== true) return null;
  if (typeof ad.key !== 'string' || ad.key.length === 0) return null;
  if (typeof ad.assetId !== 'string' || ad.assetId.trim() === '') return null;
  if (allowedAssetIds !== undefined && !allowedAssetIds.includes(ad.assetId)) return null;
  if (typeof ad.amountBaseUnits !== 'string' || !POSITIVE_UINT.test(ad.amountBaseUnits)) return null;
  if (typeof ad.currency !== 'string') return null;
  const currency = ad.currency.trim().toUpperCase();
  if (!ISO_CURRENCY.test(currency)) return null;
  return Object.freeze({
    sourceAdKey: ad.key,
    assetId: ad.assetId,
    amountBaseUnits: ad.amountBaseUnits,
    currency,
    note: REPUBLISH_HELPER_NOTE,
  });
}
