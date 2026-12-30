/**
 * Pure, display-only canonical 9-state fund-status classifier for localnet trades.
 *
 * Maps a `LocalnetTradeView`, the current `LocalnetSessionView[]`, and a display timestamp `nowMs` into one of
 * the 9 explicit fund states:
 *   uncommitted | awaiting-funding | locked | awaiting-confirmation | awaiting-release |
 *   released | refunded | disputed | unresolved
 *
 * Security & truth invariants:
 * - Display-only: `authorizes` is always the literal `false`. Never grants, gates, signs, or submits transactions.
 * - Authoritative finalized chain observations govern fund custody; stale, missing, reorged, or broadcast-unknown
 *   observations veto settled labels and fail safe to `unresolved`.
 * - Terminal finalized `released` and `refunded` states (when fresh with all intents resolved) are immutable and
 *   cannot be downgraded by local flags, expired windows, or session changes.
 * - Never claims fiat payment was received, verified, or irreversible; BasicEscrow v1 has no arbitration path.
 */
import {
  BUYER_PAYMENT_CUTOFF_SECONDS,
  evaluatePaymentDeadlineEligibility,
} from '../../../../packages/domain/index.ts';
import type { StatusTone } from '../ui/design/StatusBadge.tsx';
import { paymentRemainingMs } from './payment.ts';
import type { LocalnetQuarantinedTrade, LocalnetSessionView, LocalnetTradeView } from './protocol.ts';
import { LOCALNET_FRESHNESS_MS } from './trade-status.ts';

export const FUND_STATES = Object.freeze([
  'uncommitted',
  'awaiting-funding',
  'locked',
  'awaiting-confirmation',
  'awaiting-release',
  'released',
  'refunded',
  'disputed',
  'unresolved',
] as const);

export type FundState = typeof FUND_STATES[number];

export const FUND_STATE_LABELS: Readonly<Record<FundState, string>> = Object.freeze({
  uncommitted: 'Uncommitted',
  'awaiting-funding': 'Awaiting funding',
  locked: 'Locked',
  'awaiting-confirmation': 'Awaiting confirmation',
  'awaiting-release': 'Awaiting release',
  released: 'Released',
  refunded: 'Refunded',
  disputed: 'Disputed / Held',
  unresolved: 'Unresolved',
});

export interface FundStateOptions {
  readonly quarantined?: LocalnetQuarantinedTrade | null;
  readonly disputeHold?: { readonly reason: string } | null;
  readonly monotonicMs?: number;
}

export interface FundStateView {
  readonly state: FundState;
  readonly label: string;
  readonly tone: StatusTone;
  readonly summary: string;
  readonly nextStep: string;
  readonly terminal: boolean;
  readonly deferredPayoutPending: boolean;
  readonly expiredRefundEligible: boolean;
  readonly authorizes: false;
}

const RESOLVED_INTENTS: ReadonlySet<string> = new Set(['finalized', 'failed', 'expired', 'replaced']);
const IN_FLIGHT_INTENTS: ReadonlySet<string> = new Set(['pending', 'confirmed']);
const VALID_CHAIN_STATES: ReadonlySet<string> = new Set(['absent', 'funded', 'released', 'refunded']);
const CANONICAL_U64 = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;

const QUARANTINE_REASON_TEXT: Readonly<Record<LocalnetQuarantinedTrade['reason'], string>> = Object.freeze({
  UNKNOWN_NETWORK: 'saved for a network this build does not recognize',
  UNKNOWN_DEPLOYMENT: 'saved for an escrow deployment this build does not recognize',
  UNSUPPORTED_ASSET: 'references an asset not supported by this build',
  UNSUPPORTED_CAPABILITY: 'requires capabilities outside core v1 escrow',
  DEPLOYMENT_CHANGED: 'deployment verification changed after the trade was saved',
  OVER_CAPACITY: 'exceeds this profile\'s saved-trade admission limit',
});

function parseU64(value: unknown): bigint | null {
  if (typeof value !== 'string' || !CANONICAL_U64.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= U64_MAX ? parsed : null;
}

function makeView(
  state: FundState,
  tone: StatusTone,
  summary: string,
  nextStep: string,
  flags: { readonly terminal?: boolean; readonly deferredPayoutPending?: boolean; readonly expiredRefundEligible?: boolean } = {},
): FundStateView {
  return Object.freeze({
    state,
    label: FUND_STATE_LABELS[state],
    tone,
    summary,
    nextStep,
    terminal: flags.terminal === true,
    deferredPayoutPending: flags.deferredPayoutPending === true,
    expiredRefundEligible: flags.expiredRefundEligible === true,
    authorizes: false as const,
  });
}

/** Classifies a quarantined localnet trade record that this build cannot act on. Display-only. */
export function classifyQuarantinedFundState(quarantined: LocalnetQuarantinedTrade): FundStateView {
  const detail = Object.hasOwn(QUARANTINE_REASON_TEXT, quarantined.reason)
    ? QUARANTINE_REASON_TEXT[quarantined.reason]
    : 'held in read-only quarantine by this build';
  return makeView(
    'disputed',
    'danger',
    `This trade record is held in read-only quarantine (${detail}). BasicEscrow v1 has no on-chain arbitration or dispute path.`,
    'Keep your encrypted backup and inspect the escrow contract directly using an independent recovery tool before taking action.',
  );
}

function classifyTerminal(trade: LocalnetTradeView, disposition: 'released' | 'refunded'): FundStateView {
  const recipientRole = disposition === 'released' ? 'buyer' : 'seller';
  const settlement = trade.settlement ?? null;
  const settlementMatches = settlement !== null && settlement.state === disposition;
  const directPushVerified = settlementMatches && settlement.deferred === false;
  const deferredReceipt = settlementMatches && settlement.deferred === true;
  const credit = trade.recipientCredit ?? null;
  const creditUnavailable = credit === 'unavailable';
  const creditNonZero = credit !== null && credit !== 'unavailable' && credit.amountBaseUnits !== '0';
  const deferredPayoutPending = deferredReceipt || (!directPushVerified && creditNonZero);

  if (deferredPayoutPending) {
    return makeView(
      disposition,
      'warning',
      `Finalized on-chain state is ${disposition} to the ${recipientRole}, and deferred payout credit is recorded in the escrow contract.`,
      'Withdraw the deferred credit separately via BasicEscrow withdraw(recipient, asset); aggregate pendingWithdrawals is distinct from one trade\'s payout.',
      { terminal: true, deferredPayoutPending: true },
    );
  }
  if (creditUnavailable) {
    return makeView(
      disposition,
      'warning',
      `Finalized on-chain state is ${disposition} to the ${recipientRole}, but the escrow's recorded recipient credit could not be read (unknown, not zero).`,
      'Refresh finalized state and verify the settlement receipt before assuming direct delivery.',
      { terminal: true },
    );
  }
  if (directPushVerified) {
    const otherCreditNote = creditNonZero
      ? ' Any non-zero aggregate credit belongs to other trades, not this trade.'
      : '';
    return makeView(
      disposition,
      disposition === 'released' ? 'success' : 'neutral',
      `Finalized on-chain state is ${disposition} to the ${recipientRole} via direct push settlement.${otherCreditNote}`,
      'Keep the verified settlement receipt for your records.',
      { terminal: true },
    );
  }
  return makeView(
    disposition,
    disposition === 'released' ? 'success' : 'neutral',
    `Finalized on-chain state is ${disposition} to the ${recipientRole}. Payout may still be waiting as deferred credit in the escrow contract.`,
    'Check the settlement receipt to verify whether principal transferred directly or was deferred to pendingWithdrawals.',
    { terminal: true },
  );
}

/**
 * Pure canonical 9-state fund-status classifier for one localnet trade.
 * Never mutates inputs and never grants signing or broadcast authority.
 */
export function classifyLocalnetFundState(
  trade: LocalnetTradeView,
  sessions: readonly LocalnetSessionView[],
  nowMs: number,
  options?: FundStateOptions,
): FundStateView {
  if (options?.quarantined) return classifyQuarantinedFundState(options.quarantined);
  if (
    !trade || typeof trade !== 'object' || !Array.isArray(sessions) ||
    !Number.isFinite(nowMs) || nowMs < 0 || !Array.isArray(trade.intents)
  ) {
    return makeView(
      'unresolved',
      'warning',
      'Trade status inputs are incomplete or unreadable, so fund custody cannot be confirmed.',
      'Refresh finalized chain state before taking any action.',
    );
  }

  const unresolvedIntents = trade.intents.filter(intent => !RESOLVED_INTENTS.has(intent.state) || intent.unsettled === true);
  const uncertainIntents = unresolvedIntents.filter(
    intent => !IN_FLIGHT_INTENTS.has(intent.state) || Boolean(intent.holdUntilBlock),
  );
  const inFlightIntents = unresolvedIntents.filter(
    intent => IN_FLIGHT_INTENTS.has(intent.state) && !intent.holdUntilBlock,
  );

  // 1. Reorged, broadcast-unknown, or interrupted/prepared intents always keep fund state unresolved.
  if (uncertainIntents.length > 0) {
    const hasReorg = uncertainIntents.some(intent => intent.state === 'reorged');
    const hasUnknownBroadcast = uncertainIntents.some(
      intent => intent.state === 'broadcast-unknown' || Boolean(intent.holdUntilBlock) && intent.unsettled !== true,
    );
    const actions = [...new Set(uncertainIntents.map(intent => intent.action))].join(', ');
    if (hasReorg) {
      return makeView(
        'unresolved',
        'warning',
        `A chain reorganization affected an active ${actions} transaction, so on-chain fund custody is not final.`,
        'Do not resend. Refresh finalized state and reconcile against an independent RPC or wallet history.',
      );
    }
    if (hasUnknownBroadcast) {
      return makeView(
        'unresolved',
        'warning',
        `An earlier ${actions} transaction may have been broadcast with an unknown outcome, so fund movement cannot be ruled out.`,
        'Do not resubmit. Refresh finalized state and inspect your wallet transaction history before acting.',
      );
    }
    if (uncertainIntents.every(intent => intent.unsettled === true)) {
      return makeView(
        'unresolved',
        'warning',
        `The saved result of an earlier ${actions} transaction is not verified in this session, so fund custody cannot be confirmed from it.`,
        'Do not start a duplicate transaction. Refresh finalized state. If this stays, wait for more blocks and refresh again.',
      );
    }
    return makeView(
      'unresolved',
      'warning',
      `An interrupted or unconfirmed ${actions} preparation remains open in the local journal.`,
      'Do not start a duplicate transaction. Refresh finalized state to reconcile before proceeding.',
    );
  }

  // 2. Missing, unrecognized, or stale chain observation vetoes every custody label (including terminal ones).
  const observed = trade.chainObservedAtMs ?? null;
  const fresh =
    trade.chainFresh === true &&
    observed !== null &&
    Number.isFinite(observed) &&
    nowMs >= observed &&
    nowMs - observed < LOCALNET_FRESHNESS_MS;

  if (trade.chainState === null || trade.chainState === undefined || !VALID_CHAIN_STATES.has(trade.chainState)) {
    return makeView(
      'unresolved',
      'warning',
      'The escrow contract has not been read from finalized chain state yet.',
      'Refresh finalized state to verify whether crypto is locked before acting or sending fiat.',
    );
  }
  if (!fresh) {
    return makeView(
      'unresolved',
      'warning',
      'The last finalized chain observation is out of date, so current escrow custody cannot be confirmed.',
      'Refresh finalized state before sending fiat or signing any escrow action.',
    );
  }

  // 3. In-flight (pending / confirmed) transactions await finalized block depth.
  if (inFlightIntents.length > 0) {
    const actions = [...new Set(inFlightIntents.map(intent => intent.action))].join(', ');
    return makeView(
      'awaiting-confirmation',
      'info',
      `A ${actions} transaction is on chain and awaiting finalized block confirmation.`,
      'Wait for finalization and refresh finalized state. Do not submit a duplicate transaction.',
    );
  }

  // 4. Terminal finalized on-chain states are immutable once fresh with all intents resolved.
  if (trade.chainState === 'released') return classifyTerminal(trade, 'released');
  if (trade.chainState === 'refunded') return classifyTerminal(trade, 'refunded');

  // 5. Explicit hold, blocked resumption, or contradictory acceptance on a funded escrow -> Disputed / Held.
  if (options?.disputeHold) {
    return makeView(
      'disputed',
      'danger',
      `Trade is held: ${options.disputeHold.reason}. BasicEscrow v1 has no on-chain arbitration or dispute path.`,
      'Do not send a second fiat payment. Retain your payment reference, trade ID, and finalized chain evidence.',
    );
  }
  if (trade.resumption === 'blocked') {
    return makeView(
      'disputed',
      'danger',
      'Restored trade resumption is blocked by a local verification hold. BasicEscrow v1 has no on-chain arbitration path.',
      'Keep your encrypted backup and inspect on-chain escrow state before acting.',
    );
  }
  if (trade.chainState === 'funded' && (trade.peerAcceptance === 'invalid' || trade.peerAcceptance === 'withdrawn')) {
    return makeView(
      'disputed',
      'danger',
      `Escrow is funded on chain while local peer acceptance is ${trade.peerAcceptance}. BasicEscrow v1 has no arbitration path.`,
      'Do not rely on local terms state. Verify the funded escrow terms on chain and wait for release or post-expiry refund.',
    );
  }

  const deviceTimeSeconds = String(Math.floor(nowMs / 1000));

  // 6. Active funded escrow (`chainState === 'funded'`): Locked vs Awaiting release (and expired-refund-eligible).
  if (trade.chainState === 'funded') {
    const chainTime = parseU64(trade.chainTimeSeconds);
    const expiry = parseU64(trade.escrowExpirySeconds);
    if (chainTime === null || expiry === null) {
      return makeView(
        'locked',
        'info',
        'Crypto is locked in the escrow contract, but finalized chain time is unavailable to evaluate deadlines.',
        'Refresh finalized state to verify remaining time before acting.',
      );
    }
    const deadlineRes = evaluatePaymentDeadlineEligibility({
      escrowExpirySeconds: expiry.toString(),
      chainTimeSeconds: chainTime.toString(),
      deviceTimeSeconds,
      paymentCutoffBufferSeconds: BUYER_PAYMENT_CUTOFF_SECONDS,
    });
    if (!deadlineRes.ok) {
      return makeView(
        'locked',
        'info',
        'Crypto is locked in the escrow contract on chain.',
        'Refresh finalized state to verify deadlines before acting.',
      );
    }
    const deadline = deadlineRes.value;
    if (deadline.state === 'escrow-expired-refund-eligible') {
      return makeView(
        'locked',
        'warning',
        'Escrow has expired on chain. Release is closed and funds remain locked in escrow until refunded to the seller.',
        'Submit on-chain refund to return locked crypto to the seller; buyer should not send fiat.',
        { expiredRefundEligible: true },
      );
    }
    if (deadline.state === 'post-payment-deadline-before-escrow-expiry') {
      return makeView(
        'awaiting-release',
        'warning',
        'Crypto is locked in escrow past the buyer payment cutoff. Too little time remains to start a new fiat transfer; the seller can still release before expiry.',
        trade.role === 'seller'
          ? 'Only after independently confirming settled fiat receipt in your bank account, review and sign release before escrow expiry.'
          : 'Do not start a new fiat payment. If you already paid, keep your bank reference and wait for seller release before expiry.',
      );
    }

    const payment = trade.payment ?? null;
    const activePaymentView =
      trade.role === 'buyer' &&
      trade.manualRiskAcknowledged === true &&
      trade.canCheckPayment === true &&
      payment !== null &&
      payment.termsHash === trade.id &&
      paymentRemainingMs(payment, nowMs, options?.monotonicMs) > 0;

    if (trade.role === 'seller' && trade.manualRiskAcknowledged === true) {
      return makeView(
        'awaiting-release',
        'info',
        'Crypto is locked in escrow awaiting seller release before expiry. This app cannot see or verify fiat payments.',
        'Check your own bank account independently; review and sign release only after confirmed receipt.',
      );
    }
    if (activePaymentView) {
      return makeView(
        'awaiting-release',
        'info',
        'Crypto is locked in escrow while agreed payment details are shown. This app cannot verify fiat receipt or force release.',
        'Follow the agreed payment details carefully and wait for the seller to independently confirm receipt and release.',
      );
    }
    return makeView(
      'locked',
      'info',
      'Crypto is locked in the escrow contract on chain. No release or refund has occurred yet.',
      trade.manualRiskAcknowledged
        ? 'Review deadlines and agreed settlement steps before proceeding.'
        : 'Acknowledge the manual settlement risks before viewing payment details or releasing.',
    );
  }

  // 7. Unfunded (`chainState === 'absent'`): Unresolved (restored pending) vs Awaiting funding vs Uncommitted.
  if (trade.restored && trade.sessionId === null && trade.resumption === 'required') {
    return makeView(
      'unresolved',
      'warning',
      'This restored trade has no funded escrow yet and requires resumption verification before funding.',
      'Complete trade resumption and refresh finalized state before funding.',
    );
  }

  const session = trade.sessionId === null ? undefined : sessions.find(candidate => candidate.id === trade.sessionId);
  const cancelledOrRejected =
    trade.peerAcceptance === 'withdrawn' || session?.state === 'cancelled' || session?.state === 'rejected';
  if (cancelledOrRejected) {
    return makeView(
      'uncommitted',
      'neutral',
      'No funds are locked in escrow; these terms were withdrawn, cancelled, or rejected.',
      'Start a new negotiation if you want to trade under fresh terms.',
    );
  }

  if (trade.peerAcceptance === 'both-verified') {
    const acceptBefore = parseU64(trade.acceptBeforeSeconds);
    const chainTime = parseU64(trade.chainTimeSeconds);
    const deviceTime = BigInt(deviceTimeSeconds);
    const acceptExpired =
      acceptBefore !== null &&
      ((chainTime !== null && chainTime >= acceptBefore) || deviceTime >= acceptBefore);
    if (acceptExpired) {
      return makeView(
        'uncommitted',
        'neutral',
        'The acceptance window elapsed with no funds locked in escrow on chain.',
        'Do not send fiat. Start a new negotiation with fresh deadlines if you still wish to trade.',
      );
    }
    return makeView(
      'awaiting-funding',
      'info',
      'Both wallets verified the terms, and no crypto is locked in escrow on chain yet.',
      trade.role === 'seller'
        ? 'Review and fund the escrow contract before the acceptance deadline.'
        : 'Wait for the seller to fund escrow and reach finalized confirmation before taking any payment step.',
    );
  }

  return makeView(
    'uncommitted',
    'neutral',
    'No funds are locked in escrow on chain, and bilateral wallet acceptance is not complete.',
    'Complete and verify both wallets\' acceptances before funding escrow.',
  );
}
