/** Isolated synthetic qualification, not a production app endpoint. */
import { createEvmAgreementHost } from '../../packages/wallet/test/lib/evm-agreement-host.ts';
import { createEvmAgreementPortAdapter } from '../../packages/wallet/test/lib/evm-agreement-port-adapter.ts';

const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const objIs = Object.is;
const arrayIsArray = Array.isArray;
const isSafeInteger = Number.isSafeInteger;
const NativeError = Error;

function readOwnEnumerableData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return { ok: false, value: undefined };
  try {
    const desc = objGetOwnPropDesc(obj, key);
    if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) return { ok: false, value: undefined };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function isPortLike(port, requireDispatch = false) {
  if (typeof port !== 'object' || port === null) return false;
  try {
    if (typeof port.postMessage !== 'function' || typeof port.start !== 'function') return false;
    if (requireDispatch && typeof port.dispatchEvent !== 'function') return false;
    return true;
  } catch {
    return false;
  }
}

let initialized = false;
self.onmessage = event => {
  if (initialized) return;
  let fixturePort, wirePort, holdAt, failSend;
  try {
    const initData = event && typeof event === 'object' ? event.data : null;
    if (typeof initData !== 'object' || initData === null || arrayIsArray(initData)) return;
    const fpSlot = readOwnEnumerableData(initData, 'fixturePort');
    const wpSlot = readOwnEnumerableData(initData, 'wirePort');
    const holdSlot = readOwnEnumerableData(initData, 'holdAt');
    const failSlot = readOwnEnumerableData(initData, 'failSend');
    if (!fpSlot.ok || !wpSlot.ok || !holdSlot.ok) return;
    fixturePort = fpSlot.value;
    wirePort = wpSlot.value;
    holdAt = holdSlot.value;
    failSend = Boolean(failSlot.ok ? failSlot.value : false);
    if (fixturePort === wirePort) return;
    if (!isPortLike(fixturePort, false) || !isPortLike(wirePort, true)) return;
    if (typeof holdAt !== 'number' || !isSafeInteger(holdAt) || holdAt < 0 || holdAt > 64 || objIs(holdAt, -0)) return;
  } catch {
    return;
  }
  initialized = true;

  const calls = [];
  let active = 0, maximumActive = 0, sendAttempts = 0, host, adapter;
  const emit = frame => fixturePort.postMessage(frame);
  const snapshot = () => ({
    state: host.physicalState(), active, hashes: calls.length, maximumActive, sendAttempts,
    wiped: calls.every(c => c.bytes.every(b => b === 0)), capturedNonzero: calls.some(c => c.capturedNonzero),
  });
  self.addEventListener('unhandledrejection', () => emit({ type: 'fixtureUnhandled' }));
  host = createEvmAgreementHost({
    sha256: async bytes => {
      let resolve, reject;
      const gate = new Promise((yes, no) => { resolve = yes; reject = no; });
      const native = crypto.subtle.digest('SHA-256', bytes);
      void native.catch(() => {});
      const call = { bytes, native, resolve, reject, released: false, capturedNonzero: bytes.some(b => b !== 0) };
      calls.push(call); active++; maximumActive = Math.max(maximumActive, active);
      try {
        if (holdAt > 0 && calls.length === holdAt) { emit({ type: 'held', at: calls.length, ...snapshot() }); await gate; }
        return await native;
      } finally { active--; }
    },
  });
  adapter = createEvmAgreementPortAdapter(host, frame => {
    sendAttempts++;
    if (failSend) throw new NativeError('Synthetic send failure.');
    wirePort.postMessage(frame);
  });
  wirePort.onmessage = e => {
    let data, requestId;
    try {
      data = e && typeof e === 'object' ? e.data : undefined;
      requestId = data && typeof data === 'object' ? readOwnEnumerableData(data, 'requestId').value : undefined;
    } catch {
      emit({ type: 'fixtureError' });
      return;
    }
    void adapter.receive(data).then(() => emit({ type: 'processed', requestId, ...snapshot() })).catch(() => emit({ type: 'fixtureError' }));
  };
  wirePort.onmessageerror = () => adapter.close();
  wirePort.start();
  fixturePort.onmessage = async event => {
    let id;
    try {
      const msg = event && typeof event === 'object' ? event.data : null;
      if (typeof msg !== 'object' || msg === null || arrayIsArray(msg)) {
        emit({ type: 'fixtureError' });
        return;
      }
      const idSlot = readOwnEnumerableData(msg, 'id');
      const cmdSlot = readOwnEnumerableData(msg, 'command');
      const modeSlot = readOwnEnumerableData(msg, 'mode');
      id = idSlot.ok ? idSlot.value : undefined;
      const command = cmdSlot.ok ? cmdSlot.value : undefined;
      const mode = modeSlot.ok ? modeSlot.value : undefined;
      if (command === 'state') emit({ type: 'state', id, ...snapshot() });
      else if (command === 'release') {
        const call = holdAt > 0 ? calls[holdAt - 1] : undefined;
        if (!call || call.released) throw new NativeError('No held call available to release.');
        call.released = true;
        try {
          await call.native;
        } catch (nativeErr) {
          call.reject(nativeErr);
          throw nativeErr;
        }
        if (mode === 'reject') call.reject(new NativeError('Synthetic backend failure.'));
        else call.resolve();
        emit({ type: 'released', id, ...snapshot() });
      }
      else if (command === 'drain') { const pending = adapter.drain(); emit({ type: 'draining', id, ...snapshot() }); await pending; emit({ type: 'drained', id, ...snapshot() }); }
      else if (command === 'messageerror') { wirePort.dispatchEvent(new MessageEvent('messageerror')); emit({ type: 'messageerror', id, ...snapshot() }); }
      else throw new NativeError('Unknown synthetic command.');
    } catch { emit({ type: 'fixtureError', id }); }
  };
  fixturePort.start();
  emit({ type: 'ready', ...snapshot() });
};
