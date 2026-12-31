/** TRUSTED qualification controls only. Not an application endpoint or the proposed control protocol.
 * All input is synthetic and supplied by the paired loopback driver. No identity signer or persistence.
 */
import { createEvmAgreementHost } from '../../packages/wallet/test/lib/evm-agreement-host.ts';

const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const isSafeInteger = Number.isSafeInteger;
const isFiniteNumber = Number.isFinite;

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
  const port = readOwnData(initData, 'port');
  const options = readOwnData(initData, 'options');
  if (!isPortLike(port) || typeof options !== 'object' || options === null) return;
  const holdAt = readOwnData(options, 'holdAt');
  if (typeof holdAt !== 'number' || !isSafeInteger(holdAt) || holdAt < 0 || holdAt > 64) return;
  initialized = true;

  const calls = [], timers = [], delays = [];
  let elapsed = 0, active = 0, maximumActive = 0, unhandled = 0, host;
  const emit = frame => port.postMessage(frame);
  self.addEventListener('unhandledrejection', () => { unhandled++; emit({ type: 'fixtureUnhandled' }); });
  const snapshot = () => ({
    state: host.physicalState(), active, maximumActive, hashes: calls.length,
    wiped: calls.every(call => call.bytes.every(byte => byte === 0)),
    capturedNonzero: calls.some(call => call.nonzeroAtCapture), unhandled, delays: [...delays],
  });
  host = createEvmAgreementHost({
    now: () => elapsed,
    timer: {
      setTimeout(callback, ms) { const timer = { callback, ms, live: true }; timers.push(timer); delays.push(ms); return timer; },
      clearTimeout(timer) { if (timer && typeof timer === 'object') timer.live = false; },
    },
    sha256: async bytes => {
      let resolve, reject;
      const gate = new Promise((yes, no) => { resolve = yes; reject = no; });
      const native = crypto.subtle.digest('SHA-256', bytes);
      const call = { bytes, native, gate, resolve, reject, released: false, nonzeroAtCapture: bytes.some(byte => byte !== 0) };
      calls.push(call);
      active++; maximumActive = Math.max(maximumActive, active);
      try {
        if (holdAt > 0 && calls.length === holdAt) { emit({ type: 'held', at: calls.length, ...snapshot() }); await gate; }
        return await native;
      } finally { active--; }
    },
  });
  port.onmessage = async event => {
    const msg = event && typeof event === 'object' ? event.data : null;
    if (typeof msg !== 'object' || msg === null) {
      emit({ type: 'fixtureError' });
      return;
    }
    const id = readOwnData(msg, 'id');
    const command = readOwnData(msg, 'command');
    const response = extra => emit({ type: 'response', id, ...snapshot(), ...extra });
    try {
      if (command === 'check') {
        const reply = await host.dispatch({
          version: 1,
          requestId: readOwnData(msg, 'requestId'),
          generation: host.generation,
          operation: 'checkEvmAgreement',
          input: readOwnData(msg, 'bundle'),
        });
        response({
          code: reply === undefined ? 'SUPPRESSED' : reply.result.ok ? 'OK' : reply.result.error.code,
          ...(reply?.result.ok ? { termsHash: reply.result.value.termsHash } : {}),
        });
      } else if (command === 'invalidate') { host.invalidate(); response({}); }
      else if (command === 'dispose') { host.dispose(); response({}); }
      else if (command === 'state') response({});
      else if (command === 'observe') {
        // A bounded event-notification observation turn AFTER the actual drain; never a drain proof.
        await new Promise(done => setTimeout(done, 0));
        response({});
      } else if (command === 'advance') {
        const nextElapsed = readOwnData(msg, 'elapsed');
        if (typeof nextElapsed !== 'number' || !isFiniteNumber(nextElapsed) || nextElapsed < elapsed) {
          throw new Error('Non-monotonic or non-finite elapsed time.');
        }
        elapsed = nextElapsed;
        // Snapshot current timers so callbacks registering new timers cannot trigger unbounded re-entry.
        const currentTimers = [...timers];
        for (const timer of currentTimers) if (timer.live && elapsed >= timer.ms) { timer.live = false; timer.callback(); }
        response({});
      } else if (command === 'drain') {
        const promise = host.disposeAndDrain();
        emit({ type: 'draining', id, ...snapshot() });
        await promise;
        emit({ type: 'drained', id, ...snapshot() });
      } else if (command === 'release') {
        const call = holdAt > 0 ? calls[holdAt - 1] : undefined;
        if (!call || call.released) throw new Error('No held call available to release.');
        call.released = true;
        // Native completion is independently observed before the controlled wrapper settles/rejects.
        await call.native;
        if (readOwnData(msg, 'backend') === 'reject') call.reject(new Error('Synthetic backend failure.'));
        else call.resolve();
        response({});
      } else throw new Error('Unknown fixture control.');
    } catch {
      // Never serialize an exception or an input. This is a fixture failure, not a product error result.
      emit({ type: 'fixtureError', id });
    }
  };
  port.start();
  emit({ type: 'ready', ...snapshot() });
};
