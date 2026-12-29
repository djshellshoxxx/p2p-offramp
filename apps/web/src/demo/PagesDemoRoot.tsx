import { lazy, Suspense, useEffect, useReducer, useRef, useState } from 'react';
import type { Dispatch } from 'react';
import { DEMO_OFFERS, decimalAmount, demoReceipt, demoReducer, initialDemoState, quoteDemo } from './trade-simulation.ts';
import type { DemoAction, DemoQuote, DemoStage, DemoState } from './trade-simulation.ts';
import './pages-demo.css';

const Workspace = lazy(async () => ({ default: (await import('../OfflineRoot.tsx')).OfflineRoot }));
const isDemoRoute = (hash: string) => ['', '#', '#/', '#/demo'].includes(hash);
const stages = ['Choose an offer', 'Review terms', 'Simulate funding', 'Confirm & finish'];
const stageNumber: Readonly<Record<DemoStage, number>> = { choose: 0, review: 1, funded: 2, payment: 3, expired: 3, completed: 4, refunded: 4, cancelled: 1 };
const titles: Readonly<Record<DemoStage, string>> = {
  choose: 'Build your demo trade', review: 'Review your demo trade', funded: 'Demo escrow funded',
  payment: 'Confirm the demo payment', expired: 'Demo deadline reached', completed: 'Demo trade complete',
  refunded: 'Demo funds refunded', cancelled: 'Demo trade cancelled',
};
const formatFiat = (minor: number, currency: string) => `${decimalAmount(minor)} ${currency}`;

function Arrow({ direction = 'right' }: { readonly direction?: 'right' | 'down' }) {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    <path d={direction === 'right' ? 'M4 12h15m-6-6 6 6-6 6' : 'M12 4v15m-6-6 6 6 6-6'} />
  </svg>;
}

export function PagesDemoRoot({ entryModuleUrl }: { readonly entryModuleUrl: string }) {
  const [hash, setHash] = useState(() => window.location.hash);
  const [state, dispatch] = useReducer(demoReducer, undefined, initialDemoState);
  const demo = isDemoRoute(hash);
  useEffect(() => {
    const navigate = () => setHash(window.location.hash);
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  useEffect(() => {
    if (demo) { document.title = 'Interactive demo · P2P Off-ramp'; document.documentElement.lang = 'en'; document.documentElement.dir = 'ltr'; }
  }, [demo]);
  if (!demo) return <>
    <div className="pages-demo-return"><a href="#/demo">← Back to interactive demo</a><span>Local workspace · trading disabled</span></div>
    <Suspense fallback={<p className="pages-demo-loading" role="status">Opening the local workspace…</p>}><Workspace entryModuleUrl={entryModuleUrl} /></Suspense>
  </>;
  return <GuidedDemo state={state} dispatch={dispatch} />;
}

function QuoteSummary({ quote }: { readonly quote: DemoQuote }) {
  return <dl className="demo-quote-summary">
    <div><dt>You sell</dt><dd>{decimalAmount(quote.amountMinor)} <span>demo USDC</span></dd></div>
    <div className="demo-quote-arrow" aria-hidden="true"><Arrow direction="down" /></div>
    <div><dt>Illustrative payment</dt><dd>{formatFiat(quote.fiatMinor, quote.offer.currency)}</dd></div>
  </dl>;
}

function GuidedDemo({ state, dispatch }: { readonly state: DemoState; readonly dispatch: Dispatch<DemoAction> }) {
  const amountInput = useRef<HTMLInputElement>(null);
  const stageTitle = useRef<HTMLHeadingElement>(null);
  const main = useRef<HTMLElement>(null);
  const initialStage = useRef(true);
  const copyToken = useRef(0);
  const manualReceiptField = useRef<HTMLTextAreaElement>(null);
  const [downloadNotice, setDownloadNotice] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const [manualReceiptJson, setManualReceiptJson] = useState<string | null>(null);
  const liveQuote = quoteDemo(state.offerId, state.amount);
  const quote = state.quote ?? (liveQuote.ok ? liveQuote.value : null);
  const offer = DEMO_OFFERS.find(item => item.id === state.offerId) ?? DEMO_OFFERS[0]!;
  const finished = state.stage === 'completed' || state.stage === 'refunded';
  useEffect(() => {
    copyToken.current++;
    setDownloadNotice('');
    setCopyNotice('');
    setManualReceiptJson(null);
    if (initialStage.current) { initialStage.current = false; return; }
    if (state.stage === 'choose') amountInput.current?.focus();
    else stageTitle.current?.focus();
  }, [state.stage]);
  useEffect(() => () => { copyToken.current++; }, []);
  useEffect(() => {
    if (!manualReceiptJson) return;
    manualReceiptField.current?.focus();
    manualReceiptField.current?.select();
  }, [manualReceiptJson]);
  function downloadReceipt() {
    const receipt = demoReceipt(state);
    if (!receipt) return;
    let url: string | null = null;
    const link = document.createElement('a');
    try {
      url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2) + '\n'], { type: 'application/json' }));
      link.href = url; link.download = `p2p-offramp-demo-${state.stage}.json`; document.body.append(link); link.click();
      setDownloadNotice('Demo receipt download requested. It contains fictional data only.');
    } catch { setDownloadNotice('This browser could not download the demo receipt. You can still explore the walkthrough.'); }
    finally {
      link.remove();
      if (url) { const objectUrl = url; window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000); }
    }
  }
  async function copyReceiptJson() {
    const receipt = demoReceipt(state);
    if (!receipt) return;
    const token = ++copyToken.current;
    const payload = JSON.stringify(receipt, null, 2) + '\n';
    const writer = typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? navigator.clipboard : null;
    if (writer) {
      try {
        await writer.writeText(payload);
        if (copyToken.current !== token) return;
        setManualReceiptJson(null);
        setCopyNotice('Fictional demo receipt JSON copied to clipboard. It contains simulated data only.');
        return;
      } catch {
        if (copyToken.current !== token) return;
        /* Fall back to manual selection below. */
      }
    }
    if (copyToken.current !== token) return;
    setManualReceiptJson(payload);
    setCopyNotice('Clipboard unavailable — select and copy the fictional receipt JSON manually.');
  }
  return <div className="pages-demo">
    <a className="demo-skip" href="#/demo" onClick={event => { event.preventDefault(); main.current?.focus(); }}>Skip to demo</a>
    <header className="demo-header">
      <a className="demo-brand" href="#/demo" aria-label="P2P Off-ramp demo home"><span className="demo-brand-mark" aria-hidden="true">↗<span>↙</span></span><span>P2P OFFRAMP<small>CIRCUIT DRIFT LABS</small></span></a>
      <nav aria-label="Demo navigation"><a href="#/home">Local workspace <Arrow /></a></nav>
      <span className="demo-mode"><span aria-hidden="true" />Interactive demo</span>
    </header>
    <main ref={main} tabIndex={-1} className="demo-main">
      <section className="demo-hero" aria-labelledby="demo-heading">
        <div>
          <p className="demo-kicker">PEER TO PEER. AT YOUR PACE.</p>
          <h1 id="demo-heading">A trade<br />you can <span>try.</span></h1>
          <p className="demo-intro">Explore an off-ramp from offer to payment confirmation, release, or refund. No wallet needed.</p>
          <div className="demo-hero-tags"><span>Fictional offers</span><span>Simulated funds</span><span>Runs in your browser</span></div>
        </div>
        <div className="demo-explainer">
          <span className="demo-explainer-label">THE IDEA</span>
          <div className="demo-exchange-visual"><div><span className="demo-token-icon" aria-hidden="true">$</span><strong>Your crypto</strong><small>Simulated tokens</small></div><span className="demo-exchange-arrow" aria-hidden="true">⇄</span><div><span className="demo-cash-icon" aria-hidden="true">≋</span><strong>Your payment</strong><small>Confirmed by you</small></div></div>
          <p>The seller confirms payment before releasing crypto. A buyer marking a payment sent is not proof it arrived.</p>
          <div className="demo-local-note"><span aria-hidden="true">●</span> Practice the decisions. No real money moves.</div>
        </div>
      </section>

      <section className="demo-trade" aria-labelledby="demo-trade-title">
        <div className="demo-section-heading"><div><p className="demo-kicker">THE INTERACTIVE WALKTHROUGH</p><h2 id="demo-trade-title">Your trade, step by step.</h2></div><button className="demo-reset" type="button" onClick={() => { dispatch({ type: 'reset' }); amountInput.current?.focus(); }}>Reset demo <span aria-hidden="true">↺</span></button></div>
        <ol className="demo-progress" aria-label="Demo progress">{stages.map((label, index) => <li key={label} className={stageNumber[state.stage] > index ? 'is-done' : stageNumber[state.stage] === index ? 'is-current' : ''} aria-current={stageNumber[state.stage] === index ? 'step' : undefined}><span aria-hidden="true">{stageNumber[state.stage] > index ? '✓' : String(index + 1).padStart(2, '0')}</span>{label}</li>)}</ol>
        <div className="demo-trade-grid">
          <div className="demo-trade-panel">
            <div className="demo-panel-topline"><span className="demo-kicker">{finished ? 'WALKTHROUGH FINISHED' : 'YOU ARE THE SELLER'}</span><span className="demo-small-badge">SIMULATED</span></div>
            <h2 ref={stageTitle} tabIndex={-1} className="demo-stage-title">{titles[state.stage]}</h2>

            {state.stage === 'choose' ? <>
              <p className="demo-muted">Choose a fictional buyer and set an amount. These example rates are not market prices.</p>
              <div className="demo-offers" aria-label="Sample buyer offers">{DEMO_OFFERS.map(item => <button key={item.id} type="button" className={`demo-offer ${state.offerId === item.id ? 'is-selected' : ''}`} aria-label={`Choose ${item.name}`} aria-pressed={state.offerId === item.id} onClick={() => dispatch({ type: 'choose-offer', id: item.id })}>
                <span className={`demo-avatar demo-avatar-${item.id}`} aria-hidden="true">{item.initials}</span><span className="demo-offer-person"><strong>{item.name}</strong><small>Fictional buyer · {item.currency}</small></span><span className="demo-offer-rate">{decimalAmount(item.rateMinor)}<small>{item.currency} / USDC</small></span><span className="demo-offer-check" aria-hidden="true">{state.offerId === item.id ? '✓' : '○'}</span>
              </button>)}</div>
              <form className="demo-amount-form" onSubmit={event => { event.preventDefault(); dispatch({ type: 'review' }); }} noValidate>
                <label htmlFor="demo-amount">You sell (demo USDC)</label>
                <div className="demo-amount-wrap"><input id="demo-amount" ref={amountInput} type="text" inputMode="decimal" autoComplete="off" maxLength={32} value={state.amount} onChange={event => dispatch({ type: 'amount', value: event.currentTarget.value })} aria-invalid={!!state.error} aria-describedby={state.error ? 'demo-amount-help demo-amount-error' : 'demo-amount-help'} /><span aria-hidden="true">USDC</span></div>
                <p id="demo-amount-help" className="demo-helper">Sample limits: {decimalAmount(offer.minimumMinor)}–{decimalAmount(offer.maximumMinor)} demo USDC.</p>
                {state.error ? <p id="demo-amount-error" className="demo-error" role="alert">{state.error}</p> : null}
                <button className="demo-primary" type="submit">Review demo trade <Arrow /></button>
              </form>
            </> : null}

            {state.stage === 'review' && quote ? <>
              <p className="demo-muted">Check what both sides would agree to before the next step.</p><QuoteSummary quote={quote} />
              <dl className="demo-details"><div><dt>Sample buyer</dt><dd>{quote.offer.name} · fictional</dd></div><div><dt>Payment method</dt><dd>{quote.offer.paymentMethod}</dd></div><div><dt>Illustrative rate</dt><dd>{decimalAmount(quote.offer.rateMinor)} {quote.offer.currency} / demo USDC</dd></div><div><dt>Fees</dt><dd>Not modeled in this demo</dd></div></dl>
              <p className="demo-callout">The next step changes the simulation only. It does not connect a wallet or create an on-chain escrow.</p>
              <button className="demo-primary" type="button" onClick={() => dispatch({ type: 'fund' })}>Simulate escrow funding <Arrow /></button>
              <div className="demo-secondary-actions"><button type="button" onClick={() => dispatch({ type: 'back' })}>Edit trade</button><button type="button" onClick={() => dispatch({ type: 'cancel' })}>Cancel demo trade</button></div>
            </> : null}

            {state.stage === 'funded' && quote ? <>
              <div className="demo-state-symbol" aria-hidden="true">◇</div><p className="demo-muted">{decimalAmount(quote.amountMinor)} demo USDC is now marked as held in a fictional escrow. The next step is the buyer’s payment.</p>
              <div className="demo-status-line"><span aria-hidden="true" />Waiting for the fictional buyer</div>
              <button className="demo-primary" type="button" onClick={() => dispatch({ type: 'buyer-paid' })}>Simulate buyer payment <Arrow /></button>
              <button className="demo-secondary" type="button" onClick={() => dispatch({ type: 'expire' })}>Simulate timeout</button>
              <p className="demo-helper">Want to try the recovery path? Advance the demo clock to the refund deadline.</p>
            </> : null}

            {state.stage === 'payment' && quote ? <>
              <p className="demo-muted">{quote.offer.name} marked {formatFiat(quote.fiatMinor, quote.offer.currency)} as sent. You control the seller’s confirmation.</p>
              <div className="demo-payment-notice"><strong>“Payment sent” ≠ payment received.</strong><p>In a real trade, check your own payment account before releasing crypto. This demo cannot verify a bank transfer or cash payment.</p></div>
              <label className="demo-confirm"><input type="checkbox" checked={state.received} onChange={event => dispatch({ type: 'receipt', value: event.currentTarget.checked })} /><span>I confirm the simulated payment was received</span></label>
              <button className="demo-primary" type="button" disabled={!state.received} onClick={() => dispatch({ type: 'release' })}>Simulate release <Arrow /></button>
              {!state.received ? <button className="demo-secondary" type="button" onClick={() => dispatch({ type: 'expire' })}>Simulate timeout</button> : null}
            </> : null}

            {state.stage === 'expired' && quote ? <>
              <div className="demo-state-symbol demo-state-amber" aria-hidden="true">↶</div><p className="demo-muted">The demo clock has advanced to the refund deadline without seller confirmation. Try returning the {decimalAmount(quote.amountMinor)} demo USDC to the seller.</p>
              <p className="demo-callout">This is a simulated timeout. No live chain state or real deadline was checked.</p>
              <button className="demo-primary" type="button" onClick={() => dispatch({ type: 'refund' })}>Simulate refund <Arrow /></button>
            </> : null}

            {finished && quote ? <>
              <div className="demo-state-symbol" aria-hidden="true">{state.stage === 'completed' ? '✓' : '↶'}</div>
              <p className="demo-muted">{state.stage === 'completed' ? <>You confirmed the fictional payment and released {decimalAmount(quote.amountMinor)} demo USDC to {quote.offer.name}.</> : <>You returned {decimalAmount(quote.amountMinor)} demo USDC to the seller after the simulated timeout.</>}</p>
              <p className="demo-complete-note">No crypto or fiat was transferred.</p>
              <div className="demo-receipt-actions">
                <button className="demo-primary" type="button" onClick={downloadReceipt}>Download demo receipt <Arrow /></button>
                <button className="demo-secondary" type="button" onClick={() => { void copyReceiptJson(); }}>Copy fictional receipt JSON</button>
              </div>
              {downloadNotice ? <p className="demo-helper" role="status">{downloadNotice}</p> : null}
              {copyNotice ? <p className="demo-helper" role="status">{copyNotice}</p> : null}
              {manualReceiptJson ? <div className="demo-receipt-fallback">
                <label htmlFor="demo-receipt-json">Fictional receipt JSON (select and copy)</label>
                <textarea id="demo-receipt-json" ref={manualReceiptField} readOnly rows={8} value={manualReceiptJson} onFocus={event => event.currentTarget.select()} />
              </div> : null}
              <p className="demo-helper">The JSON receipt records this fictional walkthrough. It is not proof of payment.</p>
              <button className="demo-secondary" type="button" onClick={() => dispatch({ type: 'reset' })}>Try another demo trade</button>
            </> : null}

            {state.stage === 'cancelled' ? <><div className="demo-state-symbol" aria-hidden="true">×</div><p className="demo-muted">You stopped before simulated funding. No money moved and no trade was published.</p><button className="demo-primary" type="button" onClick={() => dispatch({ type: 'reset' })}>Try another demo trade <Arrow /></button></> : null}
          </div>

          <aside className="demo-summary-panel" aria-labelledby="demo-summary-title">
            <p className="demo-kicker">YOUR DEMO AT A GLANCE</p><h3 id="demo-summary-title">The trade preview</h3>
            {quote ? <QuoteSummary quote={quote} /> : <p className="demo-muted">Enter an amount within this offer’s limits to see the illustrative payment.</p>}
            <dl className="demo-details"><div><dt>Counterparty</dt><dd>{offer.name} <span className="demo-muted">(fictional)</span></dd></div><div><dt>Settlement</dt><dd>Seller confirmation</dd></div><div><dt>Network activity</dt><dd className="demo-teal">None</dd></div></dl>
            <p className="demo-helper">Illustrative rates only. No fees are modeled.</p>
            {state.events.length ? <div className="demo-event-log"><h3>What happened</h3><ol aria-label="Demo activity">{state.events.map((event, index) => <li key={`${index}-${event}`}><span aria-hidden="true">✓</span>{event}</li>)}</ol></div> : <div className="demo-expect"><h3>What you’ll try</h3><p>Choose terms, simulate funding, confirm a payment, and release. Or follow the timeout and refund path.</p></div>}
            <p className="demo-memory-note">This walkthrough stays in memory. Reloading starts a fresh demo.</p>
          </aside>
        </div>
      </section>

      <section className="demo-workspace-section" aria-labelledby="demo-workspace-title">
        <div className="demo-section-heading"><div><p className="demo-kicker">EXPLORE THE EXISTING APP</p><h2 id="demo-workspace-title">Try the working local tools.</h2></div><span className="demo-tool-label">REAL LOCAL FEATURES</span></div>
        <p className="demo-muted">The workspace uses the app’s encrypted local profiles and terms validator. Trading remains disabled. Use throwaway demo data on this public site.</p>
        <div className="demo-tool-grid">
          <a href="#/home"><span className="demo-tool-number">01</span><h3>Local workspace</h3><p>Create and unlock an encrypted profile in this browser.</p><span className="demo-tool-link">Open workspace <Arrow /></span></a>
          <a href="#/offers"><span className="demo-tool-number">02</span><h3>Review sample terms</h3><p>Load a fresh sample, inspect its terms, and save it to a profile.</p><span className="demo-tool-link">Explore terms <Arrow /></span></a>
          <a href="#/recovery"><span className="demo-tool-number">03</span><h3>Backup & recovery</h3><p>Export, verify, and restore an encrypted local backup.</p><span className="demo-tool-link">Explore recovery <Arrow /></span></a>
        </div>
        <p className="demo-helper">Inspect the app’s local privacy and diagnostic controls in <a href="#/settings">Workspace settings</a>.</p>
      </section>
    </main>
    <footer className="demo-footer"><span><strong>CIRCUIT DRIFT LABS</strong><small>P2P OFFRAMP / INTERACTIVE DEMO</small></span><p>Fictional trade simulation. No wallet connection, signing, bank integration, or live payments. The local workspace is an experimental development build.</p><a href="https://github.com/djshellshoxxx/p2p-offramp" rel="noreferrer">View source <Arrow /></a></footer>
  </div>;
}
