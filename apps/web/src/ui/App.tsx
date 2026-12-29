import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AppServices, RuntimeErrorCode } from '../app-services.ts';
import { messages as m } from './messages.ts';
import { localeStore, mergeMessageViews, messageGroup } from './locale/runtime.ts';
import { LocalScreenAnalytics } from './LocalScreenAnalytics.tsx';
import { useScreenCounts } from './use-screen-counts.ts';
import { errorMessage, isProfileId, parseRoute } from './routes.ts';
import { Home, Recovery, Settings, UnavailablePage, pageTitle } from './Pages.tsx';
import { createTradeDraftController, type TradeDraftController } from '../trade/draft-controller.ts';
import type { TradeReviewController } from '../trade/review-controller.ts';
import { OffersPage, TradePage, useTradeReview } from './trade/TradePages.tsx';
import type { Diagnostics } from '../../../../packages/diagnostics/index.ts';
import { QrPanel } from './QrPanel.tsx';
import type { AssetUpdateController } from '../../../../packages/security/update-view.ts';
import type { StartupCapabilitySnapshot } from '../compatibility/probe.ts';
import { StartupCompatibilityNotice } from './StartupCompatibilityNotice.tsx';

import type { SettingsEndpointSource } from './PrivacyStatusPanel.tsx';

const locked = Object.freeze({ state: 'locked' as const });
const noSubscription = () => () => {};
const lockedSnapshot = () => locked;
const noScope = () => 0;
const links = ['home', 'offers', 'recovery', 'settings'] as const;
const screenCountMessages = mergeMessageViews(messageGroup('analytics'), { categoryLabels: messageGroup('analyticsCategories') });
type Command = 'lock' | 'status';

export interface AppProps {
  readonly services: AppServices | null; readonly starting?: boolean; readonly startupError?: string | undefined;
  /** Local terms review session; encrypted save/load use its injected session-bound persistence port. */
  readonly trade?: TradeReviewController | null;
  /** Optional, read-only observations owned by one open selection. */
  readonly privacyEndpoints?: SettingsEndpointSource | null;
  readonly diagnostics?: Diagnostics | null;
  /** Optional trusted composition only; the default entry supplies no updater. */
  readonly updates?: AssetUpdateController | null;
  /** Optional non-default composition only; the default offline build excludes release-manifest verifier modules. */
  readonly recoveryVerifier?: import('react').ComponentType<{ readonly defaultOpen?: boolean }> | null;
  /** Display-only hosting address derived from the actual main entry, never the current route. */
  readonly appLink?: string | null;
  /** Local API presence only; actual runtime initialization remains authoritative. */
  readonly startupCapabilities?: StartupCapabilitySnapshot | null;
}

export function App({ services, starting = false, startupError, trade = null, diagnostics = null, privacyEndpoints = null, updates = null, recoveryVerifier = null, appLink = null, startupCapabilities = null }: AppProps) {
  const tradeSnapshot = useTradeReview(trade);
  const [drafts, setDrafts] = useState<TradeDraftController | null>(null);
  useEffect(() => {
    if (!services || !trade) { setDrafts(null); return; }
    const controller = createTradeDraftController(services, trade); setDrafts(controller);
    return () => { controller.dispose(); };
  }, [services, trade]);
  const syntheticDemo = tradeSnapshot.registry.kind === 'ready' && tradeSnapshot.registry.label === 'synthetic-demo';
  const testnet = tradeSnapshot.registry.kind === 'ready' && tradeSnapshot.registry.label === 'sepolia-testnet';
  const testnetLocalProof = tradeSnapshot.registry.kind === 'ready' && tradeSnapshot.registry.label === 'sepolia-local-proof';
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  // The selected compiled bundle owns the document language and direction, so assistive technology and bidi follow it.
  const locale = useSyncExternalStore(localeStore.subscribe, localeStore.getSnapshot, localeStore.getSnapshot);
  useLayoutEffect(() => { document.documentElement.lang = locale.locale; document.documentElement.dir = locale.direction; }, [locale.locale, locale.direction]);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [notice, setNotice] = useState<RuntimeErrorCode | null>(null);
  const [pending, setPending] = useState<Command | null>(null);
  // A confirmed restore may offer an explicit handoff; never persist selection or put it in a route.
  const [restoredProfileId, setRestoredProfileId] = useState('');
  const current = useSyncExternalStore(services?.subscribe ?? noSubscription, services?.getSnapshot ?? lockedSnapshot, lockedSnapshot);
  const scope = useSyncExternalStore(services?.subscribe ?? noSubscription, services?.selectionScope ?? noScope, noScope);
  const screenCounts = useScreenCounts(services, scope, route.page === 'unknown' ? null : route.page);
  // Reviews loaded from a profile belong to that selection only: any lock, unlock or switch clears them.
  // Layout effect: a locked or switched profile's loaded reviews are dropped before the browser paints, not one frame later.
  useLayoutEffect(() => { trade?.forgetSaved(); }, [trade, scope]);
  useLayoutEffect(() => { drafts?.syncSelection(); }, [drafts, scope]);
  const store = services && current.state === 'unlocked' ? services : null;
  const main = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const initialRoute = useRef(true);
  const mounted = useRef(true);
  const commandSequence = useRef(0);
  const locking = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const navigate = () => {
      const next = parseRoute(window.location.hash);
      setRoute(next); setNotice(null);
      if (next.page !== 'home') setRestoredProfileId('');
    };
    const connectivity = () => setOnline(navigator.onLine);
    window.addEventListener('hashchange', navigate);
    window.addEventListener('online', connectivity); window.addEventListener('offline', connectivity);
    return () => {
      mounted.current = false;
      window.removeEventListener('hashchange', navigate);
      window.removeEventListener('online', connectivity); window.removeEventListener('offline', connectivity);
    };
  }, []);
  useEffect(() => { document.title = `${pageTitle[route.page]} · ${m.appName}`; }, [route.page, locale.id]);
  useEffect(() => {
    if (initialRoute.current) initialRoute.current = false;
    else title.current?.focus();
  }, [route]);

  async function command(kind: Command) {
    if (!services || (kind === 'status' && pending) || (kind === 'lock' && locking.current)) return;
    const sequence = ++commandSequence.current;
    if (kind === 'lock') locking.current = true;
    setPending(kind); setNotice(null);
    try {
      const result = await services[kind]();
      if (mounted.current && sequence === commandSequence.current && !result.ok) setNotice(result.error.code);
    } catch { if (mounted.current && sequence === commandSequence.current) setNotice('PROTOCOL_ERROR'); }
    finally {
      if (kind === 'lock') locking.current = false;
      if (mounted.current && sequence === commandSequence.current) setPending(null);
    }
  }

  return <div className="app-shell" lang={locale.locale} dir={locale.direction}>
    <a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); main.current?.focus(); }}>{m.skip}</a>
    <aside className="sidebar">
      <a className="brand" href="#/home"><span className="brand-symbol" aria-hidden="true">↔</span><span>{m.appName}<small>{m.development}</small></span></a>
      <nav aria-label={m.navLabel}>{links.map(page => <a key={page} href={`#/${page}`} aria-current={route.page === page ? 'page' : undefined}>{m[page]}</a>)}</nav>
      <div className="sidebar-note"><span className="status-dot" aria-hidden="true" />{m.fundsDisabled}</div>
    </aside>
    <div className="workspace">
      <header className="status-bar">
        <div><strong>{m.fundsDisabled}</strong><span>{m.networkDisabled}</span><span>{online ? m.online : m.offline}</span>
          {syntheticDemo ? <strong className="demo-badge">{m.syntheticDemo}</strong> : null}
          {testnetLocalProof ? <strong className="demo-badge">{m.testnetLocalProof}</strong> : null}{testnet ? <strong className="demo-badge">{m.testnet}</strong> : null}</div>
        <div className="vault-controls"><span role="status">{current.state === 'unlocked' ? m.unlocked : m.locked}</span>
          {services ? <button type="button" onClick={() => void command('status')} disabled={!!pending}>{m.refresh}</button> : null}
          {services && current.state === 'unlocked' ? <button type="button" onClick={() => void command('lock')} disabled={pending === 'lock'}>{m.lock}</button> : null}
        </div>
      </header>
      <main id="main-content" ref={main} tabIndex={-1}>
        <p className="eyebrow">{m.development}</p><h1 ref={title} tabIndex={-1}>{pageTitle[route.page]}</h1>
        <p className="network-note">{m.networkHelp}</p>
        {starting ? <p className="notice" role="status">{m.starting}</p> : !services ? <p className="notice error" role="alert">{startupError ? errorMessage(startupError) : m.unavailable}</p> : null}
        {startupCapabilities && !starting ? <StartupCompatibilityNotice snapshot={startupCapabilities} runtimeUnavailable={!services} /> : null}
        {pending ? <p role="status">{pending === 'lock' ? m.locking : m.refreshing}</p> : null}
        {notice ? <p className="notice error" role="alert">{errorMessage(notice)}</p> : null}
        {route.page === 'home' ? <Home services={services} unlocked={current.state === 'unlocked'} restoredProfileId={restoredProfileId} onSelectionConsumed={() => setRestoredProfileId('')} /> :
          route.page === 'recovery' ? <><Recovery services={services} recoveryVerifier={recoveryVerifier} onOpenRestored={id => {
            if (!isProfileId(id)) return;
            setRestoredProfileId(id); window.location.hash = '#/home';
          }} /><QrPanel services={services} trade={trade} scope={scope} /></> : route.page === 'settings' ? <Settings endpoints={privacyEndpoints} diagnostics={diagnostics} services={services} scope={scope} updates={updates} appLink={appLink} /> :
          route.page === 'offers' ? <OffersPage trade={trade} store={store} drafts={drafts} /> : route.page === 'trade' ? <TradePage trade={trade} localId={route.localId} store={store} /> :
          <UnavailablePage page={route.page} />}
        {route.page === 'settings' ? <LocalScreenAnalytics controller={screenCounts} messages={screenCountMessages} /> : null}
      </main>
      <footer>{m.footer}</footer>
    </div>
  </div>;
}
