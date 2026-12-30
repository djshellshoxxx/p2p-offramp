/** G23 display projection. Trusted injected services, never imported JSON, establish observations.
 * This reader grants no routing, signing, privacy-proof or economic authority. Refresh on service
 * invalidation and before display: an immutable snapshot cannot revoke itself after publication.
 */
import { TRANSPORT_CHANNELS, type CoreError, type CoreErrorCode, type CoreResult, type RecoveryAction, type RouteEvidence, type TransportChannel, type TransportMode, type RouteCoverage } from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';

/** Structurally matches the real G05 SessionTransportPolicy; inspect owns expiry/revocation. */
export interface PrivacyTransportPort {
  readonly mode: TransportMode;
  readonly generation: number;
  inspect(channel: TransportChannel): Readonly<RouteEvidence>;
}
/** Display-only configuration from the same bundled composition that uses these connections.
 * Neither an imported object nor this port establishes routing coverage or permission. */
export interface PrivacyEndpointConfiguration {
  readonly channel: Exclude<TransportChannel, 'wallet'>;
  readonly id: string;
  readonly configuredUrl: string;
  readonly connectionUrl: string | null;
}
export interface PrivacyEndpointSnapshot {
  readonly version: 1; readonly generation: number;
  readonly observedAt: number; readonly expiresAt: number;
  readonly endpoints: readonly PrivacyEndpointConfiguration[];
}
export interface PrivacyEndpointPort { readonly generation: number; read(): PrivacyEndpointSnapshot; }
export interface PrivacyEndpointOrigin {
  readonly channel: Exclude<TransportChannel, 'wallet'>; readonly id: string;
  readonly configuredOrigin: string; readonly connectionOrigin: string | null;
}
export interface PrivacyEndpointDetails {
  readonly generation: number | null; readonly observedAt: number | null; readonly expiresAt: number | null;
  readonly reason: PrivacyReason; readonly endpoints: readonly PrivacyEndpointOrigin[];
}
export type VaultPrivacyState = 'locked' | 'unlocked' | 'unavailable';
export type MessagingPrivacyState = 'authenticated-encryption' | 'unavailable' | 'unsupported';
export type ProofPrivacyState = 'available' | 'unavailable' | 'unsupported';
export interface PrivacyCapabilityObservation<State extends string> {
  readonly state: State;
  /** Same monotonic clock as the reader, milliseconds; maximum lifetime 30 seconds. */
  readonly observedAt: number;
  readonly expiresAt: number;
}
export interface PrivacyObservationSnapshot {
  readonly version: 1;
  readonly generation: number;
  readonly vault: PrivacyCapabilityObservation<VaultPrivacyState> | null;
  readonly messaging: PrivacyCapabilityObservation<MessagingPrivacyState> | null;
  readonly proof: PrivacyCapabilityObservation<ProofPrivacyState> | null;
}
/** Bundled service projection only. Wrapping user/config/plugin JSON here does not authenticate it.
 * Generation is an opaque caller-owned scope; it does not bind a trade, account or deployment.
 */
export interface PrivacyObservationPort {
  readonly generation: number;
  read(): PrivacyObservationSnapshot;
}
export type PrivacyReason = 'not-observed' | 'observed' | 'expired' | 'invalid-observation' | 'scope-changed' | 'clock-reversed' | 'policy-blocked' | 'unavailable';
export interface PrivacyIndicator<State extends string> {
  readonly state: State | 'unknown';
  readonly source: 'transport-policy' | 'local-vault' | 'messaging-provider' | 'proof-provider' | 'none';
  readonly observedAt: number | null;
  readonly expiresAt: number | null;
  readonly reason: PrivacyReason;
}
export interface PrivacyRouteIndicator extends PrivacyIndicator<RouteCoverage | 'blocked'> {
  readonly channel: TransportChannel;
  readonly selectedPolicy: TransportMode | null;
  readonly observedPolicy: TransportMode | 'unknown';
  /** Inspection time, not the underlying evidence issue time. Broker owns evidence TTL. */
  readonly observedAt: number | null;
}
export interface PrivacyView {
  readonly version: 1;
  readonly selectedPolicy: TransportMode | null;
  readonly inspectedAt: number;
  readonly scopeGeneration: number | null;
  readonly routes: readonly PrivacyRouteIndicator[];
  readonly vault: PrivacyIndicator<VaultPrivacyState>;
  readonly messaging: PrivacyIndicator<MessagingPrivacyState>;
  readonly proof: PrivacyIndicator<ProofPrivacyState>;
  readonly endpointDetails: PrivacyEndpointDetails;
  readonly publicChain: 'public-metadata-visible';
  readonly manualFiat: 'seller-attestation-not-payment-proof';
  readonly economicPreparationAllowed: false;
}
export interface PrivacyViewReader {
  /** null means no selected network policy; it never supplies observed coverage. */
  buildPrivacyView(requestedPolicy: TransportMode | null, expectedScope?: number): CoreResult<PrivacyView>;
  dispose(): void;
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
const nativeNumber = Number;
const nativeNaN = Number.NaN;
const numberIsSafeInteger = Number.isSafeInteger;
const mathFloor = Math.floor;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const NativeURL = typeof URL === 'function' ? URL : undefined;
const urlUsernameGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'username')?.get : undefined;
const urlPasswordGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'password')?.get : undefined;
const urlHostnameGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'hostname')?.get : undefined;
const urlProtocolGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'protocol')?.get : undefined;
const urlOriginGet = NativeURL ? objectGetOwnPropertyDescriptor(NativeURL.prototype, 'origin')?.get : undefined;
const nativeGlobal = globalThis;
const nativePerformance = nativeGlobal.performance;
const nativePerformanceNow = nativePerformance
  ? (objectGetPrototypeOf(nativePerformance)?.now ?? nativePerformance.now) as (() => number) | undefined
  : undefined;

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

const HEX = '0123456789abcdef';
let fallbackCorrelationSeq = 0n;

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

const CHANNELS: readonly TransportChannel[] = (() => {
  const out = new NativeArray<TransportChannel>();
  for (let i = 0; i < TRANSPORT_CHANNELS.length; i++) defineOwnData(out, i, TRANSPORT_CHANNELS[i]!);
  return objectFreeze(out);
})();

const ENDPOINT_CHANNELS = (() => {
  const s = new NativeSet<string>();
  for (let i = 0; i < CHANNELS.length; i++) {
    const ch = CHANNELS[i]!;
    if (ch !== 'wallet') reflectApply(setAdd, s, [ch]);
  }
  return s;
})();

const VAULT_STATES = new NativeSet<string>(['locked', 'unlocked', 'unavailable']);
const MESSAGING_STATES = new NativeSet<string>(['authenticated-encryption', 'unavailable', 'unsupported']);
const PROOF_STATES = new NativeSet<string>(['available', 'unavailable', 'unsupported']);
const ROUTE_COVERAGES = new NativeSet<string>(['direct', 'verified-private', 'unknown', 'unsupported']);

const ENDPOINT_ROW_KEYS: readonly string[] = makeFrozenArray(['channel', 'id', 'configuredUrl', 'connectionUrl']);
const CAPABILITY_KEYS: readonly string[] = makeFrozenArray(['state', 'observedAt', 'expiresAt']);
const OBSERVATION_SNAPSHOT_KEYS: readonly string[] = makeFrozenArray(['version', 'generation', 'vault', 'messaging', 'proof']);
const ROUTE_EVIDENCE_KEYS: readonly string[] = makeFrozenArray(['channel', 'coverage', 'adapterId', 'generation']);
const ENDPOINT_SNAPSHOT_KEYS: readonly string[] = makeFrozenArray(['version', 'generation', 'observedAt', 'expiresAt', 'endpoints']);

type PrivacyErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'CANCELLED' | 'UNAVAILABLE';
const ERROR_ACTIONS: Readonly<Record<PrivacyErrorCode, RecoveryAction>> = objectFreeze(
  Object.assign(objectCreate(null), {
    INVALID_INPUT: 'edit-input',
    UNSUPPORTED_VERSION: 'export',
    CANCELLED: 'none',
    UNAVAILABLE: 'change-provider',
  }) as Record<PrivacyErrorCode, RecoveryAction>,
);
const ERROR_MESSAGE_KEYS: Readonly<Record<PrivacyErrorCode, string>> = objectFreeze(
  Object.assign(objectCreate(null), {
    INVALID_INPUT: 'core.error.invalid_input',
    UNSUPPORTED_VERSION: 'core.error.unsupported_version',
    CANCELLED: 'core.error.cancelled',
    UNAVAILABLE: 'core.error.unavailable',
  }) as Record<PrivacyErrorCode, string>,
);

const EMPTY_ENDPOINTS: readonly PrivacyEndpointOrigin[] = objectFreeze(new NativeArray<PrivacyEndpointOrigin>());

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function nextFallbackCorrelationId(): string {
  fallbackCorrelationSeq = (fallbackCorrelationSeq + 1n) & ((1n << 64n) - 1n);
  let tail = '';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    tail += HEX[nativeNumber((fallbackCorrelationSeq >> shift) & 0xfn)]!;
  }
  return '0000000000000000' + tail;
}

function safeCoreErrorResult(code: PrivacyErrorCode): CoreResult<PrivacyView> {
  let correlationId: string | undefined;
  try {
    const created: unknown = createCoreError(code as CoreErrorCode, { operationId: createOperationId(), readOnly: true });
    if (typeof created === 'object' && created !== null && (!nativeIsProxy || !nativeIsProxy(created))) {
      const desc = objectGetOwnPropertyDescriptor(created, 'correlationId');
      if (desc && objectHasOwn(desc, 'value') && isHex32(desc.value)) correlationId = desc.value;
    }
  } catch { /* Fall back to local bounded correlation sequence. */ }
  const err: CoreError = objectFreeze({
    code,
    retryable: code === 'UNAVAILABLE',
    action: ERROR_ACTIONS[code],
    correlationId: correlationId ?? nextFallbackCorrelationId(),
    messageKey: ERROR_MESSAGE_KEYS[code],
  });
  return objectFreeze({ ok: false as const, error: err });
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
  if (!isPlainObject(input)) throw new Error();
  const ownKeys = reflectOwnKeys(input);
  if (ownKeys.length !== keys.length) throw new Error();
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value') || !objectHasOwn(desc, 'enumerable') || desc.enumerable !== true) {
      throw new Error();
    }
    out[key] = desc.value;
  }
  return out;
}

function strictTransportId(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) throw new Error();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (i === 0) {
      if (!alnum) throw new Error();
    } else if (!alnum && c !== 46 && c !== 95 && c !== 45) {
      throw new Error();
    }
  }
  return input;
}

function clockValue(value: unknown): value is number {
  return typeof value === 'number' && !objectIs(value, -0) && numberIsSafeInteger(value) && value >= 0;
}

function unknown<State extends string>(reason: PrivacyReason = 'not-observed'): PrivacyIndicator<State> {
  return objectFreeze({ state: 'unknown', source: 'none', observedAt: null, expiresAt: null, reason });
}

function unknownEndpoints(reason: PrivacyReason = 'not-observed'): PrivacyEndpointDetails {
  return objectFreeze({ generation: null, observedAt: null, expiresAt: null, reason, endpoints: EMPTY_ENDPOINTS });
}

function asciiLower(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function schemePrefixLength(input: string): number {
  let scheme = '';
  let i = 0;
  while (i < input.length && i < 6) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c === 0x3a) break; // ':'
    const lower = asciiLower(c);
    if (lower < 97 || lower > 122) return 0;
    scheme += stringFromCharCode(lower);
    i++;
  }
  if (scheme !== 'https' && scheme !== 'http' && scheme !== 'wss' && scheme !== 'ws') return 0;
  if (i + 2 >= input.length) return 0;
  if ((reflectApply(stringCharCodeAt, input, [i]) as number) !== 0x3a) return 0; // ':'
  if ((reflectApply(stringCharCodeAt, input, [i + 1]) as number) !== 0x2f) return 0; // '/'
  if ((reflectApply(stringCharCodeAt, input, [i + 2]) as number) !== 0x2f) return 0; // '/'
  return i + 3;
}

function origin(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2048) throw new Error();
  const schemeLen = schemePrefixLength(input);
  if (schemeLen === 0) throw new Error();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c <= 0x20 || c === 0x7f || c === 0x5c || c === 0x23) throw new Error();
  }
  // URL repairs extra slashes by treating a path segment as the host. Require a literal authority without '@'.
  let authEnd = schemeLen;
  while (authEnd < input.length) {
    const c = reflectApply(stringCharCodeAt, input, [authEnd]) as number;
    if (c === 0x2f || c === 0x3f) break;
    if (c === 0x40) throw new Error();
    authEnd++;
  }
  if (authEnd === schemeLen) throw new Error();
  if (!NativeURL || !urlUsernameGet || !urlPasswordGet || !urlHostnameGet || !urlProtocolGet || !urlOriginGet) throw new Error();
  const url = new NativeURL(input);
  const username = reflectApply(urlUsernameGet, url, []) as string;
  const password = reflectApply(urlPasswordGet, url, []) as string;
  if (username || password) throw new Error();
  const hostname = reflectApply(urlHostnameGet, url, []) as string;
  const protocol = reflectApply(urlProtocolGet, url, []) as string;
  const loopback = hostname === '127.0.0.1' || hostname === '[::1]' || hostname === 'localhost';
  if (protocol !== 'https:' && protocol !== 'wss:' && !((protocol === 'http:' || protocol === 'ws:') && loopback)) {
    throw new Error();
  }
  const parsedOrigin = reflectApply(urlOriginGet, url, []) as string;
  if (typeof parsedOrigin !== 'string' || parsedOrigin.length === 0 || parsedOrigin === 'null') throw new Error();
  return parsedOrigin;
}

function endpointRows(input: unknown): readonly PrivacyEndpointOrigin[] {
  if (typeof input !== 'object' || input === null) throw new Error();
  if (nativeIsProxy && nativeIsProxy(input)) throw new Error();
  if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== nativeArrayPrototype) throw new Error();
  const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
  if (!lenDesc || !objectHasOwn(lenDesc, 'value')) throw new Error();
  const count: unknown = lenDesc.value;
  if (!clockValue(count) || count > 32 || reflectOwnKeys(input).length !== count + 1) throw new Error();
  const ids = new NativeSet<string>();
  const output = new NativeArray<PrivacyEndpointOrigin>();
  for (let index = 0; index < count; index++) {
    const item = objectGetOwnPropertyDescriptor(input, '' + index);
    if (!item || !objectHasOwn(item, 'value') || !objectHasOwn(item, 'enumerable') || item.enumerable !== true) {
      throw new Error();
    }
    const raw = strictRecord(item.value, ENDPOINT_ROW_KEYS);
    if (typeof raw.channel !== 'string' || !reflectApply(setHas, ENDPOINT_CHANNELS, [raw.channel])) throw new Error();
    const channel = raw.channel as PrivacyEndpointOrigin['channel'];
    const id = strictTransportId(raw.id);
    const key = channel + ':' + id;
    if (reflectApply(setHas, ids, [key])) throw new Error();
    reflectApply(setAdd, ids, [key]);
    const configuredOrigin = origin(raw.configuredUrl);
    const connectionOrigin = raw.connectionUrl === null ? null : origin(raw.connectionUrl);
    defineOwnData(output, index, objectFreeze({ channel, id, configuredOrigin, connectionOrigin }));
  }
  return objectFreeze(output);
}

function capability<State extends string>(
  input: unknown,
  allowed: ReadonlySet<string>,
  source: PrivacyIndicator<State>['source'],
  now: number,
): PrivacyIndicator<State> {
  if (input === null) return unknown();
  try {
    const raw = strictRecord(input, CAPABILITY_KEYS);
    if (
      typeof raw.state !== 'string' ||
      !reflectApply(setHas, allowed, [raw.state]) ||
      !clockValue(raw.observedAt) ||
      !clockValue(raw.expiresAt) ||
      raw.expiresAt <= raw.observedAt ||
      raw.expiresAt - raw.observedAt > 30_000
    ) {
      return unknown('invalid-observation');
    }
    if (now >= raw.expiresAt) return unknown('expired');
    return objectFreeze({
      state: raw.state as State,
      source,
      observedAt: raw.observedAt,
      expiresAt: raw.expiresAt,
      reason: 'observed',
    });
  } catch {
    return unknown('invalid-observation');
  }
}

function mapChannels(fn: (channel: TransportChannel) => PrivacyRouteIndicator): readonly PrivacyRouteIndicator[] {
  const out = new NativeArray<PrivacyRouteIndicator>();
  for (let i = 0; i < CHANNELS.length; i++) {
    defineOwnData(out, i, fn(CHANNELS[i]!));
  }
  return objectFreeze(out);
}

export function createPrivacyViewReader(options: {
  readonly transport?: PrivacyTransportPort;
  readonly observations?: PrivacyObservationPort;
  readonly endpoints?: PrivacyEndpointPort;
  readonly monotonicNow?: () => number;
} = {}): PrivacyViewReader {
  let invalidOptions = false;
  let transport: PrivacyTransportPort | undefined;
  let observations: PrivacyObservationPort | undefined;
  let endpoints: PrivacyEndpointPort | undefined;
  let customNow: (() => number) | undefined;

  try {
    if (!isPlainObject(options)) {
      invalidOptions = true;
    } else {
      const tField = ownEnumerableData(options, 'transport');
      const oField = ownEnumerableData(options, 'observations');
      const eField = ownEnumerableData(options, 'endpoints');
      const mField = ownEnumerableData(options, 'monotonicNow');
      if (!tField.ok || !oField.ok || !eField.ok || !mField.ok) {
        invalidOptions = true;
      } else {
        if (tField.present && tField.value !== undefined) {
          if (typeof tField.value !== 'object' || tField.value === null) invalidOptions = true;
          else transport = tField.value as PrivacyTransportPort;
        }
        if (oField.present && oField.value !== undefined) {
          if (typeof oField.value !== 'object' || oField.value === null) invalidOptions = true;
          else observations = oField.value as PrivacyObservationPort;
        }
        if (eField.present && eField.value !== undefined) {
          if (typeof eField.value !== 'object' || eField.value === null) invalidOptions = true;
          else endpoints = eField.value as PrivacyEndpointPort;
        }
        if (mField.present && mField.value !== undefined) {
          if (typeof mField.value !== 'function') invalidOptions = true;
          else customNow = mField.value as () => number;
        }
      }
    }
  } catch {
    invalidOptions = true;
  }

  const now = customNow ?? (() => {
    if (!nativePerformance || !nativePerformanceNow) return nativeNaN;
    return mathFloor(reflectApply(nativePerformanceNow, nativePerformance, []) as number);
  });
  let disposed = false, lastTime = -1, clockReversed = false;

  return objectFreeze({
    buildPrivacyView(requestedPolicy: TransportMode | null, expectedScope?: number): CoreResult<PrivacyView> {
      if (disposed) return safeCoreErrorResult('CANCELLED');
      if (invalidOptions) return safeCoreErrorResult('INVALID_INPUT');
      if (
        (requestedPolicy !== null && requestedPolicy !== 'ordinary' && requestedPolicy !== 'strict') ||
        (expectedScope !== undefined && !clockValue(expectedScope))
      ) {
        return safeCoreErrorResult('INVALID_INPUT');
      }
      let time: number;
      try { time = reflectApply(now, undefined, []) as number; } catch { return safeCoreErrorResult('UNAVAILABLE'); }
      if (!clockValue(time)) return safeCoreErrorResult('INVALID_INPUT');
      if (time < lastTime) clockReversed = true;
      lastTime = time;
      let vault: PrivacyIndicator<VaultPrivacyState> = unknown();
      let messaging: PrivacyIndicator<MessagingPrivacyState> = unknown();
      let proof: PrivacyIndicator<ProofPrivacyState> = unknown();
      let scopeGeneration: number | null = null;
      let scopeChanged = false;
      if (observations && !clockReversed) {
        try {
          const before: unknown = observations.generation;
          const raw = strictRecord(observations.read(), OBSERVATION_SNAPSHOT_KEYS);
          const after: unknown = observations.generation;
          if (raw.version !== 1) return safeCoreErrorResult('UNSUPPORTED_VERSION');
          if (!clockValue(before) || !clockValue(after) || !clockValue(raw.generation)) {
            vault = unknown('invalid-observation');
            messaging = unknown('invalid-observation');
            proof = unknown('invalid-observation');
          } else if (!objectIs(before, after) || !objectIs(raw.generation, before) || (expectedScope !== undefined && !objectIs(expectedScope, before))) {
            scopeChanged = true;
          } else {
            scopeGeneration = before;
            vault = capability(raw.vault, VAULT_STATES, 'local-vault', time);
            messaging = capability(raw.messaging, MESSAGING_STATES, 'messaging-provider', time);
            proof = capability(raw.proof, PROOF_STATES, 'proof-provider', time);
          }
        } catch {
          vault = unknown('unavailable');
          messaging = unknown('unavailable');
          proof = unknown('unavailable');
        }
      } else if (expectedScope !== undefined && !observations) {
        scopeChanged = true;
      }

      const unavailableRoute = (channel: TransportChannel, reason: PrivacyReason): PrivacyRouteIndicator => objectFreeze({
        state: 'unknown',
        source: 'none',
        observedAt: null,
        expiresAt: null,
        reason,
        channel,
        selectedPolicy: requestedPolicy,
        observedPolicy: 'unknown',
      });

      let routes: readonly PrivacyRouteIndicator[] = mapChannels(channel => unavailableRoute(channel, 'not-observed'));
      let routeGeneration: number | null = null;
      let routeMode: TransportMode | null = null;
      if (transport && !clockReversed && !scopeChanged) {
        try {
          const generation: unknown = transport.generation;
          const mode: unknown = transport.mode;
          if (!clockValue(generation) || (mode !== 'ordinary' && mode !== 'strict')) throw new Error();
          routeGeneration = generation;
          routeMode = mode;
          routes = mapChannels(channel => {
            const raw = strictRecord(transport.inspect(channel), ROUTE_EVIDENCE_KEYS);
            strictTransportId(raw.adapterId);
            if (
              raw.channel !== channel ||
              !clockValue(raw.generation) ||
              !objectIs(raw.generation, generation) ||
              typeof raw.coverage !== 'string' ||
              !reflectApply(setHas, ROUTE_COVERAGES, [raw.coverage])
            ) {
              return unavailableRoute(channel, 'invalid-observation');
            }
            const coverage = raw.coverage as RouteCoverage;
            const blocked = coverage === 'direct' && (requestedPolicy === 'strict' || mode === 'strict');
            return objectFreeze({
              channel,
              selectedPolicy: requestedPolicy,
              observedPolicy: mode,
              state: blocked ? 'blocked' : coverage,
              source: 'transport-policy',
              observedAt: time,
              expiresAt: null,
              reason: blocked ? 'policy-blocked' : 'observed',
            });
          });
          if (!objectIs(transport.generation, generation) || transport.mode !== mode) {
            routes = mapChannels(channel => unavailableRoute(channel, 'scope-changed'));
          }
        } catch {
          routes = mapChannels(channel => unavailableRoute(channel, 'unavailable'));
        }
      }

      let endpointDetails = unknownEndpoints();
      let endpointGeneration: number | null = null;
      if (endpoints && !clockReversed && !scopeChanged) {
        try {
          const before: unknown = endpoints.generation;
          const raw = strictRecord(endpoints.read(), ENDPOINT_SNAPSHOT_KEYS);
          const after: unknown = endpoints.generation;
          if (
            !clockValue(before) ||
            !clockValue(after) ||
            raw.version !== 1 ||
            !clockValue(raw.generation) ||
            !objectIs(raw.generation, before) ||
            !clockValue(raw.observedAt) ||
            !clockValue(raw.expiresAt) ||
            raw.expiresAt <= raw.observedAt ||
            raw.expiresAt - raw.observedAt > 30_000
          ) {
            throw new Error();
          }
          if (!objectIs(before, after)) {
            endpointDetails = unknownEndpoints('scope-changed');
          } else {
            endpointGeneration = before;
            endpointDetails = objectFreeze({
              generation: before,
              observedAt: raw.observedAt,
              expiresAt: raw.expiresAt,
              reason: 'observed',
              endpoints: endpointRows(raw.endpoints),
            });
          }
        } catch {
          endpointDetails = unknownEndpoints('invalid-observation');
        }
      }

      // A trusted synchronous callback can invalidate another port while it is being read.
      try { if (scopeGeneration !== null && !objectIs(observations?.generation, scopeGeneration)) scopeChanged = true; } catch { scopeChanged = true; }
      if (disposed) return safeCoreErrorResult('CANCELLED');
      // Do not publish capabilities that expired, or survive a clock reversal, during callbacks.
      let completedAt: number;
      try { completedAt = reflectApply(now, undefined, []) as number; } catch { return safeCoreErrorResult('UNAVAILABLE'); }
      if (!clockValue(completedAt)) return safeCoreErrorResult('INVALID_INPUT');
      if (completedAt < lastTime) clockReversed = true;
      lastTime = completedAt;
      // Even injected clock callbacks may synchronously dispose or invalidate service scope.
      try { if (scopeGeneration !== null && !objectIs(observations?.generation, scopeGeneration)) scopeChanged = true; } catch { scopeChanged = true; }
      try {
        if (routeGeneration !== null && (!objectIs(transport?.generation, routeGeneration) || transport?.mode !== routeMode)) {
          routes = mapChannels(channel => unavailableRoute(channel, 'scope-changed'));
        }
      } catch {
        routes = mapChannels(channel => unavailableRoute(channel, 'unavailable'));
      }
      try { if (endpointGeneration !== null && !objectIs(endpoints?.generation, endpointGeneration)) endpointDetails = unknownEndpoints('scope-changed'); }
      catch { endpointDetails = unknownEndpoints('unavailable'); }
      if (disposed) return safeCoreErrorResult('CANCELLED');
      // Providers may inspect after the initial reader timestamp. Compare their issue time with
      // completion, never falsely reject a legitimate inspection one clock tick into this read.
      if (vault.observedAt !== null && vault.observedAt > completedAt) vault = unknown('invalid-observation');
      if (messaging.observedAt !== null && messaging.observedAt > completedAt) messaging = unknown('invalid-observation');
      if (proof.observedAt !== null && proof.observedAt > completedAt) proof = unknown('invalid-observation');
      if (vault.expiresAt !== null && completedAt >= vault.expiresAt) vault = unknown('expired');
      if (messaging.expiresAt !== null && completedAt >= messaging.expiresAt) messaging = unknown('expired');
      if (proof.expiresAt !== null && completedAt >= proof.expiresAt) proof = unknown('expired');
      if (endpointDetails.observedAt !== null && endpointDetails.observedAt > completedAt) endpointDetails = unknownEndpoints('invalid-observation');
      if (endpointDetails.expiresAt !== null && completedAt >= endpointDetails.expiresAt) endpointDetails = unknownEndpoints('expired');
      if (clockReversed || scopeChanged) {
        const reason = clockReversed ? 'clock-reversed' : 'scope-changed';
        vault = unknown(reason);
        messaging = unknown(reason);
        proof = unknown(reason);
        scopeGeneration = null;
        routes = mapChannels(channel => unavailableRoute(channel, reason));
        endpointDetails = unknownEndpoints(reason);
      }
      const value: PrivacyView = objectFreeze({
        version: 1,
        selectedPolicy: requestedPolicy,
        inspectedAt: time,
        scopeGeneration,
        routes,
        vault,
        messaging,
        proof,
        endpointDetails,
        publicChain: 'public-metadata-visible',
        manualFiat: 'seller-attestation-not-payment-proof',
        economicPreparationAllowed: false,
      });
      return objectFreeze({ ok: true, value });
    },
    dispose(): void { disposed = true; },
  });
}
