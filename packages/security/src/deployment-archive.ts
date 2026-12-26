/**
 * Immutable deployment archives, versioned registry verification, rollback detection,
 * substitution/rebinding detection, and original wallet+chain+deployment recovery binding.
 *
 * Governance boundaries preserved:
 * - D2: No release key or trust root is ever hardcoded or invented. Verification requires an
 *   explicit caller-supplied trust root (`pinnedKeyId` + `trustedKeys`) and fails closed with
 *   `KEY_UNPINNED` whenever unpinned.
 * - D3: Signed deployment IDs are immutable and never rebound to another contract address,
 *   program ID, chain/genesis, runtime bytecode/programData hash, or ABI/IDL artifact digest,
 *   nor silently dropped or duplicated under a new deployment ID.
 * - ReleaseEnabled=0: Every result sets `releaseEnabled: false`; no signing, storage, network,
 *   or live-chain authority is granted here.
 */
import {
  MAX_REGISTRY_BYTES,
  parseTradeBinding,
  type DeploymentV1,
  type RegistryV1,
  type TradeBinding,
} from '../../schemas/index.ts';
import { RegistryService } from '../../domain/index.ts';
import {
  ABI_IDL_LIMITS,
  canonicalJsonSha256,
  verifyDeploymentArtifactIdentity,
  type Sha256DigestFn,
  type VerifiedEvmAbiIdentity,
  type VerifiedSolanaIdlIdentity,
} from './abi-idl-identity.ts';
import {
  RELEASE_LIMITS,
  readUntrustedReleaseManifest,
  verifyRelease,
  type ReleaseErrorCode,
} from './release-manifest.ts';

export const DEPLOYMENT_ARCHIVE_FORMAT = 'p2p-offramp/deployment-archive/v1';

export const DEPLOYMENT_ARCHIVE_LIMITS = Object.freeze({
  manifestBytes: RELEASE_LIMITS.manifestBytes,
  registryBytes: MAX_REGISTRY_BYTES,
  artifactBytes: ABI_IDL_LIMITS.artifactBytes,
  maxArtifacts: 32,
  maxDeployments: 512,
  maxExtraAssets: 64,
});

export type DeploymentArchiveErrorCode =
  | 'KEY_UNPINNED'
  | 'KEY_UNTRUSTED'
  | 'SIGNATURE_INVALID'
  | 'MANIFEST_EXPIRED'
  | 'ROLLBACK_DETECTED'
  | 'DEPLOYMENT_ID_REBOUND'
  | 'DEPLOYMENT_ADDRESS_REUSED'
  | 'DEPLOYMENT_DROPPED'
  | 'CHAIN_IDENTITY_MUTATED'
  | 'ARCHIVE_DIGEST_MISMATCH'
  | 'ARTIFACT_IDENTITY_INVALID'
  | 'RECOVERY_BINDING_MISMATCH'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_VERSION'
  | 'LIMIT_EXCEEDED'
  | 'UNAVAILABLE';

export type DeploymentArchiveResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: DeploymentArchiveErrorCode }> }>;

/**
 * Caller-supplied trust root (D2). Passing `null`, `undefined`, a null `pinnedKeyId`,
 * or an empty `trustedKeys` list always fails closed with `KEY_UNPINNED`.
 */
export interface DeploymentTrustRoot {
  readonly pinnedKeyId: string | null;
  readonly trustedKeys: readonly JsonWebKey[];
  readonly expectedChannel: string;
}

/** Immutable D3 identity record for a single deployment inside a versioned registry. */
export interface DeploymentFingerprint {
  readonly chain: 'evm' | 'solana';
  readonly networkId: string;
  readonly chainIdentity: string;
  readonly genesisHash: string;
  readonly deploymentId: string;
  readonly address: string;
  readonly protocolVersion: 1;
  readonly runtimeKind: 'evm-code' | 'solana-program';
  readonly runtimeDigest: string;
  readonly artifactSha256: string;
}

/** Previously verified anchor state used to detect rollback, substitution, and rebinding attacks. */
export interface TrustedRegistryAnchor {
  readonly channel: string;
  readonly keyId: string;
  readonly sequence: number;
  readonly epoch: number;
  readonly createdAt: number;
  readonly manifestSha256: string;
  readonly registrySha256: string;
  readonly archiveSha256?: string;
  readonly deployments: readonly DeploymentFingerprint[];
}

export interface RegistryContinuityCandidate {
  readonly channel: string;
  readonly sequence: number;
  readonly epoch: number;
  readonly createdAt: number;
  readonly manifestSha256: string;
  readonly registrySha256: string;
  readonly predecessorDigest: string | null;
  readonly deployments: readonly DeploymentFingerprint[];
}

export interface RegistryContinuityOptions {
  /** If true, sequence advances MUST chain `predecessorDigest === anchor.manifestSha256`. */
  readonly requirePredecessorDigest?: boolean;
}

export interface RegistryContinuityResult {
  readonly previousSequence: number;
  readonly currentSequence: number;
  readonly previousEpoch: number;
  readonly currentEpoch: number;
  readonly isIdempotentRepeat: boolean;
  readonly preservedDeploymentCount: number;
  readonly newlyAddedDeploymentIds: readonly string[];
  readonly d3ContinuityVerified: true;
  readonly releaseEnabled: false;
}

export interface ArchiveArtifactInput {
  readonly path: string;
  readonly networkId: string;
  readonly deploymentId: string;
  readonly bytes: Uint8Array;
  readonly expectedCanonicalSha256?: string;
}

export interface ImmutableDeploymentArchiveInput {
  readonly format: typeof DEPLOYMENT_ARCHIVE_FORMAT;
  readonly epoch: number;
  readonly manifestBytes: Uint8Array;
  readonly manifestEnvelope: unknown;
  readonly registryPath: string;
  readonly registryBytes: Uint8Array;
  readonly artifacts: readonly ArchiveArtifactInput[];
  readonly expectedArchiveSha256?: string;
  readonly extraManifestAssets?: readonly { readonly path: string; readonly bytes: Uint8Array }[];
}

export interface VerifyDeploymentArchiveOptions {
  /**
   * `'current'` enforces live manifest expiry (`now < expiresAt`).
   * `'historical-offline'` verifies archived historical deployment pins even after the 30-day
   * release window has elapsed, for offline recovery of existing escrows only (`historicalOnly: true`).
   */
  readonly mode?: 'current' | 'historical-offline';
  readonly nowSeconds?: () => number;
  readonly previousAnchor?: TrustedRegistryAnchor;
  readonly requirePredecessorDigest?: boolean;
  readonly deploymentDigestKind?: 'raw' | 'canonical';
  readonly sha256?: Sha256DigestFn;
}

export interface VerifiedArchiveArtifact {
  readonly path: string;
  readonly networkId: string;
  readonly deploymentId: string;
  readonly identity: VerifiedEvmAbiIdentity | VerifiedSolanaIdlIdentity;
}

export interface VerifiedDeploymentArchive {
  readonly format: typeof DEPLOYMENT_ARCHIVE_FORMAT;
  readonly mode: 'current' | 'historical-offline';
  readonly historicalOnly: boolean;
  readonly channel: string;
  readonly keyId: string;
  readonly sequence: number;
  readonly epoch: number;
  readonly releaseId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly predecessorDigest: string | null;
  readonly manifestSha256: string;
  readonly registrySha256: string;
  readonly archiveSha256: string;
  readonly registryPath: string;
  readonly registry: RegistryV1;
  readonly deployments: readonly DeploymentFingerprint[];
  readonly verifiedArtifacts: readonly VerifiedArchiveArtifact[];
  readonly continuity: RegistryContinuityResult | null;
  readonly offlineVerified: true;
  readonly releaseEnabled: false;
}

export interface RecoveryBindingRecord {
  readonly binding: TradeBinding;
  readonly expectedChain: 'evm' | 'solana';
  readonly expectedChainIdentity: string;
  readonly expectedGenesisHash: string;
  readonly expectedDeploymentAddress: string;
  readonly walletAddress: string;
  readonly sellerAddress: string;
  readonly buyerAddress: string;
  readonly expectedRole?: 'seller' | 'buyer';
  readonly expectedRuntimeDigest?: string;
  readonly expectedArtifactSha256?: string;
}

export interface VerifiedRecoveryBinding {
  readonly binding: TradeBinding;
  readonly deployment: DeploymentFingerprint;
  readonly walletAddress: string;
  readonly matchedRole: 'seller' | 'buyer';
  readonly sellerAddress: string;
  readonly buyerAddress: string;
  readonly originalDeploymentBound: true;
  readonly releaseEnabled: false;
}

const errorCodes = new WeakMap<object, DeploymentArchiveErrorCode>();
class ArchiveError extends Error {
  readonly code: DeploymentArchiveErrorCode;
  constructor(code: DeploymentArchiveErrorCode) {
    super('Deployment archive verification refused.');
    this.code = code;
    errorCodes.set(this, code);
  }
}

const fail = (code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): never => { throw new ArchiveError(code); };
const codeOf = (error: unknown, fallback: DeploymentArchiveErrorCode = 'INVALID_INPUT'): DeploymentArchiveErrorCode =>
  typeof error === 'object' && error !== null ? errorCodes.get(error) ?? fallback : fallback;

const HEX64 = /^[0-9a-f]{64}$/;
const EVM_HEX64 = /^0x[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-f]{40}$/;
const EVM_ZERO = `0x${'0'.repeat(40)}`;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATH_RE = /^[a-zA-Z0-9._/-]{1,240}$/;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SOLANA_SYSTEM_PROGRAM = '11111111111111111111111111111111';
const typedProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(typedProto, 'byteLength')!.get!;
const intrinsicBuffer = Object.getOwnPropertyDescriptor(typedProto, 'buffer')!.get!;
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function ownObject(
  input: unknown,
  allowed: readonly string[],
  required: readonly string[],
  code: DeploymentArchiveErrorCode = 'INVALID_INPUT',
): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(code);
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return fail(code); }
  if (proto !== Object.prototype && proto !== null) return fail(code);
  let keys: (string | symbol)[];
  try { keys = Reflect.ownKeys(input); } catch { return fail(code); }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) return fail(code);
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(input, key); } catch { return fail(code); }
    if (!desc || !desc.enumerable || !('value' in desc)) return fail(code);
    out[key] = desc.value;
  }
  for (const req of required) {
    if (!Object.hasOwn(out, req)) return fail(code);
  }
  return out;
}

function ownArray(input: unknown, max: number, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): unknown[] {
  if (!Array.isArray(input)) return fail(code);
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return fail(code); }
  if (proto !== Array.prototype) return fail(code);
  let lenDesc: PropertyDescriptor | undefined;
  let keys: (string | symbol)[];
  try {
    lenDesc = Object.getOwnPropertyDescriptor(input, 'length');
    keys = Reflect.ownKeys(input);
  } catch {
    return fail(code);
  }
  const length = lenDesc && 'value' in lenDesc ? lenDesc.value : undefined;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return fail(code);
  if (length > max) return fail('LIMIT_EXCEEDED');
  if (keys.length !== length + 1) return fail(code);
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(input, String(i)); } catch { return fail(code); }
    if (!desc || !desc.enumerable || !('value' in desc)) return fail(code);
    out.push(desc.value);
  }
  return out;
}

function snapshotBytes(input: unknown, max: number, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'object' || input === null || Object.getPrototypeOf(input) !== Uint8Array.prototype) {
    return fail(code);
  }
  let length: number;
  let backing: unknown;
  try {
    length = Reflect.apply(intrinsicByteLength, input, []) as number;
    backing = Reflect.apply(intrinsicBuffer, input, []);
  } catch {
    return fail(code);
  }
  if (!(backing instanceof ArrayBuffer) || length < 1) return fail(code);
  if (length > max) return fail('LIMIT_EXCEEDED');
  const copy = new Uint8Array(length);
  try { Reflect.apply(Uint8Array.prototype.set, copy, [input]); } catch { return fail(code); }
  return copy;
}

function safeInt(input: unknown, min: number, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min) return fail(code);
  return input;
}

function hex64(input: unknown, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || !HEX64.test(input)) return fail(code);
  return input;
}

function idText(input: unknown, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || !ID_RE.test(input) || input.includes('..')) return fail(code);
  return input;
}

function assetPath(input: unknown, code: DeploymentArchiveErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || !PATH_RE.test(input) || input.startsWith('/') ||
      input.split('/').some(part => !part || part === '.' || part === '..')) {
    return fail(code);
  }
  return input;
}

function isSolanaPubkey(input: unknown): input is string {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return false;
  let value = 0n;
  for (const ch of input) {
    const digit = BASE58.indexOf(ch);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  const leading = input.length - input.replace(/^1+/, '').length;
  const body = value === 0n ? 0 : (value.toString(16).length + 1) >> 1;
  return leading + body === 32;
}

function isValidChainAddress(chain: 'evm' | 'solana', value: unknown): value is string {
  if (chain === 'evm') return typeof value === 'string' && EVM_ADDR.test(value) && value !== EVM_ZERO;
  return isSolanaPubkey(value) && value !== SOLANA_SYSTEM_PROGRAM;
}

function parseFingerprint(input: unknown): DeploymentFingerprint {
  const raw = ownObject(
    input,
    ['chain', 'networkId', 'chainIdentity', 'genesisHash', 'deploymentId', 'address', 'protocolVersion', 'runtimeKind', 'runtimeDigest', 'artifactSha256'],
    ['chain', 'networkId', 'chainIdentity', 'genesisHash', 'deploymentId', 'address', 'protocolVersion', 'runtimeKind', 'runtimeDigest', 'artifactSha256'],
    'INVALID_INPUT',
  );
  const chain = raw.chain === 'evm' || raw.chain === 'solana' ? raw.chain : fail('INVALID_INPUT');
  const networkId = idText(raw.networkId);
  const deploymentId = idText(raw.deploymentId);
  if (raw.protocolVersion !== 1) return fail('UNSUPPORTED_VERSION');
  const runtimeDigest = hex64(raw.runtimeDigest);
  const artifactSha256 = hex64(raw.artifactSha256);

  if (chain === 'evm') {
    if (typeof raw.chainIdentity !== 'string' || !/^[1-9][0-9]{0,19}$/.test(raw.chainIdentity)) return fail('INVALID_INPUT');
    if (typeof raw.genesisHash !== 'string' || !EVM_HEX64.test(raw.genesisHash)) return fail('INVALID_INPUT');
    if (typeof raw.address !== 'string' || !EVM_ADDR.test(raw.address) || raw.address === EVM_ZERO) return fail('INVALID_INPUT');
    if (raw.runtimeKind !== 'evm-code') return fail('INVALID_INPUT');
    return Object.freeze({
      chain: 'evm',
      networkId,
      chainIdentity: raw.chainIdentity,
      genesisHash: raw.genesisHash,
      deploymentId,
      address: raw.address,
      protocolVersion: 1,
      runtimeKind: 'evm-code',
      runtimeDigest,
      artifactSha256,
    });
  }
  if (!isSolanaPubkey(raw.chainIdentity) || !isSolanaPubkey(raw.genesisHash) || raw.chainIdentity !== raw.genesisHash) {
    return fail('INVALID_INPUT');
  }
  if (!isSolanaPubkey(raw.address)) return fail('INVALID_INPUT');
  if (raw.runtimeKind !== 'solana-program') return fail('INVALID_INPUT');
  return Object.freeze({
    chain: 'solana',
    networkId,
    chainIdentity: raw.chainIdentity,
    genesisHash: raw.genesisHash,
    deploymentId,
    address: raw.address,
    protocolVersion: 1,
    runtimeKind: 'solana-program',
    runtimeDigest,
    artifactSha256,
  });
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function mapReleaseError(code: ReleaseErrorCode): DeploymentArchiveErrorCode {
  switch (code) {
    case 'KEY_UNTRUSTED': return 'KEY_UNTRUSTED';
    case 'SIGNATURE_INVALID': return 'SIGNATURE_INVALID';
    case 'MANIFEST_EXPIRED': return 'MANIFEST_EXPIRED';
    case 'RELEASE_ROLLBACK': return 'ROLLBACK_DETECTED';
    case 'ASSET_MISMATCH': return 'ARCHIVE_DIGEST_MISMATCH';
    case 'UNAVAILABLE': return 'UNAVAILABLE';
    case 'CANCELLED': return 'UNAVAILABLE';
    case 'MANIFEST_UNSUPPORTED': return 'INVALID_INPUT';
  }
}

/**
 * Deterministically extracts frozen D3 deployment fingerprints from a validated RegistryV1.
 */
export function extractDeploymentFingerprints(registry: RegistryV1): readonly DeploymentFingerprint[] {
  const fingerprints: DeploymentFingerprint[] = [];
  for (const net of registry.networks) {
    for (const dep of net.deployments) {
      const runtimeKind = dep.runtime.kind;
      const runtimeDigest = dep.runtime.kind === 'evm-code' ? dep.runtime.keccak256 : dep.runtime.programDataSha256;
      fingerprints.push(Object.freeze({
        chain: net.chain,
        networkId: net.id,
        chainIdentity: net.chainIdentity,
        genesisHash: net.genesisHash,
        deploymentId: dep.id,
        address: dep.address,
        protocolVersion: dep.protocolVersion,
        runtimeKind,
        runtimeDigest,
        artifactSha256: dep.artifactSha256,
      }));
    }
  }
  fingerprints.sort((a, b) =>
    compareCodeUnits(a.networkId, b.networkId) || compareCodeUnits(a.deploymentId, b.deploymentId));
  return Object.freeze(fingerprints);
}

/**
 * Verifies monotonic registry sequence/epoch progression (rollback detection) and D3 immutable
 * deployment continuity (rebinding, address reuse, chain identity mutation, and silent dropping).
 */
export function verifyRegistryContinuity(
  anchorInput: TrustedRegistryAnchor,
  candidateInput: RegistryContinuityCandidate,
  options: RegistryContinuityOptions = {},
): DeploymentArchiveResult<RegistryContinuityResult> {
  try {
    const anchorRaw = ownObject(
      anchorInput,
      ['channel', 'keyId', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'archiveSha256', 'deployments'],
      ['channel', 'keyId', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'deployments'],
      'INVALID_INPUT',
    );
    const candidateRaw = ownObject(
      candidateInput,
      ['channel', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'predecessorDigest', 'deployments'],
      ['channel', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'predecessorDigest', 'deployments'],
      'INVALID_INPUT',
    );
    const opts = ownObject(options, ['requirePredecessorDigest'], [], 'INVALID_INPUT');
    const requirePred = opts.requirePredecessorDigest === true;
    if (opts.requirePredecessorDigest !== undefined && typeof opts.requirePredecessorDigest !== 'boolean') {
      return fail('INVALID_INPUT');
    }

    if (typeof anchorRaw.channel !== 'string' || anchorRaw.channel.length < 1 || anchorRaw.channel.length > 64 ||
        typeof candidateRaw.channel !== 'string' || candidateRaw.channel.length < 1 || candidateRaw.channel.length > 64) {
      return fail('INVALID_INPUT');
    }
    hex64(anchorRaw.keyId);
    const anchorSeq = safeInt(anchorRaw.sequence, 1);
    const anchorEpoch = safeInt(anchorRaw.epoch, 1);
    const anchorCreatedAt = safeInt(anchorRaw.createdAt, 0);
    const anchorManifestSha = hex64(anchorRaw.manifestSha256);
    const anchorRegistrySha = hex64(anchorRaw.registrySha256);
    if (anchorRaw.archiveSha256 !== undefined) hex64(anchorRaw.archiveSha256);

    const candSeq = safeInt(candidateRaw.sequence, 1);
    const candEpoch = safeInt(candidateRaw.epoch, 1);
    const candCreatedAt = safeInt(candidateRaw.createdAt, 0);
    const candManifestSha = hex64(candidateRaw.manifestSha256);
    const candRegistrySha = hex64(candidateRaw.registrySha256);
    const candPred = candidateRaw.predecessorDigest === null ? null : hex64(candidateRaw.predecessorDigest);

    if (candidateRaw.channel !== anchorRaw.channel) return fail('CHAIN_IDENTITY_MUTATED');

    // Monotonic rollback checks: sequence, epoch, and timestamp must never regress.
    if (candSeq < anchorSeq || candEpoch < anchorEpoch || candCreatedAt < anchorCreatedAt) {
      return fail('ROLLBACK_DETECTED');
    }
    const isIdempotentRepeat = candSeq === anchorSeq;
    if (isIdempotentRepeat) {
      if (candManifestSha !== anchorManifestSha || candRegistrySha !== anchorRegistrySha ||
          candEpoch !== anchorEpoch || candCreatedAt !== anchorCreatedAt) {
        return fail('ROLLBACK_DETECTED');
      }
    } else {
      if (candPred !== null && candPred !== anchorManifestSha) return fail('ROLLBACK_DETECTED');
      if (requirePred && candPred !== anchorManifestSha) return fail('ROLLBACK_DETECTED');
    }

    const anchorDeps = ownArray(anchorRaw.deployments, DEPLOYMENT_ARCHIVE_LIMITS.maxDeployments).map(parseFingerprint);
    const candDeps = ownArray(candidateRaw.deployments, DEPLOYMENT_ARCHIVE_LIMITS.maxDeployments).map(parseFingerprint);

    const anchorNetMap = new Map<string, { chain: string; chainIdentity: string; genesisHash: string }>();
    const anchorByKey = new Map<string, DeploymentFingerprint>();
    const anchorByAddress = new Map<string, DeploymentFingerprint>();
    for (const dep of anchorDeps) {
      const idKey = `${dep.networkId}/${dep.deploymentId}`;
      const addrKey = `${dep.networkId}/${dep.address}`;
      if (anchorByKey.has(idKey) || anchorByAddress.has(addrKey)) return fail('INVALID_INPUT');
      const existingNet = anchorNetMap.get(dep.networkId);
      if (existingNet && (existingNet.chain !== dep.chain || existingNet.chainIdentity !== dep.chainIdentity || existingNet.genesisHash !== dep.genesisHash)) {
        return fail('INVALID_INPUT');
      }
      anchorNetMap.set(dep.networkId, { chain: dep.chain, chainIdentity: dep.chainIdentity, genesisHash: dep.genesisHash });
      anchorByKey.set(idKey, dep);
      anchorByAddress.set(addrKey, dep);
    }

    const candByKey = new Map<string, DeploymentFingerprint>();
    const candByAddress = new Map<string, DeploymentFingerprint>();
    const newlyAdded: string[] = [];

    for (const dep of candDeps) {
      const idKey = `${dep.networkId}/${dep.deploymentId}`;
      const addrKey = `${dep.networkId}/${dep.address}`;
      if (candByKey.has(idKey)) return fail('DEPLOYMENT_ID_REBOUND');
      if (candByAddress.has(addrKey)) return fail('DEPLOYMENT_ADDRESS_REUSED');

      const priorNet = anchorNetMap.get(dep.networkId);
      if (priorNet && (priorNet.chain !== dep.chain || priorNet.chainIdentity !== dep.chainIdentity || priorNet.genesisHash !== dep.genesisHash)) {
        return fail('CHAIN_IDENTITY_MUTATED');
      }

      const priorSameAddr = anchorByAddress.get(addrKey);
      if (priorSameAddr && priorSameAddr.deploymentId !== dep.deploymentId) {
        return fail('DEPLOYMENT_ADDRESS_REUSED');
      }

      const priorSameId = anchorByKey.get(idKey);
      if (priorSameId) {
        if (priorSameId.chain !== dep.chain || priorSameId.chainIdentity !== dep.chainIdentity || priorSameId.genesisHash !== dep.genesisHash) {
          return fail('CHAIN_IDENTITY_MUTATED');
        }
        if (priorSameId.address !== dep.address || priorSameId.protocolVersion !== dep.protocolVersion ||
            priorSameId.runtimeKind !== dep.runtimeKind || priorSameId.runtimeDigest !== dep.runtimeDigest ||
            priorSameId.artifactSha256 !== dep.artifactSha256) {
          return fail('DEPLOYMENT_ID_REBOUND');
        }
      } else {
        newlyAdded.push(idKey);
      }

      candByKey.set(idKey, dep);
      candByAddress.set(addrKey, dep);
    }

    for (const [idKey] of anchorByKey) {
      if (!candByKey.has(idKey)) return fail('DEPLOYMENT_DROPPED');
    }

    newlyAdded.sort(compareCodeUnits);
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        previousSequence: anchorSeq,
        currentSequence: candSeq,
        previousEpoch: anchorEpoch,
        currentEpoch: candEpoch,
        isIdempotentRepeat,
        preservedDeploymentCount: anchorByKey.size,
        newlyAddedDeploymentIds: Object.freeze(newlyAdded),
        d3ContinuityVerified: true as const,
        releaseEnabled: false as const,
      }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: codeOf(error) }) });
  }
}

/**
 * Offline verification of an immutable deployment archive (G15 signed manifest + G11 registry +
 * ABI/IDL identity + deterministic archive bundle digest + optional D3 continuity / rollback checks).
 *
 * Strictly preserves D2: fails closed with `KEY_UNPINNED` if no pinned trust root is supplied.
 */
export async function verifyDeploymentArchive(
  archiveInput: ImmutableDeploymentArchiveInput,
  trustRootInput: DeploymentTrustRoot | null | undefined,
  options: VerifyDeploymentArchiveOptions = {},
): Promise<DeploymentArchiveResult<VerifiedDeploymentArchive>> {
  try {
    // D2 fail-closed gate: refuse immediately before parsing untrusted inputs when unpinned.
    if (trustRootInput === null || trustRootInput === undefined) return fail('KEY_UNPINNED');
    const trustRoot = ownObject(
      trustRootInput,
      ['pinnedKeyId', 'trustedKeys', 'expectedChannel'],
      ['pinnedKeyId', 'trustedKeys', 'expectedChannel'],
      'KEY_UNPINNED',
    );
    if (trustRoot.pinnedKeyId === null || trustRoot.pinnedKeyId === undefined) return fail('KEY_UNPINNED');
    const pinnedKeyId = hex64(trustRoot.pinnedKeyId, 'KEY_UNTRUSTED');
    const trustedKeys = ownArray(trustRoot.trustedKeys, RELEASE_LIMITS.trustedKeys, 'KEY_UNTRUSTED');
    if (trustedKeys.length === 0) return fail('KEY_UNPINNED');
    if (typeof trustRoot.expectedChannel !== 'string' || trustRoot.expectedChannel.length < 1 || trustRoot.expectedChannel.length > 64) {
      return fail('INVALID_INPUT');
    }
    const expectedChannel = trustRoot.expectedChannel;

    const opts = ownObject(
      options,
      ['mode', 'nowSeconds', 'previousAnchor', 'requirePredecessorDigest', 'deploymentDigestKind', 'sha256'],
      [],
      'INVALID_INPUT',
    );
    const mode: 'current' | 'historical-offline' = opts.mode === undefined
      ? 'current'
      : (opts.mode === 'current' || opts.mode === 'historical-offline' ? opts.mode : fail('INVALID_INPUT'));
    if (opts.nowSeconds !== undefined && typeof opts.nowSeconds !== 'function') return fail('INVALID_INPUT');
    if (opts.sha256 !== undefined && typeof opts.sha256 !== 'function') return fail('INVALID_INPUT');
    const sha256 = opts.sha256 as Sha256DigestFn | undefined;
    const deploymentDigestKind = opts.deploymentDigestKind === undefined
      ? 'raw'
      : (opts.deploymentDigestKind === 'raw' || opts.deploymentDigestKind === 'canonical' ? opts.deploymentDigestKind : fail('INVALID_INPUT'));

    const archive = ownObject(
      archiveInput,
      ['format', 'epoch', 'manifestBytes', 'manifestEnvelope', 'registryPath', 'registryBytes', 'artifacts', 'expectedArchiveSha256', 'extraManifestAssets'],
      ['format', 'epoch', 'manifestBytes', 'manifestEnvelope', 'registryPath', 'registryBytes', 'artifacts'],
      'INVALID_INPUT',
    );
    if (archive.format !== DEPLOYMENT_ARCHIVE_FORMAT) return fail('UNSUPPORTED_VERSION');
    const epoch = safeInt(archive.epoch, 1);
    const manifestBytes = snapshotBytes(archive.manifestBytes, DEPLOYMENT_ARCHIVE_LIMITS.manifestBytes);
    const registryPath = assetPath(archive.registryPath);
    const registryBytes = snapshotBytes(archive.registryBytes, DEPLOYMENT_ARCHIVE_LIMITS.registryBytes);
    const expectedArchiveSha256 = archive.expectedArchiveSha256 === undefined ? undefined : hex64(archive.expectedArchiveSha256);

    const rawArtifacts = ownArray(archive.artifacts, DEPLOYMENT_ARCHIVE_LIMITS.maxArtifacts);
    if (rawArtifacts.length === 0) return fail('INVALID_INPUT');
    const artifacts: Array<{
      readonly path: string;
      readonly networkId: string;
      readonly deploymentId: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly expectedCanonicalSha256: string | undefined;
    }> = [];
    const seenDeploymentArtifacts = new Set<string>();
    const manifestAssetMap = new Map<string, Uint8Array<ArrayBuffer>>();
    manifestAssetMap.set(registryPath, registryBytes);

    for (const rawItem of rawArtifacts) {
      const item = ownObject(
        rawItem,
        ['path', 'networkId', 'deploymentId', 'bytes', 'expectedCanonicalSha256'],
        ['path', 'networkId', 'deploymentId', 'bytes'],
        'INVALID_INPUT',
      );
      const path = assetPath(item.path);
      const networkId = idText(item.networkId);
      const deploymentId = idText(item.deploymentId);
      const bytes = snapshotBytes(item.bytes, DEPLOYMENT_ARCHIVE_LIMITS.artifactBytes);
      const expectedCanonical = item.expectedCanonicalSha256 === undefined ? undefined : hex64(item.expectedCanonicalSha256);
      const depKey = `${networkId}/${deploymentId}`;
      if (seenDeploymentArtifacts.has(depKey)) return fail('INVALID_INPUT');
      seenDeploymentArtifacts.add(depKey);

      const existing = manifestAssetMap.get(path);
      if (existing !== undefined) {
        if (!bytesEqual(existing, bytes)) return fail('ARCHIVE_DIGEST_MISMATCH');
      } else {
        manifestAssetMap.set(path, bytes);
      }
      artifacts.push({ path, networkId, deploymentId, bytes, expectedCanonicalSha256: expectedCanonical });
    }

    if (archive.extraManifestAssets !== undefined) {
      const extras = ownArray(archive.extraManifestAssets, DEPLOYMENT_ARCHIVE_LIMITS.maxExtraAssets);
      for (const rawExtra of extras) {
        const extra = ownObject(rawExtra, ['path', 'bytes'], ['path', 'bytes'], 'INVALID_INPUT');
        const path = assetPath(extra.path);
        const bytes = snapshotBytes(extra.bytes, DEPLOYMENT_ARCHIVE_LIMITS.registryBytes);
        if (manifestAssetMap.has(path)) return fail('ARCHIVE_DIGEST_MISMATCH');
        manifestAssetMap.set(path, bytes);
      }
    }

    // Read untrusted manifest only to inspect its creation time when verifying a historical offline archive.
    const untrusted = readUntrustedReleaseManifest(manifestBytes);
    if (!untrusted.ok) return fail(mapReleaseError(untrusted.error.code));

    const manifestAssets = Array.from(manifestAssetMap.entries()).map(([path, bytes]) => ({ path, bytes }));
    const verifyNow = mode === 'historical-offline'
      ? () => untrusted.value.createdAt
      : (opts.nowSeconds as (() => number) | undefined);

    const anchor = opts.previousAnchor as TrustedRegistryAnchor | undefined;
    const highestSequence = anchor ? safeInt(ownObject(anchor, ['channel', 'keyId', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'archiveSha256', 'deployments'], ['sequence']).sequence, 1) : 0;
    const installedManifestSha256 = anchor ? hex64(ownObject(anchor, ['channel', 'keyId', 'sequence', 'epoch', 'createdAt', 'manifestSha256', 'registrySha256', 'archiveSha256', 'deployments'], ['manifestSha256']).manifestSha256) : undefined;

    const releaseOptions: {
      channel: string;
      assets: readonly { readonly path: string; readonly bytes: Uint8Array }[];
      nowSeconds?: () => number;
      installedManifestSha256?: string;
    } = {
      channel: expectedChannel,
      assets: manifestAssets,
    };
    if (verifyNow !== undefined) releaseOptions.nowSeconds = verifyNow;
    if (installedManifestSha256 !== undefined) releaseOptions.installedManifestSha256 = installedManifestSha256;

    const verifiedRelease = await verifyRelease(
      manifestBytes,
      archive.manifestEnvelope,
      trustedKeys,
      highestSequence,
      releaseOptions,
    );
    if (!verifiedRelease.ok) return fail(mapReleaseError(verifiedRelease.error.code));
    if (verifiedRelease.value.keyId !== pinnedKeyId) return fail('KEY_UNTRUSTED');

    const manifest = verifiedRelease.value.manifest;
    const registryAssetEntry = manifest.assets.find(asset => asset.path === registryPath);
    if (!registryAssetEntry || registryAssetEntry.bytes !== registryBytes.byteLength) {
      return fail('ARCHIVE_DIGEST_MISMATCH');
    }

    const registryService = sha256 ? new RegistryService(sha256) : new RegistryService();
    const loadedRegistry = await registryService.load(registryBytes, registryAssetEntry.sha256);
    if (!loadedRegistry.ok) {
      return fail(loadedRegistry.error.code === 'INTEGRITY_FAILURE'
        ? 'ARCHIVE_DIGEST_MISMATCH'
        : loadedRegistry.error.code === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : 'INVALID_INPUT');
    }
    const registry = loadedRegistry.value;
    if (registry.releaseId !== manifest.releaseId) return fail('ARCHIVE_DIGEST_MISMATCH');

    const fingerprints = extractDeploymentFingerprints(registry);
    if (fingerprints.length === 0) return fail('INVALID_INPUT');

    const deploymentLookup = new Map<string, DeploymentV1>();
    for (const net of registry.networks) {
      for (const dep of net.deployments) deploymentLookup.set(`${net.id}/${dep.id}`, dep);
    }

    // Fail closed if any deployment in the signed registry lacks a verified ABI/IDL artifact or vice versa.
    if (artifacts.length !== deploymentLookup.size) return fail('ARCHIVE_DIGEST_MISMATCH');

    const verifiedArtifacts: VerifiedArchiveArtifact[] = [];
    for (const artifact of artifacts) {
      const depKey = `${artifact.networkId}/${artifact.deploymentId}`;
      const dep = deploymentLookup.get(depKey);
      if (!dep) return fail('ARCHIVE_DIGEST_MISMATCH');

      const manifestAsset = manifest.assets.find(entry => entry.path === artifact.path);
      if (!manifestAsset || manifestAsset.bytes !== artifact.bytes.byteLength) {
        return fail('ARCHIVE_DIGEST_MISMATCH');
      }

      const identityOpts: {
        expectedCanonicalSha256?: string;
        deploymentDigestKind?: 'raw' | 'canonical';
        sha256?: Sha256DigestFn;
      } = { deploymentDigestKind };
      if (artifact.expectedCanonicalSha256 !== undefined) identityOpts.expectedCanonicalSha256 = artifact.expectedCanonicalSha256;
      if (sha256 !== undefined) identityOpts.sha256 = sha256;

      const identityResult = await verifyDeploymentArtifactIdentity(artifact.bytes, dep, identityOpts);
      if (!identityResult.ok) {
        return fail(identityResult.error.code === 'DIGEST_MISMATCH'
          ? 'ARCHIVE_DIGEST_MISMATCH'
          : identityResult.error.code === 'UNAVAILABLE'
            ? 'UNAVAILABLE'
            : 'ARTIFACT_IDENTITY_INVALID');
      }
      if (identityResult.value.rawSha256 !== manifestAsset.sha256) {
        return fail('ARCHIVE_DIGEST_MISMATCH');
      }
      verifiedArtifacts.push(Object.freeze({
        path: artifact.path,
        networkId: artifact.networkId,
        deploymentId: artifact.deploymentId,
        identity: identityResult.value,
      }));
    }

    verifiedArtifacts.sort((a, b) =>
      compareCodeUnits(a.networkId, b.networkId) ||
      compareCodeUnits(a.deploymentId, b.deploymentId) ||
      compareCodeUnits(a.path, b.path));

    const archiveDigestPayload = {
      format: DEPLOYMENT_ARCHIVE_FORMAT,
      channel: manifest.channel,
      keyId: verifiedRelease.value.keyId,
      sequence: manifest.sequence,
      epoch,
      releaseId: manifest.releaseId,
      manifestSha256: verifiedRelease.value.manifestSha256,
      registryPath,
      registrySha256: registryAssetEntry.sha256,
      artifacts: verifiedArtifacts.map(item => ({
        networkId: item.networkId,
        deploymentId: item.deploymentId,
        path: item.path,
        rawSha256: item.identity.rawSha256,
        canonicalSha256: item.identity.canonicalSha256,
      })),
    };
    const computedArchiveDigest = await canonicalJsonSha256(archiveDigestPayload, sha256);
    if (!computedArchiveDigest.ok) {
      return fail(computedArchiveDigest.error.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'INVALID_INPUT');
    }
    const archiveSha256 = computedArchiveDigest.value;
    if (expectedArchiveSha256 !== undefined && archiveSha256 !== expectedArchiveSha256) {
      return fail('ARCHIVE_DIGEST_MISMATCH');
    }

    let continuity: RegistryContinuityResult | null = null;
    if (anchor !== undefined) {
      const continuityResult = verifyRegistryContinuity(
        anchor,
        {
          channel: manifest.channel,
          sequence: manifest.sequence,
          epoch,
          createdAt: manifest.createdAt,
          manifestSha256: verifiedRelease.value.manifestSha256,
          registrySha256: registryAssetEntry.sha256,
          predecessorDigest: manifest.predecessorDigest,
          deployments: fingerprints,
        },
        opts.requirePredecessorDigest === true ? { requirePredecessorDigest: true } : {},
      );
      if (!continuityResult.ok) return fail(continuityResult.error.code);
      continuity = continuityResult.value;
    }

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        format: DEPLOYMENT_ARCHIVE_FORMAT as typeof DEPLOYMENT_ARCHIVE_FORMAT,
        mode,
        historicalOnly: mode === 'historical-offline',
        channel: manifest.channel,
        keyId: verifiedRelease.value.keyId,
        sequence: manifest.sequence,
        epoch,
        releaseId: manifest.releaseId,
        createdAt: manifest.createdAt,
        expiresAt: manifest.expiresAt,
        predecessorDigest: manifest.predecessorDigest,
        manifestSha256: verifiedRelease.value.manifestSha256,
        registrySha256: registryAssetEntry.sha256,
        archiveSha256,
        registryPath,
        registry,
        deployments: fingerprints,
        verifiedArtifacts: Object.freeze(verifiedArtifacts),
        continuity,
        offlineVerified: true as const,
        releaseEnabled: false as const,
      }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: codeOf(error) }) });
  }
}

/**
 * Projects a verified archive into a minimal frozen TrustedRegistryAnchor for future
 * rollback and D3 continuity checks.
 */
export function createTrustedRegistryAnchor(verified: VerifiedDeploymentArchive): TrustedRegistryAnchor {
  return Object.freeze({
    channel: verified.channel,
    keyId: verified.keyId,
    sequence: verified.sequence,
    epoch: verified.epoch,
    createdAt: verified.createdAt,
    manifestSha256: verified.manifestSha256,
    registrySha256: verified.registrySha256,
    archiveSha256: verified.archiveSha256,
    deployments: verified.deployments,
  });
}

/**
 * Verifies that a recovery record binds strictly to an original archived deployment, chain,
 * genesis hash, runtime identity, and party wallet address (preventing cross-chain replay,
 * cross-deployment replay, and wrong-wallet recovery confusion).
 */
export function verifyRecoveryBinding(
  archiveOrDeployments: Pick<VerifiedDeploymentArchive, 'deployments'> | readonly DeploymentFingerprint[],
  recordInput: RecoveryBindingRecord,
): DeploymentArchiveResult<VerifiedRecoveryBinding> {
  try {
    let deploymentsRaw: unknown;
    if (Array.isArray(archiveOrDeployments)) {
      deploymentsRaw = archiveOrDeployments;
    } else {
      if (typeof archiveOrDeployments !== 'object' || archiveOrDeployments === null) return fail('INVALID_INPUT');
      let proto: unknown;
      try { proto = Object.getPrototypeOf(archiveOrDeployments); } catch { return fail('INVALID_INPUT'); }
      if (proto !== Object.prototype && proto !== null) return fail('INVALID_INPUT');
      let desc: PropertyDescriptor | undefined;
      try { desc = Object.getOwnPropertyDescriptor(archiveOrDeployments, 'deployments'); } catch { return fail('INVALID_INPUT'); }
      if (!desc || !desc.enumerable || !('value' in desc)) return fail('INVALID_INPUT');
      deploymentsRaw = desc.value;
    }
    const deployments = ownArray(deploymentsRaw, DEPLOYMENT_ARCHIVE_LIMITS.maxDeployments).map(parseFingerprint);

    const record = ownObject(
      recordInput,
      [
        'binding', 'expectedChain', 'expectedChainIdentity', 'expectedGenesisHash',
        'expectedDeploymentAddress', 'walletAddress', 'sellerAddress', 'buyerAddress',
        'expectedRole', 'expectedRuntimeDigest', 'expectedArtifactSha256',
      ],
      [
        'binding', 'expectedChain', 'expectedChainIdentity', 'expectedGenesisHash',
        'expectedDeploymentAddress', 'walletAddress', 'sellerAddress', 'buyerAddress',
      ],
      'INVALID_INPUT',
    );

    let binding: TradeBinding;
    try { binding = parseTradeBinding(record.binding); } catch { return fail('INVALID_INPUT'); }
    if (!HEX64.test(binding.tradeId)) return fail('INVALID_INPUT');

    const expectedChain = record.expectedChain === 'evm' || record.expectedChain === 'solana'
      ? record.expectedChain
      : fail('INVALID_INPUT');
    if (binding.chain !== expectedChain) return fail('RECOVERY_BINDING_MISMATCH');

    const expectedRole = record.expectedRole === undefined
      ? undefined
      : (record.expectedRole === 'seller' || record.expectedRole === 'buyer' ? record.expectedRole : fail('INVALID_INPUT'));
    const expectedRuntimeDigest = record.expectedRuntimeDigest === undefined ? undefined : hex64(record.expectedRuntimeDigest);
    const expectedArtifactSha256 = record.expectedArtifactSha256 === undefined ? undefined : hex64(record.expectedArtifactSha256);

    const deployment = deployments.find(
      item => item.networkId === binding.networkId && item.deploymentId === binding.deploymentId,
    );
    if (!deployment) return fail('RECOVERY_BINDING_MISMATCH');

    if (deployment.chain !== expectedChain ||
        deployment.chainIdentity !== record.expectedChainIdentity ||
        deployment.genesisHash !== record.expectedGenesisHash ||
        deployment.address !== record.expectedDeploymentAddress) {
      return fail('RECOVERY_BINDING_MISMATCH');
    }
    if (expectedRuntimeDigest !== undefined && deployment.runtimeDigest !== expectedRuntimeDigest) {
      return fail('RECOVERY_BINDING_MISMATCH');
    }
    if (expectedArtifactSha256 !== undefined && deployment.artifactSha256 !== expectedArtifactSha256) {
      return fail('RECOVERY_BINDING_MISMATCH');
    }

    if (!isValidChainAddress(expectedChain, record.sellerAddress) ||
        !isValidChainAddress(expectedChain, record.buyerAddress) ||
        !isValidChainAddress(expectedChain, record.walletAddress)) {
      return fail('RECOVERY_BINDING_MISMATCH');
    }
    const sellerAddress = record.sellerAddress;
    const buyerAddress = record.buyerAddress;
    const walletAddress = record.walletAddress;
    if (sellerAddress === buyerAddress) return fail('RECOVERY_BINDING_MISMATCH');

    let matchedRole: 'seller' | 'buyer';
    if (walletAddress === sellerAddress) matchedRole = 'seller';
    else if (walletAddress === buyerAddress) matchedRole = 'buyer';
    else return fail('RECOVERY_BINDING_MISMATCH');

    if (expectedRole !== undefined && matchedRole !== expectedRole) {
      return fail('RECOVERY_BINDING_MISMATCH');
    }

    return Object.freeze({
      ok: true,
      value: Object.freeze({
        binding,
        deployment,
        walletAddress,
        matchedRole,
        sellerAddress,
        buyerAddress,
        originalDeploymentBound: true as const,
        releaseEnabled: false as const,
      }),
    });
  } catch (error) {
    return Object.freeze({ ok: false, error: Object.freeze({ code: codeOf(error) }) });
  }
}
