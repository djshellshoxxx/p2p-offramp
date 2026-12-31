/**
 * Localnet build profile configuration (A3). Library-only: apps/web/scripts/build.mjs accepts it solely as an explicit
 * `buildWeb({ delivery: 'localnet', localnet })` option from a test harness; no CLI argument or environment variable
 * reaches it. The same strict validator runs at build time (Node) and again at runtime on the embedded frozen JSON
 * (`__P2P_LOCALNET_CONFIG__`), so a hand-edited artifact fails closed instead of widening anything.
 *
 * What it admits: exactly one EVM network with chain id 31337 labelled `local`, whose RPC endpoints are loopback HTTP;
 * the exact registry bytes bound to an independently supplied SHA-256; a trusted escrow layout policy whose keys are
 * exactly the registry deployments' runtime Keccak values (computed by the caller from the forge artifact's
 * deployedBytecode, never from eth_getCode on the same RPC) and whose values are `canonical-get-trade-v1`; and one
 * plain-WebSocket loopback relay URL. `ReleaseEnabled` is the literal 0 and is checked, not defaulted.
 * Nothing here grants a network permission, signs, sends, or contacts a chain or relay.
 */
import { RegistryService } from '../../../../packages/domain/index.ts';
import { decodeBase64url, encodeBase64url, MAX_REGISTRY_BYTES, type NetworkV1, type RegistryV1 } from '../../../../packages/schemas/index.ts';

export const LOCALNET_CONFIG_FORMAT = 'p2p-offramp/localnet-config/v1';
/** Visible test-funds marker; the localnet artifact scan requires it and every other artifact scan refuses it. */
export const LOCALNET_BANNER = 'Local test network — test funds only';
export const LOCALNET_CHAIN_ID = '31337';
export type LocalnetEscrowLayout = 'canonical-get-trade-v1';
export type LocalnetConfigCode = 'LOCALNET_CONFIG_INVALID' | 'LOCALNET_REGISTRY' | 'LOCALNET_NETWORK' | 'LOCALNET_ESCROW_LAYOUTS' | 'LOCALNET_RELAY_URL';

/** The exact JSON document embedded by the localnet build (and nothing else). */
export interface LocalnetConfigDocumentV1 {
  readonly format: typeof LOCALNET_CONFIG_FORMAT;
  readonly ReleaseEnabled: 0;
  /** base64url (unpadded) of the exact registry bytes. */
  readonly registry: string;
  readonly registrySha256: string;
  readonly escrowLayouts: Readonly<Record<string, LocalnetEscrowLayout>>;
  readonly relayUrl: string;
}
/** The library-only `buildWeb` option. Supply exactly one of `registryBytes` or `registryJson` (exact UTF-8 text). */
export interface LocalnetBuildOption {
  readonly registryBytes?: Uint8Array | undefined;
  readonly registryJson?: string | undefined;
  readonly registrySha256: string;
  readonly escrowLayouts: Readonly<Record<string, LocalnetEscrowLayout>>;
  readonly relayUrl: string;
}
export interface LocalnetConfig {
  readonly document: Readonly<LocalnetConfigDocumentV1>;
  readonly ReleaseEnabled: 0;
  readonly registryBytes: Uint8Array;
  readonly registrySha256: string;
  /** Loaded by digest; `network()`/`deployment()` lookups for EvmChainReader and the wallet adapter. */
  readonly registry: RegistryService;
  readonly registryValue: RegistryV1;
  readonly network: NetworkV1;
  /** Trusted bundled policy for `new EvmChainReader({ escrowLayouts })`. */
  readonly escrowLayouts: Readonly<Record<string, LocalnetEscrowLayout>>;
  readonly relayUrl: string;
  /** `ws://127.0.0.1:PORT` / `ws://[::1]:PORT`: the only connect-src origin of the localnet CSP. */
  readonly relayOrigin: string;
}

const NativeError = Error;
const NativeURL = URL;
const NativeUint8Array = Uint8Array;
const NativeSet = Set;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8EncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const typedArrayPrototype = objectGetPrototypeOf(uint8ArrayPrototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;

const urlPrototype = NativeURL.prototype;
const urlHrefGet = objectGetOwnPropertyDescriptor(urlPrototype, 'href')!.get!;
const urlProtocolGet = objectGetOwnPropertyDescriptor(urlPrototype, 'protocol')!.get!;
const urlHostnameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'hostname')!.get!;
const urlUsernameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'username')!.get!;
const urlPasswordGet = objectGetOwnPropertyDescriptor(urlPrototype, 'password')!.get!;
const urlSearchGet = objectGetOwnPropertyDescriptor(urlPrototype, 'search')!.get!;
const urlHashGet = objectGetOwnPropertyDescriptor(urlPrototype, 'hash')!.get!;
const urlPathnameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'pathname')!.get!;
const urlPortGet = objectGetOwnPropertyDescriptor(urlPrototype, 'port')!.get!;

const MAX_PROTO_DEPTH = 32;
const OPTION_KEYS = objectFreeze(['registryBytes', 'registryJson', 'registrySha256', 'escrowLayouts', 'relayUrl'] as const);
const DOCUMENT_KEYS = objectFreeze(['format', 'ReleaseEnabled', 'registry', 'registrySha256', 'escrowLayouts', 'relayUrl'] as const);

function defineOwnData(target: object, key: PropertyKey, value: unknown, enumerable: boolean): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = enumerable;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

export class LocalnetConfigError extends NativeError {
  declare readonly code: LocalnetConfigCode;
  readonly #brand = true;
  constructor(code: LocalnetConfigCode) {
    super(code);
    defineOwnData(this, 'name', 'LocalnetConfigError', false);
    defineOwnData(this, 'code', code, true);
  }
  static isLocalnetConfigError(value: unknown): value is LocalnetConfigError {
    return typeof value === 'object' && value !== null && #brand in value;
  }
}
const isLocalnetConfigError = LocalnetConfigError.isLocalnetConfigError;
const fail = (code: LocalnetConfigCode = 'LOCALNET_CONFIG_INVALID'): never => { throw new LocalnetConfigError(code); };

function hasPrototypeInChain(value: object, targetProto: object): boolean {
  let cursor: object | null = objectGetPrototypeOf(value) as object | null;
  for (let depth = 0; cursor !== null && depth < MAX_PROTO_DEPTH; depth++) {
    if (cursor === targetProto) return true;
    cursor = objectGetPrototypeOf(cursor) as object | null;
  }
  return false;
}

function hasKey(allowed: readonly string[], candidate: string): boolean {
  for (let i = 0; i < allowed.length; i++) {
    if (allowed[i] === candidate) return true;
  }
  return false;
}

function isLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isValidPortString(input: string): boolean {
  if (input.length < 1 || input.length > 5) return false;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 49 || first > 57) return false; // '1'..'9'
  let value = first - 48;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 48 || c > 57) return false;
    value = value * 10 + (c - 48);
  }
  return value <= 65535;
}

function containsForbiddenUrlChar(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c === 63 || c === 35 || c === 64) return true; // '?', '#', '@'
  }
  return false;
}

/** Own data properties of a plain object; inherited, accessor, symbol and unexpected keys fail closed. */
function fields(input: unknown, allowed: readonly string[], code: LocalnetConfigCode = 'LOCALNET_CONFIG_INVALID'): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail(code);
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail(code);
    const copy: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    const own = reflectOwnKeys(input);
    for (let i = 0; i < own.length; i++) {
      const key = own[i];
      if (typeof key !== 'string' || !hasKey(allowed, key)) return fail(code);
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value')) return fail(code);
      copy[key] = descriptor.value;
    }
    return copy;
  } catch (error) { if (isLocalnetConfigError(error)) throw error; return fail(code); }
}

/**
 * `ws://127.0.0.1:PORT/` or `ws://[::1]:PORT/`: explicit non-default port, root path, no credentials, query or fragment,
 * already in canonical URL form. `localhost` is refused (it is a name, resolvable elsewhere). Chromium 153's CSP parser
 * ignores an IPv6-literal source (`ws://[::1]:PORT`), which leaves connect-src empty: such a build fails closed (the relay
 * is blocked), so harnesses should use 127.0.0.1.
 */
export function parseLocalnetRelayUrl(input: unknown): { readonly url: string; readonly origin: string } {
  if (typeof input !== 'string' || input.length > 64 || containsForbiddenUrlChar(input)) return fail('LOCALNET_RELAY_URL');
  let url: URL;
  try { url = new NativeURL(input); } catch { return fail('LOCALNET_RELAY_URL'); }
  const href = reflectApply(urlHrefGet, url, []) as string;
  const protocol = reflectApply(urlProtocolGet, url, []) as string;
  const hostname = reflectApply(urlHostnameGet, url, []) as string;
  const username = reflectApply(urlUsernameGet, url, []) as string;
  const password = reflectApply(urlPasswordGet, url, []) as string;
  const search = reflectApply(urlSearchGet, url, []) as string;
  const hash = reflectApply(urlHashGet, url, []) as string;
  const pathname = reflectApply(urlPathnameGet, url, []) as string;
  const port = reflectApply(urlPortGet, url, []) as string;
  if (href !== input || protocol !== 'ws:' || (hostname !== '127.0.0.1' && hostname !== '[::1]') || username || password ||
      search || hash || pathname !== '/' || !isValidPortString(port)) return fail('LOCALNET_RELAY_URL');
  return objectFreeze({ url: input, origin: `ws://${hostname}:${port}` });
}

function layoutPolicy(input: unknown): Readonly<Record<string, LocalnetEscrowLayout>> {
  const keys: string[] = [];
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail('LOCALNET_ESCROW_LAYOUTS');
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail('LOCALNET_ESCROW_LAYOUTS');
    const own = reflectOwnKeys(input);
    if (own.length === 0 || own.length > 16) return fail('LOCALNET_ESCROW_LAYOUTS');
    for (let i = 0; i < own.length; i++) {
      const key = own[i];
      if (!isLowerHex64(key)) return fail('LOCALNET_ESCROW_LAYOUTS');
      defineOwnData(keys, i, key, true);
    }
  } catch (error) { if (isLocalnetConfigError(error)) throw error; return fail('LOCALNET_ESCROW_LAYOUTS'); }
  const raw = fields(input, keys, 'LOCALNET_ESCROW_LAYOUTS');
  // Pure insertion sort avoids Array.prototype.sort tampering (at most 16 entries).
  for (let i = 1; i < keys.length; i++) {
    const cur = keys[i]!;
    let j = i - 1;
    while (j >= 0 && keys[j]! > cur) {
      defineOwnData(keys, j + 1, keys[j]!, true);
      j--;
    }
    defineOwnData(keys, j + 1, cur, true);
  }
  const policy: Record<string, LocalnetEscrowLayout> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (raw[key] !== 'canonical-get-trade-v1') return fail('LOCALNET_ESCROW_LAYOUTS');
    defineOwnData(policy, key, 'canonical-get-trade-v1', true);
  }
  return objectFreeze(policy);
}

function digest(input: unknown): string {
  if (!isLowerHex64(input)) return fail('LOCALNET_REGISTRY');
  return input;
}

/** Build time: turns the library-only option into the exact embedded document (shape checks; network checks are async). */
export function localnetConfigDocument(option: unknown): Readonly<LocalnetConfigDocumentV1> {
  const raw = fields(option, OPTION_KEYS);
  const hasBytes = raw.registryBytes !== undefined, hasJson = raw.registryJson !== undefined;
  if (hasBytes === hasJson) return fail();
  let bytes: Uint8Array;
  if (hasBytes) {
    const candidate: unknown = raw.registryBytes;
    let length: number;
    try {
      if (typeof candidate !== 'object' || candidate === null || !arrayBufferIsView(candidate) ||
          reflectApply(typedArrayTagGet, candidate, []) !== 'Uint8Array' ||
          !hasPrototypeInChain(candidate, uint8ArrayPrototype)) {
        return fail();
      }
      length = reflectApply(typedArrayByteLengthGet, candidate, []) as number;
    } catch { return fail(); }
    if (length === 0 || length > MAX_REGISTRY_BYTES) return fail('LOCALNET_REGISTRY');
    try {
      bytes = new NativeUint8Array(length);
      reflectApply(typedArraySet, bytes, [candidate as Uint8Array]);
    } catch { return fail(); }
  } else {
    if (typeof raw.registryJson !== 'string') return fail();
    if (raw.registryJson.length === 0 || raw.registryJson.length > MAX_REGISTRY_BYTES) return fail('LOCALNET_REGISTRY');
    if (!utf8Encoder || !utf8EncoderEncode) return fail('LOCALNET_REGISTRY');
    bytes = reflectApply(utf8EncoderEncode, utf8Encoder, [raw.registryJson]) as Uint8Array;
    const byteLength = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (byteLength === 0 || byteLength > MAX_REGISTRY_BYTES) return fail('LOCALNET_REGISTRY');
  }
  return objectFreeze({ format: LOCALNET_CONFIG_FORMAT, ReleaseEnabled: 0, registry: encodeBase64url(bytes), registrySha256: digest(raw.registrySha256),
    escrowLayouts: layoutPolicy(raw.escrowLayouts), relayUrl: parseLocalnetRelayUrl(raw.relayUrl).url });
}

const loopbackRpc = (value: string): boolean => {
  if (typeof value !== 'string' || containsForbiddenUrlChar(value)) return false;
  try {
    const url = new NativeURL(value);
    const href = reflectApply(urlHrefGet, url, []) as string;
    const protocol = reflectApply(urlProtocolGet, url, []) as string;
    const hostname = reflectApply(urlHostnameGet, url, []) as string;
    const username = reflectApply(urlUsernameGet, url, []) as string;
    const password = reflectApply(urlPasswordGet, url, []) as string;
    const search = reflectApply(urlSearchGet, url, []) as string;
    const hash = reflectApply(urlHashGet, url, []) as string;
    return href === value && protocol === 'http:' && (hostname === '127.0.0.1' || hostname === '[::1]') &&
      !username && !password && !search && !hash;
  } catch { return false; }
};

/** Build time and runtime: the full strict check of an embedded document. Throws LocalnetConfigError (fail closed). */
export async function parseLocalnetConfig(input: unknown): Promise<LocalnetConfig> {
  const raw = fields(input, DOCUMENT_KEYS);
  if (raw.format !== LOCALNET_CONFIG_FORMAT || raw.ReleaseEnabled !== 0 || objectIs(raw.ReleaseEnabled, -0) ||
      reflectOwnKeys(raw).length !== DOCUMENT_KEYS.length) return fail();
  const registrySha256 = digest(raw.registrySha256);
  const layouts = layoutPolicy(raw.escrowLayouts);
  const relay = parseLocalnetRelayUrl(raw.relayUrl);
  let registryBytes: Uint8Array;
  try { registryBytes = decodeBase64url(raw.registry, 1, MAX_REGISTRY_BYTES); } catch { return fail('LOCALNET_REGISTRY'); }
  const registry = new RegistryService();
  const loaded = await registry.load(registryBytes, registrySha256);
  if (!loaded.ok) return fail('LOCALNET_REGISTRY');
  const networks = loaded.value.networks;
  const network = networks[0];
  if (networks.length !== 1 || !network || network.chain !== 'evm' || network.chainIdentity !== LOCALNET_CHAIN_ID || network.environment !== 'local' ||
      network.deployments.length === 0) return fail('LOCALNET_NETWORK');
  for (let i = 0; i < network.endpoints.length; i++) {
    if (!loopbackRpc(network.endpoints[i]!.url)) return fail('LOCALNET_NETWORK');
  }
  // The trusted layout policy names exactly the registry's runtimes: no extra key, no deployment left unmapped.
  const runtimes = new NativeSet<string>();
  for (let i = 0; i < network.deployments.length; i++) {
    const deployment = network.deployments[i]!;
    if (deployment.runtime.kind !== 'evm-code') return fail('LOCALNET_NETWORK');
    reflectApply(setAdd, runtimes, [deployment.runtime.keccak256]);
  }
  const layoutKeys = reflectOwnKeys(layouts);
  if (layoutKeys.length !== (reflectApply(setSizeGet, runtimes, []) as number)) return fail('LOCALNET_ESCROW_LAYOUTS');
  for (let i = 0; i < layoutKeys.length; i++) {
    const key = layoutKeys[i];
    if (typeof key !== 'string' || !(reflectApply(setHas, runtimes, [key]) as boolean)) return fail('LOCALNET_ESCROW_LAYOUTS');
  }
  const document: LocalnetConfigDocumentV1 = objectFreeze({ format: LOCALNET_CONFIG_FORMAT, ReleaseEnabled: 0, registry: raw.registry as string,
    registrySha256, escrowLayouts: layouts, relayUrl: relay.url });
  return objectFreeze({ document, ReleaseEnabled: 0, registryBytes, registrySha256, registry, registryValue: loaded.value, network,
    escrowLayouts: layouts, relayUrl: relay.url, relayOrigin: relay.origin });
}

/** Runtime only: the build-injected document (null outside the localnet build), re-validated before any use. */
export function loadInjectedLocalnetConfig(): Promise<LocalnetConfig> {
  return parseLocalnetConfig(__P2P_LOCALNET_CONFIG__);
}
