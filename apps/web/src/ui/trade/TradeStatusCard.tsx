import { TRADE_PROGRESS_STEPS, type TradeStatusView } from '../../../../../packages/domain/index.ts';
import { StatusBadge } from '../design/StatusBadge.tsx';
import { messageGroup } from '../locale/runtime.ts';
import { evidenceCopy, nextActionCopy, paymentCopy, reasonCopy, requirementCopy, requirementStateCopy, statusCopy, stepCopy } from './trade-status-copy.ts';

const s = messageGroup('tradeStatus');

/**
 * Display-only trade status. Input must come from deriveTradeStatus(); `view.authorizes` is always false and this
 * component renders no controls, so it can never be the reason funds move.
 */
export function TradeStatusCard({ view, headingId }: { readonly view: TradeStatusView; readonly headingId: string }) {
  const status = statusCopy(view.status), payment = paymentCopy(view.paymentGuidance), progress = view.progress;
  const currentIndex = progress ? TRADE_PROGRESS_STEPS.indexOf(progress.current) : -1;
  return <section className="status-card" aria-labelledby={headingId} data-trade-status={view.status}>
    <h3 id={headingId}>{s.title}</h3>
    <div className="status-headline">
      <StatusBadge tone={status.tone} label={status.text} />
      <span className="helper">{s.evidenceLabel}: {evidenceCopy(view.evidence)}</span>
    </div>
    {view.reason ? <p>{reasonCopy(view.reason)}</p> : null}
    <div className="next-action">
      <h4>{s.nextTitle}</h4>
      <p>{nextActionCopy(view.nextAction)}</p>
      {payment ? <p className={view.paymentGuidance === 'do-not-pay' ? 'warning' : undefined}><strong>{payment}</strong></p> : null}
    </div>
    {progress ? <ol className="trade-progress" aria-label={s.progressLabel}>
      {TRADE_PROGRESS_STEPS.map((step, index) => {
        // A terminal "done" step is complete, not pending: mark it done rather than current.
        const done = index < currentIndex || (step === 'done' && progress.current === 'done');
        const current = !done && index === currentIndex;
        return <li key={step} data-state={done ? 'done' : current ? 'current' : 'later'} aria-current={current ? 'step' : undefined}>
          <span className="step-marker" aria-hidden="true">{done ? '✓' : String(index + 1)}</span>
          <span className="step-text"><span className="step-label">{stepCopy(step, progress.path)}</span>
            <span className="step-state">{done ? s.stepStateDone : current ? s.stepStateCurrent : s.stepStateLater}</span></span>
        </li>;
      })}
    </ol> : null}
    {view.releaseRequirements.length > 0 ? <>
      <h4>{s.requirementsTitle}</h4>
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
