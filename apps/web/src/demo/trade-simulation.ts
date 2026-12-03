/** Public demonstration only: no storage, wallet, network, signing or escrow authority. */
export interface DemoOffer {
  readonly id: string; readonly name: string; readonly initials: string;
  readonly currency: 'CAD' | 'EUR' | 'USD'; readonly paymentMethod: string;
  /** Hundredths of fiat per whole demo token. All rates are made-up examples. */
  readonly rateMinor: number; readonly minimumMinor: number; readonly maximumMinor: number;
  readonly description: string;
}

export const DEMO_OFFERS: readonly DemoOffer[] = Object.freeze([
  Object.freeze({ id: 'maple', name: 'Maple', initials: 'MA', currency: 'CAD', paymentMethod: 'Demo bank transfer',
    rateMinor: 138, minimumMinor: 2500, maximumMinor: 100000, description: 'A straightforward CAD example.' }),
  Object.freeze({ id: 'cedar', name: 'Cedar', initials: 'CE', currency: 'EUR', paymentMethod: 'Demo bank transfer',
    rateMinor: 92, minimumMinor: 5000, maximumMinor: 200000, description: 'Try the same flow in euros.' }),
  Object.freeze({ id: 'harbor', name: 'Harbor', initials: 'HA', currency: 'USD', paymentMethod: 'Demo cash payment',
    rateMinor: 100, minimumMinor: 2000, maximumMinor: 50000, description: 'Explore a manual payment example.' }),
]);

export interface DemoQuote { readonly offer: DemoOffer; readonly amountMinor: number; readonly fiatMinor: number }
export type QuoteResult = { readonly ok: true; readonly value: DemoQuote } | { readonly ok: false; readonly error: string };
export type DemoStage = 'choose' | 'review' | 'funded' | 'payment' | 'expired' | 'completed' | 'refunded' | 'cancelled';
export interface DemoState {
  readonly stage: DemoStage; readonly offerId: string; readonly amount: string;
  readonly quote: DemoQuote | null; readonly received: boolean; readonly error: string | null;
  readonly events: readonly string[];
}
export type DemoAction =
  | { readonly type: 'choose-offer'; readonly id: string }
  | { readonly type: 'amount'; readonly value: string }
  | { readonly type: 'receipt'; readonly value: boolean }
  | { readonly type: 'review' | 'back' | 'fund' | 'buyer-paid' | 'expire' | 'release' | 'refund' | 'cancel' | 'reset' };

export function decimalAmount(minor: number): string { return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`; }

export function quoteDemo(offerId: string, amount: string): QuoteResult {
  const offer = DEMO_OFFERS.find(item => item.id === offerId);
  if (!offer) return { ok: false, error: 'Choose one of the sample offers.' };
  // Deliberately bounded plain decimals: no exponent notation, sign, commas or imprecise float arithmetic.
  if (typeof amount !== 'string' || amount.length > 12 || !/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?$/.test(amount)) {
    return { ok: false, error: 'Enter an amount using numbers and up to two decimal places, for example 250.00.' };
  }
  const [whole = '', fraction = ''] = amount.split('.');
  const amountMinor = Number(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')));
  if (amountMinor < offer.minimumMinor || amountMinor > offer.maximumMinor) {
    return { ok: false, error: `This sample accepts ${decimalAmount(offer.minimumMinor)}–${decimalAmount(offer.maximumMinor)} demo USDC.` };
  }
  const fiatMinor = Number((BigInt(amountMinor) * BigInt(offer.rateMinor) + 50n) / 100n);
  return { ok: true, value: Object.freeze({ offer, amountMinor, fiatMinor }) };
}

export function initialDemoState(): DemoState {
  return { stage: 'choose', offerId: 'maple', amount: '250.00', quote: null, received: false, error: null, events: [] };
}

export function demoReducer(state: DemoState, action: DemoAction): DemoState {
  if (action.type === 'reset') return initialDemoState();
  if (action.type === 'choose-offer' && state.stage === 'choose' && DEMO_OFFERS.some(offer => offer.id === action.id)) {
    return { ...state, offerId: action.id, error: null };
  }
  if (action.type === 'amount' && state.stage === 'choose') return { ...state, amount: action.value.slice(0, 32), error: null };
  if (action.type === 'review' && state.stage === 'choose') {
    const result = quoteDemo(state.offerId, state.amount);
    return result.ok
      ? { ...state, stage: 'review', quote: result.value, error: null, events: ['Sample terms reviewed'] }
      : { ...state, error: result.error };
  }
  if (action.type === 'back' && state.stage === 'review') return { ...state, stage: 'choose', quote: null, received: false, events: [] };
  if (action.type === 'cancel' && state.stage === 'review') return { ...state, stage: 'cancelled', events: [...state.events, 'Demo cancelled before funding'] };
  if (action.type === 'fund' && state.stage === 'review' && state.quote) {
    return { ...state, stage: 'funded', events: [...state.events, 'Simulated tokens placed in demo escrow'] };
  }
  if (action.type === 'buyer-paid' && state.stage === 'funded') {
    return { ...state, stage: 'payment', events: [...state.events, 'Fictional buyer marked the simulated payment sent'] };
  }
  if (action.type === 'receipt' && state.stage === 'payment') return { ...state, received: action.value };
  if (action.type === 'release' && state.stage === 'payment' && state.received) {
    return { ...state, stage: 'completed', events: [...state.events, 'Seller confirmed simulated payment receipt', 'Simulated tokens released to the fictional buyer'] };
  }
  if (action.type === 'expire' && (state.stage === 'funded' || state.stage === 'payment') && !state.received) {
    return { ...state, stage: 'expired', events: [...state.events, 'Demo clock advanced to the refund deadline'] };
  }
  if (action.type === 'refund' && state.stage === 'expired') {
    return { ...state, stage: 'refunded', events: [...state.events, 'Simulated tokens returned to the seller'] };
  }
  // Out-of-order and repeated actions cannot skip confirmation or change a finished outcome.
  return state;
}

export function demoReceipt(state: DemoState) {
  if ((state.stage !== 'completed' && state.stage !== 'refunded') || !state.quote) return null;
  const { offer, amountMinor, fiatMinor } = state.quote;
  return {
    format: 'p2p-offramp/public-demo-receipt/v1', simulation: true, realFundsTransferred: false, networkActivity: false,
    outcome: state.stage,
    offer: { id: offer.id, name: offer.name, currency: offer.currency, paymentMethod: offer.paymentMethod },
    quote: { asset: 'demo-USDC', amount: decimalAmount(amountMinor), illustrativeRate: decimalAmount(offer.rateMinor), fiatAmount: decimalAmount(fiatMinor), currency: offer.currency },
    events: [...state.events],
    notice: 'Fictional demonstration only. This is not a payment receipt, blockchain transaction, or proof that money was received. No fees are modeled.',
  };
}
