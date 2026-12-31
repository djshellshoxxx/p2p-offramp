/** Document-side selection lifecycle. The only authority is the same Worker's purpose-specific scalar commands. */
import {
  MAX_TRANSPORT_SELECTION_GENERATION, runtimeFailure,
  type AppTransportChannel, type RuntimeTransportSelection, type RuntimeSelectTransportMode, type RuntimeResult, type RuntimeErrorCode, type TransportMode,
} from '../../../../packages/schemas/index.ts';

export interface TransportPolicyPort {
  selectionScope(): number;
  subscribe(listener: () => void): () => void;
  getTransportSelection(): Promise<RuntimeResult<RuntimeTransportSelection>>;
  selectTransportMode(input: RuntimeSelectTransportMode): Promise<RuntimeResult<RuntimeTransportSelection>>;
}
export interface PrivacyPolicyState {
  readonly phase: 'unavailable' | 'loading' | 'ready' | 'applying' | 'error';
  readonly selection: RuntimeTransportSelection | null;
  readonly proposedMode: TransportMode | null;
  readonly ordinaryConsent: boolean;
  readonly error: RuntimeErrorCode | null;
}
export interface PrivacyPolicyController {
  getSnapshot(): PrivacyPolicyState;
  subscribe(listener: () => void): () => void;
  /** Restartable effect lease; cleanup discards old replies but retains held command capacity. */
  activate(): () => void;
  refresh(): Promise<RuntimeResult<RuntimeTransportSelection>>;
  choose(mode: TransportMode): void;
  acknowledgeOrdinary(consent: boolean): void;
  apply(): Promise<RuntimeResult<RuntimeTransportSelection>>;
}

const NativeError = Error;
const NativeTypeError = TypeError;
const NativeRangeError = RangeError;
const NativePromise = Promise;
const NativeSet = Set;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const promiseResolve = NativePromise.resolve;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const nativeQueueMicrotask = queueMicrotask;

const CANONICAL_CHANNELS: readonly AppTransportChannel[] = objectFreeze(['rpc', 'relay', 'map', 'proof', 'update'] as const);
const CHANNEL_INDEX_KEYS: readonly string[] = objectFreeze(['0', '1', '2', '3', '4'] as const);

const FIXED_FAILURES: Record<RuntimeErrorCode, RuntimeResult<RuntimeTransportSelection>> = (() => {
  const table = objectCreate(null) as Record<RuntimeErrorCode, RuntimeResult<RuntimeTransportSelection>>;
  const codes: readonly RuntimeErrorCode[] = [
    'LOCKED', 'BUSY', 'CONFLICT', 'CANCELLED', 'INVALID_INPUT', 'TIMEOUT', 'LIMIT_EXCEEDED', 'PROTOCOL_ERROR',
  ];
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    table[code] = runtimeFailure(code);
  }
  return objectFreeze(table);
})();

function failure(code: RuntimeErrorCode): RuntimeResult<RuntimeTransportSelection> {
  return FIXED_FAILURES[code] ?? runtimeFailure(code);
}

function resolvedFailure(code: RuntimeErrorCode): Promise<RuntimeResult<RuntimeTransportSelection>> {
  return reflectApply(promiseResolve, NativePromise, [failure(code)]) as Promise<RuntimeResult<RuntimeTransportSelection>>;
}

const initial = (): PrivacyPolicyState => objectFreeze({ phase: 'unavailable', selection: null, proposedMode: null, ordinaryConsent: false, error: null });

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return false;
  const proto: unknown = objectGetPrototypeOf(input);
  return proto === objectPrototype || proto === null;
}

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function data(input: unknown, key: string): unknown {
  if (typeof input !== 'object' || input === null) throw new NativeError();
  const descriptor = objectGetOwnPropertyDescriptor(input, key);
  if (!descriptor || !objectHasOwn(descriptor, 'value')) throw new NativeError();
  return descriptor.value;
}

function isValidGeneration(input: unknown): input is number {
  return typeof input === 'number' && numberIsSafeInteger(input) && !objectIs(input, -0) &&
    input >= 0 && input <= MAX_TRANSPORT_SELECTION_GENERATION;
}

function isValidMode(input: unknown): input is TransportMode {
  return input === 'ordinary' || input === 'strict';
}

function isAllowedChannel(input: unknown): input is AppTransportChannel {
  return input === 'rpc' || input === 'relay' || input === 'map' || input === 'proof' || input === 'update';
}

function parseBrokeredChannels(input: unknown): readonly AppTransportChannel[] {
  if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) throw new NativeError();
  const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
  if (!lenDesc || !objectHasOwn(lenDesc, 'value')) throw new NativeError();
  const length: unknown = lenDesc.value;
  if (typeof length !== 'number' || !numberIsSafeInteger(length) || objectIs(length, -0) ||
      length < 0 || length > CANONICAL_CHANNELS.length) {
    throw new NativeError();
  }
  if (reflectOwnKeys(input).length !== length + 1) throw new NativeError();
  const seen = objectCreate(null) as Record<string, boolean>;
  for (let i = 0; i < length; i++) {
    const desc = objectGetOwnPropertyDescriptor(input, CHANNEL_INDEX_KEYS[i]!);
    if (!desc || !objectHasOwn(desc, 'value')) throw new NativeError();
    const channel: unknown = desc.value;
    if (!isAllowedChannel(channel) || seen[channel] === true) throw new NativeError();
    seen[channel] = true;
  }
  const ordered: AppTransportChannel[] = [];
  let outLen = 0;
  for (let i = 0; i < CANONICAL_CHANNELS.length; i++) {
    const candidate = CANONICAL_CHANNELS[i]!;
    if (seen[candidate] === true) defineDataElement(ordered, outLen++, candidate);
  }
  return objectFreeze(ordered);
}

function parseSelection(input: unknown): RuntimeTransportSelection {
  if (!isPlainRecord(input)) throw new NativeError();
  const keys = reflectOwnKeys(input);
  if (keys.length !== 4) throw new NativeError();
  const version = data(input, 'version');
  const mode = data(input, 'mode');
  const brokerGeneration = data(input, 'brokerGeneration');
  const brokeredChannels = data(input, 'brokeredChannels');
  if (version !== 1 || !isValidMode(mode) || !isValidGeneration(brokerGeneration)) throw new NativeError();
  return objectFreeze({
    version: 1,
    mode,
    brokerGeneration,
    brokeredChannels: parseBrokeredChannels(brokeredChannels),
  });
}

function buildSelectTransportMode(mode: unknown, expectedBrokerGeneration: unknown, ordinaryConsent: unknown): RuntimeSelectTransportMode {
  if (!isValidMode(mode) || !isValidGeneration(expectedBrokerGeneration) || typeof ordinaryConsent !== 'boolean') {
    throw new NativeError();
  }
  return objectFreeze({ mode, expectedBrokerGeneration, ordinaryConsent });
}

function joinChannels(channels: readonly string[]): string {
  let out = '';
  for (let i = 0; i < channels.length; i++) {
    if (i > 0) out += ',';
    out += channels[i]!;
  }
  return out;
}

function result(input: unknown): RuntimeResult<RuntimeTransportSelection> {
  if (!isPlainRecord(input)) throw new NativeError();
  const keys = reflectOwnKeys(input);
  if (keys.length !== 2) throw new NativeError();
  const ok = data(input, 'ok');
  if (ok === true) return objectFreeze({ ok: true, value: parseSelection(data(input, 'value')) });
  if (ok !== false) throw new NativeError();
  const errObj = data(input, 'error');
  if (!isPlainRecord(errObj)) throw new NativeError();
  const errKeys = reflectOwnKeys(errObj);
  if (errKeys.length < 1 || errKeys.length > 2) throw new NativeError();
  for (let i = 0; i < errKeys.length; i++) {
    const key = errKeys[i];
    if (key !== 'code' && key !== 'messageKey') throw new NativeError();
    const desc = objectGetOwnPropertyDescriptor(errObj, key);
    if (!desc || !objectHasOwn(desc, 'value')) throw new NativeError();
    if (key === 'messageKey' && typeof desc.value !== 'string') throw new NativeError();
  }
  const code = data(errObj, 'code');
  if (code === 'LOCKED' || code === 'BUSY' || code === 'CONFLICT' || code === 'CANCELLED' || code === 'INVALID_INPUT' || code === 'TIMEOUT' || code === 'LIMIT_EXCEEDED') return failure(code);
  return failure('PROTOCOL_ERROR');
}

interface BoundPolicyPort {
  readonly target: TransportPolicyPort;
  readonly selectionScope: () => number;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getTransportSelection: () => Promise<RuntimeResult<RuntimeTransportSelection>>;
  readonly selectTransportMode: (input: RuntimeSelectTransportMode) => Promise<RuntimeResult<RuntimeTransportSelection>>;
}

function bindPort(port: TransportPolicyPort | null): { readonly bound: BoundPolicyPort | null; readonly invalid: boolean } {
  if (port === null) return { bound: null, invalid: false };
  if (typeof port !== 'object') return { bound: null, invalid: true };
  try {
    const selectionScope = port.selectionScope;
    const subscribe = port.subscribe;
    const getTransportSelection = port.getTransportSelection;
    const selectTransportMode = port.selectTransportMode;
    if (typeof selectionScope !== 'function' || typeof subscribe !== 'function' ||
        typeof getTransportSelection !== 'function' || typeof selectTransportMode !== 'function') {
      return { bound: null, invalid: true };
    }
    return { bound: { target: port, selectionScope, subscribe, getTransportSelection, selectTransportMode }, invalid: false };
  } catch {
    return { bound: null, invalid: true };
  }
}

export function createPrivacyPolicyController(port: TransportPolicyPort | null, expectedScope?: number): PrivacyPolicyController {
  const { bound: boundPort, invalid: portInvalid } = bindPort(port);
  const validExpectedScope = expectedScope === undefined || isValidGeneration(expectedScope);
  let state = initial(), active = false, ready = false, lease = 0, revision = 0, scope: number | undefined;
  let checking = false, queued = false, notifying = false, wanted = false, readQueued = false;
  let notificationDirty = false, activeObserver: (() => void) | undefined;
  let pending: object | undefined, lastGeneration = -1, compiledChannels: string | undefined;
  const observers = new NativeSet<() => void>();
  const batchMutators = new NativeSet<() => void>();
  const notify = (): void => {
    if (notifying) {
      notificationDirty = true;
      if (activeObserver) reflectApply(setAdd, batchMutators, [activeObserver]);
      return;
    }
    if (queued || (reflectApply(setSizeGet, observers, []) as number) === 0) return;
    queued = true;
    nativeQueueMicrotask(() => {
      queued = false; notifying = true;
      // Same bounded catch-up as the actual broker: each dirty pass excludes a new mutator.
      // Stable observers see the final state; the initial cohort never grows within the batch.
      const eligible = objectCreate(null) as Record<number, () => void>;
      let eligibleLen = 0;
      reflectApply(setForEach, observers, [(observer: () => void) => { eligible[eligibleLen++] = observer; }]);
      reflectApply(setClear, batchMutators, []);
      try {
        do {
          notificationDirty = false;
          for (let i = 0; i < eligibleLen; i++) {
            const observer = eligible[i]!;
            if (!(reflectApply(setHas, observers, [observer]) as boolean) ||
                (reflectApply(setHas, batchMutators, [observer]) as boolean)) continue;
            activeObserver = observer;
            try { observer(); } catch { /* Hints cannot prevent other readers. */ }
            finally { activeObserver = undefined; }
          }
        } while (notificationDirty);
      } finally { activeObserver = undefined; reflectApply(setClear, batchMutators, []); notifying = false; }
    });
  };
  const publish = (phase: PrivacyPolicyState['phase'], selection: RuntimeTransportSelection | null = null, proposedMode: TransportMode | null = null, ordinaryConsent = false, error: RuntimeErrorCode | null = null): void => {
    state = objectFreeze({ phase, selection, proposedMode, ordinaryConsent, error }); notify();
  };
  const unavailable = (error: RuntimeErrorCode): void => { revision++; ready = false; wanted = false; publish('unavailable', null, null, false, error); };
  const schedule = (): void => {
    if (readQueued || pending || !active || !ready || !wanted) return;
    readQueued = true;
    nativeQueueMicrotask(() => { readQueued = false; if (active && ready && wanted && !pending) { wanted = false; void refresh(); } });
  };
  const changed = (): void => {
    if (!active || !ready) return;
    if (checking) { unavailable('PROTOCOL_ERROR'); return; }
    revision++; wanted = true; publish('loading');
    if (ready) schedule();
  };
  const currentScope = (): boolean => {
    if (!active || !ready || !boundPort || checking) return false;
    if (!validExpectedScope) { unavailable('LOCKED'); return false; }
    const mine = lease, version = revision;
    checking = true;
    let observed: number;
    try { observed = reflectApply(boundPort.selectionScope, boundPort.target, []); }
    catch { unavailable('PROTOCOL_ERROR'); return false; }
    finally { checking = false; }
    if (!active || !ready || lease !== mine || revision !== version) return false;
    if (!isValidGeneration(observed)) { unavailable('PROTOCOL_ERROR'); return false; }
    if (expectedScope !== undefined && observed !== expectedScope) { unavailable('LOCKED'); return false; }
    if (scope !== undefined && scope !== observed) { scope = observed; changed(); return false; }
    scope = observed; return true;
  };
  const current = (mine: number, version: number, ownerScope: number): boolean => currentScope() && lease === mine && revision === version && scope === ownerScope;
  async function run(input?: RuntimeSelectTransportMode): Promise<RuntimeResult<RuntimeTransportSelection>> {
    if (pending) return failure('BUSY');
    if (!currentScope() || !boundPort || scope === undefined) return failure('LOCKED');
    const mine = lease, version = revision, ownerScope = scope, token = {};
    pending = token; wanted = false;
    const prior = state.selection;
    if (input) publish('applying', prior, input.mode); else publish('loading');
    try {
      const raw = await (input
        ? reflectApply(boundPort.selectTransportMode, boundPort.target, [input])
        : reflectApply(boundPort.getTransportSelection, boundPort.target, []));
      if (!current(mine, version, ownerScope)) return failure('CANCELLED');
      let checked: RuntimeResult<RuntimeTransportSelection>;
      checking = true;
      try { checked = result(raw); } finally { checking = false; }
      if (!current(mine, version, ownerScope)) return failure('CANCELLED');
      if (checked.ok) {
        const selected = checked.value, channels = joinChannels(selected.brokeredChannels);
        const expected = input ? input.expectedBrokerGeneration + (prior?.mode === input.mode ? 0 : 1) : selected.brokerGeneration;
        if (selected.brokerGeneration < lastGeneration || (compiledChannels !== undefined && channels !== compiledChannels) ||
            (input && (selected.mode !== input.mode || selected.brokerGeneration !== expected))) throw new NativeError();
        lastGeneration = selected.brokerGeneration; compiledChannels = channels;
        publish('ready', selected, selected.mode);
      } else publish(checked.error.code === 'LOCKED' ? 'unavailable' : 'error', null, null, false, checked.error.code);
      return checked;
    } catch {
      if (!current(mine, version, ownerScope)) return failure('CANCELLED');
      publish('error', null, null, false, 'PROTOCOL_ERROR'); return failure('PROTOCOL_ERROR');
    } finally { if (pending === token) pending = undefined; schedule(); }
  }
  function refresh(): Promise<RuntimeResult<RuntimeTransportSelection>> { return run(); }
  return objectFreeze({
    getSnapshot(): PrivacyPolicyState { if (active && ready) currentScope(); return state; },
    subscribe(listener: () => void): () => void {
      if (typeof listener !== 'function') throw new NativeTypeError('INVALID_INPUT');
      if (!(reflectApply(setHas, observers, [listener]) as boolean) && (reflectApply(setSizeGet, observers, []) as number) >= 64) {
        throw new NativeRangeError('LIMIT_EXCEEDED');
      }
      reflectApply(setAdd, observers, [listener]);
      return () => { reflectApply(setDelete, observers, [listener]); };
    },
    activate(): () => void {
      if (active) return () => undefined;
      active = true; ready = false; const mine = ++lease; revision++; scope = undefined;
      let off: (() => void) | undefined;
      const stop = (): void => {
        if (!active || lease !== mine) return;
        active = false; ready = false; wanted = false; lease++; revision++; scope = undefined;
        const close = off; off = undefined; publish('unavailable');
        try { close?.(); } catch { /* A released owner cannot publish again. */ }
      };
      if (portInvalid || (boundPort !== null && !validExpectedScope)) {
        unavailable('LOCKED');
      } else if (boundPort) {
        try {
          const unsubscribe = reflectApply(boundPort.subscribe, boundPort.target, [() => { if (active && lease === mine) changed(); }]);
          if (typeof unsubscribe !== 'function') throw new NativeError();
          if (!active || lease !== mine) { try { unsubscribe(); } catch { /* Lease already retired. */ } return stop; }
          off = unsubscribe; ready = true;
          if (currentScope()) { wanted = true; publish('loading'); schedule(); }
        } catch { if (active && lease === mine) unavailable('LOCKED'); }
      }
      return stop;
    },
    refresh,
    choose(mode: TransportMode): void {
      if (!currentScope() || pending || state.phase !== 'ready' || !state.selection || (mode !== 'ordinary' && mode !== 'strict')) return;
      publish('ready', state.selection, mode);
    },
    acknowledgeOrdinary(consent: boolean): void {
      if (!currentScope() || pending || state.phase !== 'ready' || !state.selection) return;
      publish('ready', state.selection, state.proposedMode, consent === true && state.selection.mode === 'strict' && state.proposedMode === 'ordinary');
    },
    apply(): Promise<RuntimeResult<RuntimeTransportSelection>> {
      if (pending) return resolvedFailure('BUSY');
      if (!currentScope() || state.phase !== 'ready' || !state.selection || !state.proposedMode) return resolvedFailure('LOCKED');
      if (state.selection.mode === 'strict' && state.proposedMode === 'ordinary' && !state.ordinaryConsent) return resolvedFailure('INVALID_INPUT');
      let input: RuntimeSelectTransportMode;
      try {
        input = buildSelectTransportMode(state.proposedMode, state.selection.brokerGeneration, state.ordinaryConsent);
      } catch {
        return resolvedFailure('PROTOCOL_ERROR');
      }
      return run(input);
    },
  });
}
