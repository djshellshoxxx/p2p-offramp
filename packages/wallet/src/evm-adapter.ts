/**
 * Partial G10 EVM (EIP-1193) wallet adapter: explicit connect and G16 typed-terms signing only. TEST-ONLY:
 * not exported or bundled, no startup discovery/prompt, and no transaction submission (submit needs the G12
 * journal plus an approved escrow deployment). Wallet identity/branding is never trusted; every signature is
 * verified offline against the session account before it is returned.
 *
 * Deviation: G10 sketches signTerms(session, encodedTerms: Uint8Array). EVM EIP-712 wallets require the
 * structured typed data, so this adapter takes the structured G16 terms and builds that exact typed data.
 */
import { createCoreError, createOperationId, type CoreErrorCode, type CoreResult, type RegistryService } from '../../domain/index.ts';
import { evmTermsHash, snapshotEvmDomain, snapshotEvmTerms, verifyEoaSignature, type EvmDomainInput, type EvmTermsInput } from './evm-terms.ts';
import { intentData } from '../../schemas/index.ts';
import { peerAcceptanceHash, snapshotPeerAcceptance, type PeerAcceptanceV1 } from './evm-peer-acceptance.ts';

export interface Eip1193Provider {
  request(args: { readonly method: string; readonly params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}
export interface WalletSession {
  readonly providerId: string; readonly chain: 'evm'; readonly networkId: string; readonly account: string; readonly generation: number;
  readonly capabilities: Readonly<{ signTerms: boolean; sendTransaction: boolean; signTransaction: boolean }>;
}
export type WalletEvent = { readonly kind: 'invalidated'; readonly generation: number; readonly reason: 'accounts-changed' | 'chain-changed' | 'disconnected' | 'provider-lost' };

const reflectApply = Reflect.apply;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const numberIsSafeInteger = Number.isSafeInteger;
const bigIntToString = NativeBigInt.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const arrayIteratorSymbol: typeof Symbol.iterator = Symbol.iterator;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setClear = NativeSet.prototype.clear;
const setValues = NativeSet.prototype.values;
const setIteratorNext = (objectGetPrototypeOf(new NativeSet().values()) as { next: (this: Iterator<unknown>) => IteratorResult<unknown> }).next;

const NativeAbortSignal = typeof AbortSignal === 'function' ? AbortSignal : undefined;
const abortSignalPrototype = NativeAbortSignal ? NativeAbortSignal.prototype : undefined;
const abortSignalAny = NativeAbortSignal && typeof NativeAbortSignal.any === 'function' ? NativeAbortSignal.any : undefined;
let abortSignalAbortedGet: ((this: AbortSignal) => boolean) | undefined;
if (abortSignalPrototype) {
  let proto: unknown = abortSignalPrototype;
  while (typeof proto === 'object' && proto !== null) {
    const desc = objectGetOwnPropertyDescriptor(proto, 'aborted');
    if (desc && typeof desc.get === 'function') {
      abortSignalAbortedGet = desc.get as (this: AbortSignal) => boolean;
      break;
    }
    proto = objectGetPrototypeOf(proto);
  }
}

const HEX_LOWER: readonly string[] = objectFreeze([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
]);

/** Define an own indexed array element without invoking Array.prototype / Object.prototype setters. */
function setIndex<T>(arr: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(arr, index, desc);
}

function readOwnValue(input: unknown, key: PropertyKey): { readonly found: boolean; readonly value: unknown } {
  try {
    if (typeof input !== 'object' || input === null) return { found: false, value: undefined };
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || !objectHasOwn(desc, 'value')) return { found: false, value: undefined };
    return { found: true, value: desc.value };
  } catch {
    return { found: false, value: undefined };
  }
}

function snapshotSetValues<T>(set: Set<T>): T[] {
  const out: T[] = new NativeArray();
  let count = 0;
  const iter = reflectApply(setValues, set, []);
  while (true) {
    const step = reflectApply(setIteratorNext, iter, []);
    if (step.done) break;
    setIndex(out, count++, step.value as T);
  }
  return out;
}

function rpcArgs(method: string, params?: readonly unknown[]): { readonly method: string; readonly params?: readonly unknown[] } {
  const obj = objectCreate(null) as { method: string; params?: readonly unknown[] };
  obj.method = method;
  if (params !== undefined) obj.params = params;
  return objectFreeze(obj);
}

const failure = (code: CoreErrorCode): CoreResult<never> =>
  objectFreeze({ ok: false as const, error: createCoreError(code, { operationId: createOperationId(), readOnly: false }) });

type IsolatedSignalResult =
  | { readonly ok: true; readonly signal: AbortSignal | undefined }
  | { readonly ok: false; readonly result: CoreResult<never> };

/**
 * Validates and isolates an optional caller AbortSignal via captured AbortSignal.any(iterable) using a
 * null-prototype single-element iterable (immune to %ArrayIteratorPrototype%.next, Array.prototype[Symbol.iterator],
 * and Object.prototype.{done,value}). Rejects Proxies and spoofed prototypes while preserving shadowed native signals.
 */
function isolateSignal(signal: unknown): IsolatedSignalResult {
  if (signal === undefined) return { ok: true, signal: undefined };
  if (typeof signal !== 'object' || signal === null || !NativeAbortSignal || !abortSignalPrototype || !abortSignalAny || !abortSignalAbortedGet) {
    return { ok: false, result: failure('INVALID_INPUT') };
  }
  try {
    let consumed = false;
    let done = false;
    const stepYield = objectCreate(null) as IteratorYieldResult<AbortSignal>;
    stepYield.done = false;
    stepYield.value = signal as AbortSignal;
    const stepDone = objectCreate(null) as IteratorReturnResult<undefined>;
    stepDone.done = true;
    stepDone.value = undefined;
    const iterator = objectCreate(null) as Iterator<AbortSignal>;
    iterator.next = (): IteratorResult<AbortSignal> => {
      if (done) return stepDone;
      done = true;
      consumed = true;
      return stepYield;
    };
    const iterable = objectCreate(null) as Iterable<AbortSignal>;
    iterable[arrayIteratorSymbol] = () => iterator;
    const wrapped = reflectApply(abortSignalAny, NativeAbortSignal, [iterable]);
    if (!consumed || objectGetPrototypeOf(signal) !== abortSignalPrototype || objectGetPrototypeOf(wrapped) !== abortSignalPrototype) {
      return { ok: false, result: failure('INVALID_INPUT') };
    }
    if (reflectApply(abortSignalAbortedGet, wrapped, []) === true || reflectApply(abortSignalAbortedGet, signal as AbortSignal, []) === true) {
      return { ok: false, result: failure('CANCELLED') };
    }
    return { ok: true, signal: wrapped };
  } catch {
    return { ok: false, result: failure('INVALID_INPUT') };
  }
}

function isAborted(isolated: AbortSignal | undefined): boolean {
  if (isolated === undefined || !abortSignalAbortedGet) return false;
  try {
    return reflectApply(abortSignalAbortedGet, isolated, []) === true;
  } catch {
    return false;
  }
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/** Pure ASCII non-zero EVM 20-byte address validator returning canonical lowercase 0x... (no regex/toLowerCase). */
function account(input: unknown): string | null {
  if (typeof input !== 'string' || input.length !== 42) return null;
  if (reflectApply(stringCharCodeAt, input, [0]) !== 48 || reflectApply(stringCharCodeAt, input, [1]) !== 120) return null;
  let out = '0x';
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const nib = hexNibble(reflectApply(stringCharCodeAt, input, [i]));
    if (nib < 0) return null;
    if (nib !== 0) allZero = false;
    out += HEX_LOWER[nib]!;
  }
  return allZero ? null : out;
}

/** Pure ASCII EIP-1193 hex chainId parser (0x + 1..16 hex chars, nonzero) returning canonical decimal string. */
function parseHexChainId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const len = input.length;
  if (len < 3 || len > 18) return null;
  if (reflectApply(stringCharCodeAt, input, [0]) !== 48) return null;
  const second = reflectApply(stringCharCodeAt, input, [1]);
  if (second !== 120 && second !== 88) return null;
  let acc = 0n;
  for (let i = 2; i < len; i++) {
    const nib = hexNibble(reflectApply(stringCharCodeAt, input, [i]));
    if (nib < 0) return null;
    acc = (acc << 4n) | NativeBigInt(nib);
  }
  if (acc === 0n) return null;
  return reflectApply(bigIntToString, acc, [10]);
}

/** Pure ASCII 65-byte hex signature decoder (0x + 130 hex chars; zero regex/slice/match/Uint8Array.from/parseInt). */
function decodeHexSignature65(raw: unknown): Uint8Array | null {
  if (typeof raw !== 'string' || raw.length !== 132) return null;
  if (reflectApply(stringCharCodeAt, raw, [0]) !== 48) return null;
  const second = reflectApply(stringCharCodeAt, raw, [1]);
  if (second !== 120 && second !== 88) return null;
  const bytes = new NativeUint8Array(65);
  for (let i = 0; i < 65; i++) {
    const hi = hexNibble(reflectApply(stringCharCodeAt, raw, [2 + i * 2]));
    const lo = hexNibble(reflectApply(stringCharCodeAt, raw, [3 + i * 2]));
    if (hi < 0 || lo < 0) return null;
    bytes[i] = (hi << 4) | lo;
  }
  return bytes;
}

function selectedAccount(input: unknown): string | null {
  try {
    if (!arrayIsArray(input)) return null;
    const descriptor = objectGetOwnPropertyDescriptor(input, '0');
    return descriptor && objectHasOwn(descriptor, 'value') ? account(descriptor.value) : null;
  } catch { return null; }
}

type ProviderHandlers = {
  readonly entries: [string, (...args: unknown[]) => void][];
  readonly remove: (event: string, handler: (...args: unknown[]) => void) => void;
};

/** Only an EIP-1193 numeric code is read via own data descriptor; messages/data from the provider are never copied. */
function providerCode(error: unknown): number | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined;
    const descriptor = objectGetOwnPropertyDescriptor(error, 'code');
    return descriptor && objectHasOwn(descriptor, 'value') && typeof descriptor.value === 'number' ? descriptor.value : undefined;
  } catch { return undefined; }
}

type ErrorMapMode = 'none' | 'connect' | 'sign';
function mapProviderError(error: unknown, mode: ErrorMapMode): CoreErrorCode {
  if (mode === 'none') return 'UNAVAILABLE';
  const code = providerCode(error);
  if (code === 4001) return 'USER_REJECTED';
  if (mode === 'sign' && code === 4200) return 'UNSUPPORTED_PROVIDER';
  if (code === 4100) return 'UNAUTHORIZED';
  return 'UNAVAILABLE';
}

function jsonQuote(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c === 34) out += '\\"';
    else if (c === 92) out += '\\\\';
    else if (c < 32) {
      out += '\\u00' + HEX_LOWER[(c >>> 4) & 0x0f]! + HEX_LOWER[c & 0x0f]!;
    } else {
      out += stringFromCharCode(c);
    }
  }
  return out + '"';
}

const EIP712_DOMAIN_TYPE_JSON =
  '{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],';
const TRADE_TERMS_TYPE_JSON =
  '"TradeTerms":[{"name":"v","type":"uint8"},{"name":"orderId","type":"bytes32"},{"name":"revision","type":"uint64"},{"name":"networkId","type":"string"},{"name":"deploymentId","type":"string"},{"name":"seller","type":"address"},{"name":"buyer","type":"address"},{"name":"assetKind","type":"uint8"},{"name":"asset","type":"address"},{"name":"amountBaseUnits","type":"uint256"},{"name":"privateAgreementHash","type":"bytes32"},{"name":"capabilitiesHash","type":"bytes32"},{"name":"sellerNonce","type":"bytes32"},{"name":"acceptBeforeSeconds","type":"uint64"},{"name":"escrowExpirySeconds","type":"uint64"},{"name":"mode","type":"uint8"}]}';
const PEER_ACCEPTANCE_TYPE_JSON =
  '"PeerAcceptance":[{"name":"v","type":"uint8"},{"name":"termsHash","type":"bytes32"},{"name":"role","type":"uint8"},{"name":"account","type":"address"},{"name":"ownMessagingKey","type":"bytes32"},{"name":"counterpartyMessagingKey","type":"bytes32"},{"name":"notAfterSeconds","type":"uint64"}]}';

/** Pure canonical EIP-712 JSON builder for TradeTerms (immune to Object.prototype.toJSON, String.prototype.toJSON, and Array.prototype.map). */
function buildTradeTermsTypedData(stableDomain: Readonly<EvmDomainInput>, stableTerms: Readonly<EvmTermsInput>): string {
  const assetKindNum = stableTerms.assetKind === 'native' ? '0' : '1';
  return '{"types":' + EIP712_DOMAIN_TYPE_JSON + TRADE_TERMS_TYPE_JSON
    + ',"primaryType":"TradeTerms"'
    + ',"domain":{"name":"P2POfframp","version":"1","chainId":' + jsonQuote(stableDomain.chainId)
    + ',"verifyingContract":' + jsonQuote(stableDomain.verifyingContract) + '}'
    + ',"message":{'
    + '"acceptBeforeSeconds":' + jsonQuote(stableTerms.acceptBeforeSeconds)
    + ',"amountBaseUnits":' + jsonQuote(stableTerms.amountBaseUnits)
    + ',"asset":' + jsonQuote(stableTerms.asset)
    + ',"assetKind":' + assetKindNum
    + ',"buyer":' + jsonQuote(stableTerms.buyer)
    + ',"capabilitiesHash":' + jsonQuote('0x' + stableTerms.capabilitiesHash)
    + ',"deploymentId":' + jsonQuote(stableTerms.deploymentId)
    + ',"escrowExpirySeconds":' + jsonQuote(stableTerms.escrowExpirySeconds)
    + ',"networkId":' + jsonQuote(stableTerms.networkId)
    + ',"orderId":' + jsonQuote('0x' + stableTerms.orderId)
    + ',"privateAgreementHash":' + jsonQuote('0x' + stableTerms.privateAgreementHash)
    + ',"revision":' + jsonQuote(stableTerms.revision)
    + ',"seller":' + jsonQuote(stableTerms.seller)
    + ',"sellerNonce":' + jsonQuote('0x' + stableTerms.sellerNonce)
    + ',"v":1,"mode":0}}';
}

/** Pure canonical EIP-712 JSON builder for PeerAcceptance (immune to Object.prototype.toJSON, String.prototype.toJSON, and Array.prototype.map). */
function buildPeerAcceptanceTypedData(stableDomain: Readonly<EvmDomainInput>, binding: Readonly<PeerAcceptanceV1>): string {
  const roleNum = binding.role === 'seller' ? '0' : '1';
  return '{"types":' + EIP712_DOMAIN_TYPE_JSON + PEER_ACCEPTANCE_TYPE_JSON
    + ',"primaryType":"PeerAcceptance"'
    + ',"domain":{"name":"P2POfframp","version":"1","chainId":' + jsonQuote(stableDomain.chainId)
    + ',"verifyingContract":' + jsonQuote(stableDomain.verifyingContract) + '}'
    + ',"message":{'
    + '"v":1'
    + ',"termsHash":' + jsonQuote('0x' + binding.termsHash)
    + ',"role":' + roleNum
    + ',"account":' + jsonQuote(binding.account)
    + ',"ownMessagingKey":' + jsonQuote('0x' + binding.ownMessagingKey)
    + ',"counterpartyMessagingKey":' + jsonQuote('0x' + binding.counterpartyMessagingKey)
    + ',"notAfterSeconds":' + jsonQuote(binding.notAfterSeconds) + '}}';
}

/** Local inputs for a D1 Option B binding. Domain, termsHash and account are never caller-supplied: they are
 * derived from the adapter's registry, the terms and the session. nowSeconds is the caller's trusted clock. */
export interface PeerAcceptanceSigningRequest {
  readonly role: 'seller' | 'buyer'; readonly ownMessagingKey: string; readonly counterpartyMessagingKey: string;
  readonly notAfterSeconds: string; readonly nowSeconds: string;
}
/** With the same role's signTerms signature this is exactly the CandidateEoaPeerProof
 * { binding, termsSignature, bindingSignature } that verifyEoaPeerAcceptance(domain, terms, ...) accepts. */
export interface SignedPeerAcceptance {
  readonly domain: Readonly<EvmDomainInput>; readonly termsHash: string; readonly binding: Readonly<PeerAcceptanceV1>;
  readonly bindingHash: string; readonly bindingSignature: Uint8Array;
}
const PEER_REQUEST_FIELDS = objectFreeze(['role', 'ownMessagingKey', 'counterpartyMessagingKey', 'notAfterSeconds', 'nowSeconds'] as const);
const U64 = (1n << 64n) - 1n;

function seconds(value: unknown): bigint | null {
  if (typeof value !== 'string') return null;
  const len = value.length;
  if (len === 0 || len > 20) return null;
  const first = reflectApply(stringCharCodeAt, value, [0]);
  if (len === 1) return first >= 48 && first <= 57 ? NativeBigInt(first - 48) : null;
  if (first < 49 || first > 57) return null;
  let acc = NativeBigInt(first - 48);
  for (let i = 1; i < len; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]);
    if (c < 48 || c > 57) return null;
    acc = acc * 10n + NativeBigInt(c - 48);
  }
  return acc <= U64 ? acc : null;
}

interface NetworkSnapshot {
  readonly id: string;
  readonly chainIdentity: string;
  readonly assets: unknown;
}

interface DeploymentSnapshot {
  readonly address: string;
  readonly supportedAssetIds: unknown;
}

/** Single-read own-data snapshot of a registry EVM network entry (immune to prototype inheritance & getters). */
function snapshotNetwork(registry: RegistryService, networkId: string): NetworkSnapshot | null {
  try {
    const raw: unknown = registry.network(networkId);
    const idRes = readOwnValue(raw, 'id');
    const chainRes = readOwnValue(raw, 'chain');
    const chainIdRes = readOwnValue(raw, 'chainIdentity');
    const assetsRes = readOwnValue(raw, 'assets');
    if (!idRes.found || typeof idRes.value !== 'string' || idRes.value.length === 0) return null;
    if (!chainRes.found || chainRes.value !== 'evm') return null;
    if (!chainIdRes.found || typeof chainIdRes.value !== 'string' || chainIdRes.value.length === 0) return null;
    const out = objectCreate(null) as { id: string; chainIdentity: string; assets: unknown };
    out.id = idRes.value;
    out.chainIdentity = chainIdRes.value;
    out.assets = assetsRes.found ? assetsRes.value : undefined;
    return objectFreeze(out);
  } catch {
    return null;
  }
}

/** Single-read own-data snapshot of a protocol-v1 non-upgradeable EVM deployment entry. */
function snapshotDeployment(registry: RegistryService, networkId: string, deploymentId: string): DeploymentSnapshot | null {
  try {
    const raw: unknown = registry.deployment(networkId, deploymentId);
    const protoVerRes = readOwnValue(raw, 'protocolVersion');
    const runtimeRes = readOwnValue(raw, 'runtime');
    const addrRes = readOwnValue(raw, 'address');
    const assetIdsRes = readOwnValue(raw, 'supportedAssetIds');
    if (!protoVerRes.found || protoVerRes.value !== 1) return null;
    if (!runtimeRes.found || typeof runtimeRes.value !== 'object' || runtimeRes.value === null) return null;
    const kindRes = readOwnValue(runtimeRes.value, 'kind');
    const upgRes = readOwnValue(runtimeRes.value, 'upgradeable');
    if (!kindRes.found || kindRes.value !== 'evm-code' || !upgRes.found || upgRes.value !== false) return null;
    if (!addrRes.found || typeof addrRes.value !== 'string' || addrRes.value.length === 0) return null;
    if (!assetIdsRes.found) return null;
    const out = objectCreate(null) as { address: string; supportedAssetIds: unknown };
    out.address = addrRes.value;
    out.supportedAssetIds = assetIdsRes.value;
    return objectFreeze(out);
  } catch {
    return null;
  }
}

/** Strict own-data-descriptor asset allowlist check (immune to sparse arrays, missing id, Array.prototype[0], and Object.prototype). */
function findSupportedAsset(
  assets: unknown,
  supportedAssetIds: unknown,
  assetKind: 'native' | 'erc20',
  assetAddress: string,
): boolean {
  try {
    if (!arrayIsArray(assets) || !arrayIsArray(supportedAssetIds)) return false;
    const assetsLenRes = readOwnValue(assets, 'length');
    const idsLenRes = readOwnValue(supportedAssetIds, 'length');
    if (!assetsLenRes.found || typeof assetsLenRes.value !== 'number' || !numberIsSafeInteger(assetsLenRes.value) || assetsLenRes.value < 0) return false;
    if (!idsLenRes.found || typeof idsLenRes.value !== 'number' || !numberIsSafeInteger(idsLenRes.value) || idsLenRes.value < 0) return false;
    let matchedId: string | null = null;
    for (let i = 0; i < assetsLenRes.value; i++) {
      const elemRes = readOwnValue(assets, i);
      if (!elemRes.found) continue;
      const entry = elemRes.value;
      const idRes = readOwnValue(entry, 'id');
      const kindRes = readOwnValue(entry, 'kind');
      if (!idRes.found || typeof idRes.value !== 'string' || idRes.value.length === 0 || !kindRes.found) continue;
      if (assetKind === 'native') {
        if (kindRes.value === 'native') { matchedId = idRes.value; break; }
      } else {
        const addrRes = readOwnValue(entry, 'address');
        if (kindRes.value === 'erc20' && addrRes.found && addrRes.value === assetAddress) {
          matchedId = idRes.value;
          break;
        }
      }
    }
    if (matchedId === null) return false;
    for (let i = 0; i < idsLenRes.value; i++) {
      const sidRes = readOwnValue(supportedAssetIds, i);
      if (sidRes.found && typeof sidRes.value === 'string' && sidRes.value === matchedId) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class EvmWalletAdapter {
  readonly #provider: Eip1193Provider;
  readonly #providerId: string;
  readonly #registry: RegistryService;
  #session: WalletSession | null = null;
  #generation = 0;
  #disposed = false;
  #signing = false;
  readonly #listeners = new NativeSet<(event: WalletEvent) => void>();
  #handlers: ProviderHandlers | null = null;
  constructor(provider: Eip1193Provider, providerId: string, registry: RegistryService) {
    this.#provider = provider; this.#providerId = providerId; this.#registry = registry;
  }
  #invalidate(reason: WalletEvent['reason']): void {
    if (this.#session === null && reason !== 'provider-lost') { this.#generation++; return; }
    this.#generation++; this.#session = null;
    const event = objectFreeze({ kind: 'invalidated' as const, generation: this.#generation, reason });
    const listeners = snapshotSetValues(this.#listeners);
    for (let i = 0; i < listeners.length; i++) {
      try { listeners[i]!(event); } catch { /* one observer cannot block invalidation */ }
    }
  }
  async #callProvider(
    args: { readonly method: string; readonly params?: readonly unknown[] },
    guard: () => CoreResult<never> | null,
    errorMode: ErrorMapMode,
  ): Promise<CoreResult<unknown>> {
    const beforeGet = guard();
    if (beforeGet) return beforeGet;
    let request: unknown;
    try {
      request = this.#provider.request;
    } catch (error) {
      const beforeMap = guard();
      if (beforeMap) return beforeMap;
      const mapped = mapProviderError(error, errorMode);
      return guard() ?? failure(mapped);
    }
    const afterGet = guard();
    if (afterGet) return afterGet;
    if (typeof request !== 'function') return failure('UNSUPPORTED_PROVIDER');
    try {
      const value: unknown = await reflectApply(request as Eip1193Provider['request'], this.#provider, [args]);
      const afterCall = guard();
      if (afterCall) return afterCall;
      return objectFreeze({ ok: true as const, value });
    } catch (error) {
      const beforeMap = guard();
      if (beforeMap) return beforeMap;
      const mapped = mapProviderError(error, errorMode);
      return guard() ?? failure(mapped);
    }
  }
  /** Explicit user action only. A newly connected account always needs new consent; nothing is restored. */
  async connect(networkId: string, signal?: AbortSignal): Promise<CoreResult<WalletSession>> {
    if (this.#disposed) return failure('LOCKED');
    const sig = isolateSignal(signal);
    if (!sig.ok) return sig.result;
    const isolatedSignal = sig.signal;
    if (typeof networkId !== 'string' || typeof this.#provider !== 'object' || this.#provider === null
      || typeof this.#providerId !== 'string' || this.#providerId.length === 0
      || typeof this.#registry !== 'object' || this.#registry === null) {
      return failure('UNSUPPORTED_PROVIDER');
    }
    const network = snapshotNetwork(this.#registry, networkId);
    if (!network || network.id !== networkId) return failure('UNSUPPORTED_PROVIDER');
    if (this.#generation >= MAX_SAFE_INTEGER - 1) return failure('LIMIT_EXCEEDED');
    const generation = ++this.#generation; this.#session = null;
    const guard = (): CoreResult<never> | null =>
      isAborted(isolatedSignal) ? failure('CANCELLED') : (this.#disposed || generation !== this.#generation) ? failure('CONFLICT') : null;
    let handlers: ProviderHandlers | null = null, connected = false;
    try {
      // Detach any prior connection listeners first so reconnect failure never leaks old listeners.
      this.#detach();
      const afterDetach = guard();
      if (afterDetach) return afterDetach;
      const on = this.#provider.on;
      const afterOnGet = guard();
      if (afterOnGet) return afterOnGet;
      const remove = this.#provider.removeListener;
      const afterRemoveGet = guard();
      if (afterRemoveGet) return afterRemoveGet;
      if (typeof on !== 'function' || typeof remove !== 'function') return failure('UNSUPPORTED_PROVIDER');
      // Each connection owns unique callbacks, so a late old attempt cannot detach its replacement.
      const entries: [string, (...args: unknown[]) => void][] = new NativeArray();
      const group = objectCreate(null) as { entries: [string, (...args: unknown[]) => void][]; remove: (event: string, handler: (...args: unknown[]) => void) => void };
      group.entries = entries;
      group.remove = (event, handler) => { reflectApply(remove, this.#provider, [event, handler]); };
      const bindSpec = [
        ['accountsChanged', 'accounts-changed'],
        ['chainChanged', 'chain-changed'],
        ['disconnect', 'disconnected'],
      ] as const;
      handlers = group; this.#handlers = group;
      for (let i = 0; i < bindSpec.length; i++) {
        const eventName = bindSpec[i]![0];
        const reason = bindSpec[i]![1];
        const handler = (): void => { if (this.#handlers === group) this.#invalidate(reason); };
        const pair: [string, (...args: unknown[]) => void] = [eventName, handler];
        // Record entry right before invoking `on` so an attempt that registers before throwing/disposing is detached,
        // without over-detaching subsequent unattempted events.
        setIndex(entries, i, pair);
        reflectApply(on, this.#provider, [eventName, handler]);
        const afterBind = guard();
        if (afterBind) return afterBind;
        if (this.#handlers !== group) return failure('CONFLICT');
      }
      const accountsRes = await this.#callProvider(rpcArgs('eth_requestAccounts'), guard, 'connect');
      if (!accountsRes.ok) return accountsRes;
      const selected = selectedAccount(accountsRes.value);
      const afterSelect = guard();
      if (afterSelect) return afterSelect;
      if (!selected) return failure('UNAUTHORIZED');
      const chainRes = await this.#callProvider(rpcArgs('eth_chainId'), guard, 'connect');
      if (!chainRes.ok) return chainRes;
      const chainId = parseHexChainId(chainRes.value);
      if (chainId !== network.chainIdentity) return failure('WRONG_CHAIN');
      this.#session = objectFreeze({
        providerId: this.#providerId, chain: 'evm' as const, networkId, account: selected, generation,
        capabilities: objectFreeze({ signTerms: true, sendTransaction: false, signTransaction: false }),
      });
      connected = true;
      return objectFreeze({ ok: true as const, value: this.#session });
    } catch (error) {
      const beforeMap = guard();
      if (beforeMap) return beforeMap;
      const mapped = mapProviderError(error, 'connect');
      return guard() ?? failure(mapped);
    } finally { if (!connected && handlers) this.#detach(handlers); }
  }
  inspect(): WalletSession | null { return this.#session; }
  #current(session: WalletSession): boolean {
    return !this.#disposed && this.#session !== null && this.#session === session && session.generation === this.#generation;
  }
  /** Hold the physical prompt slot until the provider settles, including after cancellation or disconnect. */
  async #authorize<T>(session: WalletSession, signal: AbortSignal | undefined, work: (isolatedSignal: AbortSignal | undefined) => Promise<CoreResult<T>>): Promise<CoreResult<T>> {
    if (!this.#current(session)) return failure('LOCKED');
    const sig = isolateSignal(signal);
    if (!sig.ok) return sig.result;
    const isolatedSignal = sig.signal;
    if (this.#signing) return failure('CONFLICT');
    this.#signing = true;
    try {
      const result = await work(isolatedSignal);
      // This is the last continuation the adapter owns. A session change can run after a nested identity
      // check resolves and before this continuation publishes its signature. Preserve already-failed results.
      if (!result.ok) return result;
      if (isAborted(isolatedSignal)) return failure('CANCELLED');
      if (!this.#current(session)) return failure('LOCKED');
      return result;
    }
    finally { this.#signing = false; }
  }
  /** Providers can omit change events while their approval UI is open. Re-read identity before returning authority. */
  async #afterSignature(session: WalletSession, chainIdentity: string, isolatedSignal: AbortSignal | undefined): Promise<CoreResult<void>> {
    const guard = (): CoreResult<never> | null => isAborted(isolatedSignal) ? failure('CANCELLED') : !this.#current(session) ? failure('LOCKED') : null;
    const accountsRes = await this.#callProvider(rpcArgs('eth_accounts'), guard, 'none');
    if (!accountsRes.ok) return accountsRes;
    const selected = selectedAccount(accountsRes.value);
    const afterSelection = guard(); if (afterSelection) return afterSelection;
    if (selected !== session.account) { this.#invalidate('accounts-changed'); return failure('LOCKED'); }
    const chainRes = await this.#callProvider(rpcArgs('eth_chainId'), guard, 'none');
    if (!chainRes.ok) return chainRes;
    const chainId = parseHexChainId(chainRes.value);
    if (chainId !== chainIdentity) { this.#invalidate('chain-changed'); return failure('WRONG_CHAIN'); }
    return objectFreeze({ ok: true as const, value: undefined });
  }
  /**
   * G16 acceptance signature for `role`. Preflight binds the terms to the registry and session; the wallet is
   * asked exactly once via eth_signTypedData_v4 (never personal_sign/eth_sign), and the returned r||s||v is
   * verified offline before it is returned. Returns the 65 signature bytes.
   */
  signTerms(session: WalletSession, domain: EvmDomainInput, terms: EvmTermsInput, role: 'seller' | 'buyer', signal?: AbortSignal): Promise<CoreResult<Uint8Array>> {
    return this.#authorize(session, signal, isolated => this.#signTerms(session, domain, terms, role, isolated));
  }
  async #signTerms(session: WalletSession, domain: EvmDomainInput, terms: EvmTermsInput, role: 'seller' | 'buyer', isolatedSignal: AbortSignal | undefined): Promise<CoreResult<Uint8Array>> {
    if (!this.#current(session)) return failure('LOCKED');
    if (isAborted(isolatedSignal)) return failure('CANCELLED');
    if (role !== 'seller' && role !== 'buyer') return failure('INVALID_INPUT');
    let stableDomain: Readonly<EvmDomainInput>, stableTerms: Readonly<EvmTermsInput>, digest: string;
    try {
      // Snapshot caller-owned data before the first await. These exact frozen primitives drive registry
      // preflight, the digest and the typed-data JSON shown to the wallet.
      stableDomain = snapshotEvmDomain(domain);
      stableTerms = snapshotEvmTerms(terms);
      digest = evmTermsHash(stableDomain, stableTerms);
    } catch { return failure('INVALID_INPUT'); }
    const network = snapshotNetwork(this.#registry, stableTerms.networkId);
    const deployment = snapshotDeployment(this.#registry, stableTerms.networkId, stableTerms.deploymentId);
    if (!network || !deployment || network.id !== session.networkId) return failure('UNSUPPORTED_PROVIDER');
    if (stableDomain.chainId !== network.chainIdentity || stableDomain.verifyingContract !== deployment.address) return failure('WRONG_CHAIN');
    if (!findSupportedAsset(network.assets, deployment.supportedAssetIds, stableTerms.assetKind, stableTerms.asset)) {
      return failure('UNSUPPORTED_PROVIDER');
    }
    if ((role === 'seller' ? stableTerms.seller : stableTerms.buyer) !== session.account) return failure('UNAUTHORIZED');
    const expectedChainId = stableDomain.chainId;
    const generation = session.generation;
    const guard = (): CoreResult<never> | null =>
      isAborted(isolatedSignal) ? failure('CANCELLED') : (!this.#current(session) || generation !== this.#generation) ? failure('LOCKED') : null;
    // Re-query immediately before the prompt: a changed account/chain must never reach the wallet.
    const accountsRes = await this.#callProvider(rpcArgs('eth_accounts'), guard, 'none');
    if (!accountsRes.ok) return accountsRes;
    const selected = selectedAccount(accountsRes.value);
    const afterSelect = guard();
    if (afterSelect) return afterSelect;
    if (selected !== session.account) { this.#invalidate('accounts-changed'); return failure('LOCKED'); }
    const chainRes = await this.#callProvider(rpcArgs('eth_chainId'), guard, 'none');
    if (!chainRes.ok) return chainRes;
    const chainId = parseHexChainId(chainRes.value);
    if (chainId !== expectedChainId) { this.#invalidate('chain-changed'); return failure('WRONG_CHAIN'); }
    const typedData = buildTradeTermsTypedData(stableDomain, stableTerms);
    const signParams: unknown[] = new NativeArray(2);
    setIndex(signParams, 0, session.account);
    setIndex(signParams, 1, typedData);
    objectFreeze(signParams);
    // No downgrade: an unsupported typed-data method fails closed rather than trying another signing method.
    const signRes = await this.#callProvider(rpcArgs('eth_signTypedData_v4', signParams), guard, 'sign');
    if (!signRes.ok) return signRes;
    const signature = decodeHexSignature65(signRes.value);
    if (!signature) return failure('INTEGRITY_FAILURE');
    try { if (verifyEoaSignature(digest, signature, session.account) !== true) return failure('INTEGRITY_FAILURE'); }
    catch { return failure('INTEGRITY_FAILURE'); }
    const rechecked = await this.#afterSignature(session, expectedChainId, isolatedSignal);
    if (!rechecked.ok) return rechecked;
    return objectFreeze({ ok: true as const, value: signature });
  }
  /**
   * D1 Option B candidate PeerAcceptance binding for `role`, modelled on signTerms. The EIP-712 domain is rebuilt
   * from this adapter's registry deployment for terms.networkId/deploymentId (never from caller fields); termsHash
   * is computed here; account must be terms[role] and the session account. Refuses equal or invalid messaging keys
   * and an effective deadline min(notAfterSeconds, acceptBeforeSeconds) at or before nowSeconds. Re-checks
   * account/chain/generation before and after the single eth_signTypedData_v4 prompt, and verifies the returned
   * signature offline (65 bytes, v 27/28, low-s, recovers to the account) before returning it.
   */
  signPeerAcceptance(session: WalletSession, terms: EvmTermsInput, request: PeerAcceptanceSigningRequest,
    signal?: AbortSignal): Promise<CoreResult<Readonly<SignedPeerAcceptance>>> {
    return this.#authorize(session, signal, isolated => this.#signPeerAcceptance(session, terms, request, isolated));
  }
  async #signPeerAcceptance(session: WalletSession, terms: EvmTermsInput, request: PeerAcceptanceSigningRequest,
    isolatedSignal: AbortSignal | undefined): Promise<CoreResult<Readonly<SignedPeerAcceptance>>> {
    if (!this.#current(session)) return failure('LOCKED');
    if (isAborted(isolatedSignal)) return failure('CANCELLED');
    let stableTerms: Readonly<EvmTermsInput>, raw: Record<string, unknown>;
    try {
      // Snapshot caller-owned data before the first await; no foreign getters are invoked.
      stableTerms = snapshotEvmTerms(terms);
      raw = intentData(request, PEER_REQUEST_FIELDS);
    } catch { return failure('INVALID_INPUT'); }
    const role = raw.role, now = seconds(raw.nowSeconds);
    if ((role !== 'seller' && role !== 'buyer') || now === null) return failure('INVALID_INPUT');
    const network = snapshotNetwork(this.#registry, stableTerms.networkId);
    const deployment = snapshotDeployment(this.#registry, stableTerms.networkId, stableTerms.deploymentId);
    if (!network || !deployment || network.id !== session.networkId) return failure('UNSUPPORTED_PROVIDER');
    if (!findSupportedAsset(network.assets, deployment.supportedAssetIds, stableTerms.assetKind, stableTerms.asset)) {
      return failure('UNSUPPORTED_PROVIDER');
    }
    let domain: Readonly<EvmDomainInput>, termsHash: string, binding: Readonly<PeerAcceptanceV1>, bindingHash: string, typedData: string;
    try {
      domain = snapshotEvmDomain({ chainId: network.chainIdentity, verifyingContract: deployment.address });
      termsHash = evmTermsHash(domain, stableTerms);
      binding = snapshotPeerAcceptance({ v: 1, termsHash, role, account: stableTerms[role], ownMessagingKey: raw.ownMessagingKey,
        counterpartyMessagingKey: raw.counterpartyMessagingKey, notAfterSeconds: raw.notAfterSeconds });
      bindingHash = peerAcceptanceHash(domain, binding);
      typedData = buildPeerAcceptanceTypedData(domain, binding);
    } catch { return failure('INVALID_INPUT'); }
    if (binding.account !== session.account) return failure('UNAUTHORIZED');
    const acceptBefore = NativeBigInt(stableTerms.acceptBeforeSeconds), notAfter = NativeBigInt(binding.notAfterSeconds);
    if (now >= (notAfter < acceptBefore ? notAfter : acceptBefore)) return failure('EXPIRED');
    const expectedChainId = domain.chainId;
    const generation = session.generation;
    const guard = (): CoreResult<never> | null =>
      isAborted(isolatedSignal) ? failure('CANCELLED') : (!this.#current(session) || generation !== this.#generation) ? failure('LOCKED') : null;
    // Re-query immediately before the prompt: a changed account/chain must never reach the wallet.
    const accountsRes = await this.#callProvider(rpcArgs('eth_accounts'), guard, 'none');
    if (!accountsRes.ok) return accountsRes;
    const selected = selectedAccount(accountsRes.value);
    const afterSelect = guard();
    if (afterSelect) return afterSelect;
    if (selected !== session.account) { this.#invalidate('accounts-changed'); return failure('LOCKED'); }
    const chainRes = await this.#callProvider(rpcArgs('eth_chainId'), guard, 'none');
    if (!chainRes.ok) return chainRes;
    const chainId = parseHexChainId(chainRes.value);
    if (chainId !== expectedChainId) { this.#invalidate('chain-changed'); return failure('WRONG_CHAIN'); }
    const signParams: unknown[] = new NativeArray(2);
    setIndex(signParams, 0, session.account);
    setIndex(signParams, 1, typedData);
    objectFreeze(signParams);
    // No downgrade: an unsupported typed-data method fails closed rather than trying another signing method.
    const signRes = await this.#callProvider(rpcArgs('eth_signTypedData_v4', signParams), guard, 'sign');
    if (!signRes.ok) return signRes;
    const bindingSignature = decodeHexSignature65(signRes.value);
    if (!bindingSignature) return failure('INTEGRITY_FAILURE');
    try { if (verifyEoaSignature(bindingHash, bindingSignature, session.account) !== true) return failure('INTEGRITY_FAILURE'); }
    catch { return failure('INTEGRITY_FAILURE'); }
    const rechecked = await this.#afterSignature(session, expectedChainId, isolatedSignal);
    if (!rechecked.ok) return rechecked;
    return objectFreeze({ ok: true as const, value: objectFreeze({ domain, termsHash, binding, bindingHash, bindingSignature }) });
  }
  subscribe(listener: (event: WalletEvent) => void): () => void {
    if (typeof listener !== 'function' || this.#disposed) return () => undefined;
    reflectApply(setAdd, this.#listeners, [listener]);
    return () => { reflectApply(setDelete, this.#listeners, [listener]); };
  }
  async disconnect(): Promise<void> {
    if (this.#disposed) return;
    this.#detach();
    this.#invalidate('disconnected');
  }
  #detach(group: ProviderHandlers | null = this.#handlers): void {
    if (!group) return;
    if (this.#handlers === group) this.#handlers = null;
    const entries = group.entries;
    for (let i = 0; i < entries.length; i++) {
      const pair = entries[i]!;
      try { group.remove(pair[0], pair[1]); } catch { /* provider-specific */ }
    }
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true; this.#detach(); this.#session = null; this.#generation++;
    reflectApply(setClear, this.#listeners, []);
  }
}
