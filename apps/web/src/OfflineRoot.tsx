import { useEffect, useState } from 'react';
import { startAppServices, type AppServices } from './app-services.ts';
import { App } from './ui/App.tsx';
import { createTradeReviewController, noApprovedRegistry, type RegistrySource, type TradeReviewController } from './trade/review-controller.ts';
import { createLocalDiagnostics } from './diagnostics.ts';
import { deriveGenericAppLink } from './sharing/generic-app-link.ts';
import { probeStartupCapabilities } from './compatibility/probe.ts';
import { startWithRequiredApis } from './compatibility/startup.ts';

/**
 * Compile-time constants from vite.config.ts: `__P2P_SYNTHETIC_DEMO__` is true only for the `demo` build and
 * `__P2P_TESTNET__` only for the `testnet` build. When false the bundler removes the module entirely; the build-policy
 * scan checks that no synthetic or testnet data reaches any other artifact.
 */
const registrySource: RegistrySource = __P2P_SYNTHETIC_DEMO__
  ? async () => (await import('./demo/synthetic-local.ts')).syntheticDemoSource()
  : __P2P_TESTNET__
    ? async () => (await import('./testnet/sepolia-source.ts')).sepoliaRegistrySource(__P2P_TESTNET_TRUST__, undefined, __P2P_TESTNET_LOCAL_PROOF_KEY_ID__ ?? undefined, __P2P_TESTNET_LOCAL_PROOF_KEY_ID__ !== null)()
    : noApprovedRegistry;

/**
 * One controller for the page lifetime. It is not disposed in an effect cleanup (that would break under StrictMode's
 * double effects); it holds no external resources, and pagehide discards any in-flight local check.
 */
function useTradeReviewController(): TradeReviewController {
  const [trade] = useState(() => createTradeReviewController({ source: registrySource }));
  useEffect(() => {
    void trade.loadRegistry();
    const pagehide = (event: PageTransitionEvent) => { if (!event.persisted) trade.dispose(); };
    window.addEventListener('pagehide', pagehide);
    return () => window.removeEventListener('pagehide', pagehide);
  }, [trade]);
  return trade;
}

let lastDisposal: Promise<void> = Promise.resolve();

export function OfflineRoot({ entryModuleUrl }: { readonly entryModuleUrl: string }) {
  const appLink = deriveGenericAppLink(entryModuleUrl);
  const [startupCapabilities] = useState(() => probeStartupCapabilities());
  const [diagnostics] = useState(() => createLocalDiagnostics());
  const trade = useTradeReviewController();
  const [services, setServices] = useState<AppServices | null>(null);
  const [starting, setStarting] = useState(true);
  const [startupError, setStartupError] = useState<string>();
  useEffect(() => {
    trade.setPersistence(services);
    return () => trade.setPersistence(null);
  }, [trade, services]);
  useEffect(() => {
    let ended = false;
    let owned: AppServices | null = null;
    const dispose = () => {
      ended = true;
      const target = owned;
      owned = null;
      // Start disposal synchronously on pagehide/unmount and retire ownership exactly once,
      // chaining onto lastDisposal so rapid SPA remounts wait for prior Worker cleanup.
      if (target) {
        try { lastDisposal = Promise.resolve(target.dispose()).catch(() => {}); }
        catch { lastDisposal = Promise.resolve(); }
      }
    };
    const pagehide = (event: PageTransitionEvent) => { if (!event.persisted) dispose(); };
    window.addEventListener('pagehide', pagehide);
    void (async () => {
      try {
        await lastDisposal;
        if (ended) return;
        const result = await startWithRequiredApis(startupCapabilities, () => startAppServices({ diagnostics }));
        if (ended) {
          if (result.ok) { lastDisposal = Promise.resolve(result.value.dispose()).catch(() => {}); await lastDisposal; }
          return;
        }
        if (result.ok) { owned = result.value; setServices(result.value); }
        else setStartupError(result.error.code);
      } catch { if (!ended) setStartupError('PROTOCOL_ERROR'); }
      finally { if (!ended) setStarting(false); }
    })();
    return () => { window.removeEventListener('pagehide', pagehide); dispose(); };
  }, [startupCapabilities, diagnostics]);
  return <App services={services} starting={starting} startupError={startupError} trade={trade} diagnostics={diagnostics} appLink={appLink} startupCapabilities={startupCapabilities} />;
}

