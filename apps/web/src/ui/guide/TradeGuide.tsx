import { messageGroup } from '../locale/runtime.ts';

const g = messageGroup('guide');

/** First-time explanation of the trade lifecycle and escrow limits. Teaching copy only: no controls or state. */
export function TradeGuide() {
  const s1Title = g.stepAgreeTitle, s1Text = g.stepAgree;
  const s2Title = g.stepFundTitle, s2Text = g.stepFund;
  const s3Title = g.stepPayTitle, s3Text = g.stepPay;
  const s4Title = g.stepReleaseTitle, s4Text = g.stepRelease;
  const s5Title = g.stepDoneTitle, s5Text = g.stepDone;
  return <section className="plain-section" aria-labelledby="guide-title">
    <h2 id="guide-title">{g.title}</h2>
    <p>{g.intro}</p>
    <ol className="guide-steps">
      <li key="agree"><div><strong>{s1Title}</strong><p>{s1Text}</p></div></li>
      <li key="fund"><div><strong>{s2Title}</strong><p>{s2Text}</p></div></li>
      <li key="pay"><div><strong>{s3Title}</strong><p>{s3Text}</p></div></li>
      <li key="release"><div><strong>{s4Title}</strong><p>{s4Text}</p></div></li>
      <li key="done"><div><strong>{s5Title}</strong><p>{s5Text}</p></div></li>
    </ol>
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
