/** G05 bounded data projections. Parsing data never issues routing evidence or consent. */
export const TRANSPORT_CHANNELS = Object.freeze(['rpc', 'relay', 'map', 'proof', 'update', 'wallet'] as const);
export type TransportChannel = typeof TRANSPORT_CHANNELS[number];
export type AppTransportChannel = Exclude<TransportChannel, 'wallet'>;
export type TransportMode = 'ordinary' | 'strict';
export type RouteCoverage = 'direct' | 'verified-private' | 'unknown' | 'unsupported';
export type RouteError = 'INVALID_ENDPOINT' | 'ROUTE_UNAVAILABLE' | 'POLICY_BLOCKED' | 'CANCELLED' | 'LIMIT_EXCEEDED' | 'TIMEOUT';
export type TransportResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RouteError };
export interface RequestPolicy { readonly channel: AppTransportChannel; readonly endpointId: string; readonly method: 'read' | 'publish'; }
export interface RouteEvidence { readonly channel: TransportChannel; readonly coverage: RouteCoverage; readonly adapterId: string; readonly generation: number; }
export interface RegisteredTransportEndpoint { readonly id: string; readonly channel: AppTransportChannel; readonly url: string; readonly adapterId: string; readonly methods: readonly ('read' | 'publish')[]; }
/** An internal projection of a trusted connection capability, not a signed registry wire format. */
export interface TransportEvidenceProjection { readonly channel: TransportChannel; readonly coverage: RouteCoverage; readonly adapterId: string; readonly expiresAt: number | null; }
export interface TransportGrantProjection { readonly version: 1; readonly request: RequestPolicy; readonly endpoint: RegisteredTransportEndpoint; readonly evidence: TransportEvidenceProjection; readonly directConsent: boolean; }
export class TransportValidationError extends Error {
  readonly code = 'INVALID_ENDPOINT';
  constructor() { super('Invalid transport policy input.'); this.name = 'TransportValidationError'; }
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
const numberIsSafeInteger = Number.isSafeInteger;
const stringCharCodeAt = String.prototype.charCodeAt;
const NativeURL = typeof URL === 'function' ? URL : undefined;
const urlProtocolGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'protocol')?.get : undefined;
const urlUsernameGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'username')?.get : undefined;
const urlPasswordGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'password')?.get : undefined;
const urlHashGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'hash')?.get : undefined;
const urlHrefGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'href')?.get : undefined;
const NativeTransportValidationError = TransportValidationError;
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

const CHANNEL_SET = new NativeSet<string>(['rpc', 'relay', 'map', 'proof', 'update', 'wallet']);
const REQUEST_KEYS: readonly string[] = makeFrozenArray(['channel', 'endpointId', 'method']);
const EVIDENCE_KEYS: readonly string[] = makeFrozenArray(['channel', 'coverage', 'adapterId', 'expiresAt']);
const ENDPOINT_KEYS: readonly string[] = makeFrozenArray(['id', 'channel', 'url', 'adapterId', 'methods']);
const GRANT_KEYS: readonly string[] = makeFrozenArray(['version', 'request', 'endpoint', 'evidence', 'directConsent']);

function fail(): never { throw new NativeTransportValidationError(); }

function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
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
      const desc = objectGetOwnPropertyDescriptor(input, key);
      if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
        return fail();
      }
      output[key] = desc.value;
    }
    return output;
  } catch { return fail(); }
}

export function transportId(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return fail();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (i === 0) {
      if (!alnum) return fail();
    } else if (!alnum && c !== 46 && c !== 95 && c !== 45) {
      return fail();
    }
  }
  return input;
}

export function transportChannel(input: unknown): TransportChannel {
  if (typeof input !== 'string' || !reflectApply(setHas, CHANNEL_SET, [input])) return fail();
  return input as TransportChannel;
}

function appChannel(input: unknown): AppTransportChannel {
  const channel = transportChannel(input);
  if (channel === 'wallet') return fail();
  return channel;
}

function method(input: unknown): 'read' | 'publish' {
  if (input !== 'read' && input !== 'publish') return fail();
  return input;
}

export function parseTransportRequest(input: unknown): RequestPolicy {
  const raw = object(input, REQUEST_KEYS);
  return objectFreeze({ channel: appChannel(raw.channel), endpointId: transportId(raw.endpointId), method: method(raw.method) });
}

export function parseTransportEvidence(input: unknown): TransportEvidenceProjection {
  const raw = object(input, EVIDENCE_KEYS);
  if (raw.coverage !== 'direct' && raw.coverage !== 'verified-private' && raw.coverage !== 'unknown' && raw.coverage !== 'unsupported') return fail();
  if (raw.coverage === 'direct' || raw.coverage === 'verified-private') {
    if (typeof raw.expiresAt !== 'number' || !numberIsSafeInteger(raw.expiresAt) || raw.expiresAt <= 0) return fail();
  } else if (raw.expiresAt !== null) return fail();
  return objectFreeze({
    channel: transportChannel(raw.channel),
    coverage: raw.coverage,
    adapterId: transportId(raw.adapterId),
    expiresAt: raw.expiresAt as number | null,
  });
}

function endpoint(input: unknown): RegisteredTransportEndpoint {
  const raw = object(input, ENDPOINT_KEYS);
  if (typeof raw.url !== 'string' || raw.url.length > 2048) return fail();
  for (let i = 0; i < raw.url.length; i++) {
    const c = reflectApply(stringCharCodeAt, raw.url, [i]) as number;
    if (c <= 0x20 || c === 0x7f || c === 0x23) return fail();
  }
  if (!NativeURL || !urlProtocolGet || !urlUsernameGet || !urlPasswordGet || !urlHashGet || !urlHrefGet) return fail();
  let url: URL;
  try { url = new NativeURL(raw.url); } catch { return fail(); }
  const protocol = reflectApply(urlProtocolGet, url, []) as string;
  const username = reflectApply(urlUsernameGet, url, []) as string;
  const password = reflectApply(urlPasswordGet, url, []) as string;
  const hash = reflectApply(urlHashGet, url, []) as string;
  if ((protocol !== 'https:' && protocol !== 'wss:') || username || password || hash) return fail();
  const href = reflectApply(urlHrefGet, url, []) as string;

  const methods = new NativeArray<'read' | 'publish'>();
  try {
    const rawMethods = raw.methods;
    if (typeof rawMethods !== 'object' || rawMethods === null) return fail();
    if (nativeIsProxy && nativeIsProxy(rawMethods)) return fail();
    if (!arrayIsArray(rawMethods) || objectGetPrototypeOf(rawMethods) !== nativeArrayPrototype) return fail();
    const lenDesc = objectGetOwnPropertyDescriptor(rawMethods, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return fail();
    const count: unknown = lenDesc.value;
    if (typeof count !== 'number' || objectIs(count, -0) || !numberIsSafeInteger(count) || count < 1 || count > 2) return fail();
    if (reflectOwnKeys(rawMethods).length !== count + 1) return fail();
    let seenRead = false;
    let seenPublish = false;
    for (let index = 0; index < count; index++) {
      const desc = objectGetOwnPropertyDescriptor(rawMethods, '' + index);
      if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) return fail();
      const parsed = method(desc.value);
      if (parsed === 'read') {
        if (seenRead) return fail();
        seenRead = true;
      } else {
        if (seenPublish) return fail();
        seenPublish = true;
      }
      defineOwnData(methods, index, parsed);
    }
  } catch { return fail(); }

  return objectFreeze({
    id: transportId(raw.id),
    channel: appChannel(raw.channel),
    url: href,
    adapterId: transportId(raw.adapterId),
    methods: objectFreeze(methods),
  });
}

export function parseTransportGrant(input: unknown): TransportGrantProjection {
  const raw = object(input, GRANT_KEYS);
  if (raw.version !== 1 || typeof raw.directConsent !== 'boolean') return fail();
  const request = parseTransportRequest(raw.request);
  const destination = endpoint(raw.endpoint);
  const evidence = parseTransportEvidence(raw.evidence);
  let methodAllowed = false;
  for (let i = 0; i < destination.methods.length; i++) {
    if (destination.methods[i] === request.method) {
      methodAllowed = true;
      break;
    }
  }
  if (
    destination.channel !== evidence.channel ||
    destination.adapterId !== evidence.adapterId ||
    request.channel !== destination.channel ||
    request.endpointId !== destination.id ||
    !methodAllowed
  ) {
    return fail();
  }
  return objectFreeze({ version: 1, request, endpoint: destination, evidence, directConsent: raw.directConsent });
}
