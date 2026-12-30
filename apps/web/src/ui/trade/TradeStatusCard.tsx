import type { ReactNode } from 'react';
import { TRADE_PROGRESS_STEPS, type TradeStatusView } from '../../../../../packages/domain/index.ts';
import { StatusBadge } from '../design/StatusBadge.tsx';
import { messageGroup } from '../locale/runtime.ts';
import { describeDeadline } from './trade-terms-display.ts';
import { evidenceCopy, nextActionCopy, paymentCopy, reasonCopy, requirementCopy, requirementStateCopy, statusCopy, stepCopy } from './trade-status-copy.ts';

const s = messageGroup('tradeStatus');
type Settlement = NonNullable<TradeStatusView['settlement']>;
/** The escrow decision and the arrival of the crypto are separate facts and get separate lines. */
const decisionCopy: Readonly<Record<Settlement['decision'], string>> = Object.freeze({
  released: 'Escrow decision: release to the buyer, recorded on the chain.',
  refunded: 'Escrow decision: refund to the seller, recorded on the chain.',
});
const deliveryCopy: Readonly<Record<Settlement['delivery'], string>> = Object.freeze({
  unknown: 'Payout: not confirmed. The decision alone does not show that the crypto arrived.',
  'awaiting-withdrawal': 'Payout: not received yet. The escrow contract holds it as a credit until it is withdrawn.',
  'withdrawal-unproven': 'Payout: not confirmed. The credit changed, but no checked withdrawal covers this trade.',
  'awaiting-payout': 'Payout: not received yet. This chain needs a separate payout transaction.',
  provisional: 'Payout: seen on the chain, but not final yet.',
  received: 'Payout: received, confirmed by a final transaction for this trade.',
});

export interface TradeStatusCardProps {
  /** Replaces both live-money directions in a simulation. Never overrides a refusal. */
  readonly simulatedPayment?: ReactNode;
  /** Output of deriveTradeStatus(); never constructed by hand. */
  readonly view: TradeStatusView;
  readonly headingId: string;
  /** Level of the card title in the surrounding outline; sub-headings use the next level. */
  readonly headingLevel?: 3 | 4;
  /** Optional id of the enclosing trade heading, so each card's region name identifies its trade. */
  readonly contextLabelId?: string;
  /** Short, screen-reader-only text that makes this card's region name unique (for example a short trade id). */
  readonly contextLabel?: string;
  /** Escrow expiry and the latest observed chain time (canonical u64 seconds). Shown only while escrow is active. */
  readonly escrowExpirySeconds?: string | null;
  readonly chainTimeSeconds?: string | null;
}

/**
 * Display-only trade status. `view.authorizes` is always false and this component renders no controls, so it can
 * never be the reason funds move. The fiat payment step is never shown as done: the app cannot see bank payments.
 */
export function TradeStatusCard({ view, headingId, headingLevel = 3, contextLabelId, contextLabel, escrowExpirySeconds = null, chainTimeSeconds = null, simulatedPayment }: TradeStatusCardProps) {
  const Title = headingLevel === 4 ? 'h4' : 'h3', Sub = headingLevel === 4 ? 'h5' : 'h4';
  const status = statusCopy(view.status), payment = paymentCopy(view.paymentGuidance), progress = view.progress;
  const settlement = view.settlement;
  // Success is the arrival of the crypto, not the decision to send it.
  const tone = view.status === 'completed' && settlement?.delivery === 'received' ? 'success' : status.tone;
  const currentIndex = progress ? TRADE_PROGRESS_STEPS.indexOf(progress.current) : -1;
  // Chain time, not the device clock, so this never invents urgency; static until the next chain read.
  const expiry = (view.status === 'in-escrow' || view.status === 'refund-available') && escrowExpirySeconds !== null && chainTimeSeconds !== null
    ? describeDeadline(escrowExpirySeconds, chainTimeSeconds) : null;
  // A buyer may have sent money in any of these states and the app cannot know, so the wording stays conditional.
  // Release is still possible while in escrow or while the chain read cannot be trusted.
  const buyer = view.paymentGuidance !== 'not-applicable';
  const releaseOpen = view.status === 'in-escrow' || view.reason?.startsWith('chain-') === true;
  const paidGuidance = buyer && (releaseOpen || view.status === 'expired' || progress?.path === 'refund');
  return <section className="status-card" aria-labelledby={contextLabelId ? `${contextLabelId} ${headingId}` : headingId} data-trade-status={view.status}>
    <Title id={headingId} className="status-card-title">{s.title}{contextLabel ? <span className="visually-hidden"> {contextLabel}</span> : null}</Title>
    <div className="status-headline">
      {/* Announces a changed status label once; evidence text stays outside the live region. */}
      <span role="status"><StatusBadge tone={tone} label={status.text} /></span>
      <span className="helper">{s.evidenceLabel}: {evidenceCopy(view.evidence)}</span>
    </div>
    {view.reason ? <p>{reasonCopy(view.reason)}</p> : null}
    {settlement ? <div data-settlement-delivery={settlement.delivery} data-settlement-credit={settlement.credit}>
      <p>{decisionCopy[settlement.decision]}</p>
      <p>{deliveryCopy[settlement.delivery]}</p>
    </div> : null}
    {expiry?.ok ? <p className="helper">{s.expiryLabel}: {expiry.value.text}</p> : null}
    <div className="next-action">
      <Sub className="status-card-subtitle">{s.nextTitle}</Sub>
      {simulatedPayment && view.paymentGuidance === 'follow-agreed-instructions' ? simulatedPayment : <>
        <p>{nextActionCopy(view.nextAction)}</p>
        {payment ? <p className={view.paymentGuidance === 'do-not-pay' ? 'warning' : undefined}><strong>{payment}</strong></p> : null}
      </>}
    </div>
    {paidGuidance ? <>
      <Sub className="status-card-subtitle">{s.paidTitle}</Sub>
      <ul>
        <li>{s.paidRecords}</li>
        <li>{s.paidContact}</li>
        {releaseOpen ? <li>{s.paidWithholding}</li> : null}
        <li>{s.paidLimits}</li>
        <li><strong>{s.paidNoSecond}</strong></li>
      </ul>
    </> : null}
    {progress ? <ol className="trade-progress" aria-label={s.progressLabel}>
      {TRADE_PROGRESS_STEPS.map((step, index) => {
        // A terminal "done" step is complete, not pending: mark it done rather than current.
        const passed = index < currentIndex || (step === 'done' && progress.current === 'done');
        const current = !passed && index === currentIndex;
        // Position alone never proves a fiat payment, so a passed "pay" step is "not checked", not done.
        const state = passed ? step === 'pay' ? 'unchecked' : 'done' : current ? 'current' : 'later';
        return <li key={step} data-state={state} aria-current={current ? 'step' : undefined}>
          <span className="step-marker" aria-hidden="true">{state === 'done' ? '✓' : String(index + 1)}</span>
          <span className="step-text"><span className="step-label">{stepCopy(step, progress.path)}</span>
            <span className="step-state">{state === 'done' ? s.stepStateDone : state === 'unchecked' ? s.stepStateNotChecked
              : current ? s.stepStateCurrent : s.stepStateLater}</span></span>
        </li>;
      })}
    </ol> : null}
    {view.releaseRequirements.length > 0 ? <>
      <Sub className="status-card-subtitle">{s.requirementsTitle}</Sub>
      <ul className="requirement-list">
        {view.releaseRequirements.map(requirement => {
          const state = requirementStateCopy(requirement.state);
          return <li key={requirement.id}><StatusBadge tone={state.tone} label={state.text} /><span>{requirementCopy(requirement.id)}</span></li>;
        })}
      </ul>
    </> : null}
    <p className="helper">{s.notAuthority}</p>
  </section>;
}
