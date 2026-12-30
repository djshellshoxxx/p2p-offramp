/**
 * Portable, display-only trade status derivation for first-time traders.
 *
 * Purpose: turn already-verified facts (negotiation state, verified peer acceptance, G08 chain observation, G12
 * unresolved transaction intents, chain time and the immutable deadlines) into ONE plain status, the next action for
 * the viewer's role, and the conditions that must hold before crypto can be released.
 *
 * Invariants (tested):
 * - The result never authorizes anything (`authorizes: false`). Wallet admission stays in the controllers.
 * - Chain observation is the only authority for funding and settlement. A stale, loading, unavailable or reorged
 *   read vetoes every label, including terminal ones; provisional results or unresolved submissions are only
 *   "awaiting confirmation". `completed` requires a fresh, finalized release with nothing pending.
 * - `completed` and `refunded` record the escrow DECISION only. Whether a credit was created and whether the recipient
 *   received the crypto are separate facts in `settlement`; without evidence they read `unknown`, never "paid". An
 *   aggregate credit balance is not an input, so a change in it can never look like a delivery.
 * - Status labels, evidence and deadlines are judged on chain time. The device clock is used only to make advice more
 *   cautious (the payment cutoff and the funding thresholds use the later of the two clocks); it never changes a label.
 *   Unknown chain time never opens the release window, never closes it, and never tells a buyer to pay.
 * - A buyer is told to follow payment instructions only while finalized funding is observed and at least
 *   BUYER_PAYMENT_CUTOFF_SECONDS remain before the refund deadline. Counterparty messages, screenshots or payment claims are not inputs: this module cannot represent
 *   "payment reported" or "payment verified", and the basic escrow has no dispute path (see `notRepresented`).
 * - Malformed or hostile input (unknown enum values, accessors, inherited fields, non-canonical integers, more than
 *   64 pending actions) fails safe to `indeterminate` / `invalid-input`.
 *
 * Original work for p2p-offramp; no third-party code. Dependencies: the G16 escrow duration bounds only.
 */
import type { DeferredPayoutStatus } from './deferred-payout.ts';
import { MAX_ESCROW_SECONDS, MIN_ESCROW_SECONDS } from './trade-terms.ts';

/**
 * A buyer is told to pay only while at least this long remains before escrow expiry: the seller needs time to see the
 * payment and release, and a finalized-block timestamp lags the chain head. Equal to the G16 minimum escrow duration.
 */
export const BUYER_PAYMENT_CUTOFF_SECONDS = MIN_ESCROW_SECONDS;
/**
 * Display policy: the shortest payment window a buyer should get between funding and the payment cutoff. 15 minutes
 * suits instant payment rails only; slower rails need longer escrow terms. Raising it above 1020 s would shorten the
 * localnet default funding window (3600 s escrow, 900 s to accept, less FUNDING_SUBMISSION_MARGIN_SECONDS); a test pins it.
 */
export const BUYER_MIN_PAYMENT_WINDOW_SECONDS = 900;
/**
 * Funding is recommended only while more than this long remains before escrow expiry, so that funding at the last
 * recommended moment still leaves the buyer up to BUYER_MIN_PAYMENT_WINDOW_SECONDS, less the time the funding takes to
 * confirm, before the payment cutoff. The contract itself accepts funding down to MIN_ESCROW_SECONDS; this is display
 * guidance, never an action gate.
 */
export const SELLER_FUNDING_CUTOFF_SECONDS = BUYER_PAYMENT_CUTOFF_SECONDS + BUYER_MIN_PAYMENT_WINDOW_SECONDS;
/**
 * The app refuses to start funding this close to the acceptance deadline (clock skew against block time). Mirrors
 * FUNDING_SAFETY_MARGIN_SECONDS in packages/exchange, which depends on this package and so cannot be imported here; an
 * apps/web test pins the two equal.
 */
export const FUNDING_SUBMISSION_MARGIN_SECONDS = 120;

/**
 * Latest recommended funding time: min(acceptBefore - FUNDING_SUBMISSION_MARGIN_SECONDS, expiry -
 * SELLER_FUNDING_CUTOFF_SECONDS), as a canonical u64 string; fund strictly before it. null when either input is not a
 * canonical u64 string or no recommended funding time exists.
 */
export function recommendedFundingDeadline(acceptBeforeSeconds: unknown, escrowExpirySeconds: unknown): string | null {
  let accept: bigint | null, expiry: bigint | null;
  try { accept = seconds(acceptBeforeSeconds); expiry = seconds(escrowExpirySeconds); }
  catch (error) { if (error instanceof InvalidInput) return null; throw error; }
  const cutoff = BigInt(SELLER_FUNDING_CUTOFF_SECONDS), margin = BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS);
  if (accept === null || expiry === null || expiry < cutoff || accept < margin) return null;
  const byExpiry = expiry - cutoff, byAcceptance = accept - margin;
  return (byAcceptance < byExpiry ? byAcceptance : byExpiry).toString();
}

export const TRADE_STATUSES = Object.freeze(['proposed', 'accepted', 'awaiting-confirmation', 'in-escrow', 'refund-available',
  'completed', 'refunded', 'expired', 'cancelled', 'indeterminate'] as const);
export type TradeStatus = typeof TRADE_STATUSES[number];
export const TRADE_PROGRESS_STEPS = Object.freeze(['agree', 'fund', 'pay', 'release', 'done'] as const);
export type TradeProgressStep = typeof TRADE_PROGRESS_STEPS[number];
export type TradeEvidence = 'none' | 'local' | 'peer-signed' | 'chain-provisional' | 'chain-finalized';
export type TradeRole = 'seller' | 'buyer';
export type NegotiationState = 'none' | 'taken' | 'offered' | 'accepted' | 'rejected' | 'cancelled';
export type PeerAcceptance = 'absent' | 'verified' | 'invalid' | 'unknown';
export type ChainSettlementState = 'absent' | 'funded' | 'released' | 'refunded';
export type ChainFreshness = 'fresh' | 'loading' | 'stale' | 'unavailable' | 'reorged';
export type PendingAction = 'approve' | 'fund' | 'release' | 'refund' | 'other';
export type TradeStatusReason = 'invalid-input' | 'chain-loading' | 'chain-stale' | 'chain-unavailable' | 'chain-reorged' |
  'acceptance-unverified' | 'acceptance-invalid' | 'conflicting-records';
export type TradeNextAction = 'send-offer' | 'wait-for-offer' | 'review-offer' | 'wait-for-acceptance' | 'fund-escrow' |
  'wait-for-funding' | 'wait-for-confirmation' | 'reconcile-pending' | 'check-bank-then-release' |
  'pay-with-agreed-instructions' | 'refund-escrow' | 'do-not-pay-contact-seller' | 'keep-receipt' |
  'check-wallet-keep-receipt' | 'if-paid-contact-seller' | 'start-new-negotiation' | 'refresh' |
  'too-late-to-pay' | 'check-refund-return-payment' | 'wait-to-fund' | 'too-late-to-fund';
export type PaymentGuidance = 'not-applicable' | 'do-not-pay' | 'follow-agreed-instructions';
export type ReleaseRequirementId = 'escrow-funded' | 'no-pending-transactions' | 'before-refund-deadline' | 'seller-confirmed-bank-receipt';
export interface ReleaseRequirement { readonly id: ReleaseRequirementId; readonly state: 'met' | 'unmet' | 'unknown' | 'manual'; }

export interface ChainObservationInput {
  readonly state: ChainSettlementState; readonly finality: 'finalized' | 'provisional'; readonly freshness: ChainFreshness;
}
/**
 * What was verified about the crypto leaving escrow after the decision. The chains differ, so neither shape stands in for
 * the other. EVM: the release or refund pushes the principal, or creates a credit that needs a separate withdrawal.
 * Solana: the decision moves nothing; there is always a separate payout transaction and never a credit.
 */
export type SettlementEvidenceInput = {
  readonly chain: 'evm';
  /** From this trade's finalized settlement receipt; 'unknown' without one. Never from a credit balance. */
  readonly payout: 'unknown' | 'pushed' | 'deferred';
  /** From a verified `Withdrawn` receipt covering this trade. 'unproven': the credit changed without one. */
  readonly withdrawal: 'none' | 'unproven' | 'provisional' | 'finalized';
} | {
  readonly chain: 'solana';
  /** The separate payout transaction. 'not-observed' is a finalized read that shows none; 'unknown' is no such read. */
  readonly payout: 'unknown' | 'not-observed' | 'provisional' | 'finalized';
};
/** 'not-used': Solana has no credit. 'not-created': the EVM decision pushed the principal itself. */
export type SettlementCredit = 'unknown' | 'created' | 'not-created' | 'not-used';
export type SettlementDelivery = 'unknown' | 'awaiting-withdrawal' | 'withdrawal-unproven' | 'awaiting-payout' | 'provisional' | 'received';
/** Three separate facts. Only `delivery: 'received'` says that the recipient got the crypto. Display only. */
export interface SettlementView {
  /** null: no settlement evidence was supplied, so the chain's payout model is not known here. */
  readonly chain: SettlementEvidenceInput['chain'] | null;
  readonly decision: 'released' | 'refunded';
  readonly recipient: TradeRole;
  readonly credit: SettlementCredit;
  readonly delivery: SettlementDelivery;
}
export interface TradeStatusInput {
  readonly role: TradeRole;
  readonly negotiation: NegotiationState;
  readonly peerAcceptance: PeerAcceptance;
  /** null: the chain has not been read for this trade yet. */
  readonly chain: ChainObservationInput | null;
  /** Unresolved G12 submissions for this trade. Their presence alone blocks every settled label. */
  readonly pendingActions: readonly PendingAction[];
  /** Latest observed chain timestamp (canonical unsigned decimal seconds), or null when unknown. */
  readonly chainTimeSeconds: string | null;
  /**
   * The device clock (canonical unsigned decimal seconds), or null. Only ever makes advice more cautious: a finalized
   * chain timestamp lags real time (finality delay, an idle chain), so the payment cutoff and the funding thresholds use
   * the later of the two. Status labels, evidence and countdowns use chain time alone.
   */
  readonly deviceTimeSeconds: string | null;
  /** Immutable terms deadlines, or null when no terms exist yet (for example a request before an offer). */
  readonly acceptBeforeSeconds: string | null;
  readonly escrowExpirySeconds: string | null;
  /** Omitted or null: nothing is known about credit or delivery. It never means that nothing is outstanding. */
  readonly settlement?: SettlementEvidenceInput | null;
}
export interface TradeProgress { readonly current: TradeProgressStep; readonly path: 'release' | 'refund'; }
export interface TradeStatusView {
  readonly status: TradeStatus;
  readonly reason: TradeStatusReason | null;
  readonly evidence: TradeEvidence;
  readonly nextAction: TradeNextAction;
  readonly paymentGuidance: PaymentGuidance;
  readonly progress: TradeProgress | null;
  /** Conditions before a seller release; empty for terminal statuses. Display only. */
  readonly releaseRequirements: readonly ReleaseRequirement[];
  /** Set exactly for `completed` and `refunded`. */
  readonly settlement: SettlementView | null;
  /** The status cannot advance any more. For a settled escrow this concerns the decision, not the delivery. */
  readonly terminal: boolean;
  readonly authorizes: false;
}

type ModelEntry = Readonly<{ terminal: boolean; minimumEvidence: TradeEvidence; meaning: string }>;
/** Machine-readable status model. docs/ux/trade-status-model.json must equal this object (drift-tested). */
export const TRADE_STATUS_MODEL = deepFreeze({
  format: 'p2p-offramp/trade-status-model/v1',
  statuses: {
    proposed: { terminal: false, minimumEvidence: 'local', meaning: 'A negotiation exists but no verified bilateral acceptance and no funding.' },
    accepted: { terminal: false, minimumEvidence: 'peer-signed', meaning: 'Both parties signed the same terms; the escrow is not funded.' },
    'awaiting-confirmation': { terminal: false, minimumEvidence: 'none', meaning: 'A transaction is unresolved or the chain result is not finalized.' },
    'in-escrow': { terminal: false, minimumEvidence: 'chain-finalized', meaning: 'Finalized funding observed and chain time is before the refund deadline, or chain time is unknown.' },
    'refund-available': { terminal: false, minimumEvidence: 'chain-finalized', meaning: 'Finalized funding observed at or after the refund deadline; refund to the seller is possible.' },
    completed: { terminal: true, minimumEvidence: 'chain-finalized', meaning: 'Finalized decision to release to the buyer observed. This does not say that the buyer received the crypto; see settlement.' },
    refunded: { terminal: true, minimumEvidence: 'chain-finalized', meaning: 'Finalized decision to refund the seller observed. This does not say that the seller received the crypto; see settlement.' },
    expired: { terminal: true, minimumEvidence: 'chain-provisional', meaning: 'Chain time closed the G16 funding window (acceptance deadline passed, or less than the minimum escrow duration remains) before any funding was observed.' },
    cancelled: { terminal: true, minimumEvidence: 'local', meaning: 'The negotiation was rejected or cancelled before funding.' },
    indeterminate: { terminal: false, minimumEvidence: 'none', meaning: 'The available records cannot establish a status; refresh or recover before acting.' },
  } satisfies Record<TradeStatus, ModelEntry>,
  settlement: {
    appliesTo: ['completed', 'refunded'],
    chains: {
      evm: 'The decision transaction pushes the principal to the recipient or creates a credit. A credit needs a separate withdrawal.',
      solana: 'The decision transaction moves no principal. A separate payout transaction always follows, and there is no credit.',
    },
    credit: {
      unknown: 'No finalized settlement receipt for this trade was checked.',
      created: 'EVM: the push failed and the escrow holds the principal as a credit for the recipient.',
      'not-created': 'EVM: the decision transaction pushed the principal.',
      'not-used': 'Solana: the program has no credit.',
    } satisfies Record<SettlementCredit, string>,
    delivery: {
      unknown: 'Nothing establishes whether the recipient received the crypto.',
      'awaiting-withdrawal': 'EVM: the credit was created and no withdrawal of it is verified.',
      'withdrawal-unproven': 'EVM: the recipient credit changed, but no verified withdrawal covers this trade. This is not proof of delivery.',
      'awaiting-payout': 'Solana: a finalized read shows no payout yet.',
      provisional: 'A withdrawal or payout was observed but is not finalized.',
      received: 'Finalized evidence for this trade shows the principal reached the recipient.',
    } satisfies Record<SettlementDelivery, string>,
  },
  notRepresented: {
    'payment-reported': 'A payment claim is a counterparty assertion carried by chat; it is never an input to status.',
    'payment-verified': 'The application cannot verify fiat receipt or irreversibility; only the seller checks their own account.',
    disputed: 'The basic escrow has no dispute or arbitration path; optional dispute modules are outside the core flow.',
  },
} as const);

const ROLES: readonly TradeRole[] = ['seller', 'buyer'];
const NEGOTIATIONS: readonly NegotiationState[] = ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'];
const ACCEPTANCES: readonly PeerAcceptance[] = ['absent', 'verified', 'invalid', 'unknown'];
const CHAIN_STATES: readonly ChainSettlementState[] = ['absent', 'funded', 'released', 'refunded'];
const FRESHNESS: readonly ChainFreshness[] = ['fresh', 'loading', 'stale', 'unavailable', 'reorged'];
const CHAIN_REASON: Readonly<Record<Exclude<ChainFreshness, 'fresh'>, TradeStatusReason>> = Object.freeze({
  loading: 'chain-loading', stale: 'chain-stale', unavailable: 'chain-unavailable', reorged: 'chain-reorged',
});
const PENDING: readonly PendingAction[] = ['approve', 'fund', 'release', 'refund', 'other'];
const MAX_PENDING = 64;
const U64_MAX = (1n << 64n) - 1n;
const INPUT_KEYS = ['role', 'negotiation', 'peerAcceptance', 'chain', 'pendingActions', 'chainTimeSeconds', 'deviceTimeSeconds', 'acceptBeforeSeconds', 'escrowExpirySeconds'] as const;
const CHAIN_KEYS = ['state', 'finality', 'freshness'] as const;
const EVM_PAYOUTS = ['unknown', 'pushed', 'deferred'] as const, EVM_WITHDRAWALS = ['none', 'unproven', 'provisional', 'finalized'] as const;
const SOLANA_PAYOUTS = ['unknown', 'not-observed', 'provisional', 'finalized'] as const;

interface Parsed {
  role: TradeRole; negotiation: NegotiationState; peerAcceptance: PeerAcceptance; chain: ChainObservationInput | null;
  pending: readonly PendingAction[]; time: bigint | null; acceptBefore: bigint | null; expiry: bigint | null;
  /** Chain time, or the device clock when it is later; null when chain time is unknown. Advice thresholds only. */
  adviceTime: bigint | null;
  settlement: SettlementEvidenceInput | null;
}

class InvalidInput extends Error {}
const invalid = (): never => { throw new InvalidInput(); };

/** Reads only own, enumerable data properties of a plain object; accessors and inherited values are refused. */
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some(key => typeof key !== 'string' || !keys.includes(key))) return invalid();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return invalid();
    copy[key] = descriptor.value;
  }
  return copy;
}
function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : invalid();
}
/** Canonical unsigned decimal seconds (no sign, exponent, whitespace or leading zero) within u64, or null. */
function seconds(value: unknown): bigint | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 20 || !/^(?:0|[1-9][0-9]*)$/.test(value)) return invalid();
  const parsed = BigInt(value);
  return parsed <= U64_MAX ? parsed : invalid();
}
function pendingList(value: unknown): readonly PendingAction[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_PENDING) return invalid();
  const out: PendingAction[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor)) return invalid();
    out.push(member(descriptor.value, PENDING));
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) return invalid(); // only indices and `length`
  return out;
}
/** The two chains have different fields, so evidence shaped for one is refused for the other. */
function settlementEvidence(value: unknown): SettlementEvidenceInput | null {
  if (value === null || value === undefined) return null;
  const tag = typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'chain') : undefined;
  if (tag?.value === 'solana') {
    const raw = record(value, ['chain', 'payout']);
    return { chain: 'solana', payout: member(raw.payout, SOLANA_PAYOUTS) };
  }
  const raw = record(value, ['chain', 'payout', 'withdrawal']);
  const evidence = { chain: member(raw.chain, ['evm']), payout: member(raw.payout, EVM_PAYOUTS), withdrawal: member(raw.withdrawal, EVM_WITHDRAWALS) };
  // Only a created credit can be withdrawn.
  return evidence.withdrawal !== 'none' && evidence.payout !== 'deferred' ? invalid() : evidence;
}
function parse(input: unknown): Parsed {
  const extended = typeof input === 'object' && input !== null && Object.hasOwn(input, 'settlement');
  const fields = record(input, extended ? [...INPUT_KEYS, 'settlement'] : INPUT_KEYS);
  let chain: ChainObservationInput | null = null;
  if (fields.chain !== null) {
    const c = record(fields.chain, CHAIN_KEYS);
    chain = { state: member(c.state, CHAIN_STATES), finality: member(c.finality, ['finalized', 'provisional']), freshness: member(c.freshness, FRESHNESS) };
  }
  const acceptBefore = seconds(fields.acceptBeforeSeconds), expiry = seconds(fields.escrowExpirySeconds);
  if (acceptBefore !== null && expiry !== null && acceptBefore >= expiry) invalid();
  const time = seconds(fields.chainTimeSeconds), device = seconds(fields.deviceTimeSeconds);
  return {
    role: member(fields.role, ROLES), negotiation: member(fields.negotiation, NEGOTIATIONS),
    peerAcceptance: member(fields.peerAcceptance, ACCEPTANCES), chain, pending: pendingList(fields.pendingActions),
    time, acceptBefore, expiry, adviceTime: time === null ? null : device !== null && device > time ? device : time,
    settlement: settlementEvidence(fields.settlement),
  };
}

/** Keeps the decision, the credit and the delivery apart. The decision never fills in the other two. */
export function settlementViewOf(decision: SettlementView['decision'], evidence: SettlementEvidenceInput | null): SettlementView {
  const common = { chain: evidence?.chain ?? null, decision, recipient: decision === 'released' ? 'buyer' as const : 'seller' as const };
  if (evidence === null) return Object.freeze({ ...common, credit: 'unknown', delivery: 'unknown' });
  if (evidence.chain === 'solana') {
    const delivery = ({ unknown: 'unknown', 'not-observed': 'awaiting-payout', provisional: 'provisional', finalized: 'received' } as const)[evidence.payout];
    return Object.freeze({ ...common, credit: 'not-used', delivery });
  }
  if (evidence.payout === 'unknown') return Object.freeze({ ...common, credit: 'unknown', delivery: 'unknown' });
  if (evidence.payout === 'pushed') return Object.freeze({ ...common, credit: 'not-created', delivery: 'received' });
  const delivery = ({ none: 'awaiting-withdrawal', unproven: 'withdrawal-unproven', provisional: 'provisional', finalized: 'received' } as const)[evidence.withdrawal];
  return Object.freeze({ ...common, credit: 'created', delivery });
}
/** One value per `reconcileDeferredPayout` status, so no distinction it makes is lost. */
const DEFERRED_EVIDENCE: Readonly<Record<DeferredPayoutStatus, SettlementEvidenceInput>> = deepFreeze({
  'push-settled': { chain: 'evm', payout: 'pushed', withdrawal: 'none' },
  'deferred-pending': { chain: 'evm', payout: 'deferred', withdrawal: 'none' },
  'credit-change-unproven': { chain: 'evm', payout: 'deferred', withdrawal: 'unproven' },
  'withdrawn-provisional': { chain: 'evm', payout: 'deferred', withdrawal: 'provisional' },
  'withdrawn-finalized': { chain: 'evm', payout: 'deferred', withdrawal: 'finalized' },
});
/** null for a value `reconcileDeferredPayout` cannot return, which reads as unknown. */
export function settlementEvidenceFromDeferredPayout(status: DeferredPayoutStatus): SettlementEvidenceInput | null {
  return typeof status === 'string' && Object.hasOwn(DEFERRED_EVIDENCE, status) ? DEFERRED_EVIDENCE[status] : null;
}
/** A finalized decision or payout is claimed; a finalized escrow that is still open contradicts it. */
const claimsSettlement = (evidence: SettlementEvidenceInput | null): boolean => evidence !== null &&
  (evidence.chain === 'evm' ? evidence.payout !== 'unknown' : evidence.payout === 'finalized');

interface Draft {
  status: TradeStatus; reason?: TradeStatusReason; evidence: TradeEvidence; nextAction: TradeNextAction;
  progress?: TradeProgress | null; buyerMayPay?: boolean; settlement?: SettlementView;
}
function view(parsed: Parsed | null, draft: Draft): TradeStatusView {
  const terminal = TRADE_STATUS_MODEL.statuses[draft.status].terminal;
  const paymentGuidance: PaymentGuidance = parsed?.role === 'seller' ? 'not-applicable' : draft.buyerMayPay === true ? 'follow-agreed-instructions' : 'do-not-pay';
  return Object.freeze({
    status: draft.status, reason: draft.reason ?? null, evidence: draft.evidence, nextAction: draft.nextAction, paymentGuidance,
    progress: draft.progress ? Object.freeze({ ...draft.progress }) : null,
    // Release is impossible once the escrow expired, so its checklist would only mislead.
    releaseRequirements: Object.freeze(terminal || parsed === null || !releasePossible(parsed, draft) ? [] : requirements(parsed)),
    settlement: draft.settlement ?? null, terminal, authorizes: false as const,
  });
}
/**
 * False once the escrow is on the refund path or chain time has reached expiry: release can no longer happen. Also
 * false when the app advises against funding, so the card never lists release checks next to "do not lock".
 */
function releasePossible(p: Parsed, draft: Draft): boolean {
  if (draft.status === 'refund-available' || draft.progress?.path === 'refund') return false;
  if (draft.nextAction === 'too-late-to-fund' || draft.nextAction === 'start-new-negotiation') return false;
  return !(p.time !== null && p.expiry !== null && p.time >= p.expiry);
}
function requirements(p: Parsed): ReleaseRequirement[] {
  const healthy = p.chain !== null && p.chain.freshness === 'fresh';
  const funded: ReleaseRequirement['state'] = !healthy ? 'unknown' : p.chain!.state === 'funded' && p.chain!.finality === 'finalized' ? 'met' : 'unmet';
  const refundWindow: ReleaseRequirement['state'] = !healthy || p.time === null || p.expiry === null ? 'unknown' : p.time < p.expiry ? 'met' : 'unmet';
  return [
    Object.freeze({ id: 'escrow-funded', state: funded }),
    Object.freeze({ id: 'no-pending-transactions', state: p.pending.length === 0 ? 'met' : 'unmet' }),
    Object.freeze({ id: 'before-refund-deadline', state: refundWindow }),
    Object.freeze({ id: 'seller-confirmed-bank-receipt', state: 'manual' }),
  ] as ReleaseRequirement[];
}
function pendingStep(pending: readonly PendingAction[]): TradeProgress | null {
  const kinds = new Set(pending);
  if ([...kinds].every(kind => kind === 'approve' || kind === 'fund')) return { current: 'fund', path: 'release' };
  if (kinds.size === 1 && kinds.has('release')) return { current: 'release', path: 'release' };
  if (kinds.size === 1 && kinds.has('refund')) return { current: 'release', path: 'refund' };
  return null;
}

function derive(p: Parsed): Draft {
  const { role, chain } = p;
  // 1. Chain health vetoes every historical label (G08).
  if (chain !== null && chain.freshness !== 'fresh') return { status: 'indeterminate', reason: CHAIN_REASON[chain.freshness], evidence: 'none', nextAction: 'refresh' };
  // 2. Unresolved submissions: reconcile before anything else; never resubmit automatically.
  const chainEvidence: TradeEvidence = chain === null ? 'local' : chain.finality === 'finalized' ? 'chain-finalized' : 'chain-provisional';
  if (p.pending.length > 0) return { status: 'awaiting-confirmation', evidence: chainEvidence, nextAction: 'reconcile-pending', progress: pendingStep(p.pending) };
  // 3. Observed but not finalized settlement.
  if (chain !== null && chain.state !== 'absent' && chain.finality !== 'finalized') {
    const progress: TradeProgress = chain.state === 'funded' ? { current: 'fund', path: 'release' } : { current: 'release', path: chain.state === 'refunded' ? 'refund' : 'release' };
    return { status: 'awaiting-confirmation', evidence: 'chain-provisional', nextAction: 'wait-for-confirmation', progress };
  }
  // 4. Finalized chain settlement is authoritative over negotiation labels.
  if (chain?.state === 'released') {
    const settlement = settlementViewOf('released', p.settlement);
    return { status: 'completed', evidence: 'chain-finalized', settlement, progress: { current: 'done', path: 'release' },
      nextAction: role === 'buyer' && settlement.delivery !== 'received' ? 'check-wallet-keep-receipt' : 'keep-receipt' };
  }
  // refund() is callable by anyone after expiry, so the seller may hold both the crypto and a buyer's payment.
  if (chain?.state === 'refunded') return { status: 'refunded', evidence: 'chain-finalized', settlement: settlementViewOf('refunded', p.settlement),
    nextAction: role === 'buyer' ? 'if-paid-contact-seller' : 'check-refund-return-payment', progress: { current: 'done', path: 'refund' } };
  if (chain !== null && claimsSettlement(p.settlement)) return { status: 'indeterminate', reason: 'conflicting-records', evidence: 'none', nextAction: 'refresh' };
  if (chain?.state === 'funded') {
    if (p.time === null || p.expiry === null) return { status: 'in-escrow', evidence: 'chain-finalized', nextAction: 'refresh', progress: { current: 'pay', path: 'release' } };
    if (p.time >= p.expiry) return { status: 'refund-available', evidence: 'chain-finalized', nextAction: role === 'seller' ? 'refund-escrow' : 'do-not-pay-contact-seller', progress: { current: 'release', path: 'refund' } };
    // The seller may still release until expiry; the buyer must not start a payment inside the cutoff.
    const payable = p.expiry - p.adviceTime! >= BigInt(BUYER_PAYMENT_CUTOFF_SECONDS);
    if (role === 'seller') return { status: 'in-escrow', evidence: 'chain-finalized', nextAction: 'check-bank-then-release', progress: { current: 'pay', path: 'release' } };
    // Too late to pay: the only remaining step is the seller's release (if the buyer already paid) or the refund.
    return { status: 'in-escrow', evidence: 'chain-finalized', buyerMayPay: payable,
      nextAction: payable ? 'pay-with-agreed-instructions' : 'too-late-to-pay', progress: { current: payable ? 'pay' : 'release', path: 'release' } };
  }
  // 5. Nothing funded (chain absent) or the chain is not read yet: negotiation and acceptance evidence decide.
  // G16 funding rule (BasicEscrow._bind): fundable only while t < acceptBefore and 1800 <= expiry - t <= 604800.
  // Time only moves forward, so a passed acceptance deadline or a too-short remaining escrow closes the agreement.
  const known = chain !== null && p.time !== null;
  const fundingClosed = known && ((p.acceptBefore !== null && p.time! >= p.acceptBefore) ||
    (p.expiry !== null && p.expiry - p.time! < BigInt(MIN_ESCROW_SECONDS)));
  const fundingNotOpen = known && p.expiry !== null && p.expiry - p.time! > BigInt(MAX_ESCROW_SECONDS);
  // Still fundable on chain, but either a buyer would get at most BUYER_MIN_PAYMENT_WINDOW_SECONDS before the payment
  // cutoff, or the app itself would refuse to start funding this close to the acceptance deadline.
  // Advice thresholds use adviceTime: the app's funding margin is checked against the device clock, and a lagging chain
  // timestamp must not make the advice less cautious.
  const fundingTooLate = known && ((p.expiry !== null && p.expiry - p.adviceTime! <= BigInt(SELLER_FUNDING_CUTOFF_SECONDS)) ||
    (p.acceptBefore !== null && p.acceptBefore - p.adviceTime! <= BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS)));
  const expiredEvidence: TradeEvidence = chain?.finality === 'finalized' ? 'chain-finalized' : 'chain-provisional';
  if (p.peerAcceptance === 'invalid') return { status: 'indeterminate', reason: 'acceptance-invalid', evidence: 'none', nextAction: 'start-new-negotiation' };
  if (p.negotiation === 'rejected' || p.negotiation === 'cancelled') {
    // The exchange machine cannot cancel after acceptance; a verified acceptance here means the records disagree.
    return p.peerAcceptance === 'verified'
      ? { status: 'indeterminate', reason: 'conflicting-records', evidence: 'none', nextAction: 'refresh' }
      : { status: 'cancelled', evidence: 'local', nextAction: 'start-new-negotiation' };
  }
  // Any terms that can no longer be funded have expired, whatever the negotiation record says (verified acceptance,
  // an open discussion, or no usable session at all). Rejected and cancelled negotiations were handled above.
  if (fundingClosed) return { status: 'expired', evidence: expiredEvidence, nextAction: 'start-new-negotiation' };
  if (p.peerAcceptance === 'verified') {
    // Too late to fund: no step is current, because the advice is to agree new deadlines rather than lock.
    if (fundingTooLate) return { status: 'accepted', evidence: 'peer-signed', progress: null, nextAction: 'too-late-to-fund' };
    return { status: 'accepted', evidence: 'peer-signed', progress: { current: 'fund', path: 'release' },
      nextAction: !known ? 'refresh' : role === 'buyer' ? 'wait-for-funding' : fundingNotOpen ? 'wait-to-fund' : 'fund-escrow' };
  }
  if (p.negotiation === 'none') return { status: 'indeterminate', reason: 'acceptance-unverified', evidence: 'none', nextAction: 'start-new-negotiation' };
  // `accepted` was sent but bilateral acceptance is not verified yet. 'unknown' means it cannot be checked right now
  // (for example a restored agreement awaiting its recheck): say so rather than call it a discussion.
  if (p.negotiation === 'accepted' && p.peerAcceptance === 'unknown') return { status: 'indeterminate', reason: 'acceptance-unverified', evidence: 'none', nextAction: 'refresh' };
  // An open discussion whose terms could only be funded too late: do not invite an offer or an acceptance.
  if (fundingTooLate) return { status: 'proposed', evidence: 'local', progress: null, nextAction: 'too-late-to-fund' };
  const proposed = (nextAction: TradeNextAction): Draft => ({ status: 'proposed', evidence: 'local', nextAction, progress: { current: 'agree', path: 'release' } });
  if (p.negotiation === 'taken') return proposed(role === 'seller' ? 'send-offer' : 'wait-for-offer');
  if (p.negotiation === 'offered') return proposed(role === 'seller' ? 'wait-for-acceptance' : 'review-offer');
  return proposed('refresh');
}

/** Pure, total and display-only. Never throws; malformed input yields `indeterminate` / `invalid-input`. */
export function deriveTradeStatus(input: unknown): TradeStatusView {
  let parsed: Parsed;
  try { parsed = parse(input); } catch (error) {
    if (!(error instanceof InvalidInput)) throw error;
    return view(null, { status: 'indeterminate', reason: 'invalid-input', evidence: 'none', nextAction: 'refresh' });
  }
  return view(parsed, derive(parsed));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}
