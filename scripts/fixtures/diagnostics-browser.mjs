/** Explicit unapproved local fixture. No private key enters the browser, no default-app trust is configured. */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { verifyRelease } from '../../packages/security/index.ts';
import { createDiagnostics } from '../../packages/diagnostics/index.ts';
import { DiagnosticsPanel } from '../../apps/web/src/ui/DiagnosticsPanel.tsx';
import '../../apps/web/src/ui/design/tokens.css';
import '../../apps/web/src/ui/app.css';

const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const NativeU8 = Uint8Array;
const u8From = Uint8Array.from;
const reflectApply = Reflect.apply;
const NativeError = Error;

function toU8(values) {
  return reflectApply(u8From, NativeU8, [values]);
}

function readOwnData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return undefined;
  const desc = objGetOwnPropDesc(obj, key);
  if (!desc || !objHasOwn(desc, 'value')) return undefined;
  return desc.value;
}

export async function mountDiagnosticsFixture(corpus) {
  if (typeof corpus !== 'object' || corpus === null || arrayIsArray(corpus)) {
    throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
  }
  const rawBytes = readOwnData(corpus, 'bytes');
  const envelope = readOwnData(corpus, 'envelope');
  const key = readOwnData(corpus, 'key');
  const channel = readOwnData(corpus, 'channel');
  const rawAssets = readOwnData(corpus, 'assets');
  if (
    !arrayIsArray(rawBytes) ||
    typeof envelope !== 'object' || envelope === null ||
    typeof key !== 'object' || key === null ||
    typeof channel !== 'string' || channel.length === 0 ||
    !arrayIsArray(rawAssets)
  ) {
    throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
  }
  const assets = [];
  for (let i = 0; i < rawAssets.length; i++) {
    const asset = rawAssets[i];
    const assetPath = readOwnData(asset, 'path');
    const assetBytes = readOwnData(asset, 'bytes');
    if (typeof assetPath !== 'string' || !arrayIsArray(assetBytes)) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    assets.push({ path: assetPath, bytes: toU8(assetBytes) });
  }
  const rootEl = document.getElementById('root');
  if (!rootEl) {
    throw new NativeError('DIAGNOSTICS_FIXTURE_ROOT_MISSING');
  }
  let current = true;
  const proof = await verifyRelease(toU8(rawBytes), envelope, [key], 0, {
    channel,
    nowSeconds: () => 1500,
    isCurrent: () => current,
    assets,
  });
  if (!proof.ok) throw new NativeError('DIAGNOSTICS_FIXTURE_PROOF_REFUSED');
  const storage = objFreeze({
    read: () => localStorage.getItem('fixture-diagnostics'),
    write: value => localStorage.setItem('fixture-diagnostics', value),
    clear: () => localStorage.removeItem('fixture-diagnostics'),
  });
  const service = createDiagnostics({ release: proof.value, storage, storageSchema: 1, nowSeconds: () => 1500 });
  for (const errorCode of ['TIMEOUT', 'LOCKED']) {
    const result = service.record({ module: 'runtime', errorCode, operation: 'unlock', routeState: 'unsupported', chainNamespace: 'none' });
    if (!result.ok) throw new NativeError('DIAGNOSTICS_FIXTURE_RECORD_REFUSED');
  }
  createRoot(rootEl).render(createElement(DiagnosticsPanel, { service }));
  window.revokeDiagnosticsFixture = () => { current = false; };
  return objFreeze({ verifiedFixture: true, tradingEnabled: false, approvedRelease: false });
}
