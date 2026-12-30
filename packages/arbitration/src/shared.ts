/** Diagnostic EVM arbitration reference data. No parsed claim grants native authority. */
export type ReferenceError = 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'OVERFLOW' | 'BINDING_MISMATCH' | 'UNAVAILABLE' | 'CANCELLED' | 'CONFLICT' |
  'CLOCK_REVERSED' | 'WRONG_PHASE' | 'NOT_SEATED' | 'NOT_PARTY' | 'ALREADY_COMMITTED' | 'ALREADY_REVEALED' | 'INVALID_PREIMAGE' |
  'ALREADY_ACCEPTED' | 'BOND_UNAVAILABLE' | 'UNAGED_STAKE' | 'APPEAL_ALREADY_OPEN' | 'FINAL' | 'NOT_FINAL' | 'ROUND_NOT_CLOSED' | 'RESERVATION_INCONSISTENT' | 'INSUFFICIENT_RESERVE';
export type ReferenceResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: Readonly<{ code: ReferenceError }> }>;
export interface DiagnosticOnly { readonly diagnosticOnly: true; readonly economicAuthority: false; }
export const nativeReflectApply = Reflect.apply, nativeOwnKeys = Reflect.ownKeys;
export const nativeHasOwn = Object.hasOwn, nativeCreate = Object.create, nativeFreeze = Object.freeze;
export const nativeDefineProperty = Object.defineProperty, nativeGetPrototypeOf = Object.getPrototypeOf;
export const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor, nativeObjectIs = Object.is;
export const nativeObjectProto = Object.prototype, nativeArrayProto = Array.prototype;
export const nativeIsArray = Array.isArray, NativeArray = Array, NativeBigInt = BigInt, NativeNumber = Number;
export const nativeIsSafeInteger = Number.isSafeInteger, nativeCharCodeAt = String.prototype.charCodeAt;
export const NativeMap = Map, nativeMapGet = Map.prototype.get, nativeMapSet = Map.prototype.set;
export const nativeMapHas = Map.prototype.has, nativeMapForEach = Map.prototype.forEach, nativeMapClear = Map.prototype.clear;
export const NativeSet = Set, nativeSetHas = Set.prototype.has, nativeSetAdd = Set.prototype.add;
export const NativeUint8Array = Uint8Array, nativeUint8Proto = Uint8Array.prototype, nativeUint8Fill = Uint8Array.prototype.fill;
export const nativeTypedProto = nativeGetPrototypeOf(nativeUint8Proto) as object;
export const nativeTypedTag = nativeGetOwnPropertyDescriptor(nativeTypedProto, Symbol.toStringTag)!.get!;
export const nativeTypedByteLength = nativeGetOwnPropertyDescriptor(nativeTypedProto, 'byteLength')!.get!;
export const nativeTypedBuffer = nativeGetOwnPropertyDescriptor(nativeTypedProto, 'buffer')!.get!;
export const nativeTypedAt = (nativeTypedProto as { at: (index: number) => number | undefined }).at;
export const nativeTypedSet = (nativeTypedProto as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
export const nativeArrayBufferProto = ArrayBuffer.prototype;
export const nativeArrayBufferByteLength = nativeGetOwnPropertyDescriptor(nativeArrayBufferProto, 'byteLength')!.get!;
export const HEX_CHARS = '0123456789abcdef';
const NativeError = Error, nativeWeakMapGet = WeakMap.prototype.get, nativeWeakMapSet = WeakMap.prototype.set;
const NativeUint32Array = Uint32Array, nativeUint32Proto = Uint32Array.prototype;
const NativeDataView = DataView, nativeDataViewProto = DataView.prototype;
const NativeArrayBuffer = ArrayBuffer, nativeArrayBufferIsView = ArrayBuffer.isView;
const NativeMath = Math, nativeMathMin = Math.min, nativeMathFloor = Math.floor;
const nativeTypedCtor = nativeGetPrototypeOf(NativeUint8Array) as object;
const nativeTypedLength = nativeGetOwnPropertyDescriptor(nativeTypedProto, 'length')!.get!;
const nativeTypedByteOffset = nativeGetOwnPropertyDescriptor(nativeTypedProto, 'byteOffset')!.get!;
const nativeTypedSlice = (nativeTypedProto as { slice: (start?: number, end?: number) => Uint8Array }).slice;
const nativeTypedSubarray = (nativeTypedProto as { subarray: (begin?: number, end?: number) => Uint8Array }).subarray;
const nativeTypedSpecies = nativeGetOwnPropertyDescriptor(nativeTypedCtor, Symbol.species)!.get!;
const nativeArrayBufferSpecies = nativeGetOwnPropertyDescriptor(NativeArrayBuffer, Symbol.species)!.get!;
const nativeFunctionProto = Function.prototype;
const nativeHasInstance = nativeGetOwnPropertyDescriptor(nativeFunctionProto, Symbol.hasInstance)!.value;
const nativeDvGetUint32 = nativeDataViewProto.getUint32, nativeDvSetUint32 = nativeDataViewProto.setUint32;
const TYPED_SHADOW_KEYS = ['set', 'slice', 'subarray', 'fill', 'length', 'byteLength', 'byteOffset', 'buffer'] as const;
const errors = new WeakMap<object, ReferenceError>();
export function stop(code: ReferenceError = 'INVALID_INPUT'): never {
  const error = new NativeError('Arbitration reference calculation unavailable.');
  nativeReflectApply(nativeWeakMapSet, errors, [error, code]);
  throw error;
}
export const codeOf = (error: unknown): ReferenceError => typeof error === 'object' && error !== null
  ? (nativeReflectApply(nativeWeakMapGet, errors, [error]) as ReferenceError | undefined) ?? 'UNAVAILABLE'
  : 'UNAVAILABLE';
export const success = <T>(value: T): ReferenceResult<T> => nativeFreeze({ ok: true, value });
export const failure = <T = never>(code: ReferenceError): ReferenceResult<T> => nativeFreeze({ ok: false, error: nativeFreeze({ code }) });
export function result<T>(work: () => T): ReferenceResult<T> { try { return success(work()); } catch (error) { return failure(codeOf(error)); } }
export const diagnostic = <T extends object>(value: T): Readonly<T & DiagnosticOnly> => nativeFreeze({ ...value, diagnosticOnly: true, economicAuthority: false });
export function reflect<T>(read: () => T): T { try { return read(); } catch { return stop(); } }
export function defineIndex<T>(target: T[], index: number, value: T): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value; desc.enumerable = true; desc.writable = true; desc.configurable = true;
  nativeDefineProperty(target, index, desc);
}
function hasOwnVal(obj: object, key: PropertyKey, expected: unknown): boolean {
  const d = nativeGetOwnPropertyDescriptor(obj, key);
  return !!d && nativeHasOwn(d, 'value') && d.value === expected;
}
function hasOwnGet(obj: object, key: PropertyKey, expected: unknown): boolean {
  const d = nativeGetOwnPropertyDescriptor(obj, key);
  return !!d && !nativeHasOwn(d, 'value') && d.get === expected;
}
function hasNoOwnKeys(obj: object, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (nativeHasOwn(obj, keys[i]!)) return false;
  return true;
}
/** Fail closed if runtime intrinsics relied upon by @noble/hashes have been tampered with. */
export function assertHashIntrinsics(): void {
  if (
    !hasOwnVal(globalThis, 'Uint8Array', NativeUint8Array) ||
    !hasOwnVal(globalThis, 'Uint32Array', NativeUint32Array) ||
    !hasOwnVal(globalThis, 'DataView', NativeDataView) ||
    !hasOwnVal(globalThis, 'ArrayBuffer', NativeArrayBuffer) ||
    !hasOwnVal(globalThis, 'Math', NativeMath) ||
    !hasOwnVal(globalThis, 'Number', NativeNumber) ||
    !hasOwnVal(NativeMath, 'min', nativeMathMin) ||
    !hasOwnVal(NativeMath, 'floor', nativeMathFloor) ||
    !hasOwnVal(NativeArrayBuffer, 'isView', nativeArrayBufferIsView) ||
    !hasOwnVal(NativeNumber, 'isSafeInteger', nativeIsSafeInteger) ||
    nativeGetPrototypeOf(NativeUint8Array) !== nativeTypedCtor ||
    nativeGetPrototypeOf(NativeUint32Array) !== nativeTypedCtor ||
    nativeGetPrototypeOf(nativeTypedCtor) !== nativeFunctionProto ||
    !hasOwnGet(nativeTypedCtor, Symbol.species, nativeTypedSpecies) ||
    !hasOwnGet(NativeArrayBuffer, Symbol.species, nativeArrayBufferSpecies) ||
    nativeHasOwn(NativeUint8Array, Symbol.species) ||
    nativeHasOwn(NativeUint32Array, Symbol.species) ||
    nativeHasOwn(NativeUint8Array, Symbol.hasInstance) ||
    nativeHasOwn(NativeUint32Array, Symbol.hasInstance) ||
    nativeHasOwn(nativeTypedCtor, Symbol.hasInstance) ||
    nativeHasOwn(NativeArrayBuffer, Symbol.hasInstance) ||
    nativeHasOwn(NativeDataView, Symbol.hasInstance) ||
    !hasOwnVal(nativeFunctionProto, Symbol.hasInstance, nativeHasInstance) ||
    nativeGetPrototypeOf(nativeUint8Proto) !== nativeTypedProto ||
    nativeGetPrototypeOf(nativeUint32Proto) !== nativeTypedProto ||
    nativeGetPrototypeOf(nativeTypedProto) !== nativeObjectProto ||
    nativeGetPrototypeOf(nativeDataViewProto) !== nativeObjectProto ||
    nativeGetPrototypeOf(nativeArrayBufferProto) !== nativeObjectProto ||
    nativeGetPrototypeOf(nativeObjectProto) !== null ||
    !hasOwnVal(nativeTypedProto, 'set', nativeTypedSet) ||
    !hasOwnVal(nativeTypedProto, 'slice', nativeTypedSlice) ||
    !hasOwnVal(nativeTypedProto, 'subarray', nativeTypedSubarray) ||
    !hasOwnVal(nativeTypedProto, 'fill', nativeUint8Fill) ||
    !hasOwnGet(nativeTypedProto, 'length', nativeTypedLength) ||
    !hasOwnGet(nativeTypedProto, 'byteLength', nativeTypedByteLength) ||
    !hasOwnGet(nativeTypedProto, 'byteOffset', nativeTypedByteOffset) ||
    !hasOwnGet(nativeTypedProto, 'buffer', nativeTypedBuffer) ||
    !hasOwnVal(nativeUint8Proto, 'constructor', NativeUint8Array) ||
    !hasOwnVal(nativeUint8Proto, 'BYTES_PER_ELEMENT', 1) ||
    !hasOwnVal(nativeUint32Proto, 'constructor', NativeUint32Array) ||
    !hasOwnVal(nativeUint32Proto, 'BYTES_PER_ELEMENT', 4) ||
    !hasNoOwnKeys(nativeUint8Proto, TYPED_SHADOW_KEYS) ||
    !hasNoOwnKeys(nativeUint32Proto, TYPED_SHADOW_KEYS) ||
    !hasOwnVal(nativeDataViewProto, 'getUint32', nativeDvGetUint32) ||
    !hasOwnVal(nativeDataViewProto, 'setUint32', nativeDvSetUint32) ||
    !hasOwnGet(nativeArrayBufferProto, 'byteLength', nativeArrayBufferByteLength)
  ) return stop('UNAVAILABLE');
}
export function verifyDigest32(digest: unknown): Uint8Array {
  if (typeof digest !== 'object' || digest === null) return stop('UNAVAILABLE');
  try {
    if (
      nativeReflectApply(nativeTypedTag, digest, []) !== 'Uint8Array' ||
      nativeGetPrototypeOf(digest) !== nativeUint8Proto ||
      nativeReflectApply(nativeTypedByteLength, digest, []) !== 32
    ) return stop('UNAVAILABLE');
  } catch { return stop('UNAVAILABLE'); }
  return digest as Uint8Array;
}
function hasKey(keys: readonly string[], target: string): boolean {
  for (let i = 0; i < keys.length; i++) if (keys[i] === target) return true;
  return false;
}
export function data(input: unknown, required: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => nativeIsArray(input))) return stop();
  const proto = reflect(() => nativeGetPrototypeOf(input));
  if (proto !== nativeObjectProto && proto !== null) return stop();
  const keys = reflect(() => nativeOwnKeys(input));
  if (keys.length !== required.length) return stop();
  const seen: Record<string, true> = nativeCreate(null);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string' || !hasKey(required, key) || seen[key]) return stop();
    seen[key] = true;
  }
  const out = nativeCreate(null) as Record<string, unknown>;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const d = reflect(() => nativeGetOwnPropertyDescriptor(input, key));
    if (!d || !d.enumerable || !nativeHasOwn(d, 'value')) return stop();
    out[key] = d.value;
  }
  return out;
}
export function array(input: unknown, maximum: number): unknown[] {
  if (!reflect(() => nativeIsArray(input)) || reflect(() => nativeGetPrototypeOf(input)) !== nativeArrayProto) return stop();
  const lenDesc = reflect(() => nativeGetOwnPropertyDescriptor(input, 'length'));
  if (!lenDesc || !nativeHasOwn(lenDesc, 'value')) return stop();
  const size = lenDesc.value;
  if (typeof size !== 'number' || !nativeIsSafeInteger(size) || size < 0) return stop();
  if (size > maximum) return stop('LIMIT_EXCEEDED');
  if (reflect(() => nativeOwnKeys(input as object)).length !== size + 1) return stop();
  const out = new NativeArray<unknown>(size);
  for (let i = 0; i < size; i++) {
    const d = reflect(() => nativeGetOwnPropertyDescriptor(input, `${i}`));
    if (!d || !d.enumerable || !nativeHasOwn(d, 'value')) return stop();
    defineIndex(out, i, d.value);
  }
  return out;
}
export const MAX_U256 = (1n << 256n) - 1n;
export const uint = (input: unknown): bigint => typeof input === 'bigint' && input >= 0n && input <= MAX_U256 ? input : stop(typeof input === 'bigint' ? 'OVERFLOW' : 'INVALID_INPUT');
export const add = (a: bigint, b: bigint): bigint => uint(uint(a) + uint(b));
export const multiply = (a: bigint, b: bigint): bigint => uint(uint(a) * uint(b));
export const integer = (input: unknown, max: number): number => typeof input === 'number' && !nativeObjectIs(input, -0) && nativeIsSafeInteger(input) && input >= 0 && input <= max ? input : stop();
export const bool = (input: unknown): boolean => typeof input === 'boolean' ? input : stop();
export const roundOf = (input: unknown): 0 | 1 => nativeObjectIs(input, 0) || nativeObjectIs(input, 1) ? input as 0 | 1 : stop();
export const choiceOf = (input: unknown): 0 | 1 | 2 => nativeObjectIs(input, 0) || nativeObjectIs(input, 1) || nativeObjectIs(input, 2) ? input as 0 | 1 | 2 : stop();
function isLowerHex(code: number): boolean { return (code >= 48 && code <= 57) || (code >= 97 && code <= 102); }
export function hex32(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 66) return stop();
  if ((nativeReflectApply(nativeCharCodeAt, input, [0]) as number) !== 48 || (nativeReflectApply(nativeCharCodeAt, input, [1]) as number) !== 120) return stop();
  for (let i = 2; i < 66; i++) if (!isLowerHex(nativeReflectApply(nativeCharCodeAt, input, [i]) as number)) return stop();
  return input;
}
export function address(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 42) return stop();
  if ((nativeReflectApply(nativeCharCodeAt, input, [0]) as number) !== 48 || (nativeReflectApply(nativeCharCodeAt, input, [1]) as number) !== 120) return stop();
  let nonZero = false;
  for (let i = 2; i < 42; i++) {
    const c = nativeReflectApply(nativeCharCodeAt, input, [i]) as number;
    if (!isLowerHex(c)) return stop();
    if (c !== 48) nonZero = true;
  }
  return nonZero ? input : stop();
}
export interface CaseBinding { readonly chainId: bigint; readonly escrow: string; readonly tribunal: string; readonly policyHash: string; readonly tradeId: string; readonly caseId: string; }
export function bindingOf(input: unknown): CaseBinding {
  const raw = data(input, ['chainId', 'escrow', 'tribunal', 'policyHash', 'tradeId', 'caseId']), chainId = uint(raw.chainId); if (chainId === 0n) return stop();
  return nativeFreeze({ chainId, escrow: address(raw.escrow), tribunal: address(raw.tribunal), policyHash: hex32(raw.policyHash), tradeId: hex32(raw.tradeId), caseId: hex32(raw.caseId) });
}
export const sameBinding = (a: CaseBinding, b: CaseBinding): boolean =>
  a.chainId === b.chainId && a.escrow === b.escrow && a.tribunal === b.tribunal &&
  a.policyHash === b.policyHash && a.tradeId === b.tradeId && a.caseId === b.caseId;
export type ReferenceAction = 'commit' | 'reveal' | 'accept-seat' | 'appeal' | 'submit-evidence' | 'respond-evidence';
export interface ActorRequest { readonly binding: CaseBinding; readonly round: 0 | 1; readonly action: ReferenceAction; readonly actor: string; readonly jurorId: string | null; }
export interface TrustedReferencePorts {
  readonly isCurrent: () => boolean;
  /** Authoritative-clock input is supplied by trusted composition; the model performs no RPC or wall-clock fallback. */
  readonly readChainTime: () => bigint;
  readonly authenticate: (request: ActorRequest) => boolean;
}
/** Extract a port method with a single read while refusing methods inherited from Object.prototype. */
export function portMethod(ports: unknown, key: string): (...args: unknown[]) => unknown {
  if (typeof ports !== 'object' || ports === null) return stop();
  let cur: object | null = ports, found = false;
  for (let depth = 0; cur !== null && cur !== nativeObjectProto && depth < 64; depth++) {
    if (reflect(() => nativeHasOwn(cur!, key))) { found = true; break; }
    cur = reflect(() => nativeGetPrototypeOf(cur!));
  }
  if (!found) return stop();
  const fn = reflect(() => (ports as Record<string, unknown>)[key]);
  if (typeof fn !== 'function') return stop();
  return fn as (...args: unknown[]) => unknown;
}
export function scopeFor(binding: CaseBinding, input: TrustedReferencePorts) {
  if (typeof input !== 'object' || input === null) return stop();
  const isCurrentFn = portMethod(input, 'isCurrent'), readChainTimeFn = portMethod(input, 'readChainTime'), authenticateFn = portMethod(input, 'authenticate');
  let disposed = false, busy = false, lastTime = -1n;
  const check = (): void => {
    if (disposed) return stop('CANCELLED');
    let live = false;
    try { live = nativeReflectApply(isCurrentFn, input, []) === true; } catch { /* Refuse. */ }
    if (!live || disposed) { disposed = true; return stop('CANCELLED'); }
  };
  return nativeFreeze({
    run<T>(work: () => T): ReferenceResult<T> {
      if (busy) return failure('CONFLICT'); busy = true;
      try { check(); const value = work(); check(); return success(value); } catch (error) { return failure(codeOf(error)); } finally { busy = false; }
    },
    now(): bigint {
      check(); const time = uint(nativeReflectApply(readChainTimeFn, input, [])); check();
      if (time < lastTime) { disposed = true; return stop('CLOCK_REVERSED'); }
      lastTime = time; return time;
    },
    authorize(action: ReferenceAction, round: 0 | 1, actor: string, jurorId: string | null): void {
      check(); const allowed = nativeReflectApply(authenticateFn, input, [nativeFreeze({ binding, action, round, actor, jurorId })]); check();
      if (allowed !== true) return stop(action === 'appeal' || action === 'submit-evidence' || action === 'respond-evidence' ? 'NOT_PARTY' : 'NOT_SEATED');
    },
    invoke<T>(work: () => T): T { check(); const value = work(); check(); return value; },
    dispose(): void { disposed = true; },
  });
}
