/**
 * G11 v1 chain/asset/deployment registry: strict structural parsing only. Parsing is not authentication
 * (the caller must first match the exact bytes to a G15-signed digest) and never contacts a chain or RPC.
 * No network, asset, deployment or endpoint is approved by this module.
 */
import { ValidationError } from './vault.ts';

const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeInt8Array = Int8Array;
const NativeSet = Set;
const NativeURL = typeof URL === 'function' ? URL : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;
const jsonParse = JSON.parse;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const bigIntToString = NativeBigInt.prototype.toString;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;

// Genuine view facts bypass caller-owned byteLength accessors; proxy receivers fail closed.
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const viewByteLength = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const viewBuffer = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number, start?: number, end?: number) => unknown }).fill;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const urlPrototype: object | undefined = (() => {
  let proto: unknown = NativeURL?.prototype;
  while (typeof proto === 'object' && proto !== null && !objectGetOwnPropertyDescriptor(proto, 'href')) {
    proto = objectGetPrototypeOf(proto);
  }
  return typeof proto === 'object' && proto !== null ? proto : (typeof NativeURL?.prototype === 'object' && NativeURL.prototype !== null ? NativeURL.prototype : undefined);
})();
const urlHrefGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'href')?.get : undefined;
const urlProtocolGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'protocol')?.get : undefined;
const urlHostnameGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'hostname')?.get : undefined;
const urlUsernameGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'username')?.get : undefined;
const urlPasswordGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'password')?.get : undefined;
const urlSearchGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'search')?.get : undefined;
const urlHashGet = urlPrototype ? objectGetOwnPropertyDescriptor(urlPrototype, 'hash')?.get : undefined;
const textDecoderDecode = NativeTextDecoder?.prototype?.decode;
const strictUtf8Decoder = (() => {
  if (!NativeTextDecoder) return undefined;
  const opts = objectCreate(null) as { fatal: boolean; ignoreBOM: boolean };
  opts.fatal = true;
  opts.ignoreBOM = true;
  return new NativeTextDecoder('utf-8', opts);
})();

export const MAX_REGISTRY_BYTES = 1024 * 1024;
export const MAX_NETWORKS = 32;
export const MAX_ENDPOINTS = 8;
export const MAX_ASSETS = 64;
export const MAX_DEPLOYMENTS = 16;

export interface AssetV1 {
  readonly id: string; readonly kind: 'native' | 'erc20' | 'spl'; readonly address: string | null;
  readonly decimals: number; readonly transferPolicy: 'exact-transfer';
}
export type RuntimeIdentityV1 = { readonly kind: 'evm-code'; readonly keccak256: string; readonly upgradeable: false } |
  { readonly kind: 'solana-program'; readonly programDataSha256: string; readonly upgradeAuthority: null };
export interface DeploymentV1 {
  readonly id: string; readonly address: string; readonly protocolVersion: 1; readonly artifactSha256: string;
  readonly runtime: RuntimeIdentityV1; readonly supportedAssetIds: readonly string[];
}
export interface EndpointV1 { readonly id: string; readonly url: string; }
export interface NetworkV1 {
  readonly id: string; readonly chain: 'evm' | 'solana'; readonly chainIdentity: string; readonly genesisHash: string;
  readonly endpoints: readonly EndpointV1[];
  readonly finality: { readonly kind: 'evm-finalized-tag' } | { readonly kind: 'solana-commitment'; readonly commitment: 'finalized' };
  readonly assets: readonly AssetV1[]; readonly deployments: readonly DeploymentV1[];
  readonly environment: 'local' | 'testnet' | 'mainnet';
}
export interface RegistryV1 { readonly version: 1; readonly releaseId: string; readonly networks: readonly NetworkV1[]; }

const fail = (code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED' = 'INVALID_INPUT'): never => { throw new ValidationError(code); };

const ASSET_KEYS = objectFreeze(['id', 'kind', 'address', 'decimals', 'transferPolicy'] as const);
const DEPLOYMENT_KEYS = objectFreeze(['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'] as const);
const EVM_RUNTIME_KEYS = objectFreeze(['kind', 'keccak256', 'upgradeable'] as const);
const SOL_RUNTIME_KEYS = objectFreeze(['kind', 'programDataSha256', 'upgradeAuthority'] as const);
const NETWORK_KEYS = objectFreeze(['id', 'chain', 'chainIdentity', 'genesisHash', 'endpoints', 'finality', 'assets', 'deployments', 'environment'] as const);
const EVM_FINALITY_KEYS = objectFreeze(['kind'] as const);
const SOL_FINALITY_KEYS = objectFreeze(['kind', 'commitment'] as const);
const ENDPOINT_KEYS = objectFreeze(['id', 'url'] as const);
const TOP_KEYS = objectFreeze(['version', 'releaseId', 'networks'] as const);

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const table = new NativeInt8Array(128);
  for (let i = 0; i < 128; i++) table[i] = -1;
  for (let i = 0; i < BASE58.length; i++) table[reflectApply(stringCharCodeAt, BASE58, [i]) as number] = i;
  return table;
})();

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function isJsonWs(code: number): boolean {
  return code === 9 || code === 10 || code === 13 || code === 32;
}

function isLowerHexChar(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = reflectApply(stringCharCodeAt, value, [++i]) as number;
      if (next < 0xdc00 || next > 0xdfff) return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Bounded JSON subset parser: objects, arrays, strings, non-negative safe integers, true/false/null. Duplicate keys reject. */
class RegistryJsonParser {
  #index = 0;
  #nodes = 0;
  readonly #source: string;
  readonly #len: number;
  constructor(source: string) { this.#source = source; this.#len = source.length; }
  #charCode(pos: number): number {
    return pos < this.#len ? (reflectApply(stringCharCodeAt, this.#source, [pos]) as number) : -1;
  }
  #ws(): void {
    while (this.#index < this.#len && isJsonWs(this.#charCode(this.#index))) this.#index++;
  }
  #string(): string {
    const start = this.#index++;
    for (;;) {
      if (this.#index >= this.#len) return fail();
      const c = this.#charCode(this.#index++);
      if (c === 92) { // '\\'
        if (this.#index >= this.#len) return fail();
        this.#index++;
      } else if (c === 34) { // '"'
        try {
          const decoded: unknown = jsonParse(reflectApply(stringSlice, this.#source, [start, this.#index]) as string);
          if (typeof decoded !== 'string' || hasLoneSurrogate(decoded)) return fail();
          return decoded;
        } catch { return fail(); }
      }
    }
  }
  #literal(word: string, value: unknown): unknown {
    if (this.#index + word.length > this.#len) return fail();
    for (let i = 0; i < word.length; i++) {
      if (this.#charCode(this.#index + i) !== (reflectApply(stringCharCodeAt, word, [i]) as number)) return fail();
    }
    this.#index += word.length;
    return value;
  }
  #value(depth: number): unknown {
    // Six levels suffice for v1 (registry > networks > network > deployments > deployment > runtime).
    if (depth > 6 || ++this.#nodes > 50_000) return fail();
    this.#ws();
    const c = this.#charCode(this.#index);
    if (c === 34) return this.#string(); // '"'
    if (c === 116) return this.#literal('true', true); // 't'
    if (c === 102) return this.#literal('false', false); // 'f'
    if (c === 110) return this.#literal('null', null); // 'n'
    if (c === 91) { // '['
      this.#index++; this.#ws(); const items: unknown[] = []; let count = 0;
      if (this.#charCode(this.#index) === 93) { this.#index++; return items; } // ']'
      for (;;) {
        defineDataElement(items, count++, this.#value(depth + 1)); this.#ws();
        const separator = this.#charCode(this.#index++);
        if (separator === 93) return items; // ']'
        if (separator !== 44 || count >= 256) return fail(); // ','
      }
    }
    if (c === 123) { // '{'
      this.#index++; this.#ws();
      const value: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
      if (this.#charCode(this.#index) === 125) { this.#index++; return value; } // '}'
      for (let count = 0; ; count++) {
        this.#ws(); if (this.#charCode(this.#index) !== 34 || count >= 32) return fail();
        const key = this.#string();
        if (objectHasOwn(value, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return fail();
        this.#ws(); if (this.#charCode(this.#index++) !== 58) return fail(); // ':'
        value[key] = this.#value(depth + 1); this.#ws();
        const separator = this.#charCode(this.#index++);
        if (separator === 125) return value; // '}'
        if (separator !== 44) return fail(); // ','
      }
    }
    const start = this.#index;
    while (this.#index < this.#len) {
      const d = this.#charCode(this.#index);
      if (d < 48 || d > 57) break;
      this.#index++;
    }
    const digitLen = this.#index - start;
    if (digitLen < 1 || digitLen > 16) return fail();
    if (digitLen > 1 && this.#charCode(start) === 48) return fail();
    const parsed = NativeNumber(reflectApply(stringSlice, this.#source, [start, this.#index]) as string);
    if (!numberIsSafeInteger(parsed)) return fail();
    return parsed;
  }
  parse(): unknown { const value = this.#value(0); this.#ws(); if (this.#index !== this.#len) fail(); return value; }
}

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
  const actual = reflectOwnKeys(input);
  if (actual.length !== keys.length) return fail();
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== 'string' || !hasKey(keys, key)) return fail();
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return fail();
  }
  return input as Record<string, unknown>;
}

function list(input: unknown, maximum: number): unknown[] {
  if (!arrayIsArray(input)) return fail();
  if (input.length > maximum) return fail('LIMIT_EXCEEDED');
  return input;
}

// Maintainer data-contract choices (G11 leaves exact encodings to implementation; recorded in the handoff):
// IDs are ASCII [A-Za-z0-9._-], start alphanumeric, 1..64, and never contain path separators or "..".
function id(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return fail();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!isAlnum(first)) return fail();
  let prevDot = false;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c === 46) {
      if (prevDot) return fail();
      prevDot = true;
    } else if (isAlnum(c) || c === 95 || c === 45) {
      prevDot = false;
    } else {
      return fail();
    }
  }
  return input;
}

function hex64(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) return fail();
  for (let i = 0; i < 64; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return fail();
  }
  return input;
}

// EVM addresses are canonical lowercase hex; EIP-55 mixed case is rejected rather than normalized.
function evmAddress(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 42 ||
      (reflectApply(stringCharCodeAt, input, [0]) as number) !== 48 ||
      (reflectApply(stringCharCodeAt, input, [1]) as number) !== 120) return fail();
  let allZero = true;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!isLowerHexChar(c)) return fail();
    if (c !== 48) allZero = false;
  }
  if (allZero) return fail();
  return input;
}

function isCanonicalPositiveDecimal20(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return false;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function isLowerHexHash64Prefixed(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 66 ||
      (reflectApply(stringCharCodeAt, input, [0]) as number) !== 48 ||
      (reflectApply(stringCharCodeAt, input, [1]) as number) !== 120) return false;
  for (let i = 2; i < 66; i++) {
    if (!isLowerHexChar(reflectApply(stringCharCodeAt, input, [i]) as number)) return false;
  }
  return true;
}

/** Canonical Solana base58 public key: decodes to exactly 32 bytes with no non-canonical leading zeros. */
function solanaKey(input: unknown): string {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return fail();
  let value = 0n;
  let leadingOnes = 0;
  let countingLeading = true;
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (code >= 128) return fail();
    const digit = BASE58_MAP[code]!;
    if (digit < 0) return fail();
    if (countingLeading) {
      if (code === 49) leadingOnes++;
      else countingLeading = false;
    }
    value = value * 58n + NativeBigInt(digit);
  }
  const bytes = value === 0n ? 0 : (((reflectApply(bigIntToString, value, [16]) as string).length + 1) >> 1);
  if (leadingOnes + bytes !== 32) return fail();
  return input;
}

function unique(values: readonly string[]): void {
  const seen = new NativeSet<string>();
  for (let i = 0; i < values.length; i++) reflectApply(setAdd, seen, [values[i]!]);
  if ((reflectApply(setSizeGet, seen, []) as number) !== values.length) fail();
}

function containsForbiddenUrlChar(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c === 35 || c === 63) return true; // '#', '?'
  }
  return false;
}

/**
 * Credential-bearing or ambiguous URLs are rejected, not logged. HTTPS only; plain HTTP only for loopback in a
 * network labeled `local`. Query strings are rejected because RPC providers commonly carry API keys there; a
 * key embedded in a path segment cannot be detected and remains a documented residual.
 */
function endpointUrl(input: unknown, environment: NetworkV1['environment']): string {
  if (typeof input !== 'string' || input.length > 2048 || containsForbiddenUrlChar(input)) return fail();
  if (!NativeURL || !urlHrefGet || !urlProtocolGet || !urlHostnameGet || !urlUsernameGet || !urlPasswordGet || !urlSearchGet || !urlHashGet) return fail();
  let url: URL;
  try { url = new NativeURL(input); } catch { return fail(); }
  const href = reflectApply(urlHrefGet, url, []) as string;
  const protocol = reflectApply(urlProtocolGet, url, []) as string;
  const hostname = reflectApply(urlHostnameGet, url, []) as string;
  const username = reflectApply(urlUsernameGet, url, []) as string;
  const password = reflectApply(urlPasswordGet, url, []) as string;
  const search = reflectApply(urlSearchGet, url, []) as string;
  const hash = reflectApply(urlHashGet, url, []) as string;
  if (username || password || hash || search || href !== input) return fail();
  const loopback = hostname === '127.0.0.1' || hostname === '[::1]' || hostname === 'localhost';
  if (protocol === 'https:') return input;
  if (protocol === 'http:' && loopback && environment === 'local') return input;
  return fail();
}

function asset(input: unknown, chain: NetworkV1['chain']): AssetV1 {
  const raw = exact(input, ASSET_KEYS);
  const kind = raw.kind;
  if (kind !== 'native' && !(kind === 'erc20' && chain === 'evm') && !(kind === 'spl' && chain === 'solana')) return fail();
  const address = kind === 'native' ? (raw.address === null ? null : fail()) : chain === 'evm' ? evmAddress(raw.address) : solanaKey(raw.address);
  if (typeof raw.decimals !== 'number' || !numberIsSafeInteger(raw.decimals) || objectIs(raw.decimals, -0) || raw.decimals < 0 || raw.decimals > 38) return fail();
  if (raw.transferPolicy !== 'exact-transfer') return fail();
  return objectFreeze({ id: id(raw.id), kind, address, decimals: raw.decimals, transferPolicy: 'exact-transfer' });
}

function deployment(input: unknown, chain: NetworkV1['chain'], assetIds: ReadonlySet<string>): DeploymentV1 {
  const raw = exact(input, DEPLOYMENT_KEYS);
  if (raw.protocolVersion !== 1) return fail('UNSUPPORTED_VERSION');
  let runtime: RuntimeIdentityV1;
  const kind = typeof raw.runtime === 'object' && raw.runtime !== null && !arrayIsArray(raw.runtime) && objectHasOwn(raw.runtime, 'kind')
    ? (raw.runtime as Record<string, unknown>).kind : undefined;
  if (chain === 'evm' && kind === 'evm-code') {
    const value = exact(raw.runtime, EVM_RUNTIME_KEYS);
    // Core v1 rejects mutable proxies/upgradeable contracts; a future profile needs separate policy.
    if (value.upgradeable !== false) return fail();
    runtime = objectFreeze({ kind: 'evm-code', keccak256: hex64(value.keccak256), upgradeable: false });
  } else if (chain === 'solana' && kind === 'solana-program') {
    const value = exact(raw.runtime, SOL_RUNTIME_KEYS);
    if (value.upgradeAuthority !== null) return fail();
    runtime = objectFreeze({ kind: 'solana-program', programDataSha256: hex64(value.programDataSha256), upgradeAuthority: null });
  } else return fail();
  const rawSupported = list(raw.supportedAssetIds, MAX_ASSETS);
  const supported: string[] = [];
  for (let i = 0; i < rawSupported.length; i++) defineDataElement(supported, i, id(rawSupported[i]));
  unique(supported);
  if (supported.length === 0) return fail();
  for (let i = 0; i < supported.length; i++) {
    if (!(reflectApply(setHas, assetIds, [supported[i]!]) as boolean)) return fail();
  }
  return objectFreeze({ id: id(raw.id), address: chain === 'evm' ? evmAddress(raw.address) : solanaKey(raw.address), protocolVersion: 1,
    artifactSha256: hex64(raw.artifactSha256), runtime, supportedAssetIds: objectFreeze(supported) });
}

function network(input: unknown): NetworkV1 {
  const raw = exact(input, NETWORK_KEYS);
  const chain = raw.chain;
  if (chain !== 'evm' && chain !== 'solana') return fail();
  const environment = raw.environment;
  if (environment !== 'local' && environment !== 'testnet' && environment !== 'mainnet') return fail();
  let chainIdentity: string, genesisHash: string;
  if (chain === 'evm') {
    // Canonical decimal EIP-155 chain ID and 0x-prefixed lowercase genesis block hash.
    if (!isCanonicalPositiveDecimal20(raw.chainIdentity)) return fail();
    chainIdentity = raw.chainIdentity;
    if (!isLowerHexHash64Prefixed(raw.genesisHash)) return fail();
    genesisHash = raw.genesisHash;
  } else {
    // Solana's chain identity is its genesis hash; both fields must carry the same base58 value.
    chainIdentity = solanaKey(raw.chainIdentity); genesisHash = solanaKey(raw.genesisHash);
    if (chainIdentity !== genesisHash) return fail();
  }
  let finality: NetworkV1['finality'];
  if (chain === 'evm') {
    const finalityRaw = exact(raw.finality, EVM_FINALITY_KEYS);
    if (finalityRaw.kind !== 'evm-finalized-tag') return fail();
    finality = objectFreeze({ kind: 'evm-finalized-tag' });
  } else {
    const finalityRaw = exact(raw.finality, SOL_FINALITY_KEYS);
    if (finalityRaw.kind !== 'solana-commitment' || finalityRaw.commitment !== 'finalized') return fail();
    finality = objectFreeze({ kind: 'solana-commitment', commitment: 'finalized' });
  }
  const rawEndpoints = list(raw.endpoints, MAX_ENDPOINTS);
  const endpoints: EndpointV1[] = [];
  const endpointIds: string[] = [];
  const endpointUrls: string[] = [];
  for (let i = 0; i < rawEndpoints.length; i++) {
    const endpoint = exact(rawEndpoints[i], ENDPOINT_KEYS);
    const ep = objectFreeze({ id: id(endpoint.id), url: endpointUrl(endpoint.url, environment) });
    defineDataElement(endpoints, i, ep);
    defineDataElement(endpointIds, i, ep.id);
    defineDataElement(endpointUrls, i, ep.url);
  }
  if (endpoints.length === 0) return fail();
  unique(endpointIds); unique(endpointUrls);

  const rawAssets = list(raw.assets, MAX_ASSETS);
  const assets: AssetV1[] = [];
  const assetIdList: string[] = [];
  const assetAddresses: string[] = [];
  const assetIds = new NativeSet<string>();
  let nativeCount = 0;
  let addrCount = 0;
  for (let i = 0; i < rawAssets.length; i++) {
    const parsedAsset = asset(rawAssets[i], chain);
    defineDataElement(assets, i, parsedAsset);
    defineDataElement(assetIdList, i, parsedAsset.id);
    reflectApply(setAdd, assetIds, [parsedAsset.id]);
    if (parsedAsset.kind === 'native') nativeCount++;
    if (parsedAsset.address !== null) defineDataElement(assetAddresses, addrCount++, parsedAsset.address);
  }
  unique(assetIdList);
  // One native asset per network: a second null-address native would be ambiguous.
  if (nativeCount > 1) return fail();
  unique(assetAddresses);

  const rawDeployments = list(raw.deployments, MAX_DEPLOYMENTS);
  const deployments: DeploymentV1[] = [];
  const depIds: string[] = [];
  const depAddrs: string[] = [];
  for (let i = 0; i < rawDeployments.length; i++) {
    const dep = deployment(rawDeployments[i], chain, assetIds);
    defineDataElement(deployments, i, dep);
    defineDataElement(depIds, i, dep.id);
    defineDataElement(depAddrs, i, dep.address);
  }
  unique(depIds); unique(depAddrs);
  return objectFreeze({ id: id(raw.id), chain, chainIdentity, genesisHash, endpoints: objectFreeze(endpoints), finality,
    assets: objectFreeze(assets), deployments: objectFreeze(deployments), environment });
}

/**
 * Strict UTF-8 (fatal, BOM rejected) → the same bounded JSON subset used for the registry: duplicate and prototype keys,
 * floats, negatives and unsafe integers reject; depth <= 6, <= 32 keys per object, <= 256 items per array.
 * The size bound uses the genuine view length, never a caller-owned byteLength accessor; proxies fail closed.
 * Structure is unchecked: callers validate exact keys and types afterwards.
 */
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;

export function parseStrictJsonBytes(bytes: Uint8Array, maxBytes: number): unknown {
  if (typeof maxBytes !== 'number' || !numberIsSafeInteger(maxBytes) || maxBytes < 0 || objectIs(maxBytes, -0)) return fail();
  let length: number;
  try {
    if (typeof bytes !== 'object' || bytes === null || !arrayBufferIsView(bytes) ||
        objectGetPrototypeOf(bytes) !== NativeUint8Array.prototype ||
        reflectApply(typedArrayTagGet, bytes, []) !== 'Uint8Array') return fail();
    const backing = reflectApply(viewBuffer, bytes, []) as ArrayBufferLike;
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return fail();
    length = reflectApply(viewByteLength, bytes, []) as number;
  } catch { return fail(); }
  if (length > maxBytes) return fail('LIMIT_EXCEEDED');
  if (!strictUtf8Decoder || typeof textDecoderDecode !== 'function') return fail();
  let copy: Uint8Array<ArrayBuffer>;
  try {
    copy = new NativeUint8Array(length);
    reflectApply(typedArraySet, copy, [bytes]);
  } catch { return fail(); }
  let text: string;
  try { text = reflectApply(textDecoderDecode, strictUtf8Decoder, [copy]) as string; } catch { return fail(); }
  finally { reflectApply(typedArrayFill, copy, [0]); }
  if (text.length > 0 && (reflectApply(stringCharCodeAt, text, [0]) as number) === 0xfeff) return fail();
  return new RegistryJsonParser(text).parse();
}

/** Strict UTF-8 → bounded JSON → frozen RegistryV1. Callers MUST have matched the bytes to a trusted digest first. */
export function parseRegistryBytes(bytes: Uint8Array): RegistryV1 {
  const raw = parseStrictJsonBytes(bytes, MAX_REGISTRY_BYTES);
  if (typeof raw !== 'object' || raw === null || arrayIsArray(raw)) return fail();
  if (!objectHasOwn(raw, 'version') || (raw as Record<string, unknown>).version !== 1) return fail('UNSUPPORTED_VERSION');
  const top = exact(raw, TOP_KEYS);
  const rawNetworks = list(top.networks, MAX_NETWORKS);
  const networks: NetworkV1[] = [];
  const networkIds: string[] = [];
  const chainKeys: string[] = [];
  for (let i = 0; i < rawNetworks.length; i++) {
    const net = network(rawNetworks[i]);
    defineDataElement(networks, i, net);
    defineDataElement(networkIds, i, net.id);
    defineDataElement(chainKeys, i, `${net.chain}:${net.chainIdentity}`);
  }
  unique(networkIds);
  // Two entries for the same chain identity would let a lookup silently pick either.
  unique(chainKeys);
  return objectFreeze({ version: 1, releaseId: id(top.releaseId), networks: objectFreeze(networks) });
}
