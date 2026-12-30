import { useEffect, useState, type ComponentType } from 'react';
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

type RecoveryVerifierComponent = ComponentType<{ readonly defaultOpen?: boolean }>;

const loadTestnetRecoveryVerifier: (() => Promise<RecoveryVerifierComponent>) | null = __P2P_TESTNET__
  ? async () => (await import('./ui/OfflineRecoveryVerifierPanel.tsx')).OfflineRecoveryVerifierPanel
  : null;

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

const DISPOSE_WAIT_TIMEOUT_MS = 2_500;
let pendingDisposal: Promise<void> | null = null;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as PromiseLike<unknown>).then === 'function';
}

function boundedSettle(promise: PromiseLike<unknown>, timeoutMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined && typeof globalThis.clearTimeout === 'function') globalThis.clearTimeout(timer);
      resolve();
    };
    Promise.resolve(promise).then(finish, finish);
    if (typeof globalThis.setTimeout === 'function') {
      timer = globalThis.setTimeout(finish, timeoutMs);
    }
  });
}

function trackDisposal(target: AppServices): Promise<void> | null {
  // Start disposal synchronously on unmount/pagehide so synchronous cleanup guarantees hold,
  // while chaining any async teardown onto pendingDisposal with a bounded timeout.
  let raw: unknown;
  try { raw = target.dispose(); }
  catch { return null; }
  if (!isPromiseLike(raw)) return null;
  const settled = boundedSettle(raw, DISPOSE_WAIT_TIMEOUT_MS);
  const prev = pendingDisposal;
  const combined = prev ? Promise.allSettled([prev, settled]).then(() => undefined) : settled;
  pendingDisposal = combined;
  void combined.finally(() => {
    if (pendingDisposal === combined) pendingDisposal = null;
  });
  return combined;
}

export function OfflineRoot({ entryModuleUrl }: { readonly entryModuleUrl: string }) {
  const appLink = deriveGenericAppLink(entryModuleUrl);
  const [startupCapabilities] = useState(() => probeStartupCapabilities());
  const [diagnostics] = useState(() => createLocalDiagnostics());
  const trade = useTradeReviewController();
  const [services, setServices] = useState<AppServices | null>(null);
  const [starting, setStarting] = useState(true);
  const [startupError, setStartupError] = useState<string>();
  const [recoveryVerifier, setRecoveryVerifier] = useState<RecoveryVerifierComponent | null>(null);
  useEffect(() => {
    if (!loadTestnetRecoveryVerifier) return;
    let active = true;
    void loadTestnetRecoveryVerifier().then(Panel => { if (active) setRecoveryVerifier(() => Panel); }, () => {});
    return () => { active = false; };
  }, []);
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
      if (target) void trackDisposal(target);
    };
    const pagehide = (event: PageTransitionEvent) => { if (!event.persisted) dispose(); };
    window.addEventListener('pagehide', pagehide);
    void (async () => {
      try {
        // When an async prior disposal is still finishing (e.g. rapid SPA remount), wait for it first
        // so two vault Workers never overlap; when idle, start synchronously without deferring.
        while (pendingDisposal !== null) {
          await pendingDisposal;
          if (ended) return;
        }
        const result = await startWithRequiredApis(startupCapabilities, () => startAppServices({ diagnostics }));
        if (ended) {
          if (result.ok) {
            const settling = trackDisposal(result.value);
            if (settling) await settling;
          }
          return;
        }
        if (result.ok) { owned = result.value; setServices(result.value); }
        else setStartupError(result.error.code);
      } catch { if (!ended) setStartupError('PROTOCOL_ERROR'); }
      finally { if (!ended) setStarting(false); }
    })();
    return () => { window.removeEventListener('pagehide', pagehide); dispose(); };
  }, [startupCapabilities, diagnostics]);
  return <App services={services} starting={starting} startupError={startupError} trade={trade} diagnostics={diagnostics} recoveryVerifier={recoveryVerifier} appLink={appLink} startupCapabilities={startupCapabilities} />;
}

