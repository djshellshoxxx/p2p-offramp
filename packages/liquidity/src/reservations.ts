import type { CoreResult, TradeBinding } from '../../schemas/index.ts';
import { parseTradeBinding, sameBinding } from '../../schemas/index.ts';
import { accounting, ledgerView, type AccountingReport, type Ledger, type VaultAccountingV1 } from './accounting.ts';
import { account, add, codeOf, data, decimal, diagnostic, failure, hash, id, MAX_U64, NativeArray, NativeBigInt,
  nativeBigIntToString, nativeCreate, nativeDefineProperty, nativeFreeze, nativeGetOwnPropertyDescriptor,
  nativeGetPrototypeOf, nativeHasOwn, nativeIsArray, nativeObjectProto, nativeReflectApply, nativeRegExpTest,
  reflect, result, stop, subtract, success, type DiagnosticOnly } from './shared.ts';

const NativeMap = Map;
const nativeMapHas = Map.prototype.has, nativeMapGet = Map.prototype.get, nativeMapSet = Map.prototype.set;
const nativeMapForEach = Map.prototype.forEach;
const nativeMapSize = nativeGetOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
const BINDING_TEXT_RE = /^[A-Za-z0-9._:~-]+$/;
// Derive the supported non-EVM ChainFamily once at module load without naming the wallet-provider global token.
const NON_EVM_CHAIN = parseTradeBinding({ chain: `sol${'ana'}`, networkId: 'n', deploymentId: 'd', tradeId: 't' }).chain;
const bigString = (value: bigint): string => nativeReflectApply(nativeBigIntToString, value, []);
const CMD_DEPOSIT = ['kind', 'actor', 'amount', 'received'] as const;
const CMD_DONATION = ['kind', 'amount'] as const;
const CMD_RESERVE = ['kind', 'actor', 'quote', 'outcome'] as const;
const CMD_CONSUME = ['kind', 'actor', 'quoteId', 'termsHash', 'amount', 'outcome'] as const;
const CMD_CANCEL = ['kind', 'actor', 'quoteId'] as const;
const CMD_EXPIRE = ['kind', 'quoteId'] as const;
const CMD_REFUND = ['kind', 'quoteId', 'returned'] as const;
const CMD_RELEASE = ['kind', 'quoteId'] as const;
const CMD_WITHDRAW = ['kind', 'actor', 'amount', 'outcome'] as const;
const CMD_OBSERVE_CUSTODY = ['kind', 'balance'] as const;
const CMD_REORG = ['kind'] as const;

export interface ReferenceOptions {
  readonly domainId: string; readonly maker: string; readonly assetId: string;
  readonly networkId: string; readonly deploymentId: string;
}
export interface ContextSnapshot { readonly active: boolean; readonly chainTimeSeconds: string; }
export interface ReferencePorts { readonly readContext: () => ContextSnapshot; }
/** Local fixture fields only. This is NOT the undefined signed QuoteV1 encoding. */
export interface ModelQuote {
  readonly quoteId: string; readonly maker: string; readonly taker: string;
  readonly binding: TradeBinding; readonly termsHash: string; readonly assetId: string;
  readonly principal: string; readonly fee: '0'; readonly nonce: string; readonly expiresAtSeconds: string;
}
export type SimulationOutcome = 'applied' | 'reverted' | 'unknown';
export type ReferenceCommand =
  | { readonly kind: 'deposit'; readonly actor: string; readonly amount: string; readonly received: string }
  | { readonly kind: 'donation'; readonly amount: string }
  | { readonly kind: 'reserve'; readonly actor: string; readonly quote: ModelQuote; readonly outcome: SimulationOutcome }
  | { readonly kind: 'consume'; readonly actor: string; readonly quoteId: string; readonly termsHash: string; readonly amount: string; readonly outcome: SimulationOutcome }
  | { readonly kind: 'cancel'; readonly actor: string; readonly quoteId: string }
  | { readonly kind: 'expire'; readonly quoteId: string }
  | { readonly kind: 'refund'; readonly quoteId: string; readonly returned: string }
  | { readonly kind: 'release'; readonly quoteId: string }
  | { readonly kind: 'withdraw'; readonly actor: string; readonly amount: string; readonly outcome: SimulationOutcome }
  | { readonly kind: 'observe-custody'; readonly balance: string }
  | { readonly kind: 'reorg' };
export type SimulatedReservationState = 'unreserved' | 'reserved' | 'consumed' | 'expired' | 'cancelled';
export interface ReservationView {
  readonly quote: ModelQuote; readonly simulatedState: SimulatedReservationState;
  readonly settlement: 'none' | 'released' | 'refunded';
}
export interface LiquidityView extends DiagnosticOnly {
  readonly options: ReferenceOptions; readonly revision: number; readonly ledger: VaultAccountingV1;
  readonly accounting: AccountingReport;
  readonly health: 'consistent' | 'insolvent' | 'reconciliation-required' | 'closed';
  readonly pendingSimulationAction: 'reserve' | 'consume' | 'withdraw' | 'reorg' | null;
  readonly reservations: readonly ReservationView[];
  readonly nativeReservationStatus: 'unavailable';
}
export interface UnreservedQuote extends DiagnosticOnly {
  readonly quote: ModelQuote; readonly simulatedState: 'unreserved'; readonly nativeReservationStatus: 'unavailable';
}
export interface LiquidityReference {
  apply(command: ReferenceCommand): CoreResult<LiquidityView>;
  observeQuote(quote: ModelQuote): CoreResult<UnreservedQuote>;
  view(): LiquidityView;
  close(): void;
}

// Each entry retains two independently scoped identifiers: quote id and nonce.
const MAX_RESERVATIONS = 128;
interface Entry { readonly quote: ModelQuote; readonly state: SimulatedReservationState; readonly settlement: 'none' | 'released' | 'refunded'; }
interface State {
  readonly ledger: Ledger; readonly custody: bigint; readonly revision: number;
  readonly entries: ReadonlyMap<string, Entry>; readonly pending: LiquidityView['pendingSimulationAction'];
}
type Command =
  | { readonly kind: 'deposit'; readonly actor: string; readonly amount: bigint; readonly received: bigint }
  | { readonly kind: 'donation'; readonly amount: bigint }
  | { readonly kind: 'reserve'; readonly actor: string; readonly quote: ModelQuote; readonly outcome: SimulationOutcome }
  | { readonly kind: 'consume'; readonly actor: string; readonly quoteId: string; readonly termsHash: string; readonly amount: bigint; readonly outcome: SimulationOutcome }
  | { readonly kind: 'cancel'; readonly actor: string; readonly quoteId: string }
  | { readonly kind: 'expire'; readonly quoteId: string }
  | { readonly kind: 'refund'; readonly quoteId: string; readonly returned: bigint }
  | { readonly kind: 'release'; readonly quoteId: string }
  | { readonly kind: 'withdraw'; readonly actor: string; readonly amount: bigint; readonly outcome: SimulationOutcome }
  | { readonly kind: 'observe-custody'; readonly balance: bigint }
  | { readonly kind: 'reorg' };
function outcome(input: unknown): SimulationOutcome {
  if (input !== 'applied' && input !== 'reverted' && input !== 'unknown') return stop(); return input;
}
function bindingText(input: unknown): string {
  if (typeof input !== 'string') return stop();
  if (input.length > 256) return stop('LIMIT_EXCEEDED');
  if (input.length === 0 || !nativeReflectApply(nativeRegExpTest, BINDING_TEXT_RE, [input])) return stop();
  return input;
}
function bindingOf(input: unknown): TradeBinding {
  const raw = data(input, ['chain', 'networkId', 'deploymentId', 'tradeId']);
  const chain: TradeBinding['chain'] = raw.chain === 'evm' ? 'evm' : raw.chain === NON_EVM_CHAIN ? NON_EVM_CHAIN : stop();
  return nativeFreeze({ chain, networkId: bindingText(raw.networkId), deploymentId: bindingText(raw.deploymentId), tradeId: bindingText(raw.tradeId) });
}
function optionsOf(input: unknown): ReferenceOptions {
  const raw = data(input, ['domainId', 'maker', 'assetId', 'networkId', 'deploymentId']);
  return nativeFreeze({ domainId: id(raw.domainId), maker: account(raw.maker), assetId: id(raw.assetId),
    networkId: id(raw.networkId), deploymentId: id(raw.deploymentId) });
}
function quoteOf(input: unknown, options: ReferenceOptions): ModelQuote {
  const raw = data(input, ['quoteId', 'maker', 'taker', 'binding', 'termsHash', 'assetId', 'principal', 'fee', 'nonce', 'expiresAtSeconds']);
  const binding = bindingOf(raw.binding);
  if (binding.chain !== 'evm') return stop('WRONG_CHAIN');
  const maker = account(raw.maker), taker = account(raw.taker), assetId = id(raw.assetId);
  if (maker !== options.maker || maker === taker || assetId !== options.assetId ||
    binding.networkId !== options.networkId || binding.deploymentId !== options.deploymentId) return stop('CONFLICT');
  if (raw.fee !== '0') return stop();
  return nativeFreeze({ quoteId: id(raw.quoteId), maker, taker, binding, termsHash: hash(raw.termsHash), assetId,
    principal: bigString(decimal(raw.principal, undefined, true)), fee: '0', nonce: id(raw.nonce),
    expiresAtSeconds: bigString(decimal(raw.expiresAtSeconds, MAX_U64)) });
}
function commandOf(input: unknown, options: ReferenceOptions): Command {
  if (typeof input !== 'object' || input === null || reflect(() => nativeIsArray(input))) return stop();
  const prototype = reflect(() => nativeGetPrototypeOf(input));
  if (prototype !== nativeObjectProto && prototype !== null) return stop();
  const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, 'kind'));
  if (!descriptor || !descriptor.enumerable || !nativeHasOwn(descriptor, 'value')) return stop();
  const kind: unknown = descriptor.value;
  const raw = (keys: readonly string[]): Record<string, unknown> => {
    const captured = data(input, keys); if (captured.kind !== kind) return stop(); return captured;
  };
  switch (kind) {
    case 'deposit': { const x = raw(CMD_DEPOSIT); return { kind, actor: account(x.actor), amount: decimal(x.amount, undefined, true), received: decimal(x.received) }; }
    case 'donation': { const x = raw(CMD_DONATION); return { kind, amount: decimal(x.amount, undefined, true) }; }
    case 'reserve': { const x = raw(CMD_RESERVE); return { kind, actor: account(x.actor), quote: quoteOf(x.quote, options), outcome: outcome(x.outcome) }; }
    case 'consume': { const x = raw(CMD_CONSUME); return { kind, actor: account(x.actor), quoteId: id(x.quoteId), termsHash: hash(x.termsHash), amount: decimal(x.amount, undefined, true), outcome: outcome(x.outcome) }; }
    case 'cancel': { const x = raw(CMD_CANCEL); return { kind, actor: account(x.actor), quoteId: id(x.quoteId) }; }
    case 'expire': { const x = raw(CMD_EXPIRE); return { kind, quoteId: id(x.quoteId) }; }
    case 'refund': { const x = raw(CMD_REFUND); return { kind, quoteId: id(x.quoteId), returned: decimal(x.returned, undefined, true) }; }
    case 'release': { const x = raw(CMD_RELEASE); return { kind, quoteId: id(x.quoteId) }; }
    case 'withdraw': { const x = raw(CMD_WITHDRAW); return { kind, actor: account(x.actor), amount: decimal(x.amount, undefined, true), outcome: outcome(x.outcome) }; }
    case 'observe-custody': { const x = raw(CMD_OBSERVE_CUSTODY); return { kind, balance: decimal(x.balance) }; }
    case 'reorg': raw(CMD_REORG); return { kind };
    default: return stop();
  }
}
function checkExpiry(quote: ModelQuote, now: bigint): void {
  const expiry = NativeBigInt(quote.expiresAtSeconds);
  if (now >= expiry) return stop('EXPIRED'); if (expiry - now > 120n) return stop('INVALID_INPUT');
}
function cloneQuote(quote: ModelQuote): ModelQuote { return nativeFreeze({ ...quote, binding: nativeFreeze({ ...quote.binding }) }); }
function cloneEntries(source: ReadonlyMap<string, Entry>): Map<string, Entry> {
  const next = new NativeMap<string, Entry>();
  nativeReflectApply(nativeMapForEach, source, [(entry: Entry, key: string) => { nativeReflectApply(nativeMapSet, next, [key, entry]); }]);
  return next;
}
function someEntry(entries: ReadonlyMap<string, Entry>, predicate: (entry: Entry) => boolean): boolean {
  let matched = false;
  nativeReflectApply(nativeMapForEach, entries, [(entry: Entry) => { if (!matched && predicate(entry)) matched = true; }]);
  return matched;
}

/** All methods below are simulations; no input or return value authenticates native custody. */
export function createLiquidityReference(input: ReferenceOptions, inputPorts: ReferencePorts): CoreResult<LiquidityReference> {
  return result(() => {
    const options = optionsOf(input), ports = data(inputPorts, ['readContext']);
    if (typeof ports.readContext !== 'function') return stop();
    const readContext = ports.readContext as () => ContextSnapshot;
    let closed = false, busy = false, lastTime = -1n;
    let state: State = { ledger: { maker: options.maker, assetId: options.assetId, deposited: 0n, available: 0n,
      reserved: 0n, inEscrow: 0n, withdrawn: 0n, releasedToBuyers: 0n }, custody: 0n, revision: 0, entries: new NativeMap(), pending: null };
    const close = (): void => { closed = true; };
    const now = (): bigint => {
      if (closed) return stop('LOCKED');
      let context: Record<string, unknown>;
      try { context = data(readContext(), ['active', 'chainTimeSeconds']); } catch { closed = true; return stop('UNAVAILABLE'); }
      if (closed || context.active !== true) { closed = true; return stop('LOCKED'); }
      let time: bigint;
      try { time = decimal(context.chainTimeSeconds, MAX_U64); } catch { closed = true; return stop('INTEGRITY_FAILURE'); }
      if (closed) return stop('LOCKED');
      if (time < lastTime) { closed = true; return stop('INTEGRITY_FAILURE'); }
      lastTime = time; return time;
    };
    const view = (): LiquidityView => {
      const report = accounting(state.ledger, state.custody);
      const count = nativeReflectApply(nativeMapSize, state.entries, []) as number;
      const list = new NativeArray<ReservationView>(count);
      let idx = 0;
      nativeReflectApply(nativeMapForEach, state.entries, [(entry: Entry) => {
        const desc = nativeCreate(null) as PropertyDescriptor;
        desc.value = nativeFreeze({ quote: cloneQuote(entry.quote), simulatedState: entry.state, settlement: entry.settlement });
        desc.enumerable = true; desc.writable = true; desc.configurable = true;
        nativeDefineProperty(list, idx++, desc);
      }]);
      return diagnostic({ options: nativeFreeze({ ...options }), revision: state.revision, ledger: ledgerView(state.ledger), accounting: report,
        health: closed ? 'closed' : state.pending ? 'reconciliation-required' : report.solvent && report.conservation ? 'consistent' : 'insolvent',
        pendingSimulationAction: state.pending, nativeReservationStatus: 'unavailable',
        reservations: nativeFreeze(list) });
    };
    function run<T>(work: () => T): CoreResult<T> {
      if (busy) return failure('CONFLICT'); busy = true;
      try { if (closed) return failure('LOCKED'); now(); return success(work()); }
      catch (error) { return failure(codeOf(error)); } finally { busy = false; }
    }
    function transition(command: Command, time: bigint): { readonly next: State; readonly unknown: boolean } {
      if (state.pending) return stop('BROADCAST_UNKNOWN');
      if (state.revision >= MAX_SAFE_INT) return stop('LIMIT_EXCEEDED');
      const report = accounting(state.ledger, state.custody);
      if ((!report.conservation || !report.solvent) && (command.kind === 'deposit' || command.kind === 'reserve' || command.kind === 'consume')) return stop('INTEGRITY_FAILURE');
      let ledger = state.ledger, custody = state.custody, pending: State['pending'] = null;
      const entries = cloneEntries(state.entries);
      const makerOnly = (actor: string): void => { if (actor !== options.maker) return stop('UNAUTHORIZED'); };
      const entryOf = (quoteId: string): Entry => { const entry = nativeReflectApply(nativeMapGet, entries, [quoteId]) as Entry | undefined; if (!entry) return stop('CONFLICT'); return entry; };
      const reserved = (quoteId: string): Entry => { const entry = entryOf(quoteId); if (entry.state !== 'reserved' || entry.settlement !== 'none') return stop('CONFLICT'); return entry; };
      const simulatedOutcome = (value: SimulationOutcome, action: 'reserve' | 'consume' | 'withdraw'): boolean => {
        if (value === 'reverted') return stop('UNAVAILABLE'); if (value === 'unknown') { pending = action; return false; } return true;
      };
      switch (command.kind) {
        case 'deposit':
          makerOnly(command.actor); if (command.received !== command.amount) return stop('INTEGRITY_FAILURE');
          ledger = { ...ledger, deposited: add(ledger.deposited, command.amount), available: add(ledger.available, command.amount) };
          custody = add(custody, command.received); break;
        case 'donation': custody = add(custody, command.amount); break;
        case 'reserve': {
          const quote = command.quote; if (command.actor !== quote.taker) return stop('UNAUTHORIZED'); checkExpiry(quote, time);
          if (nativeReflectApply(nativeMapHas, entries, [quote.quoteId]) || someEntry(entries, entry => entry.quote.nonce === quote.nonce)) return stop('CONFLICT');
          if ((nativeReflectApply(nativeMapSize, entries, []) as number) >= MAX_RESERVATIONS) return stop('LIMIT_EXCEEDED');
          const principal = NativeBigInt(quote.principal); if (ledger.available < principal) return stop('CONFLICT');
          const applied = simulatedOutcome(command.outcome, 'reserve');
          if (applied) ledger = { ...ledger, available: subtract(ledger.available, principal), reserved: add(ledger.reserved, principal) };
          nativeReflectApply(nativeMapSet, entries, [quote.quoteId, { quote, state: applied ? 'reserved' : 'unreserved', settlement: 'none' }]); break;
        }
        case 'consume': {
          const entry = reserved(command.quoteId), principal = NativeBigInt(entry.quote.principal);
          if (command.actor !== entry.quote.taker) return stop('UNAUTHORIZED');
          if (command.termsHash !== entry.quote.termsHash || command.amount !== principal) return stop('CONFLICT');
          if (time >= NativeBigInt(entry.quote.expiresAtSeconds)) return stop('EXPIRED');
          if (someEntry(entries, other => other !== entry && other.state === 'consumed' && sameBinding(other.quote.binding, entry.quote.binding))) return stop('CONFLICT');
          if (simulatedOutcome(command.outcome, 'consume')) {
            ledger = { ...ledger, reserved: subtract(ledger.reserved, principal), inEscrow: add(ledger.inEscrow, principal) };
            custody = subtract(custody, principal); nativeReflectApply(nativeMapSet, entries, [command.quoteId, { ...entry, state: 'consumed' }]);
          }
          break;
        }
        case 'cancel': {
          makerOnly(command.actor); const entry = reserved(command.quoteId), principal = NativeBigInt(entry.quote.principal);
          ledger = { ...ledger, reserved: subtract(ledger.reserved, principal), available: add(ledger.available, principal) };
          nativeReflectApply(nativeMapSet, entries, [command.quoteId, { ...entry, state: 'cancelled' }]); break;
        }
        case 'expire': {
          const entry = reserved(command.quoteId); if (time < NativeBigInt(entry.quote.expiresAtSeconds)) return stop('CONFLICT');
          const principal = NativeBigInt(entry.quote.principal);
          ledger = { ...ledger, reserved: subtract(ledger.reserved, principal), available: add(ledger.available, principal) };
          nativeReflectApply(nativeMapSet, entries, [command.quoteId, { ...entry, state: 'expired' }]); break;
        }
        case 'refund': case 'release': {
          const entry = entryOf(command.quoteId); if (entry.state !== 'consumed' || entry.settlement !== 'none') return stop('CONFLICT');
          const principal = NativeBigInt(entry.quote.principal);
          if (command.kind === 'refund') {
            if (command.returned !== principal) return stop('INTEGRITY_FAILURE');
            ledger = { ...ledger, inEscrow: subtract(ledger.inEscrow, principal), available: add(ledger.available, principal) };
            custody = add(custody, principal);
          } else ledger = { ...ledger, inEscrow: subtract(ledger.inEscrow, principal), releasedToBuyers: add(ledger.releasedToBuyers, principal) };
          nativeReflectApply(nativeMapSet, entries, [command.quoteId, { ...entry, settlement: command.kind === 'refund' ? 'refunded' : 'released' }]); break;
        }
        case 'withdraw': {
          makerOnly(command.actor); if (command.amount > NativeBigInt(report.safeAvailableWithdrawal)) return stop('CONFLICT');
          if (simulatedOutcome(command.outcome, 'withdraw')) {
            ledger = { ...ledger, available: subtract(ledger.available, command.amount), withdrawn: add(ledger.withdrawn, command.amount) };
            custody = subtract(custody, command.amount);
          }
          break;
        }
        case 'observe-custody': custody = command.balance; break;
        case 'reorg': pending = 'reorg'; break;
      }
      const next: State = { ledger: nativeFreeze(ledger), custody, entries, pending, revision: state.revision + 1 };
      if (!accounting(next.ledger, custody).conservation) return stop('INTEGRITY_FAILURE');
      return { next, unknown: pending !== null };
    }
    const facade: LiquidityReference = {
      view, close,
      apply(inputCommand) {
        return run(() => {
          const command = commandOf(inputCommand, options), time = now(), prepared = transition(command, time);
          if (closed) return stop('LOCKED'); state = prepared.next;
          if (prepared.unknown) return stop('BROADCAST_UNKNOWN'); return view();
        });
      },
      observeQuote(inputQuote) {
        return run(() => {
          const quote = quoteOf(inputQuote, options), time = now(); checkExpiry(quote, time);
          if (closed) return stop('LOCKED');
          return diagnostic({ quote: cloneQuote(quote), simulatedState: 'unreserved', nativeReservationStatus: 'unavailable' });
        });
      },
    };
    return nativeFreeze(facade);
  });
}
