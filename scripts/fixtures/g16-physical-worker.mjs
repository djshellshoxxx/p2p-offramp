/** TRUSTED qualification controls only. Not an application endpoint or the proposed control protocol.
 * All input is synthetic and supplied by the paired loopback driver. No identity signer or persistence.
 */
import { createEvmAgreementHost } from '../../packages/wallet/test/lib/evm-agreement-host.ts';

const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const objIs = Object.is;
const arrayIsArray = Array.isArray;
const isSafeInteger = Number.isSafeInteger;
const isFiniteNumber = Number.isFinite;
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

function isPortLike(port) {
  if (typeof port !== 'object' || port === null) return false;
  try {
    return typeof port.postMessage === 'function' && typeof port.start === 'function';
  } catch {
    return false;
  }
}

let initialized = false;
self.onmessage = event => {
  if (initialized) return;
  let port, holdAt;
  try {
    const initData = event && typeof event === 'object' ? event.data : null;
    if (typeof initData !== 'object' || initData === null || arrayIsArray(initData)) return;
    const portSlot = readOwnEnumerableData(initData, 'port');
    const optionsSlot = readOwnEnumerableData(initData, 'options');
    if (!portSlot.ok || !optionsSlot.ok) return;
    port = portSlot.value;
    const options = optionsSlot.value;
    if (!isPortLike(port) || typeof options !== 'object' || options === null || arrayIsArray(options)) return;
    const holdSlot = readOwnEnumerableData(options, 'holdAt');
    if (!holdSlot.ok) return;
    holdAt = holdSlot.value;
    if (typeof holdAt !== 'number' || !isSafeInteger(holdAt) || holdAt < 0 || holdAt > 64 || objIs(holdAt, -0)) return;
  } catch {
    return;
  }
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
      void native.catch(() => {});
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
    let id;
    try {
      const msg = event && typeof event === 'object' ? event.data : null;
      if (typeof msg !== 'object' || msg === null || arrayIsArray(msg)) {
        emit({ type: 'fixtureError' });
        return;
      }
      const idSlot = readOwnEnumerableData(msg, 'id');
      const cmdSlot = readOwnEnumerableData(msg, 'command');
      id = idSlot.ok ? idSlot.value : undefined;
      const command = cmdSlot.ok ? cmdSlot.value : undefined;
      const response = extra => emit({ type: 'response', id, ...snapshot(), ...extra });
      if (command === 'check') {
        const reqSlot = readOwnEnumerableData(msg, 'requestId');
        const bundleSlot = readOwnEnumerableData(msg, 'bundle');
        const reply = await host.dispatch({
          version: 1,
          requestId: reqSlot.ok ? reqSlot.value : undefined,
          generation: host.generation,
          operation: 'checkEvmAgreement',
          input: bundleSlot.ok ? bundleSlot.value : undefined,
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
        const elapsedSlot = readOwnEnumerableData(msg, 'elapsed');
        const nextElapsed = elapsedSlot.ok ? elapsedSlot.value : undefined;
        if (typeof nextElapsed !== 'number' || !isFiniteNumber(nextElapsed) || nextElapsed < elapsed || objIs(nextElapsed, -0)) {
          throw new NativeError('Non-monotonic or non-finite elapsed time.');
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
        if (!call || call.released) throw new NativeError('No held call available to release.');
        call.released = true;
        // Native completion is independently observed before the controlled wrapper settles/rejects.
        try {
          await call.native;
        } catch (nativeErr) {
          call.reject(nativeErr);
          throw nativeErr;
        }
        const backendSlot = readOwnEnumerableData(msg, 'backend');
        if (backendSlot.ok && backendSlot.value === 'reject') call.reject(new NativeError('Synthetic backend failure.'));
        else call.resolve();
        response({});
      } else throw new NativeError('Unknown fixture control.');
    } catch {
      // Never serialize an exception or an input. This is a fixture failure, not a product error result.
      emit({ type: 'fixtureError', id });
    }
  };
  port.start();
  emit({ type: 'ready', ...snapshot() });
};
