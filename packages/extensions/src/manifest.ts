import type { ChainFamily, ChainObservation, CoreErrorCode, TradeBinding } from '../../schemas/index.ts';

const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeOwnKeys = Reflect.ownKeys;
const nativeApply = Reflect.apply;
const nativeIsArray = Array.isArray;
const nativeArrayProto = Array.prototype;
const nativeObjectProto = Object.prototype;
const nativeSort = Array.prototype.sort;
const nativeIsSafeInteger = Number.isSafeInteger;
const nativeIsFinite = Number.isFinite;
const nativeNumberToString = Number.prototype.toString;
const nativeCharCodeAt = String.prototype.charCodeAt;
const nativeString = String;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

export function defineIndex<T>(arr: T[], index: number, value: T): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(arr, index, desc);
}

export const EXTENSION_LIMITS = nativeFreeze({ modules: 16, registrations: 64, capabilities: 16, schemaHashes: 16, proposalBytes: 65_536, proposalDepth: 16 });
export interface ExtensionManifestV1 {
  readonly format: 'p2p-offramp-extension'; readonly version: 1; readonly id: string;
  readonly protocolVersion: number; readonly coreApiVersion: 1;
  readonly capabilities: readonly string[]; readonly schemaHashes: readonly string[];
}
export type NegotiatedCapabilitySet = readonly Readonly<Pick<ExtensionManifestV1, 'id' | 'protocolVersion' | 'capabilities' | 'schemaHashes'>>[];

const failures = new NativeWeakMap<object, CoreErrorCode>();
export function invalid(code: CoreErrorCode = 'INVALID_INPUT'): never {
  const token = nativeCreate(null) as object;
  nativeApply(weakMapSet, failures, [token, code]);
  throw token;
}
export const inputError = (error: unknown): CoreErrorCode => {
  if (typeof error !== 'object' || error === null) return 'INVALID_INPUT';
  try {
    return (nativeApply(weakMapGet, failures, [error]) as CoreErrorCode | undefined) ?? 'INVALID_INPUT';
  } catch {
    return 'INVALID_INPUT';
  }
};
const reflect = <T>(read: () => T): T => { try { return read(); } catch { return invalid(); } };

function listContains(list: readonly string[], target: string): boolean {
  for (let i = 0; i < list.length; i++) if (list[i] === target) return true;
  return false;
}

export function sameSortedStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

export function record(input: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => nativeIsArray(input))) invalid();
  const prototype: unknown = reflect(() => nativeGetPrototypeOf(input));
  if (prototype !== nativeObjectProto && prototype !== null) invalid();
  const keys = reflect(() => nativeOwnKeys(input));
  if (keys.length > required.length + optional.length) invalid();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string' || (!listContains(required, key) && !listContains(optional, key))) invalid();
    if (nativeApply(setHas, ownSet, [key])) invalid();
    nativeApply(setAdd, ownSet, [key]);
  }
  const out: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
  let matched = 0;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    if (!nativeApply(setHas, ownSet, [key])) invalid();
    const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) invalid();
    out[key] = descriptor.value;
    matched++;
  }
  for (let i = 0; i < optional.length; i++) {
    const key = optional[i]!;
    if (!nativeApply(setHas, ownSet, [key])) continue;
    const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) invalid();
    out[key] = descriptor.value;
    matched++;
  }
  if (matched !== keys.length) invalid();
  return out;
}

export function array(input: unknown, limit: number): unknown[] {
  if (!reflect(() => nativeIsArray(input)) || reflect(() => nativeGetPrototypeOf(input)) !== nativeArrayProto) invalid();
  const lengthDescriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, 'length'));
  if (!lengthDescriptor || !nativeHasOwn(lengthDescriptor, 'value')) invalid();
  const length: unknown = lengthDescriptor.value;
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || length < 0) invalid();
  if (length > limit) invalid('LIMIT_EXCEEDED');
  const keys = reflect(() => nativeOwnKeys(input as object));
  if (keys.length !== length + 1) invalid();
  const keySet = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string' || nativeApply(setHas, keySet, [k])) invalid();
    nativeApply(setAdd, keySet, [k]);
  }
  if (!nativeApply(setHas, keySet, ['length'])) invalid();
  const out: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const key = nativeString(index);
    if (!nativeApply(setHas, keySet, [key])) invalid();
    const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) invalid();
    defineIndex(out, index, descriptor.value);
  }
  return out;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isLower = (c: number): boolean => c >= 97 && c <= 122;
const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isHexLower = (c: number): boolean => isDigit(c) || (c >= 97 && c <= 102);

export function identifier(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) invalid();
  for (let i = 0; i < input.length; i++) {
    const c = nativeApply(nativeCharCodeAt, input, [i]);
    if (!isLower(c) && !isDigit(c) && c !== 45) invalid();
  }
  return input;
}

export function capabilityName(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) invalid();
  const first = nativeApply(nativeCharCodeAt, input, [0]);
  if (!isLower(first) && !isDigit(first)) invalid();
  for (let i = 1; i < input.length; i++) {
    const c = nativeApply(nativeCharCodeAt, input, [i]);
    if (!isLower(c) && !isDigit(c) && c !== 46 && c !== 95 && c !== 58 && c !== 45) invalid();
  }
  return input;
}

export function sha256Hex(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) invalid();
  for (let i = 0; i < 64; i++) {
    if (!isHexLower(nativeApply(nativeCharCodeAt, input, [i]))) invalid();
  }
  return input;
}

export function hex32(input: unknown): boolean {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    if (!isHexLower(nativeApply(nativeCharCodeAt, input, [i]))) return false;
  }
  return true;
}

export function proposalRefId(input: unknown): boolean {
  if (typeof input !== 'string' || input.length < 1 || input.length > 256) return false;
  for (let i = 0; i < input.length; i++) {
    const c = nativeApply(nativeCharCodeAt, input, [i]);
    if (!isUpper(c) && !isLower(c) && !isDigit(c) && c !== 46 && c !== 95 && c !== 58 && c !== 45) return false;
  }
  return true;
}

function schemaText(input: unknown, max = 256): string {
  if (typeof input !== 'string') invalid();
  if (input.length > max) invalid('LIMIT_EXCEEDED');
  if (input.length === 0) invalid();
  for (let i = 0; i < input.length; i++) {
    const c = nativeApply(nativeCharCodeAt, input, [i]);
    if (!isUpper(c) && !isLower(c) && !isDigit(c) && c !== 46 && c !== 95 && c !== 58 && c !== 126 && c !== 45) invalid();
  }
  return input;
}

function decimalUint(input: unknown, max = 78): string {
  if (typeof input !== 'string') invalid();
  if (input.length > max) invalid('LIMIT_EXCEEDED');
  if (input.length === 0) invalid();
  const first = nativeApply(nativeCharCodeAt, input, [0]);
  if (input.length === 1) {
    if (!isDigit(first)) invalid();
    return input;
  }
  if (first < 49 || first > 57) invalid();
  for (let i = 1; i < input.length; i++) {
    if (!isDigit(nativeApply(nativeCharCodeAt, input, [i]))) invalid();
  }
  return input;
}

export function nonNegSafeInt(input: unknown): number {
  if (typeof input !== 'number' || !nativeIsSafeInteger(input) || input < 0 || nativeObjectIs(input, -0)) invalid();
  return input;
}

function base64urlValue(c: number): number {
  if (isUpper(c)) return c - 65;
  if (isLower(c)) return c - 71;
  if (isDigit(c)) return c + 4;
  if (c === 45) return 62;
  if (c === 95) return 63;
  return -1;
}

export function canonicalIntentId(input: unknown): string {
  if (typeof input !== 'string') invalid();
  if (input.length > 43) invalid('LIMIT_EXCEEDED');
  if (input.length !== 43) invalid();
  let last = 0;
  for (let i = 0; i < 43; i++) {
    const v = base64urlValue(nativeApply(nativeCharCodeAt, input, [i]));
    if (v < 0) invalid();
    last = v;
  }
  if ((last & 3) !== 0) invalid();
  return input;
}

export function parseBindingLocal(input: unknown): TradeBinding {
  const raw = record(input, ['chain', 'networkId', 'deploymentId', 'tradeId']);
  const chain: ChainFamily = raw.chain === 'evm' ? 'evm' : raw.chain === 'solana' ? 'solana' : invalid();
  return nativeFreeze({
    chain,
    networkId: schemaText(raw.networkId),
    deploymentId: schemaText(raw.deploymentId),
    tradeId: schemaText(raw.tradeId),
  });
}

export function sameBindingLocal(left: TradeBinding, right: TradeBinding): boolean {
  return left.chain === right.chain && left.networkId === right.networkId && left.deploymentId === right.deploymentId && left.tradeId === right.tradeId;
}

export function parseChainObservationLocal(input: unknown): ChainObservation {
  const raw = record(input, ['binding', 'generation', 'requestSequence', 'anchor', 'state', 'finality', 'observedAt']);
  const anchorRaw = record(raw.anchor, ['height', 'hash']);
  const state = raw.state;
  if (state !== 'absent' && state !== 'funded' && state !== 'released' && state !== 'refunded') invalid();
  const finality = raw.finality;
  if (finality !== 'pending' && finality !== 'confirmed' && finality !== 'finalized') invalid();
  return nativeFreeze({
    binding: parseBindingLocal(raw.binding),
    generation: nonNegSafeInt(raw.generation),
    requestSequence: nonNegSafeInt(raw.requestSequence),
    anchor: nativeFreeze({ height: decimalUint(anchorRaw.height), hash: schemaText(anchorRaw.hash) }),
    state,
    finality,
    observedAt: nonNegSafeInt(raw.observedAt),
  });
}

export function strings(input: unknown, max: number, parse: (value: unknown) => string): readonly string[] {
  const raw = array(input, max);
  const values: string[] = [];
  const seen = new NativeSet<string>();
  for (let i = 0; i < raw.length; i++) {
    const parsed = parse(raw[i]);
    if (nativeApply(setHas, seen, [parsed])) invalid();
    nativeApply(setAdd, seen, [parsed]);
    defineIndex(values, i, parsed);
  }
  nativeApply(nativeSort, values, [compareCodeUnits]);
  return nativeFreeze(values);
}

export function manifest(input: unknown): ExtensionManifestV1 {
  const raw = record(input, ['format', 'version', 'id', 'protocolVersion', 'coreApiVersion', 'capabilities', 'schemaHashes']);
  if (raw.format !== 'p2p-offramp-extension') invalid();
  if (raw.version !== 1 || raw.coreApiVersion !== 1) invalid('UNSUPPORTED_VERSION');
  if (typeof raw.protocolVersion !== 'number' || !nativeIsSafeInteger(raw.protocolVersion) || raw.protocolVersion < 1 || raw.protocolVersion > 65535) invalid();
  return nativeFreeze({
    format: raw.format,
    version: 1,
    id: identifier(raw.id),
    protocolVersion: raw.protocolVersion,
    coreApiVersion: 1,
    capabilities: strings(raw.capabilities, EXTENSION_LIMITS.capabilities, capabilityName),
    schemaHashes: strings(raw.schemaHashes, EXTENSION_LIMITS.schemaHashes, sha256Hex),
  });
}

function jsonStringUtf8Bytes(value: string, budget: number): number {
  let bytes = 2; // surrounding quotes
  for (let i = 0; i < value.length; i++) {
    const c = nativeApply(nativeCharCodeAt, value, [i]);
    if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09) {
      bytes += 2;
    } else if (c < 0x20) {
      bytes += 6;
    } else if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = nativeApply(nativeCharCodeAt, value, [i + 1]);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          bytes += 4;
        } else {
          bytes += 6; // lone high surrogate serialized as \udXXX
        }
      } else {
        bytes += 6;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      bytes += 6; // lone low surrogate serialized as \udXXX
    } else {
      bytes += 3;
    }
    if (bytes > budget) invalid('LIMIT_EXCEEDED');
  }
  return bytes;
}

/** Detached JSON data only, bounded before serialization. Never invokes getters, toJSON, JSON.stringify or TextEncoder. */
export function snapshotProposal(input: unknown): unknown {
  const active = new NativeSet<object>();
  let nodes = 0;
  let totalBytes = 0;
  const addBytes = (n: number): void => {
    totalBytes += n;
    if (totalBytes > EXTENSION_LIMITS.proposalBytes) invalid('LIMIT_EXCEEDED');
  };
  const walk = (value: unknown, depth: number): unknown => {
    if (++nodes > 4096 || depth > EXTENSION_LIMITS.proposalDepth) invalid('LIMIT_EXCEEDED');
    if (value === null) { addBytes(4); return null; }
    if (typeof value === 'boolean') { addBytes(value ? 4 : 5); return value; }
    if (typeof value === 'number') {
      if (!nativeIsFinite(value)) invalid();
      const normalized = value === 0 ? 0 : value;
      addBytes(nativeApply(nativeNumberToString, normalized, []).length);
      return normalized;
    }
    if (typeof value === 'string') {
      addBytes(jsonStringUtf8Bytes(value, EXTENSION_LIMITS.proposalBytes - totalBytes));
      return value;
    }
    if (typeof value !== 'object' || nativeApply(setHas, active, [value])) invalid();
    nativeApply(setAdd, active, [value]);
    try {
      if (reflect(() => nativeIsArray(value))) {
        const items = array(value, 4096);
        addBytes(2 + (items.length > 1 ? items.length - 1 : 0));
        const copied: unknown[] = [];
        for (let i = 0; i < items.length; i++) defineIndex(copied, i, walk(items[i], depth + 1));
        return nativeFreeze(copied);
      }
      const prototype: unknown = reflect(() => nativeGetPrototypeOf(value));
      if (prototype !== nativeObjectProto && prototype !== null) invalid();
      const keys = reflect(() => nativeOwnKeys(value));
      if (keys.length > 4096) invalid('LIMIT_EXCEEDED');
      addBytes(2 + (keys.length > 1 ? keys.length - 1 : 0));
      const out: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key !== 'string') invalid();
        addBytes(jsonStringUtf8Bytes(key, EXTENSION_LIMITS.proposalBytes - totalBytes) + 1);
        const descriptor = reflect(() => nativeGetOwnPropertyDescriptor(value, key));
        if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) invalid();
        out[key] = walk(descriptor.value, depth + 1);
      }
      return nativeFreeze(out);
    } finally {
      nativeApply(setDelete, active, [value]);
    }
  };
  return walk(input, 0);
}

export { nativeApply, nativeCreate, nativeDefineProperty, nativeFreeze, nativeGetOwnPropertyDescriptor, nativeGetPrototypeOf, nativeHasOwn, nativeIsSafeInteger, NativeSet, setAdd, setHas };


