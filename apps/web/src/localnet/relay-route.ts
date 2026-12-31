import { webSocketConnector, type RelayBroker, type RelayConnector } from '../../../../packages/relay/index.ts';
import type { Permit, TransportScope } from '../../../../packages/transport/index.ts';
import { parseLocalnetRelayUrl } from './config.ts';

const NativeError = Error;
const NativeAbortController = AbortController;
const NativeSet = Set;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const abortControllerAbort = NativeAbortController.prototype.abort;
const abortControllerSignalGet = objectGetOwnPropertyDescriptor(NativeAbortController.prototype, 'signal')!.get!;
const abortSignalAbortedGet = objectGetOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const eventTargetAdd = EventTarget.prototype.addEventListener;
const eventTargetRemove = EventTarget.prototype.removeEventListener;

const ONCE_OPTION: AddEventListenerOptions = (() => {
  const opts = objectCreate(null) as { once: boolean };
  opts.once = true;
  return objectFreeze(opts) as AddEventListenerOptions;
})();

const MISSING = {};

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return false;
  const proto: unknown = objectGetPrototypeOf(input);
  return proto === objectPrototype || proto === null;
}

function ownData(input: object, key: string): unknown {
  const desc = objectGetOwnPropertyDescriptor(input, key);
  if (!desc || !objectHasOwn(desc, 'value')) return MISSING;
  return desc.value;
}

function isSignalAborted(signal: unknown): boolean {
  if (typeof signal !== 'object' || signal === null) return true;
  try {
    return reflectApply(abortSignalAbortedGet, signal, []) as boolean;
  } catch {
    return true;
  }
}

/** A single logical pool endpoint maps to a build-authenticated loopback socket. No general URL route is exposed. */
export const LOCALNET_RELAY_ENDPOINT = objectFreeze({ endpointId: 'localnet-relay', url: 'wss://localnet.invalid/relay' });

export function createLocalnetRelayRoute(relayUrl: string, current: () => boolean, connector: RelayConnector = webSocketConnector): {
  readonly broker: RelayBroker; readonly connect: RelayConnector; dispose(): void;
} {
  if (typeof current !== 'function' || typeof connector !== 'function') throw new NativeError('LOCALNET_ROUTE_REFUSED');
  const destination = parseLocalnetRelayUrl(relayUrl).url;
  let closed = false;
  const permits = new NativeSet<Permit>();
  const scopeDisposers = new NativeSet<() => void>();
  const active = (): boolean => {
    if (closed) return false;
    try { return current() === true; } catch { return false; }
  };
  const broker: RelayBroker = objectFreeze<RelayBroker>({
    authorize(request) {
      if (!active()) return 'CANCELLED';
      if (!isPlainRecord(request)) return 'POLICY_BLOCKED';
      const channel = ownData(request, 'channel');
      const endpointId = ownData(request, 'endpointId');
      const method = ownData(request, 'method');
      if (channel !== 'relay' || endpointId !== LOCALNET_RELAY_ENDPOINT.endpointId ||
          (method !== 'read' && method !== 'publish')) return 'POLICY_BLOCKED';
      const inUse = (reflectApply(setSizeGet, permits, []) as number) + (reflectApply(setSizeGet, scopeDisposers, []) as number);
      if (inUse >= 8) return 'LIMIT_EXCEEDED';
      const permit = objectFreeze({ generation: 0, endpointId: LOCALNET_RELAY_ENDPOINT.endpointId });
      reflectApply(setAdd, permits, [permit]);
      return permit;
    },
    capture(permit, options) {
      if (!(reflectApply(setDelete, permits, [permit]) as boolean) || !active()) return 'CANCELLED';
      let expectedURL: unknown = undefined;
      let optSignal: unknown = undefined;
      if (options !== undefined) {
        if (!isPlainRecord(options)) return 'CANCELLED';
        const urlDesc = objectGetOwnPropertyDescriptor(options, 'expectedURL');
        if (urlDesc !== undefined) {
          if (!objectHasOwn(urlDesc, 'value')) return 'CANCELLED';
          expectedURL = urlDesc.value;
        }
        const sigDesc = objectGetOwnPropertyDescriptor(options, 'signal');
        if (sigDesc !== undefined) {
          if (!objectHasOwn(sigDesc, 'value')) return 'CANCELLED';
          optSignal = sigDesc.value;
        }
      }
      if (optSignal !== undefined && isSignalAborted(optSignal)) return 'CANCELLED';
      if (expectedURL !== LOCALNET_RELAY_ENDPOINT.url) return 'INVALID_ENDPOINT';
      const controller = new NativeAbortController();
      const controllerSignal = reflectApply(abortControllerSignalGet, controller, []) as AbortSignal;
      let used = false;
      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        try { reflectApply(abortControllerAbort, controller, []); } catch { /* Best-effort abort. */ }
        reflectApply(setDelete, scopeDisposers, [dispose]);
        if (optSignal !== undefined) {
          try { reflectApply(eventTargetRemove, optSignal, ['abort', dispose]); } catch { /* Best-effort listener cleanup. */ }
        }
      };
      if (optSignal !== undefined) {
        try {
          reflectApply(eventTargetAdd, optSignal, ['abort', dispose, ONCE_OPTION]);
        } catch {
          try { reflectApply(abortControllerAbort, controller, []); } catch { /* Best-effort abort. */ }
          return 'CANCELLED';
        }
      }
      reflectApply(setAdd, scopeDisposers, [dispose]);
      const isCurrent = (): boolean => active() && !isSignalAborted(controllerSignal);
      const scope: TransportScope = objectFreeze<TransportScope>({
        signal: controllerSignal,
        current: isCurrent,
        async run(operation) {
          if (used || !isCurrent()) return objectFreeze({ ok: false as const, error: 'CANCELLED' as const });
          if (typeof operation !== 'function') return objectFreeze({ ok: false as const, error: 'ROUTE_UNAVAILABLE' as const });
          used = true;
          try {
            const value = await operation(controllerSignal);
            return isCurrent() ? objectFreeze({ ok: true as const, value }) : objectFreeze({ ok: false as const, error: 'CANCELLED' as const });
          } catch {
            return objectFreeze({ ok: false as const, error: 'ROUTE_UNAVAILABLE' as const });
          }
        },
        dispose,
      });
      return scope;
    },
  });
  return objectFreeze({
    broker,
    connect(url, signal) {
      if (!active() || isSignalAborted(signal) || url !== LOCALNET_RELAY_ENDPOINT.url) throw new NativeError('LOCALNET_ROUTE_REFUSED');
      return connector(destination, signal);
    },
    dispose() {
      closed = true;
      reflectApply(setClear, permits, []);
      const snapshot = objectCreate(null) as Record<number, () => void>;
      let len = 0;
      reflectApply(setForEach, scopeDisposers, [(fn: () => void) => { snapshot[len++] = fn; }]);
      for (let i = 0; i < len; i++) snapshot[i]!();
      reflectApply(setClear, scopeDisposers, []);
    },
  });
}
