/** Isolated synthetic qualification, not a production app endpoint. */
import { createEvmAgreementHost } from '../../packages/wallet/test/lib/evm-agreement-host.ts';
import { createEvmAgreementPortAdapter } from '../../packages/wallet/test/lib/evm-agreement-port-adapter.ts';

const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const isSafeInteger = Number.isSafeInteger;

function readOwnData(obj, key) {
  if (typeof obj !== 'object' || obj === null) return undefined;
  const desc = objGetOwnPropDesc(obj, key);
  if (!desc || !objHasOwn(desc, 'value')) return undefined;
  return desc.value;
}

function isPortLike(port) {
  return typeof port === 'object' && port !== null && typeof port.postMessage === 'function' && typeof port.start === 'function';
}

let initialized = false;
self.onmessage = event => {
  if (initialized) return;
  const initData = event && typeof event === 'object' ? event.data : null;
  if (typeof initData !== 'object' || initData === null) return;
  const fixturePort = readOwnData(initData, 'fixturePort');
  const wirePort = readOwnData(initData, 'wirePort');
  const holdAt = readOwnData(initData, 'holdAt');
  const failSend = Boolean(readOwnData(initData, 'failSend'));
  if (!isPortLike(fixturePort) || !isPortLike(wirePort)) return;
  if (typeof holdAt !== 'number' || !isSafeInteger(holdAt) || holdAt < 0 || holdAt > 64) return;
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
    if (failSend) throw new Error('Synthetic send failure.');
    wirePort.postMessage(frame);
  });
  wirePort.onmessage = e => {
    const data = e && typeof e === 'object' ? e.data : undefined;
    const requestId = data && typeof data === 'object' ? readOwnData(data, 'requestId') : undefined;
    void adapter.receive(data).then(() => emit({ type: 'processed', requestId, ...snapshot() })).catch(() => emit({ type: 'fixtureError' }));
  };
  wirePort.onmessageerror = () => adapter.close();
  wirePort.start();
  fixturePort.onmessage = async event => {
    const msg = event && typeof event === 'object' ? event.data : null;
    if (typeof msg !== 'object' || msg === null) {
      emit({ type: 'fixtureError' });
      return;
    }
    const id = readOwnData(msg, 'id');
    const command = readOwnData(msg, 'command');
    const mode = readOwnData(msg, 'mode');
    try {
      if (command === 'state') emit({ type: 'state', id, ...snapshot() });
      else if (command === 'release') {
        const call = holdAt > 0 ? calls[holdAt - 1] : undefined;
        if (!call || call.released) throw new Error('No held call available to release.');
        call.released = true;
        await call.native;
        if (mode === 'reject') call.reject(new Error('Synthetic backend failure.'));
        else call.resolve();
        emit({ type: 'released', id, ...snapshot() });
      }
      else if (command === 'drain') { const pending = adapter.drain(); emit({ type: 'draining', id, ...snapshot() }); await pending; emit({ type: 'drained', id, ...snapshot() }); }
      else if (command === 'messageerror') { wirePort.dispatchEvent(new MessageEvent('messageerror')); emit({ type: 'messageerror', id, ...snapshot() }); }
      else throw new Error('Unknown synthetic command.');
    } catch { emit({ type: 'fixtureError', id }); }
  };
  fixturePort.start();
  emit({ type: 'ready', ...snapshot() });
};
