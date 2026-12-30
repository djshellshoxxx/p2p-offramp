/**
 * Display-only plain-language readings of exact localnet values. Nothing here validates, signs, gates or funds anything:
 * the raw value always stays on screen beside the reading, and any parse failure leaves the raw value alone.
 * Inline English on purpose: this screen is localnet-only and its copy is outside the locale catalog.
 */
import { describeDeadline, formatFiatMinor, formatUnits } from '../ui/trade/trade-terms-display.ts';
import type { LocalnetReview, LocalnetTradeView } from './protocol.ts';

/** The shape of `config.network.assets` this module needs. */
export interface AssetDecimals {
  readonly id: string;
  readonly decimals: number;
  readonly address?: string | null | undefined;
}

/**
 * The single exact-decimal helper for the localnet screens: bigint arithmetic, no float, no rounding, trailing fractional
 * zeros trimmed. `null` for anything `formatUnits` refuses (not a canonical unsigned integer, over uint256, bad decimals).
 */
export function exactDecimal(baseUnits: string, decimals: number): string | null {
  const result = formatUnits(baseUnits, decimals);
  return result.ok ? result.value : null;
}

/** `0.01 native`: the exact decimal amount with the asset id, using the registry's decimals for that asset. */
export function exactAmount(baseUnits: string, assetId: string, assets: readonly AssetDecimals[] | null): string | null {
  const asset = assets?.find(candidate => candidate.id === assetId);
  const decimal = asset ? exactDecimal(baseUnits, asset.decimals) : null;
  return decimal === null ? null : `${decimal} ${assetId}`;
}
const decimalsOf = (assetId: string, assets: readonly AssetDecimals[] | null): number | null => assets?.find(candidate => candidate.id === assetId)?.decimals ?? null;

/** `10.00 USD`: fiat minor units at the agreed scale. `scale` may arrive as a number or as a review field string. */
export function fiatText(minorUnits: string, scale: number | string, currency: string): string | null {
  const places = typeof scale === 'string' ? /^[0-9]$/.test(scale) ? Number(scale) : Number.NaN : scale;
  const result = formatFiatMinor(minorUnits, places, currency);
  return result.ok ? result.value : null;
}

export interface TimeFormat { readonly locale?: string; readonly timeZone?: string }
/** The latest instant a JavaScript Date can hold, in whole seconds. */
const MAX_DATE_SECONDS = 8_640_000_000_000n;
/** A u64 Unix time in the reader's own time zone, or null when it is not a canonical u64 or no Date can hold it. */
export function localDateTime(unixSeconds: string, format: TimeFormat = {}): string | null {
  if (!describeDeadline(unixSeconds, '0').ok || BigInt(unixSeconds) > MAX_DATE_SECONDS) return null;
  try {
    return new Intl.DateTimeFormat(format.locale, { dateStyle: 'medium', timeStyle: 'long', ...(format.timeZone === undefined ? {} : { timeZone: format.timeZone }) })
      .format(Number(BigInt(unixSeconds) * 1000n));
  } catch { return null; }
}

export interface DeadlineReading {
  /** The deadline as a local date and time. */
  readonly local: string;
  /** Time left against the last chain time read, or null when no chain time is known. */
  readonly remaining: string | null;
  readonly expired: boolean;
}
/** Expiry is inclusive, as everywhere else: a chain time at or past the deadline is expired. */
export function readDeadline(unixSeconds: string, chainTimeSeconds: string | null, format: TimeFormat = {}): DeadlineReading | null {
  const local = localDateTime(unixSeconds, format);
  if (local === null) return null;
  const against = chainTimeSeconds === null ? null : describeDeadline(unixSeconds, chainTimeSeconds);
  return against?.ok ? { local, remaining: against.value.text, expired: against.value.state.kind === 'expired' } : { local, remaining: null, expired: false };
}
function deadlineText(unixSeconds: string, chainTimeSeconds: string | null, format: TimeFormat): string {
  const reading = readDeadline(unixSeconds, chainTimeSeconds, format);
  if (reading === null) return `${unixSeconds} Unix seconds`;
  const clock = reading.remaining === null ? 'chain time not read yet' : `${reading.remaining} by the last chain time read`;
  return `${reading.local} · ${clock} (${unixSeconds} Unix seconds)`;
}

// Plain labels for the protocol tokens the trade card prints. An unknown token has no label and is shown as it is.
const PEER_ACCEPTANCE: Readonly<Record<string, string>> = Object.freeze({
  none: 'No wallet has accepted these terms yet',
  'seller-verified': 'The seller\'s wallet acceptance is verified. The buyer\'s is still missing',
  'both-verified': 'Both wallet acceptances are verified',
  withdrawn: 'These terms were withdrawn and can no longer be accepted or funded',
  expired: 'The acceptance window has passed',
  invalid: 'An acceptance did not verify. Do not rely on these terms',
  'recheck-required': 'Saved trade: both acceptances must be rechecked before funding',
});
const CHAIN_STATE: Readonly<Record<string, string>> = Object.freeze({
  absent: 'No escrow has been funded for these terms yet',
  funded: 'The escrow is funded and holds the seller\'s crypto',
  // Settled, not delivered: when the direct transfer fails the escrow records the payout as credit for the recipient to withdraw.
  released: 'The escrow released the trade to the buyer. The payout may be waiting as credit in the escrow, so check the settlement receipt',
  refunded: 'The escrow refunded the trade to the seller. The payout may be waiting as credit in the escrow, so check the settlement receipt',
});
const INTENT_STATE: Readonly<Record<string, string>> = Object.freeze({
  prepared: 'Prepared, not sent',
  'broadcast-unknown': 'May have been sent, outcome unknown',
  pending: 'Sent, waiting to be included in a block',
  confirmed: 'Included in a block, not yet final',
  finalized: 'Final',
  failed: 'Failed',
  reorged: 'Moved by a chain reorganization, not final',
  expired: 'Expired',
  replaced: 'Replaced by a newer attempt',
});
const INTENT_ACTION: Readonly<Record<string, string>> = Object.freeze({
  approve: 'Token allowance', fund: 'Funding', release: 'Release', refund: 'Refund',
});
const labelOf = (table: Readonly<Record<string, string>>, token: string): string | null => Object.hasOwn(table, token) ? table[token]! : null;
export const peerAcceptanceLabel = (token: string): string | null => labelOf(PEER_ACCEPTANCE, token);
/** `null` is the card's own "unverified": the chain has not been read for this trade. */
export const chainStateLabel = (token: string | null): string | null => token === null ? 'The escrow has not been read from the chain yet' : labelOf(CHAIN_STATE, token);
export const intentStateLabel = (token: string): string | null => labelOf(INTENT_STATE, token);
export const intentActionLabel = (token: string): string | null => labelOf(INTENT_ACTION, token);
const withRaw = (label: string | null, raw: string): string => label === null ? raw : `${label} (${raw})`;

export interface FactRow {
  readonly label: string;
  /** One entry per line. Every entry carries its raw value, or is the raw value alone when it could not be read. */
  readonly lines: readonly string[];
}
export type TradeFactsInput = Pick<LocalnetTradeView, 'assetId' | 'amountBaseUnits' | 'fiatCurrency' | 'fiatMinorUnits' | 'fiatScale' | 'acceptBeforeSeconds' |
  'escrowExpirySeconds' | 'peerAcceptance' | 'chainState' | 'chainTimeSeconds' | 'intents'>;

/** Plain readings for the trade card. They sit beside the raw rows and never replace them. */
export function tradeFactRows(trade: TradeFactsInput, assets: readonly AssetDecimals[] | null, format: TimeFormat = {}): readonly FactRow[] {
  const amount = exactAmount(trade.amountBaseUnits, trade.assetId, assets), decimals = decimalsOf(trade.assetId, assets);
  const fiat = fiatText(trade.fiatMinorUnits, trade.fiatScale, trade.fiatCurrency);
  const rows: FactRow[] = [
    { label: 'Crypto amount', lines: [amount === null || decimals === null ? `${trade.amountBaseUnits} base units · ${trade.assetId}`
      : `${amount} (${trade.amountBaseUnits} base units at ${decimals} decimals)`] },
    { label: 'Fiat amount', lines: [fiat === null ? `${trade.fiatMinorUnits} minor units · ${trade.fiatCurrency} · scale ${trade.fiatScale}`
      : `${fiat} (${trade.fiatMinorUnits} minor units at ${trade.fiatScale} decimal places)`] },
    { label: 'Accept terms before', lines: [deadlineText(trade.acceptBeforeSeconds, trade.chainTimeSeconds, format)] },
    { label: 'Refund available after', lines: [deadlineText(trade.escrowExpirySeconds, trade.chainTimeSeconds, format)] },
    { label: 'Acceptance status', lines: [withRaw(peerAcceptanceLabel(trade.peerAcceptance), trade.peerAcceptance)] },
    { label: 'Escrow status', lines: [withRaw(chainStateLabel(trade.chainState), trade.chainState ?? 'unverified')] },
  ];
  if (trade.intents.length > 0) {
    rows.push({ label: 'Transactions', lines: trade.intents.map(intent => {
      const action = intentActionLabel(intent.action), state = intentStateLabel(intent.state), raw = `${intent.action} · ${intent.state}`;
      return action === null || state === null ? raw : `${action}: ${state} (${raw})`;
    }) });
  }
  return rows;
}

const field = (fields: LocalnetReview['fields'], label: string): string | null => fields.find(candidate => candidate.label === label)?.value ?? null;
/**
 * Plain readings derived from a wallet review's fields by their labels. A row appears only when every field it needs is
 * present and reads exactly; the raw fields stay on screen either way and are never replaced.
 */
export function reviewPlainReading(fields: LocalnetReview['fields'], assets: readonly AssetDecimals[] | null, format: TimeFormat = {}): readonly FactRow[] {
  const rows: FactRow[] = [], asset = field(fields, 'Asset');
  const amount = field(fields, 'Crypto base units'), allowance = field(fields, 'New allowance in base units');
  const readAmount = (units: string | null): string | null => units === null || asset === null ? null : exactAmount(units, asset, assets);
  const decimals = asset === null ? null : decimalsOf(asset, assets);
  const exact = readAmount(amount);
  if (exact !== null && amount !== null && decimals !== null) rows.push({ label: 'Crypto amount', lines: [`${exact} (${amount} base units at ${decimals} decimals)`] });
  const minor = field(fields, 'Fiat minor units'), scale = field(fields, 'Fiat decimal places'), currency = field(fields, 'Fiat currency');
  const fiat = minor === null || scale === null || currency === null ? null : fiatText(minor, scale, currency);
  if (fiat !== null) rows.push({ label: 'Fiat amount', lines: [`${fiat} (${minor} minor units at ${scale} decimal places)`] });
  const accept = field(fields, 'Accept before (unix seconds)'), refund = field(fields, 'Refund after (unix seconds)');
  for (const [label, seconds] of [['Accept terms before', accept], ['Refund available after', refund]] as const) {
    const local = seconds === null ? null : localDateTime(seconds, format);
    if (local !== null) rows.push({ label, lines: [`${local} (${seconds} Unix seconds)`] });
  }
  const next = readAmount(allowance);
  if (next !== null && allowance !== null && decimals !== null) rows.push({ label: 'New token allowance', lines: [`${next} (${allowance} base units at ${decimals} decimals)`] });
  return rows;
}
