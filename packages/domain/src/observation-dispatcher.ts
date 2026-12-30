/** CTX02 readonly hints. No chain state, wallet consent, reservation mutation or imported-event dispatch. */
import type { TradeBinding, RelayOrderHint, JournalPendingHint } from '../../schemas/index.ts';
export const OBSERVATION_TTL_MS = 30_000;
export const MAX_HINT_OBSERVERS = 64;
interface Timed<T> { readonly value: T; readonly observedAt: number; readonly expiresAt: number; readonly sequence: number; }
export interface ContextHintSnapshot {
  readonly binding: TradeBinding; readonly generation: number; readonly retired: boolean;
  readonly relay: Timed<RelayOrderHint> | null; readonly journal: Timed<JournalPendingHint> | null;
}
/** Constructor-issued closures, held only by the bundled native adapter. JSON/source labels cannot publish. */
export interface ContextHintPublisher {
  current(): boolean;
  relay(value: RelayOrderHint): boolean;
  journal(value: JournalPendingHint): boolean;
  retire(): void;
}
export interface ObservationDispatcher {
  inspect(): ContextHintSnapshot;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}
export interface ObservationDispatcherOptions {
  readonly binding: TradeBinding; readonly orderId: string; readonly maker: string;
  readonly connect: (publisher: ContextHintPublisher) => () => void;
  readonly now?: () => number;
}

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const nativeArrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setClear = Set.prototype.clear;
const setForEach = Set.prototype.forEach;
const setSizeGet = objectGetOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const numberIsSafeInteger = Number.isSafeInteger;
const numberMaxSafeInteger = Number.MAX_SAFE_INTEGER;
const nativeNumber = Number;
const nativeBigInt = BigInt;
const dateNow = Date.now;
const stringCharCodeAt = String.prototype.charCodeAt;
const NativeError = Error;
const nativeGlobal = globalThis;
const nativeSetTimeout = nativeGlobal.setTimeout;
const nativeClearTimeout = nativeGlobal.clearTimeout;
const nativeQueueMicrotask = nativeGlobal.queueMicrotask;

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (obj: unknown, key: string): unknown => {
      if (typeof obj !== 'object' || obj === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(obj, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

function defineOwnData<T>(target: object, key: PropertyKey, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function makeFrozenKeys(items: readonly string[]): readonly string[] {
  const arr = new NativeArray<string>();
  for (let i = 0; i < items.length; i++) defineOwnData(arr, i, items[i]!);
  return objectFreeze(arr);
}

const BINDING_KEYS = makeFrozenKeys(['chain', 'networkId', 'deploymentId', 'tradeId']);
const RELAY_HINT_KEYS = makeFrozenKeys(['orderId', 'maker', 'advertisement', 'reason']);
const RELAY_AD_KEYS = makeFrozenKeys(['eventId', 'revision', 'expiresAtSeconds']);
const JOURNAL_HINT_KEYS = makeFrozenKeys(['pendingIntentIds', 'revision']);
const RELAY_REASONS = new NativeSet<string>(['observed', 'expired', 'conflict', 'deleted', 'unknown', 'clock-unknown']);

function fail(message = 'Invalid core data.'): never {
  throw new NativeError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  if (nativeIsProxy && nativeIsProxy(value)) return false;
  if (arrayIsArray(value)) return false;
  const proto: unknown = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function ownEnumerableData(obj: object, key: string): { readonly ok: boolean; readonly present: boolean; readonly value: unknown } {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return { ok: true, present: false, value: undefined };
  if (!objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
    return { ok: false, present: true, value: undefined };
  }
  return { ok: true, present: true, value: desc.value };
}

function strictRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(input)) return fail();
  const ownKeys = reflectOwnKeys(input);
  if (ownKeys.length !== keys.length) return fail();
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
      return fail();
    }
    out[key] = desc.value;
  }
  return out;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && !objectIs(value, -0) && numberIsSafeInteger(value) && value >= 0;
}

function strictBindingText(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 256) return fail();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    const valid =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 46 || c === 95 || c === 58 || c === 126 || c === 45;
    if (!valid) return fail();
  }
  return input;
}

function strictHex64(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) return fail();
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return fail();
  }
  return input;
}

function strictExpiresAtSeconds(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 12) return fail();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 49 || first > 57) return fail();
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 48 || c > 57) return fail();
  }
  return input;
}

function base64urlVal(c: number): number {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  if (c === 45) return 62;
  if (c === 95) return 63;
  return -1;
}

function isCanonicalBase64url32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 43) return false;
  for (let i = 0; i < 42; i++) {
    if (base64urlVal(reflectApply(stringCharCodeAt, input, [i]) as number) < 0) return false;
  }
  const last = base64urlVal(reflectApply(stringCharCodeAt, input, [42]) as number);
  // 32 bytes = 256 bits; 43 * 6 = 258 bits -> last 2 unused bits must be zero.
  return last >= 0 && (last & 3) === 0;
}

function parseStrictTradeBinding(input: unknown): TradeBinding {
  const raw = strictRecord(input, BINDING_KEYS);
  if (raw.chain !== 'evm' && raw.chain !== 'solana') return fail();
  return objectFreeze({
    chain: raw.chain,
    networkId: strictBindingText(raw.networkId),
    deploymentId: strictBindingText(raw.deploymentId),
    tradeId: strictBindingText(raw.tradeId),
  });
}

function parseStrictRelayOrderHint(input: unknown): RelayOrderHint {
  const raw = strictRecord(input, RELAY_HINT_KEYS);
  if (typeof raw.reason !== 'string' || !reflectApply(setHas, RELAY_REASONS, [raw.reason])) return fail();
  const reason = raw.reason as RelayOrderHint['reason'];
  let advertisement: RelayOrderHint['advertisement'] = null;
  if (raw.advertisement !== null) {
    const ad = strictRecord(raw.advertisement, RELAY_AD_KEYS);
    if (!isNonNegativeSafeInt(ad.revision) || ad.revision < 1) return fail();
    advertisement = objectFreeze({
      eventId: strictHex64(ad.eventId),
      revision: ad.revision,
      expiresAtSeconds: strictExpiresAtSeconds(ad.expiresAtSeconds),
    });
  }
  if ((reason === 'observed') !== (advertisement !== null)) return fail();
  return objectFreeze({
    orderId: strictHex64(raw.orderId),
    maker: strictHex64(raw.maker),
    advertisement,
    reason,
  });
}

function parseStrictJournalPendingHint(input: unknown): JournalPendingHint {
  const raw = strictRecord(input, JOURNAL_HINT_KEYS);
  if (raw.revision === null || raw.pendingIntentIds === null) {
    if (raw.revision !== null || raw.pendingIntentIds !== null) return fail();
    return objectFreeze({ pendingIntentIds: null, revision: null });
  }
  if (!isNonNegativeSafeInt(raw.revision)) return fail();
  const items = raw.pendingIntentIds;
  if (typeof items !== 'object' || items === null) return fail();
  if (nativeIsProxy && nativeIsProxy(items)) return fail();
  if (!arrayIsArray(items) || objectGetPrototypeOf(items) !== nativeArrayPrototype) return fail();
  const lenDesc = objectGetOwnPropertyDescriptor(items, 'length');
  if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return fail();
  const length = lenDesc.value;
  if (!isNonNegativeSafeInt(length) || length > 256) return fail();
  if (reflectOwnKeys(items).length !== length + 1) return fail();

  const seen = new NativeSet<string>();
  const collected = new NativeArray<string>();
  for (let i = 0; i < length; i++) {
    const desc = objectGetOwnPropertyDescriptor(items, '' + i);
    if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
      return fail();
    }
    const id = desc.value;
    if (!isCanonicalBase64url32(id) || reflectApply(setHas, seen, [id])) return fail();
    reflectApply(setAdd, seen, [id]);
    // Insert in canonical UTF-16 code-unit order without Array.prototype.sort or Array['0'] setter.
    let pos = i;
    while (pos > 0 && collected[pos - 1]! > id) {
      defineOwnData(collected, pos, collected[pos - 1]!);
      pos--;
    }
    defineOwnData(collected, pos, id);
  }
  return objectFreeze({ pendingIntentIds: objectFreeze(collected), revision: raw.revision });
}

export function createObservationDispatcher(options: ObservationDispatcherOptions): ObservationDispatcher {
  if (!isPlainObject(options)) fail('Invalid observation options.');
  const bindingField = ownEnumerableData(options, 'binding');
  const orderIdField = ownEnumerableData(options, 'orderId');
  const makerField = ownEnumerableData(options, 'maker');
  const connectField = ownEnumerableData(options, 'connect');
  const nowField = ownEnumerableData(options, 'now');
  if (!bindingField.ok || !orderIdField.ok || !makerField.ok || !connectField.ok || !nowField.ok) {
    fail('Invalid observation options.');
  }
  if (!bindingField.present || !orderIdField.present || !makerField.present || !connectField.present) {
    fail('Invalid observation options.');
  }
  if (typeof connectField.value !== 'function') fail('Invalid observation options.');
  if (nowField.present && nowField.value !== undefined && typeof nowField.value !== 'function') {
    fail('Invalid observation options.');
  }

  const connect = connectField.value as (publisher: ContextHintPublisher) => () => void;
  const clock: () => number =
    nowField.present && nowField.value !== undefined
      ? (nowField.value as () => number)
      : () => reflectApply(dateNow, null, []) as number;

  const binding = parseStrictTradeBinding(bindingField.value);
  // Reuse the exact hint parser for pinned identities before invoking any source callback.
  const pin = parseStrictRelayOrderHint({
    orderId: orderIdField.value,
    maker: makerField.value,
    advertisement: null,
    reason: 'unknown',
  });

  const listeners = new NativeSet<() => void>();
  let relay: Timed<RelayOrderHint> | null = null;
  let journal: Timed<JournalPendingHint> | null = null;
  let retired = false, generation = 0, sequence = 0, lastTime = -Infinity;
  let disconnect = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false, notifying = false, closedNotifying = false, dirty = false;
  let active: (() => void) | undefined;
  const mutators = new NativeSet<() => void>();

  const clearScheduledTimer = (): void => {
    if (timer !== undefined) {
      const handle = timer;
      timer = undefined;
      try { reflectApply(nativeClearTimeout, nativeGlobal, [handle]); } catch { /* Best-effort cancel. */ }
    }
  };

  const notify = (): void => {
    if (notifying) {
      dirty = true;
      if (active) reflectApply(setAdd, mutators, [active]);
      return;
    }
    if (queued) return;
    queued = true;
    try {
      reflectApply(nativeQueueMicrotask, nativeGlobal, [() => {
        queued = false;
        notifying = true;
        reflectApply(setClear, mutators, []);
        const cohort = new NativeArray<() => void>();
        let cohortLen = 0;
        reflectApply(setForEach, listeners, [(fn: () => void) => { defineOwnData(cohort, cohortLen++, fn); }]);
        try {
          let keepGoing = true;
          while (keepGoing) {
            dirty = false;
            for (let i = 0; i < cohortLen; i++) {
              const listener = cohort[i]!;
              if (!reflectApply(setHas, listeners, [listener]) || reflectApply(setHas, mutators, [listener])) continue;
              active = listener;
              try { reflectApply(listener, undefined, []); } catch { /* Hints never depend on listener cooperation. */ } finally { active = undefined; }
            }
            keepGoing = false;
            if (dirty) {
              for (let i = 0; i < cohortLen; i++) {
                const listener = cohort[i]!;
                if (reflectApply(setHas, listeners, [listener]) && !reflectApply(setHas, mutators, [listener])) {
                  keepGoing = true;
                  break;
                }
              }
            }
          }
        } finally {
          notifying = false;
          active = undefined;
          reflectApply(setClear, mutators, []);
          if (retired) reflectApply(setClear, listeners, []);
        }
      }]);
    } catch {
      queued = false;
    }
  };

  const stop = (): void => {
    if (retired) return;
    retired = true;
    generation++;
    relay = journal = null;
    clearScheduledTimer();
    const closeFn = disconnect;
    disconnect = () => undefined;
    try { reflectApply(closeFn, undefined, []); } catch { /* Finish all local revocation before external cleanup. */ }
    notify();
  };

  const time = (): number | null => {
    if (retired) return null;
    try {
      const now: unknown = reflectApply(clock, undefined, []);
      if (retired) return null;
      if (
        !isNonNegativeSafeInt(now) ||
        now > numberMaxSafeInteger - OBSERVATION_TTL_MS ||
        now < lastTime
      ) {
        throw new NativeError();
      }
      lastTime = now;
      return now;
    } catch {
      stop();
      return null;
    }
  };

  const schedule = (): void => {
    clearScheduledTimer();
    if (retired) return;
    let soonest = -1;
    if (relay) soonest = relay.expiresAt;
    if (journal && (soonest < 0 || journal.expiresAt < soonest)) soonest = journal.expiresAt;
    if (soonest < 0) return;
    const now = time();
    if (now === null || retired) return;
    const delay = soonest > now ? soonest - now : 0;
    try {
      timer = reflectApply(nativeSetTimeout, nativeGlobal, [expire, delay]) as ReturnType<typeof setTimeout>;
    } catch {
      stop();
    }
  };

  function expire(): void {
    if (retired) return;
    clearScheduledTimer();
    const now = time();
    if (now === null || retired) return;
    let changed = false;
    if (relay && relay.expiresAt <= now) { relay = null; changed = true; }
    if (journal && journal.expiresAt <= now) { journal = null; changed = true; }
    if (changed) notify();
    schedule();
  }

  const stamp = <T>(value: T, expiresAt: number): Timed<T> | null => {
    const now = time();
    if (now === null || retired || expiresAt <= now) return null;
    if (sequence >= numberMaxSafeInteger - 1) { stop(); return null; }
    return objectFreeze({ value, observedAt: now, expiresAt, sequence: ++sequence });
  };

  const publisher: ContextHintPublisher = objectFreeze({
    current: () => {
      if (retired) return false;
      const now = time();
      return !retired && now !== null;
    },
    relay(input: RelayOrderHint): boolean {
      if (retired) return false;
      try {
        const value = parseStrictRelayOrderHint(input);
        const now = time();
        if (now === null || value.orderId !== pin.orderId || value.maker !== pin.maker) return false;
        const capMs = now + OBSERVATION_TTL_MS;
        const capBig = nativeBigInt(capMs);
        const adExpBig = value.advertisement ? nativeBigInt(value.advertisement.expiresAtSeconds) * 1000n : capBig;
        const expires = adExpBig < capBig ? nativeNumber(adExpBig) : capMs;
        const next = stamp(value, expires);
        if (!next) return false;
        relay = next;
        schedule();
        if (retired) return false;
        notify();
        return !retired;
      } catch {
        return false;
      }
    },
    journal(input: JournalPendingHint): boolean {
      if (retired) return false;
      try {
        const value = parseStrictJournalPendingHint(input);
        const now = time();
        if (now === null) return false;
        const next = stamp(value, now + OBSERVATION_TTL_MS);
        if (!next) return false;
        journal = next;
        schedule();
        if (retired) return false;
        notify();
        return !retired;
      } catch {
        return false;
      }
    },
    retire: stop,
  });

  try {
    const close: unknown = reflectApply(connect, undefined, [publisher]);
    if (typeof close !== 'function') throw new NativeError();
    if (retired) {
      try { reflectApply(close as () => void, undefined, []); } catch { /* Closed during synchronous setup. */ }
    } else {
      disconnect = close as () => void;
    }
  } catch {
    stop();
  }

  return objectFreeze({
    inspect(): ContextHintSnapshot {
      expire();
      return objectFreeze({ binding, generation, retired, relay, journal });
    },
    subscribe(listener: () => void): () => void {
      if (typeof listener !== 'function') fail('Invalid observation listener.');
      if (retired) {
        if (!closedNotifying) {
          closedNotifying = true;
          try { reflectApply(listener, undefined, []); } catch { /* Closed hint only. */ } finally { closedNotifying = false; }
        }
        return () => undefined;
      }
      if ((reflectApply(setSizeGet, listeners, []) as number) >= MAX_HINT_OBSERVERS) {
        fail('Observation listener limit reached.');
      }
      reflectApply(setAdd, listeners, [listener]);
      return () => { reflectApply(setDelete, listeners, [listener]); };
    },
    dispose: stop,
  });
}
