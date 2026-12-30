/** Selected broker policy only. These scalars issue no routing evidence, endpoint consent or drain receipt. */
import type { AppTransportChannel, TransportMode } from './transport.ts';

export const MAX_TRANSPORT_SELECTION_GENERATION = Number.MAX_SAFE_INTEGER - 1;

export interface RuntimeTransportSelection {
  readonly version: 1;
  readonly mode: TransportMode;
  readonly brokerGeneration: number;
  readonly brokeredChannels: readonly AppTransportChannel[];
}
export interface RuntimeSelectTransportMode {
  readonly mode: TransportMode;
  readonly expectedBrokerGeneration: number;
  readonly ordinaryConsent: boolean;
}
export class TransportSelectionValidationError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor() { super('Invalid transport selection.'); this.name = 'TransportSelectionValidationError'; }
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
const numberIsSafeInteger = Number.isSafeInteger;
const NativeTransportSelectionValidationError = TransportSelectionValidationError;
const nativeGlobal = globalThis;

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

function makeFrozenArray<T>(items: readonly T[]): readonly T[] {
  const arr = new NativeArray<T>();
  for (let i = 0; i < items.length; i++) defineOwnData(arr, i, items[i]!);
  return objectFreeze(arr);
}

const CHANNELS: readonly AppTransportChannel[] = makeFrozenArray(['rpc', 'relay', 'map', 'proof', 'update']);
const CHANNEL_SET = new NativeSet<string>(['rpc', 'relay', 'map', 'proof', 'update']);
const SELECTION_KEYS: readonly string[] = makeFrozenArray(['version', 'mode', 'brokerGeneration', 'brokeredChannels']);
const SELECT_MODE_KEYS: readonly string[] = makeFrozenArray(['mode', 'expectedBrokerGeneration', 'ordinaryConsent']);

function fail(): never { throw new NativeTransportSelectionValidationError(); }

function record(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null) return fail();
    if (nativeIsProxy && nativeIsProxy(input)) return fail();
    if (arrayIsArray(input)) return fail();
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const own = reflectOwnKeys(input);
    if (own.length !== keys.length) return fail();
    const output = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
        return fail();
      }
      output[key] = descriptor.value;
    }
    return output;
  } catch { return fail(); }
}

function generation(input: unknown): number {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || objectIs(input, -0) || input < 0 || input > MAX_TRANSPORT_SELECTION_GENERATION) return fail();
  return input;
}

function mode(input: unknown): TransportMode {
  return input === 'ordinary' || input === 'strict' ? input : fail();
}

function channels(input: unknown): readonly AppTransportChannel[] {
  try {
    if (typeof input !== 'object' || input === null) return fail();
    if (nativeIsProxy && nativeIsProxy(input)) return fail();
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== nativeArrayPrototype) return fail();
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return fail();
    const length: unknown = lenDesc.value;
    if (typeof length !== 'number' || objectIs(length, -0) || !numberIsSafeInteger(length) || length < 0 || length > CHANNELS.length) return fail();
    if (reflectOwnKeys(input).length !== length + 1) return fail();
    const accepted = new NativeSet<AppTransportChannel>();
    for (let index = 0; index < length; index++) {
      const descriptor = objectGetOwnPropertyDescriptor(input, '' + index);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
        return fail();
      }
      const value: unknown = descriptor.value;
      if (typeof value !== 'string' || !reflectApply(setHas, CHANNEL_SET, [value])) return fail();
      const channel = value as AppTransportChannel;
      if (reflectApply(setHas, accepted, [channel])) return fail();
      reflectApply(setAdd, accepted, [channel]);
    }
    const out = new NativeArray<AppTransportChannel>();
    let outIdx = 0;
    for (let i = 0; i < CHANNELS.length; i++) {
      const ch = CHANNELS[i]!;
      if (reflectApply(setHas, accepted, [ch])) defineOwnData(out, outIdx++, ch);
    }
    return objectFreeze(out);
  } catch { return fail(); }
}

export function parseRuntimeTransportSelection(input: unknown): RuntimeTransportSelection {
  const raw = record(input, SELECTION_KEYS);
  if (raw.version !== 1) return fail();
  return objectFreeze({
    version: 1,
    mode: mode(raw.mode),
    brokerGeneration: generation(raw.brokerGeneration),
    brokeredChannels: channels(raw.brokeredChannels),
  });
}

export function parseRuntimeSelectTransportMode(input: unknown): RuntimeSelectTransportMode {
  const raw = record(input, SELECT_MODE_KEYS);
  if (typeof raw.ordinaryConsent !== 'boolean') return fail();
  return objectFreeze({
    mode: mode(raw.mode),
    expectedBrokerGeneration: generation(raw.expectedBrokerGeneration),
    ordinaryConsent: raw.ordinaryConsent,
  });
}
