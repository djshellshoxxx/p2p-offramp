/** Maps display-only domain status values to catalog copy. Exhaustive Records make a new domain value a compile error. */
import type { PaymentGuidance, ReleaseRequirement, TradeEvidence, TradeNextAction, TradeProgressStep, TradeStatus, TradeStatusReason } from '../../../../../packages/domain/index.ts';
import type { StatusTone } from '../design/StatusBadge.tsx';
import { messageGroup } from '../locale/runtime.ts';

const s = messageGroup('tradeStatus');
type Copy = () => string;
const STATUS: Readonly<Record<TradeStatus, { readonly text: Copy; readonly tone: StatusTone }>> = Object.freeze({
  proposed: { text: () => s.statusProposed, tone: 'info' },
  accepted: { text: () => s.statusAccepted, tone: 'info' },
  'awaiting-confirmation': { text: () => s.statusAwaitingConfirmation, tone: 'neutral' },
  'in-escrow': { text: () => s.statusInEscrow, tone: 'info' },
  'refund-available': { text: () => s.statusRefundAvailable, tone: 'warning' },
  // The escrow decision only. It proves neither the arrival of the crypto nor a payment; the card adds success on delivery.
  completed: { text: () => 'Escrow released to the buyer', tone: 'info' },
  refunded: { text: () => s.statusRefunded, tone: 'neutral' },
  expired: { text: () => s.statusExpired, tone: 'neutral' },
  cancelled: { text: () => s.statusCancelled, tone: 'neutral' },
  indeterminate: { text: () => s.statusIndeterminate, tone: 'warning' },
});
const REASON: Readonly<Record<TradeStatusReason, Copy>> = Object.freeze({
  'invalid-input': () => s.reasonInvalidInput, 'chain-loading': () => s.reasonChainLoading, 'chain-stale': () => s.reasonChainStale,
  'chain-unavailable': () => s.reasonChainUnavailable, 'chain-reorged': () => s.reasonChainReorged,
  'acceptance-unverified': () => s.reasonAcceptanceUnverified, 'acceptance-invalid': () => s.reasonAcceptanceInvalid,
  'conflicting-records': () => s.reasonConflictingRecords,
});
const NEXT: Readonly<Record<TradeNextAction, Copy>> = Object.freeze({
  'send-offer': () => s.nextSendOffer, 'wait-for-offer': () => s.nextWaitForOffer, 'review-offer': () => s.nextReviewOffer,
  'wait-for-acceptance': () => s.nextWaitForAcceptance, 'fund-escrow': () => s.nextFundEscrow, 'wait-for-funding': () => s.nextWaitForFunding,
  'wait-for-confirmation': () => s.nextWaitForConfirmation, 'reconcile-pending': () => s.nextReconcilePending,
  'check-bank-then-release': () => s.nextCheckBankThenRelease, 'pay-with-agreed-instructions': () => s.nextPayWithAgreedInstructions,
  'refund-escrow': () => s.nextRefundEscrow, 'do-not-pay-contact-seller': () => s.nextDoNotPayContactSeller,
  'keep-receipt': () => s.nextKeepReceipt, 'check-wallet-keep-receipt': () => s.nextCheckWalletKeepReceipt,
  'if-paid-contact-seller': () => s.nextIfPaidContactSeller, 'start-new-negotiation': () => s.nextStartNewNegotiation, refresh: () => s.nextRefresh,
  'too-late-to-pay': () => s.nextTooLateToPay, 'check-refund-return-payment': () => s.nextCheckRefundReturnPayment, 'wait-to-fund': () => s.nextWaitToFund,
  'too-late-to-fund': () => s.nextTooLateToFund,
});
const EVIDENCE: Readonly<Record<TradeEvidence, Copy>> = Object.freeze({
  none: () => s.evidenceNone, local: () => s.evidenceLocal, 'peer-signed': () => s.evidencePeerSigned,
  'chain-provisional': () => s.evidenceChainProvisional, 'chain-finalized': () => s.evidenceChainFinalized,
});
const PAYMENT: Readonly<Record<PaymentGuidance, Copy | null>> = Object.freeze({
  'not-applicable': null, 'do-not-pay': () => s.paymentDoNotPay, 'follow-agreed-instructions': () => s.paymentFollow,
});
const STEP: Readonly<Record<TradeProgressStep, Copy>> = Object.freeze({
  agree: () => s.stepAgree, fund: () => s.stepFund, pay: () => s.stepPay, release: () => s.stepRelease, done: () => s.stepDone,
});
const REQUIREMENT: Readonly<Record<ReleaseRequirement['id'], Copy>> = Object.freeze({
  'escrow-funded': () => s.requirementEscrowFunded, 'no-pending-transactions': () => s.requirementNoPending,
  'before-refund-deadline': () => s.requirementBeforeDeadline, 'seller-confirmed-bank-receipt': () => s.requirementBankReceipt,
});
const REQUIREMENT_STATE: Readonly<Record<ReleaseRequirement['state'], { readonly text: Copy; readonly tone: StatusTone }>> = Object.freeze({
  met: { text: () => s.requirementMet, tone: 'success' }, unmet: { text: () => s.requirementUnmet, tone: 'neutral' },
  unknown: { text: () => s.requirementUnknown, tone: 'warning' }, manual: { text: () => s.requirementManual, tone: 'info' },
});

export const statusCopy = (status: TradeStatus) => ({ text: STATUS[status].text(), tone: STATUS[status].tone });
export const reasonCopy = (reason: TradeStatusReason) => REASON[reason]();
export const nextActionCopy = (action: TradeNextAction) => NEXT[action]();
export const evidenceCopy = (evidence: TradeEvidence) => EVIDENCE[evidence]();
export const paymentCopy = (guidance: PaymentGuidance): string | null => PAYMENT[guidance]?.() ?? null;
/** The refund path relabels the fourth step: escrow can only return to the seller after expiry. */
export const stepCopy = (step: TradeProgressStep, path: 'release' | 'refund') => path === 'refund' && step === 'release' ? s.stepRefund : STEP[step]();
export const requirementCopy = (id: ReleaseRequirement['id']) => REQUIREMENT[id]();
export const requirementStateCopy = (state: ReleaseRequirement['state']) => ({ text: REQUIREMENT_STATE[state].text(), tone: REQUIREMENT_STATE[state].tone });
