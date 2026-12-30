import { createContext, useContext } from 'react';
import {
  formatExactBaseUnits,
  formatExactFiatMinorUnits,
  formatReviewDeadline,
} from '../ui/trade/review-field-format.ts';
import {
  chainStateLabel,
  intentActionLabel,
  intentStateLabel,
  peerAcceptanceLabel,
  type AssetDecimals,
  type FactRow,
  type TradeFactsInput,
} from './display.ts';
import type { LocalnetReview, LocalnetTradeView } from './protocol.ts';

/** Asset decimals from the verified registry, supplied once by the screen so trade cards need no extra prop. */
export const LocalnetAssetsContext = createContext<readonly AssetDecimals[] | null>(null);

const U256_MAX = (1n << 256n) - 1n;
const withRaw = (label: string | null, raw: string): string => label === null ? raw : `${label} (${raw})`;

function decimalsOf(assetId: string, assets: readonly AssetDecimals[] | null): number | null {
  const entry = assets?.find(candidate => candidate.id === assetId);
  if (!entry || !Number.isInteger(entry.decimals) || entry.decimals < 0 || entry.decimals > 38) return null;
  return entry.decimals;
}

function exactCryptoReading(baseUnits: string, assetId: string, assets: readonly AssetDecimals[] | null): string | null {
  const decimals = decimalsOf(assetId, assets);
  if (decimals === null) return null;
  const formatted = formatExactBaseUnits(baseUnits, decimals);
  if (!formatted.ok || BigInt(formatted.value.baseUnits) > U256_MAX) return null;
  return `${formatted.value.exactDecimal} ${assetId} (${formatted.value.baseUnits} base units at ${decimals} decimals)`;
}

function exactFiatReading(minorUnits: string, scale: number | string, currency: string): string | null {
  const places = typeof scale === 'string' ? (/^[0-9]$/.test(scale) ? Number(scale) : Number.NaN) : scale;
  const formatted = formatExactFiatMinorUnits(minorUnits, places, currency);
  if (!formatted.ok) return null;
  return `${formatted.value.display} (${formatted.value.minorUnits} minor units at ${formatted.value.scale} decimal places)`;
}

function utcDeadlineReading(targetSeconds: string, chainTimeSeconds: string | null): string {
  if (chainTimeSeconds !== null) {
    const againstChain = formatReviewDeadline(targetSeconds, chainTimeSeconds);
    if (againstChain.ok) {
      return `${againstChain.value.absoluteUtc} · ${againstChain.value.relativeText} by the last chain time read (${againstChain.value.unixSeconds} Unix seconds)`;
    }
  }
  const absoluteOnly = formatReviewDeadline(targetSeconds, '0');
  if (absoluteOnly.ok) {
    return `${absoluteOnly.value.absoluteUtc} · chain time not read yet (${absoluteOnly.value.unixSeconds} Unix seconds)`;
  }
  return `${targetSeconds} Unix seconds`;
}

/** Pure exact-BigInt & UTC fact rows for a trade card, preserving raw values beside every reading. */
export function formatTradeFactRows(trade: TradeFactsInput, assets: readonly AssetDecimals[] | null): readonly FactRow[] {
  const crypto = exactCryptoReading(trade.amountBaseUnits, trade.assetId, assets);
  const fiat = exactFiatReading(trade.fiatMinorUnits, trade.fiatScale, trade.fiatCurrency);
  const rows: FactRow[] = [
    { label: 'Crypto amount', lines: [crypto ?? `${trade.amountBaseUnits} base units · ${trade.assetId}`] },
    { label: 'Fiat amount', lines: [fiat ?? `${trade.fiatMinorUnits} minor units · ${trade.fiatCurrency} · scale ${trade.fiatScale}`] },
    { label: 'Accept terms before', lines: [utcDeadlineReading(trade.acceptBeforeSeconds, trade.chainTimeSeconds)] },
    { label: 'Refund available after', lines: [utcDeadlineReading(trade.escrowExpirySeconds, trade.chainTimeSeconds)] },
    { label: 'Acceptance status', lines: [withRaw(peerAcceptanceLabel(trade.peerAcceptance), trade.peerAcceptance)] },
    { label: 'Escrow status', lines: [withRaw(chainStateLabel(trade.chainState), trade.chainState ?? 'unverified')] },
  ];
  if (trade.intents.length > 0) {
    rows.push({
      label: 'Transactions',
      lines: trade.intents.map(intent => {
        const action = intentActionLabel(intent.action);
        const state = intentStateLabel(intent.state);
        const raw = `${intent.action} · ${intent.state}`;
        return action === null || state === null ? raw : `${action}: ${state} (${raw})`;
      }),
    });
  }
  return rows;
}

const fieldOf = (fields: LocalnetReview['fields'], label: string): string | null =>
  fields.find(candidate => candidate.label === label)?.value ?? null;

/** Pure exact-BigInt & UTC plain reading for an open wallet review. Never replaces raw review fields. */
export function formatReviewFactRows(
  fields: LocalnetReview['fields'],
  assets: readonly AssetDecimals[] | null,
  nowSeconds: string | null = null,
): readonly FactRow[] {
  const rows: FactRow[] = [];
  const asset = fieldOf(fields, 'Asset');
  const amount = fieldOf(fields, 'Crypto base units');
  const allowance = fieldOf(fields, 'New allowance in base units');

  const crypto = asset !== null && amount !== null ? exactCryptoReading(amount, asset, assets) : null;
  if (crypto !== null) rows.push({ label: 'Crypto amount', lines: [crypto] });

  const minor = fieldOf(fields, 'Fiat minor units');
  const scale = fieldOf(fields, 'Fiat decimal places');
  const currency = fieldOf(fields, 'Fiat currency');
  const fiat = minor !== null && scale !== null && currency !== null ? exactFiatReading(minor, scale, currency) : null;
  if (fiat !== null) rows.push({ label: 'Fiat amount', lines: [fiat] });

  const accept = fieldOf(fields, 'Accept before (unix seconds)');
  const refund = fieldOf(fields, 'Refund after (unix seconds)');
  for (const [label, seconds] of [['Accept terms before', accept], ['Refund available after', refund]] as const) {
    if (seconds === null) continue;
    const dl = formatReviewDeadline(seconds, nowSeconds ?? '0');
    if (dl.ok) {
      const line = nowSeconds !== null
        ? `${dl.value.combinedDisplay} (${dl.value.unixSeconds} Unix seconds)`
        : `${dl.value.absoluteUtc} (${dl.value.unixSeconds} Unix seconds)`;
      rows.push({ label, lines: [line] });
    }
  }

  const nextAllowance = asset !== null && allowance !== null ? exactCryptoReading(allowance, asset, assets) : null;
  if (nextAllowance !== null) rows.push({ label: 'New token allowance', lines: [nextAllowance] });

  return rows;
}

function Rows({ rows }: { rows: readonly FactRow[] }) {
  return <dl className="localnet-facts">{rows.map(row => <div key={row.label}><dt>{row.label}</dt>
    {row.lines.length === 1 ? <dd>{row.lines[0]}</dd> : <dd><ul>{row.lines.map((line, index) => <li key={index}>{line}</li>)}</ul></dd>}
  </div>)}</dl>;
}

/**
 * Display-only plain reading of one trade: exact BigInt decimal amounts, human-readable UTC deadlines against chain
 * time, and plain words for the protocol tokens. It sits beside the raw rows, which stay visible, and a value that
 * cannot be read is shown raw.
 */
export function LocalnetTradeFacts({ trade }: { readonly trade: LocalnetTradeView }) {
  const rows = formatTradeFactRows(trade, useContext(LocalnetAssetsContext));
  return <section aria-label="Plain reading of this trade" data-testid="trade-plain-reading">
    <h4>Plain reading</h4>
    <Rows rows={rows} />
    <p className="helper">Amounts are exact with zero rounding. Deadlines are shown in UTC alongside raw Unix seconds. Time left is measured against the last chain time read, not this device's clock.</p>
  </section>;
}

/** The same reading for an open wallet review, derived from its fields by label. It never replaces a field. */
export function LocalnetReviewReading({ fields, assets, requests = [], nowSeconds = null }: {
  readonly fields: LocalnetReview['fields'];
  readonly assets: readonly AssetDecimals[] | null;
  /** The exact prompts that follow. Every statement to be signed is shown from the same payload the wallet receives. */
  readonly requests?: LocalnetReview['walletRequests'];
  readonly nowSeconds?: string | null;
}) {
  const rows = formatReviewFactRows(fields, assets, nowSeconds);
  const statements = requests.filter(request => request.method === 'eth_signTypedData_v4');
  const reading = rows.length === 0 ? null : <section aria-label="Plain reading of these terms" data-testid="review-plain-reading">
    <h3>Plain reading</h3>
    <Rows rows={rows} />
    <p className="helper">The fields above are what the wallet is asked to approve. This reading restates them with exact integer arithmetic and UTC timestamps.</p>
  </section>;
  return statements.length === 0 ? reading : <>{reading}<SignedStatements statements={statements} /></>;
}

const STATEMENTS: Readonly<Record<string, string>> = {
  TradeTerms: 'Trade terms: the full agreement between seller and buyer.',
  PeerAcceptance: 'Peer acceptance: links your wallet, your role and both messaging keys to these exact terms, until its deadline.',
};
const STATEMENT_LABELS: Readonly<Record<string, string>> = {
  termsHash: 'Trade ID these terms hash to', role: 'Your role', account: 'Wallet account', ownMessagingKey: 'Your messaging key',
  counterpartyMessagingKey: 'Peer messaging key', notAfterSeconds: 'Valid until', acceptBeforeSeconds: 'Accept before', escrowExpirySeconds: 'Refund after',
  networkId: 'Network', deploymentId: 'Escrow deployment', seller: 'Seller', buyer: 'Buyer', asset: 'Asset contract', assetKind: 'Asset kind',
  amountBaseUnits: 'Amount in base units', orderId: 'Order ID', revision: 'Revision', privateAgreementHash: 'Private agreement hash',
  capabilitiesHash: 'Capabilities hash', sellerNonce: 'Seller nonce', mode: 'Mode', v: 'Format version',
};
/** Values that are a bare number in the signed payload. The number stays visible beside its meaning. */
const STATEMENT_NUMBERS: Readonly<Record<string, readonly string[]>> = { role: ['seller', 'buyer'], assetKind: ['native', 'ERC-20 token'] };
const statementValue = (name: string, value: unknown): string => {
  const meaning = typeof value === 'number' ? STATEMENT_NUMBERS[name]?.[value] : undefined;
  if (meaning !== undefined) return `${meaning} (${String(value)})`;
  const text = String(value), seconds = name.endsWith('Seconds') ? Number(text) * 1000 : NaN;
  return Math.abs(seconds) <= 8.64e15 ? `${text} (${new Date(seconds).toISOString()})` : text;
};
/** One block per signature prompt, in prompt order. An unreadable payload is shown as it is, never left out. */
function SignedStatements({ statements }: { readonly statements: LocalnetReview['walletRequests'] }) {
  return <section aria-label="Statements your wallet will sign" data-testid="review-signed-statements">
    <h3>Statements your wallet will sign</h3>
    {statements.map((request, index) => {
      const raw = String(request.params[1]);
      let type = '', rows: readonly FactRow[] = [{ label: 'Raw statement', lines: [raw] }];
      try {
        const typed = JSON.parse(raw) as { primaryType: string; types: Record<string, readonly { name: string }[]>; domain: Record<string, unknown>; message: Record<string, unknown> };
        const members = typed.types[typed.primaryType]!;
        rows = [...members.map(({ name }) => ({ label: STATEMENT_LABELS[name] ?? name, lines: [statementValue(name, typed.message[name])] })),
          { label: 'Signing domain', lines: [`${String(typed.domain.name)} version ${String(typed.domain.version)}, chain ${String(typed.domain.chainId)}`] },
          { label: 'Escrow contract', lines: [String(typed.domain.verifyingContract)] }];
        type = typed.primaryType;
      } catch { /* The raw statement stays visible. */ }
      return <div key={index} data-statement={type || 'unreadable'}>
        <h4>Signature {index + 1} of {statements.length}{type && <> · <code>{type}</code></>}</h4>
        <p>{STATEMENTS[type] ?? 'This statement has no plain description. Cancel unless you know what it is.'}</p>
        <Rows rows={rows} />
      </div>;
    })}
  </section>;
}

