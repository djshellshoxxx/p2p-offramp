/** Inactive local-SOL proposal data. Parsing or retaining it grants no acceptance or funding authority. */
import { encodeSolanaTerms, sha256Hex, type SolanaTermsInput } from '../../../../packages/domain/index.ts';
import {
  parseStrictJsonBytes,
  parseTradeBinding,
  encodeBase64url,
  decodeBase64url,
  type PrivateRecordV1,
} from '../../../../packages/schemas/index.ts';
import type { SolanaLocalnetConfig } from './config.ts';
import { fail } from './validation.ts';

export const SOLANA_FUNDING_PROPOSAL_FORMAT = 'p2p-offramp/solana-local-funding-proposal/v1';
export const SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT = 'p2p-offramp/solana-local-funding-proposal-record/v1';
export const MAX_SOLANA_FUNDING_PROPOSAL_BYTES = 4096;
export const MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES = 8192;

export interface NativeSolanaFundingTerms extends Omit<SolanaTermsInput, 'assetKind' | 'mint' | 'tokenProgram'> {
  readonly assetKind: 'native'; readonly mint: null; readonly tokenProgram: null;
}
export interface SolanaFundingProposalDocument {
  readonly format: typeof SOLANA_FUNDING_PROPOSAL_FORMAT;
  readonly terms: NativeSolanaFundingTerms;
}
export interface ParsedSolanaFundingProposal {
  readonly document: SolanaFundingProposalDocument;
  /** Hash of the maintained G16 binary terms encoding, never JSON bytes or an acceptance proof. */
  readonly termsHash: string;
}
export interface SolanaFundingProposalRecord {
  readonly format: typeof SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT;
  readonly proposal: SolanaFundingProposalDocument;
  readonly binding: {
    readonly chain: 'solana'; readonly networkId: string; readonly deploymentId: string; readonly tradeId: string;
  };
  readonly role: 'seller'; readonly originProfileId: string;
  /** Historical admission provenance only. Never install these values as executable configuration. */
  readonly configuration: {
    readonly registrySha256: string; readonly programDataSha256: string; readonly artifactSha256: string;
    readonly assetId: string; readonly rpcUrl: string;
    readonly margins: { readonly submitMarginSeconds: string; readonly releaseMarginSeconds: string };
  };
}

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeBigInt = BigInt;
const NativePromise = Promise;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const trustedPromises = new NativeWeakSet<Promise<unknown>>();
const promiseProto = Promise.prototype;
const promiseThen = Promise.prototype.then;
const symbolSpecies = Symbol.species;
const symbolToStringTag = Symbol.toStringTag;
const origSpeciesGet = Object.getOwnPropertyDescriptor(Promise, symbolSpecies)?.get ?? null;
const arrayIsArray = Array.isArray;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const utf8 = new TextEncoder();
const utf8Encode = TextEncoder.prototype.encode;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedByteLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get as (this: Uint8Array) => number;
const typedToStringTagGet = Object.getOwnPropertyDescriptor(typedArrayProto, symbolToStringTag)!.get as (this: Uint8Array) => string | undefined;
const typedSet = Uint8Array.prototype.set;

const MAX_PROTO_DEPTH = 32;

const TERMS_KEYS = objectFreeze([
  'acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash', 'escrowExpirySeconds',
  'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller', 'sellerNonce', 'tokenProgram',
] as const);
const PROPOSAL_KEYS = objectFreeze(['format', 'terms'] as const);
const CONFIG_KEYS = objectFreeze(['registrySha256', 'programDataSha256', 'artifactSha256', 'assetId', 'rpcUrl', 'margins'] as const);
const MARGIN_KEYS = objectFreeze(['submitMarginSeconds', 'releaseMarginSeconds'] as const);
const INSTALLED_KEYS = objectFreeze(['document', 'ReleaseEnabled', 'registry', 'network', 'registrySha256', 'rpcUrl', 'rpcOrigin', 'margins'] as const);
const NETWORK_KEYS = objectFreeze(['id', 'chain', 'chainIdentity', 'genesisHash', 'endpoints', 'finality', 'assets', 'deployments', 'environment'] as const);
const DEPLOYMENT_KEYS = objectFreeze(['id', 'address', 'protocolVersion', 'artifactSha256', 'runtime', 'supportedAssetIds'] as const);
const RUNTIME_KEYS = objectFreeze(['kind', 'programDataSha256', 'upgradeAuthority'] as const);
const ASSET_KEYS = objectFreeze(['id', 'kind', 'address', 'decimals', 'transferPolicy'] as const);
const OUTER_RECORD_KEYS = objectFreeze(['id', 'kind', 'schemaVersion', 'payload'] as const);
const BODY_RECORD_KEYS = objectFreeze(['format', 'proposal', 'binding', 'role', 'originProfileId', 'configuration'] as const);

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function defineFrozen(target: object, key: string, value: unknown): void {
  objectDefineProperty(target, key, makeDesc(value, false, true, false));
}

function isSpeciesIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(NativePromise, symbolSpecies);
    return !!desc && !objectHasOwn(desc, 'value') && desc.get === origSpeciesGet;
  } catch {
    return false;
  }
}

function isPromiseProtoCtorIntact(): boolean {
  try {
    const desc = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
    return !!desc && objectHasOwn(desc, 'value') && desc.value === NativePromise;
  } catch {
    return false;
  }
}

function pinPromise<T>(executor: (resolve: (value: T) => void, reject: (reason?: unknown) => void) => void): Promise<T> {
  const p = new NativePromise<T>((resolve, reject) => {
    executor(resolve, reject);
  });
  fnCall(weakSetAdd, trustedPromises, p);
  return p;
}

function hasNonObjectProtoThen(value: object): boolean {
  let cursor: object | null = value;
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    let next: object | null;
    try {
      next = objectGetPrototypeOf(cursor);
    } catch {
      return true;
    }
    if (next === null || next === objectPrototype) return false;
    try {
      if (objectGetOwnPropertyDescriptor(next, 'then') !== undefined) return true;
    } catch {
      return true;
    }
    cursor = next;
  }
  return true;
}

function observeOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (reason: unknown) => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* ignore */ }
  };
  const safeErr = (reason: unknown) => {
    if (settled) return;
    settled = true;
    try { onErr(reason); } catch { /* ignore */ }
  };
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeOk(value);
    return;
  }
  let isTrusted = false;
  let proto: object | null = null;
  try {
    isTrusted = fnCall(weakSetHas, trustedPromises, value as Promise<unknown>);
    proto = objectGetPrototypeOf(value);
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (isTrusted || proto === promiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try {
      ownCtorDesc = objectGetOwnPropertyDescriptor(value, 'constructor');
    } catch {
      safeErr(new NativeTypeError('Invalid promise outcome.'));
      return;
    }
    if (proto === promiseProto && ownCtorDesc === undefined && isPromiseProtoCtorIntact() && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc !== undefined && objectHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === NativePromise && isSpeciesIntact()) {
      try {
        fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
        return;
      } catch {
        safeErr(new NativeTypeError('Invalid promise outcome.'));
        return;
      }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = objectIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          objectDefineProperty(value, 'constructor', makeDesc(undefined, true, false, true));
          try {
            fnCall(promiseThen, value as Promise<unknown>, safeOk, safeErr);
            return;
          } finally {
            reflectDeleteProperty(value, 'constructor');
          }
        } catch {
          safeErr(new NativeTypeError('Invalid promise outcome.'));
          return;
        }
      }
    }
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  let ownThenDesc: PropertyDescriptor | undefined;
  try {
    ownThenDesc = objectGetOwnPropertyDescriptor(value, 'then');
  } catch {
    safeErr(new NativeTypeError('Invalid promise outcome.'));
    return;
  }
  if (ownThenDesc !== undefined || hasNonObjectProtoThen(value)) {
    safeErr(new NativeTypeError('Custom thenables are not accepted.'));
    return;
  }
  safeOk(value);
}

function indexOfKey(keys: readonly string[], target: string): number {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === target) return i;
  }
  return -1;
}

function strictFields(input: unknown, required: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const proto = objectGetPrototypeOf(input);
    if (proto !== null && proto !== objectPrototype) return fail();
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== required.length) return fail();
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < ownKeys.length; i++) {
      const k = ownKeys[i];
      if (typeof k !== 'string' || indexOfKey(required, k) < 0) return fail();
      const desc = objectGetOwnPropertyDescriptor(input, k);
      if (!desc || !objectHasOwn(desc, 'value')) return fail();
      copy[k] = desc.value;
    }
    for (let i = 0; i < required.length; i++) {
      if (!objectHasOwn(copy, required[i]!)) return fail();
    }
    return copy;
  } catch {
    return fail();
  }
}

function isLowerHex(input: unknown, exactLength: number): input is string {
  if (typeof input !== 'string' || input.length !== exactLength) return false;
  for (let i = 0; i < exactLength; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function digest(input: unknown): string {
  return isLowerHex(input, 64) ? input : fail();
}

function registryId(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return fail();
  const first = fnCall(stringCharCodeAt, input, 0);
  if (!((first >= 48 && first <= 57) || (first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return fail();
  let prevDot = false;
  for (let i = 1; i < input.length; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    const isDot = c === 46;
    if (isDot && prevDot) return fail();
    prevDot = isDot;
    const valid =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      isDot || c === 95 || c === 45;
    if (!valid) return fail();
  }
  return input;
}

function origin(input: unknown): string {
  if (!isLowerHex(input, 32)) return fail();
  let allZero = true;
  for (let i = 0; i < 32; i++) {
    if (fnCall(stringCharCodeAt, input, i) !== 48) {
      allZero = false;
      break;
    }
  }
  return allZero ? fail() : input;
}

function margin(input: unknown, maximum: bigint): string {
  if (typeof input !== 'string') return fail();
  const len = input.length;
  if (len < 1 || len > 6) return fail();
  const first = fnCall(stringCharCodeAt, input, 0);
  if (len === 1) {
    if (first < 48 || first > 57) return fail();
  } else {
    if (first < 49 || first > 57) return fail();
    for (let i = 1; i < len; i++) {
      const c = fnCall(stringCharCodeAt, input, i);
      if (c < 48 || c > 57) return fail();
    }
  }
  return NativeBigInt(input) <= maximum ? input : fail();
}

const LOOPBACK_PREFIX = 'http://127.0.0.1:';

function rpcUrl(input: unknown): string {
  if (typeof input !== 'string') return fail();
  const len = input.length;
  const prefixLen = LOOPBACK_PREFIX.length;
  // Minimum: http://127.0.0.1:1/ (prefixLen + 2), maximum: http://127.0.0.1:65535/ (prefixLen + 6)
  if (len < prefixLen + 2 || len > prefixLen + 6) return fail();
  for (let i = 0; i < prefixLen; i++) {
    if (fnCall(stringCharCodeAt, input, i) !== fnCall(stringCharCodeAt, LOOPBACK_PREFIX, i)) return fail();
  }
  if (fnCall(stringCharCodeAt, input, len - 1) !== 47) return fail();
  const firstDigit = fnCall(stringCharCodeAt, input, prefixLen);
  if (firstDigit < 49 || firstDigit > 57) return fail();
  let port = firstDigit - 48;
  for (let i = prefixLen + 1; i < len - 1; i++) {
    const c = fnCall(stringCharCodeAt, input, i);
    if (c < 48 || c > 57) return fail();
    port = port * 10 + (c - 48);
  }
  // Port 80 normalizes to no explicit port in WHATWG URL (url.href !== input) and must be rejected.
  if (port < 1 || port > 65535 || port === 80) return fail();
  return input;
}

function snapshotLocalBytes(input: unknown, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'object' || input === null) return fail();
  let len: number;
  try {
    if (fnCall(typedToStringTagGet, input as Uint8Array) !== 'Uint8Array') return fail();
    len = fnCall(typedByteLengthGet, input as Uint8Array);
  } catch {
    return fail();
  }
  if (len < 1) return fail();
  if (len > maxBytes) return fail('LIMIT_EXCEEDED');
  try {
    const copy = new NativeUint8Array(len);
    fnCall(typedSet, copy, input as Uint8Array);
    return copy;
  } catch {
    return fail();
  }
}

function proposalValue(input: unknown): { readonly document: SolanaFundingProposalDocument; readonly message: Uint8Array<ArrayBuffer> } {
  const raw = strictFields(input, PROPOSAL_KEYS);
  if (raw.format !== SOLANA_FUNDING_PROPOSAL_FORMAT) return fail('UNSUPPORTED_VERSION');
  const captured = strictFields(raw.terms, TERMS_KEYS);
  if (captured.assetKind !== 'native' || captured.mint !== null || captured.tokenProgram !== null) return fail();
  const termsObj = {} as Record<string, unknown>;
  for (let i = 0; i < TERMS_KEYS.length; i++) {
    const key = TERMS_KEYS[i]!;
    defineFrozen(termsObj, key, captured[key]);
  }
  const terms = objectFreeze(termsObj) as unknown as NativeSolanaFundingTerms;
  const message = encodeSolanaTerms(terms);
  const doc = {} as Record<string, unknown>;
  defineFrozen(doc, 'format', SOLANA_FUNDING_PROPOSAL_FORMAT);
  defineFrozen(doc, 'terms', terms);
  return { document: objectFreeze(doc) as unknown as SolanaFundingProposalDocument, message };
}

function publicBytes(bytes: Uint8Array): ReturnType<typeof proposalValue> {
  const copy = snapshotLocalBytes(bytes, MAX_SOLANA_FUNDING_PROPOSAL_BYTES);
  return proposalValue(parseStrictJsonBytes(copy, MAX_SOLANA_FUNDING_PROPOSAL_BYTES));
}

function configuration(input: unknown): SolanaFundingProposalRecord['configuration'] {
  const raw = strictFields(input, CONFIG_KEYS);
  const limits = strictFields(raw.margins, MARGIN_KEYS);
  const marginsObj = {} as Record<string, unknown>;
  defineFrozen(marginsObj, 'submitMarginSeconds', margin(limits.submitMarginSeconds, 3600n));
  defineFrozen(marginsObj, 'releaseMarginSeconds', margin(limits.releaseMarginSeconds, 604800n));
  const cfg = {} as Record<string, unknown>;
  defineFrozen(cfg, 'registrySha256', digest(raw.registrySha256));
  defineFrozen(cfg, 'programDataSha256', digest(raw.programDataSha256));
  defineFrozen(cfg, 'artifactSha256', digest(raw.artifactSha256));
  defineFrozen(cfg, 'assetId', registryId(raw.assetId));
  defineFrozen(cfg, 'rpcUrl', rpcUrl(raw.rpcUrl));
  defineFrozen(cfg, 'margins', objectFreeze(marginsObj));
  return objectFreeze(cfg) as unknown as SolanaFundingProposalRecord['configuration'];
}

/** Read a single installed registry element without invoking an array element accessor. */
function single(input: unknown): unknown {
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return fail();
    const keys = reflectOwnKeys(input);
    if (keys.length !== 2) return fail();
    let hasZero = false;
    let hasLength = false;
    for (let i = 0; i < 2; i++) {
      if (keys[i] === '0') hasZero = true;
      else if (keys[i] === 'length') hasLength = true;
    }
    if (!hasZero || !hasLength) return fail();
    const lengthDesc = objectGetOwnPropertyDescriptor(input, 'length');
    const itemDesc = objectGetOwnPropertyDescriptor(input, '0');
    if (
      !lengthDesc || !objectHasOwn(lengthDesc, 'value') || lengthDesc.value !== 1 ||
      !itemDesc || !objectHasOwn(itemDesc, 'value')
    ) return fail();
    return itemDesc.value;
  } catch {
    return fail();
  }
}

/** Requires the controller's installed parseSolanaLocalnetConfig result; these copies do not authenticate a registry. */
function installed(input: SolanaLocalnetConfig) {
  const raw = strictFields(input, INSTALLED_KEYS);
  const network = strictFields(raw.network, NETWORK_KEYS);
  const deployment = strictFields(single(network.deployments), DEPLOYMENT_KEYS);
  const runtime = strictFields(deployment.runtime, RUNTIME_KEYS);
  const asset = strictFields(single(network.assets), ASSET_KEYS);
  if (
    raw.ReleaseEnabled !== 0 || network.chain !== 'solana' || network.environment !== 'local' ||
    runtime.kind !== 'solana-program' || runtime.upgradeAuthority !== null || asset.kind !== 'native' ||
    asset.address !== null || asset.decimals !== 9
  ) return fail('WRONG_CHAIN');
  const cfgInput = objectCreate(null) as Record<string, unknown>;
  cfgInput.registrySha256 = raw.registrySha256;
  cfgInput.programDataSha256 = runtime.programDataSha256;
  cfgInput.artifactSha256 = deployment.artifactSha256;
  cfgInput.assetId = asset.id;
  cfgInput.rpcUrl = raw.rpcUrl;
  cfgInput.margins = raw.margins;
  const out = objectCreate(null) as {
    networkId: string;
    deploymentId: string;
    genesisHash: unknown;
    programId: unknown;
    configuration: SolanaFundingProposalRecord['configuration'];
  };
  out.networkId = registryId(network.id);
  out.deploymentId = registryId(deployment.id);
  out.genesisHash = network.genesisHash;
  out.programId = deployment.address;
  out.configuration = configuration(cfgInput);
  return objectFreeze(out);
}

function binding(input: unknown): SolanaFundingProposalRecord['binding'] {
  const parsed = parseTradeBinding(input);
  let chain: unknown;
  let networkIdVal: unknown;
  let deploymentIdVal: unknown;
  let tradeIdVal: unknown;
  try {
    const cd = objectGetOwnPropertyDescriptor(parsed, 'chain');
    const nd = objectGetOwnPropertyDescriptor(parsed, 'networkId');
    const dd = objectGetOwnPropertyDescriptor(parsed, 'deploymentId');
    const td = objectGetOwnPropertyDescriptor(parsed, 'tradeId');
    chain = cd && objectHasOwn(cd, 'value') ? cd.value : undefined;
    networkIdVal = nd && objectHasOwn(nd, 'value') ? nd.value : undefined;
    deploymentIdVal = dd && objectHasOwn(dd, 'value') ? dd.value : undefined;
    tradeIdVal = td && objectHasOwn(td, 'value') ? td.value : undefined;
  } catch {
    return fail();
  }
  if (chain !== 'solana') return fail();
  const out = {} as Record<string, unknown>;
  defineFrozen(out, 'chain', 'solana');
  defineFrozen(out, 'networkId', registryId(networkIdVal));
  defineFrozen(out, 'deploymentId', registryId(deploymentIdVal));
  defineFrozen(out, 'tradeId', digest(tradeIdVal));
  return objectFreeze(out) as unknown as SolanaFundingProposalRecord['binding'];
}

function serializeRecordValue(value: SolanaFundingProposalRecord): string {
  const termsJson = objectCreate(null) as Record<string, unknown>;
  const terms = value.proposal.terms as unknown as Record<string, unknown>;
  for (let i = 0; i < TERMS_KEYS.length; i++) {
    const k = TERMS_KEYS[i]!;
    termsJson[k] = terms[k];
  }
  const proposalJson = objectCreate(null) as Record<string, unknown>;
  proposalJson.format = value.proposal.format;
  proposalJson.terms = termsJson;

  const bindingJson = objectCreate(null) as Record<string, unknown>;
  bindingJson.chain = value.binding.chain;
  bindingJson.networkId = value.binding.networkId;
  bindingJson.deploymentId = value.binding.deploymentId;
  bindingJson.tradeId = value.binding.tradeId;

  const marginsJson = objectCreate(null) as Record<string, unknown>;
  marginsJson.submitMarginSeconds = value.configuration.margins.submitMarginSeconds;
  marginsJson.releaseMarginSeconds = value.configuration.margins.releaseMarginSeconds;

  const configJson = objectCreate(null) as Record<string, unknown>;
  configJson.registrySha256 = value.configuration.registrySha256;
  configJson.programDataSha256 = value.configuration.programDataSha256;
  configJson.artifactSha256 = value.configuration.artifactSha256;
  configJson.assetId = value.configuration.assetId;
  configJson.rpcUrl = value.configuration.rpcUrl;
  configJson.margins = marginsJson;

  const root = objectCreate(null) as Record<string, unknown>;
  root.format = value.format;
  root.proposal = proposalJson;
  root.binding = bindingJson;
  root.role = value.role;
  root.originProfileId = value.originProfileId;
  root.configuration = configJson;
  return jsonStringify(root);
}

function computeRecordId(value: SolanaFundingProposalRecord['binding']): Promise<string> {
  return pinPromise<string>((resolve, reject) => {
    try {
      const tuple: string[] = [];
      objectDefineProperty(tuple, 0, makeDesc(SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT, true, true, true));
      objectDefineProperty(tuple, 1, makeDesc(value.chain, true, true, true));
      objectDefineProperty(tuple, 2, makeDesc(value.networkId, true, true, true));
      objectDefineProperty(tuple, 3, makeDesc(value.deploymentId, true, true, true));
      objectDefineProperty(tuple, 4, makeDesc(value.tradeId, true, true, true));
      objectDefineProperty(tuple, 'toJSON', makeDesc(undefined, false, false, false));
      const encoded = fnCall(utf8Encode, utf8, jsonStringify(tuple));
      observeOutcome(
        sha256Hex(encoded),
        hash => {
          if (!isLowerHex(hash, 64)) {
            try { fail('INTEGRITY_FAILURE'); } catch (e) { reject(e); }
            return;
          }
          resolve(fnCall(stringSlice, hash, 0, 32));
        },
        reject,
      );
    } catch (err) {
      reject(err);
    }
  });
}

/** Canonical data only: no current-time, core-capability, escrow-state, wallet or peer-acceptance decision. */
export function parseSolanaFundingProposal(bytes: Uint8Array): Promise<ParsedSolanaFundingProposal> {
  return pinPromise<ParsedSolanaFundingProposal>((resolve, reject) => {
    try {
      const captured = publicBytes(bytes);
      observeOutcome(
        sha256Hex(captured.message),
        hash => {
          if (!isLowerHex(hash, 64)) {
            try { fail('INTEGRITY_FAILURE'); } catch (e) { reject(e); }
            return;
          }
          const out = {} as Record<string, unknown>;
          defineFrozen(out, 'document', captured.document);
          defineFrozen(out, 'termsHash', hash);
          resolve(objectFreeze(out) as unknown as ParsedSolanaFundingProposal);
        },
        reject,
      );
    } catch (err) {
      reject(err);
    }
  });
}

/** Produce a detached private record for a later explicit vault admission; no persistence or binding authority. */
export function createSolanaFundingProposalRecord(
  bytes: Uint8Array,
  installedConfig: SolanaLocalnetConfig,
  originProfileId: string,
): Promise<Readonly<{ record: PrivateRecordV1; value: SolanaFundingProposalRecord }>> {
  return pinPromise((resolve, reject) => {
    try {
      const captured = publicBytes(bytes);
      const pins = installed(installedConfig);
      const profile = origin(originProfileId);
      if (captured.document.terms.genesisHash !== pins.genesisHash || captured.document.terms.programId !== pins.programId) {
        fail('WRONG_CHAIN');
      }
      observeOutcome(
        sha256Hex(captured.message),
        termsHash => {
          try {
            if (!isLowerHex(termsHash, 64)) fail('INTEGRITY_FAILURE');
            const bindInput = objectCreate(null) as Record<string, unknown>;
            bindInput.chain = 'solana';
            bindInput.networkId = pins.networkId;
            bindInput.deploymentId = pins.deploymentId;
            bindInput.tradeId = termsHash;
            const bound = binding(bindInput);

            const valueObj = {} as Record<string, unknown>;
            defineFrozen(valueObj, 'format', SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT);
            defineFrozen(valueObj, 'proposal', captured.document);
            defineFrozen(valueObj, 'binding', bound);
            defineFrozen(valueObj, 'role', 'seller');
            defineFrozen(valueObj, 'originProfileId', profile);
            defineFrozen(valueObj, 'configuration', pins.configuration);
            const value = objectFreeze(valueObj) as unknown as SolanaFundingProposalRecord;

            const payload = fnCall(utf8Encode, utf8, serializeRecordValue(value));
            if (fnCall(typedByteLengthGet, payload) > MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES) fail('LIMIT_EXCEEDED');
            const encodedPayload = encodeBase64url(payload);

            observeOutcome(
              computeRecordId(bound),
              id => {
                try {
                  if (!isLowerHex(id, 32)) fail('INTEGRITY_FAILURE');
                  const recObj = {} as Record<string, unknown>;
                  defineFrozen(recObj, 'id', id);
                  defineFrozen(recObj, 'kind', 'trade');
                  defineFrozen(recObj, 'schemaVersion', 1);
                  defineFrozen(recObj, 'payload', encodedPayload);
                  const record = objectFreeze(recObj) as unknown as PrivateRecordV1;

                  const out = {} as Record<string, unknown>;
                  defineFrozen(out, 'record', record);
                  defineFrozen(out, 'value', value);
                  resolve(objectFreeze(out) as unknown as Readonly<{ record: PrivateRecordV1; value: SolanaFundingProposalRecord }>);
                } catch (err) {
                  reject(err);
                }
              },
              reject,
            );
          } catch (err) {
            reject(err);
          }
        },
        reject,
      );
    } catch (err) {
      reject(err);
    }
  });
}

/** Retain historical provenance verbatim as validated data; the caller must compare independently installed pins later. */
export function decodeSolanaFundingProposalRecord(record: PrivateRecordV1): Promise<SolanaFundingProposalRecord> {
  return pinPromise<SolanaFundingProposalRecord>((resolve, reject) => {
    try {
      const outer = strictFields(record, OUTER_RECORD_KEYS);
      if (outer.kind !== 'trade' || !isLowerHex(outer.id, 32)) fail();
      if (outer.schemaVersion !== 1) fail('UNSUPPORTED_VERSION');
      if (typeof outer.payload !== 'string') fail();
      const decodedBytes = decodeBase64url(outer.payload, 1, MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES);
      const raw = strictFields(parseStrictJsonBytes(decodedBytes, MAX_SOLANA_FUNDING_PROPOSAL_RECORD_BYTES), BODY_RECORD_KEYS);
      if (raw.format !== SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT) fail('UNSUPPORTED_VERSION');
      if (raw.role !== 'seller') fail();
      const captured = proposalValue(raw.proposal);
      const retained = binding(raw.binding);
      const valueObj = {} as Record<string, unknown>;
      defineFrozen(valueObj, 'format', SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT);
      defineFrozen(valueObj, 'proposal', captured.document);
      defineFrozen(valueObj, 'binding', retained);
      defineFrozen(valueObj, 'role', 'seller');
      defineFrozen(valueObj, 'originProfileId', origin(raw.originProfileId));
      defineFrozen(valueObj, 'configuration', configuration(raw.configuration));
      const value = objectFreeze(valueObj) as unknown as SolanaFundingProposalRecord;
      const outerId = outer.id;

      observeOutcome(
        sha256Hex(captured.message),
        computedTermsHash => {
          if (retained.tradeId !== computedTermsHash) {
            try { fail('INTEGRITY_FAILURE'); } catch (e) { reject(e); }
            return;
          }
          observeOutcome(
            computeRecordId(retained),
            computedId => {
              if (outerId !== computedId) {
                try { fail('INTEGRITY_FAILURE'); } catch (e) { reject(e); }
                return;
              }
              resolve(value);
            },
            reject,
          );
        },
        reject,
      );
    } catch (err) {
      reject(err);
    }
  });
}
