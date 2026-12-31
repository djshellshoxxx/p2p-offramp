/** Explicit unapproved local fixture. No private key enters the browser, no default-app trust is configured. */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { verifyRelease } from '../../packages/security/index.ts';
import { createDiagnostics } from '../../packages/diagnostics/index.ts';
import { DiagnosticsPanel } from '../../apps/web/src/ui/DiagnosticsPanel.tsx';
import '../../apps/web/src/ui/design/tokens.css';
import '../../apps/web/src/ui/app.css';

const MAX_CORPUS_BYTES = 4 * 1024 * 1024;
const MAX_CORPUS_ASSETS = 64;
const OBJ_PROTO = Object.prototype;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetProto = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const objIs = Object.is;
const arrayIsArray = Array.isArray;
const isSafeInteger = Number.isSafeInteger;
const NativeU8 = Uint8Array;
const NativeError = Error;

let activeRevoke = null;
let activeUnmount = null;
let mountEpoch = 0;

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (arrayIsArray(value)) return false;
    const proto = objGetProto(value);
    return proto === OBJ_PROTO || proto === null;
  } catch {
    return false;
  }
}

function readOwnEnumerableData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return { ok: false, value: undefined };
  try {
    const desc = objGetOwnPropDesc(obj, key);
    if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) {
      return { ok: false, value: undefined };
    }
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function copyStrictByteArray(values, maxLength) {
  try {
    if (!arrayIsArray(values)) throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    const lenDesc = objGetOwnPropDesc(values, 'length');
    if (!lenDesc || !objHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' || !isSafeInteger(lenDesc.value)) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    const len = lenDesc.value;
    if (len < 0 || len > maxLength) throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    const out = new NativeU8(len);
    for (let i = 0; i < len; i++) {
      const slot = readOwnEnumerableData(values, String(i));
      const b = slot.value;
      if (!slot.ok || typeof b !== 'number' || !isSafeInteger(b) || b < 0 || b > 255 || objIs(b, -0)) {
        throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
      }
      out[i] = b;
    }
    return out;
  } catch (error) {
    if (error instanceof NativeError && error.message === 'DIAGNOSTICS_FIXTURE_INVALID') throw error;
    throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
  }
}

function revokeAndUnmountActive() {
  if (activeRevoke) {
    const priorRevoke = activeRevoke;
    activeRevoke = null;
    try { priorRevoke(); } catch { /* Best-effort prior revoke. */ }
  }
  if (activeUnmount) {
    const priorUnmount = activeUnmount;
    activeUnmount = null;
    try { priorUnmount(); } catch { /* Best-effort prior unmount. */ }
  }
}

export async function mountDiagnosticsFixture(corpus) {
  if (!isPlainObject(corpus)) {
    throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
  }
  const rawBytesSlot = readOwnEnumerableData(corpus, 'bytes');
  const envelopeSlot = readOwnEnumerableData(corpus, 'envelope');
  const keySlot = readOwnEnumerableData(corpus, 'key');
  const channelSlot = readOwnEnumerableData(corpus, 'channel');
  const rawAssetsSlot = readOwnEnumerableData(corpus, 'assets');
  let rawAssets;
  let assetLen;
  try {
    if (
      !rawBytesSlot.ok ||
      !envelopeSlot.ok || !isPlainObject(envelopeSlot.value) ||
      !keySlot.ok || !isPlainObject(keySlot.value) ||
      !channelSlot.ok || typeof channelSlot.value !== 'string' || channelSlot.value.length === 0 ||
      !rawAssetsSlot.ok || !arrayIsArray(rawAssetsSlot.value)
    ) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    rawAssets = rawAssetsSlot.value;
    const assetLenDesc = objGetOwnPropDesc(rawAssets, 'length');
    if (
      !assetLenDesc || !objHasOwn(assetLenDesc, 'value') || typeof assetLenDesc.value !== 'number' ||
      !isSafeInteger(assetLenDesc.value) || assetLenDesc.value < 0 || assetLenDesc.value > MAX_CORPUS_ASSETS
    ) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    assetLen = assetLenDesc.value;
  } catch (error) {
    if (error instanceof NativeError && error.message === 'DIAGNOSTICS_FIXTURE_INVALID') throw error;
    throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
  }
  const manifestBytes = copyStrictByteArray(rawBytesSlot.value, MAX_CORPUS_BYTES);
  const assets = [];
  for (let i = 0; i < assetLen; i++) {
    const assetSlot = readOwnEnumerableData(rawAssets, String(i));
    if (!assetSlot.ok || !isPlainObject(assetSlot.value)) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    const assetPathSlot = readOwnEnumerableData(assetSlot.value, 'path');
    const assetBytesSlot = readOwnEnumerableData(assetSlot.value, 'bytes');
    if (!assetPathSlot.ok || typeof assetPathSlot.value !== 'string' || assetPathSlot.value.length === 0 || !assetBytesSlot.ok) {
      throw new NativeError('DIAGNOSTICS_FIXTURE_INVALID');
    }
    assets.push({ path: assetPathSlot.value, bytes: copyStrictByteArray(assetBytesSlot.value, MAX_CORPUS_BYTES) });
  }
  const rootEl = document.getElementById('root');
  if (!rootEl) {
    throw new NativeError('DIAGNOSTICS_FIXTURE_ROOT_MISSING');
  }

  const epoch = ++mountEpoch;
  revokeAndUnmountActive();

  let current = true;
  let proof;
  try {
    proof = await verifyRelease(manifestBytes, envelopeSlot.value, [keySlot.value], 0, {
      channel: channelSlot.value,
      nowSeconds: () => 1500,
      isCurrent: () => current,
      assets,
    });
  } catch (error) {
    current = false;
    throw error;
  }
  if (epoch !== mountEpoch) {
    current = false;
    throw new NativeError('DIAGNOSTICS_FIXTURE_SUPERSEDED');
  }
  if (!proof.ok) {
    current = false;
    throw new NativeError('DIAGNOSTICS_FIXTURE_PROOF_REFUSED');
  }
  revokeAndUnmountActive();
  const storage = objFreeze({
    read: () => localStorage.getItem('fixture-diagnostics'),
    write: value => localStorage.setItem('fixture-diagnostics', value),
    clear: () => localStorage.removeItem('fixture-diagnostics'),
  });
  let root;
  try {
    const service = createDiagnostics({ release: proof.value, storage, storageSchema: 1, nowSeconds: () => 1500 });
    const errorCodes = ['TIMEOUT', 'LOCKED'];
    for (let i = 0; i < errorCodes.length; i++) {
      const result = service.record({ module: 'runtime', errorCode: errorCodes[i], operation: 'unlock', routeState: 'unsupported', chainNamespace: 'none' });
      if (!result.ok) throw new NativeError('DIAGNOSTICS_FIXTURE_RECORD_REFUSED');
    }
    root = createRoot(rootEl);
    root.render(createElement(DiagnosticsPanel, { service }));
  } catch (error) {
    current = false;
    try { storage.clear(); } catch { /* Best-effort cleanup. */ }
    try { root?.unmount?.(); } catch { /* Best-effort unmount. */ }
    throw error;
  }
  const revoke = () => { current = false; };
  activeRevoke = revoke;
  activeUnmount = () => { try { root?.unmount?.(); } catch { /* Ignore unmount errors. */ } };
  window.revokeDiagnosticsFixture = revoke;
  return objFreeze({ verifiedFixture: true, tradingEnabled: false, approvedRelease: false });
}
