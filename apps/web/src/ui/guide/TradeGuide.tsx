import { messageGroup } from '../locale/runtime.ts';

const g = messageGroup('guide');

/** First-time explanation of the trade lifecycle and escrow limits. Teaching copy only: no controls or state. */
export function TradeGuide() {
  const steps = [[g.stepAgreeTitle, g.stepAgree], [g.stepFundTitle, g.stepFund], [g.stepPayTitle, g.stepPay],
    [g.stepReleaseTitle, g.stepRelease], [g.stepDoneTitle, g.stepDone]] as const;
  return <section className="plain-section" aria-labelledby="guide-title">
    <h2 id="guide-title">{g.title}</h2>
    <p>{g.intro}</p>
    <ol className="guide-steps">{steps.map(([title, text]) => <li key={title}><div><strong>{title}</strong><p>{text}</p></div></li>)}</ol>
    <section aria-labelledby="escrow-title">
      <h3 id="escrow-title">{g.escrowTitle}</h3>
      <p>{g.escrowDoes}</p>
      <div className="warning"><p>{g.escrowLimits}</p><p>{g.buyerRisk}</p></div>
    </section>
    <section aria-labelledby="safety-title">
      <h3 id="safety-title">{g.safetyTitle}</h3>
      <ul className="check-list"><li>{g.safetyEscrow}</li><li>{g.safetyReceipt}</li><li>{g.safetyDetails}</li><li>{g.safetyPrivacy}</li></ul>
    </section>
    <p className="helper">{g.disabledNote}</p>
  </section>;
}
