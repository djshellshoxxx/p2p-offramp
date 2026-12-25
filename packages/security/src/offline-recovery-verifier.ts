/**
 * Origin-independent offline recovery bundle verifier (pure TypeScript, zero network or browser I/O).
 *
 * Designed for disaster/origin-outage recovery: given a self-contained offline recovery bundle and
 * a caller-supplied pinned trust root (D2), verifies bundle structure, version compatibility,
 * archived deployment identity, D3 continuity/anti-rollback, ABI/IDL identity, original trade terms
 * hash binding, original wallet & chain binding, encrypted backup integrity, and optional recovery
 * reference consistency.
 *
 * Non-authority guarantee: even a fully passing report grants ZERO signing, spending, broadcast,
 * release (`releaseEnabled: false`), or live-chain authority (`liveChainVerified: false`).
 * Independent direct-chain finalized reads remain mandatory before submitting any exit transaction.
 */
import {
  canonicalEnvelopeBytes,
  parseBackupBytes,
  parseBackupVerificationReceipt,
  parseRecoveryReferenceExportBytes,
  parseTradeBinding,
  sameBinding,
  type BackupV1,
  type BackupVerificationReceipt,
  type TradeBinding,
} from '../../schemas/index.ts';
import {
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
  reviewTermsDocument,
  sha256Hex,
  TERMS_REVIEW_FORMAT,
  type EvmTradeTermsV1,
  type PrivateAgreementV1,
  type RegistryLookup,
  type SolanaTermsInput,
} from '../../domain/index.ts';
import { type Sha256DigestFn } from './abi-idl-identity.ts';
import {
  verifyDeploymentArchive,
  verifyRecoveryBinding,
  type DeploymentFingerprint,
  type DeploymentTrustRoot,
  type ImmutableDeploymentArchiveInput,
  type TrustedRegistryAnchor,
  type VerifiedDeploymentArchive,
} from './deployment-archive.ts';

export const OFFLINE_RECOVERY_BUNDLE_FORMAT = 'p2p-offramp/offline-recovery-bundle/v1';
export const OFFLINE_RECOVERY_REPORT_FORMAT = 'p2p-offramp/offline-recovery-report/v1';
export const SUPPORTED_RECOVERY_BUNDLE_VERSION = 1 as const;

export type RecoveryCheckId =
  | 'bundle-structure'
  | 'version-compatibility'
  | 'deployment-archive'
  | 'registry-continuity'
  | 'abi-idl-identity'
  | 'trade-terms-binding'
  | 'wallet-chain-binding'
  | 'backup-consistency'
  | 'recovery-references';

export interface RecoveryVerificationCheck {
  readonly id: RecoveryCheckId;
  readonly status: 'pass' | 'fail' | 'skipped';
  readonly code: string;
  readonly detail: string;
}

export interface OfflineRecoveryBundleV1 {
  readonly format: typeof OFFLINE_RECOVERY_BUNDLE_FORMAT;
  readonly bundleVersion: 1;
  readonly protocolVersion: 1;
  readonly deploymentArchive: ImmutableDeploymentArchiveInput;
  readonly tradeBinding: TradeBinding;
  readonly termsHash: string;
  readonly expectedChainIdentity: string;
  readonly expectedGenesisHash: string;
  readonly expectedDeploymentAddress: string;
  readonly expectedRuntimeDigest?: string;
  readonly expectedArtifactSha256?: string;
  readonly expectedArtifactCanonicalSha256?: string;
  readonly walletAddress: string;
  readonly expectedRole?: 'seller' | 'buyer';
  readonly terms: EvmTradeTermsV1 | SolanaTermsInput;
  readonly privateAgreement?: PrivateAgreementV1;
  readonly backupBytes?: Uint8Array;
  readonly backupReceipt?: BackupVerificationReceipt;
  readonly recoveryReferencesBytes?: Uint8Array;
}

export interface OfflineRecoveryVerifyOptions {
  /** Defaults to `'historical-offline'` so archived historical deployments remain verifiable after manifest expiry. */
  readonly archiveMode?: 'current' | 'historical-offline';
  readonly nowSeconds?: () => number;
  readonly previousAnchor?: TrustedRegistryAnchor;
  readonly requirePredecessorDigest?: boolean;
  readonly deploymentDigestKind?: 'raw' | 'canonical';
  readonly sha256?: Sha256DigestFn;
  /**
   * Optional caller-supplied EIP-712 Keccak-256 tradeId recomputation hook for EVM bundles.
   * When omitted, EVM verification checks terms structure, registry asset support, and SHA-256
   * private-agreement/capability bindings, and warns to confirm `tradeIdOf(terms)` on-chain.
   */
  readonly computeEvmTradeId?: (
    terms: EvmTradeTermsV1,
    deployment: DeploymentFingerprint,
  ) => string | Promise<string>;
}

export interface OfflineRecoveryVerificationReport {
  readonly format: typeof OFFLINE_RECOVERY_REPORT_FORMAT;
  readonly bundleVersion: 1;
  readonly verified: boolean;
  readonly independentDirectChainRecoveryViable: boolean;
  readonly originIndependent: true;
  readonly releaseEnabled: false;
  readonly liveChainVerified: false;
  readonly signingAuthorityGranted: false;
  readonly archiveMode: 'current' | 'historical-offline' | null;
  readonly termsHashVerification: 'local-sha256' | 'injected-eip712' | 'agreement-and-structure-only' | 'unverified';
  readonly chain: 'evm' | 'solana' | null;
  readonly networkId: string | null;
  readonly deploymentId: string | null;
  readonly deploymentAddress: string | null;
  readonly tradeId: string | null;
  readonly walletAddress: string | null;
  readonly matchedRole: 'seller' | 'buyer' | null;
  readonly archiveSha256: string | null;
  readonly artifactRawSha256: string | null;
  readonly artifactCanonicalSha256: string | null;
  readonly backupProfileId: string | null;
  readonly backupRevision: number | null;
  readonly checks: readonly RecoveryVerificationCheck[];
  readonly passedCheckIds: readonly RecoveryCheckId[];
  readonly failedCheckIds: readonly RecoveryCheckId[];
  readonly skippedCheckIds: readonly RecoveryCheckId[];
  readonly blockingFailureCodes: readonly string[];
  readonly nonAuthorityWarnings: readonly string[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const EVM_ADDR = /^0x[0-9a-f]{40}$/;
const EVM_ZERO = `0x${'0'.repeat(40)}`;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const ORIGINAL_SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const FORBIDDEN_WRAPPED_SOL_MINTS: readonly string[] = Object.freeze([
  'So11111111111111111111111111111111111111112',
  '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]);
const BASE_NON_AUTHORITY_WARNINGS: readonly string[] = Object.freeze([
  'Offline verification does not inspect live chain state, RPC consensus, or fiat payment settlement (liveChainVerified=false).',
  'Passing offline verification grants no signing, spending, broadcast, or release authority (signingAuthorityGranted=false, releaseEnabled=false).',
  'Perform fresh finalized direct-chain reads over an independently chosen RPC and confirm on-chain escrow terms before signing any exit transaction.',
]);

const BUNDLE_ALLOWED_KEYS = [
  'format', 'bundleVersion', 'protocolVersion', 'deploymentArchive', 'tradeBinding', 'termsHash',
  'expectedChainIdentity', 'expectedGenesisHash', 'expectedDeploymentAddress', 'expectedRuntimeDigest',
  'expectedArtifactSha256', 'expectedArtifactCanonicalSha256', 'walletAddress', 'expectedRole',
  'terms', 'privateAgreement', 'backupBytes', 'backupReceipt', 'recoveryReferencesBytes',
] as const;

const BUNDLE_REQUIRED_KEYS = [
  'format', 'bundleVersion', 'protocolVersion', 'deploymentArchive', 'tradeBinding', 'termsHash',
  'expectedChainIdentity', 'expectedGenesisHash', 'expectedDeploymentAddress', 'walletAddress', 'terms',
] as const;

const EVM_TERMS_KEYS = [
  'orderId', 'revision', 'networkId', 'deploymentId', 'seller', 'buyer', 'assetKind', 'asset',
  'amountBaseUnits', 'privateAgreementHash', 'capabilitiesHash', 'sellerNonce',
  'acceptBeforeSeconds', 'escrowExpirySeconds',
] as const;

const SOLANA_TERMS_KEYS = [
  'genesisHash', 'programId', 'orderId', 'seller', 'buyer', 'assetKind', 'mint', 'tokenProgram',
  'privateAgreementHash', 'capabilitiesHash', 'sellerNonce', 'revision', 'amountBaseUnits',
  'acceptBeforeSeconds', 'escrowExpirySeconds',
] as const;

const typedProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = Object.getOwnPropertyDescriptor(typedProto, 'byteLength')!.get!;
const intrinsicBuffer = Object.getOwnPropertyDescriptor(typedProto, 'buffer')!.get!;

function readOwnPlainObject(
  input: unknown,
  allowed: readonly string[],
  required: readonly string[],
): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  let proto: unknown;
  try { proto = Object.getPrototypeOf(input); } catch { return null; }
  if (proto !== Object.prototype && proto !== null) return null;
  let keys: (string | symbol)[];
  try { keys = Reflect.ownKeys(input); } catch { return null; }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) return null;
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(input, key); } catch { return null; }
    if (!desc || !desc.enumerable || !('value' in desc)) return null;
    out[key] = desc.value;
  }
  for (const req of required) if (!Object.hasOwn(out, req)) return null;
  return out;
}

function snapshotOptionalBytes(input: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof input !== 'object' || input === null || Object.getPrototypeOf(input) !== Uint8Array.prototype) return null;
  try {
    const len = Reflect.apply(intrinsicByteLength, input, []) as number;
    const buf: unknown = Reflect.apply(intrinsicBuffer, input, []);
    if (!(buf instanceof ArrayBuffer) || len < 1) return null;
    const copy = new Uint8Array(len);
    Reflect.apply(Uint8Array.prototype.set, copy, [input]);
    return copy;
  } catch {
    return null;
  }
}

function canonicalUnsigned(value: unknown, max: bigint, min: bigint): boolean {
  if (typeof value !== 'string' || value.length > max.toString().length || !/^(0|[1-9][0-9]*)$/.test(value)) return false;
  const parsed = BigInt(value);
  return parsed >= min && parsed <= max;
}

function validateEvmTermsFields(input: unknown): EvmTradeTermsV1 | null {
  const raw = readOwnPlainObject(input, EVM_TERMS_KEYS, EVM_TERMS_KEYS);
  if (raw === null) return null;
  for (const key of EVM_TERMS_KEYS) if (typeof raw[key] !== 'string') return null;
  const terms = raw as unknown as EvmTradeTermsV1;
  const valid =
    ID_RE.test(terms.networkId) && !terms.networkId.includes('..') &&
    ID_RE.test(terms.deploymentId) && !terms.deploymentId.includes('..') &&
    HEX64.test(terms.orderId) && HEX64.test(terms.sellerNonce) &&
    HEX64.test(terms.privateAgreementHash) && HEX64.test(terms.capabilitiesHash) &&
    EVM_ADDR.test(terms.seller) && terms.seller !== EVM_ZERO &&
    EVM_ADDR.test(terms.buyer) && terms.buyer !== EVM_ZERO &&
    terms.seller !== terms.buyer &&
    canonicalUnsigned(terms.revision, U64_MAX, 1n) &&
    canonicalUnsigned(terms.amountBaseUnits, U256_MAX, 1n) &&
    canonicalUnsigned(terms.acceptBeforeSeconds, U64_MAX, 0n) &&
    canonicalUnsigned(terms.escrowExpirySeconds, U64_MAX, 0n) &&
    (terms.assetKind === 'native'
      ? terms.asset === EVM_ZERO
      : terms.assetKind === 'erc20' && EVM_ADDR.test(terms.asset) && terms.asset !== EVM_ZERO);
  return valid ? Object.freeze({ ...terms }) : null;
}

function validateSolanaTermsObject(input: unknown): SolanaTermsInput | null {
  const raw = readOwnPlainObject(input, SOLANA_TERMS_KEYS, SOLANA_TERMS_KEYS);
  if (raw === null) return null;
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of SOLANA_TERMS_KEYS) {
    const val = raw[key];
    if (typeof val !== 'string' && val !== null) return null;
    copy[key] = val;
  }
  return Object.freeze(copy) as unknown as SolanaTermsInput;
}

async function computeSha256(bytes: Uint8Array<ArrayBuffer>, sha256?: Sha256DigestFn): Promise<string | null> {
  try {
    return await sha256Hex(bytes, sha256);
  } catch {
    return null;
  }
}

function registryLookupFromArchive(archive: VerifiedDeploymentArchive): RegistryLookup {
  return {
    network: id => archive.registry.networks.find(n => n.id === id) ?? null,
    deployment: (networkId, deploymentId) =>
      archive.registry.networks.find(n => n.id === networkId)?.deployments.find(d => d.id === deploymentId) ?? null,
  };
}

/**
 * Verifies a complete offline recovery bundle without network access or application origin availability.
 * Never throws on untrusted or malformed input; always produces a frozen, auditable report.
 */
export async function verifyOfflineRecoveryBundle(
  bundleInput: unknown,
  trustRoot: DeploymentTrustRoot | null | undefined,
  optionsInput: OfflineRecoveryVerifyOptions = {},
): Promise<OfflineRecoveryVerificationReport> {
  const checks: RecoveryVerificationCheck[] = [];
  const warnings: string[] = [...BASE_NON_AUTHORITY_WARNINGS];

  const recordCheck = (id: RecoveryCheckId, status: 'pass' | 'fail' | 'skipped', code: string, detail: string): void => {
    checks.push(Object.freeze({ id, status, code, detail }));
  };

  let archiveMode: 'current' | 'historical-offline' | null = null;
  let termsHashVerification: OfflineRecoveryVerificationReport['termsHashVerification'] = 'unverified';
  let chain: 'evm' | 'solana' | null = null;
  let networkId: string | null = null;
  let deploymentId: string | null = null;
  let deploymentAddress: string | null = null;
  let tradeId: string | null = null;
  let walletAddress: string | null = null;
  let matchedRole: 'seller' | 'buyer' | null = null;
  let archiveSha256: string | null = null;
  let artifactRawSha256: string | null = null;
  let artifactCanonicalSha256: string | null = null;
  let backupProfileId: string | null = null;
  let backupRevision: number | null = null;

  const finalize = (): OfflineRecoveryVerificationReport => {
    const passed = checks.filter(c => c.status === 'pass').map(c => c.id);
    const failed = checks.filter(c => c.status === 'fail').map(c => c.id);
    const skipped = checks.filter(c => c.status === 'skipped').map(c => c.id);
    const blockingFailureCodes = [...new Set(checks.filter(c => c.status === 'fail').map(c => c.code))];
    const requiredPassIds: readonly RecoveryCheckId[] = [
      'bundle-structure',
      'version-compatibility',
      'deployment-archive',
      'abi-idl-identity',
      'trade-terms-binding',
      'wallet-chain-binding',
    ];
    const allRequiredPassed = requiredPassIds.every(id => passed.includes(id));
    const verified = failed.length === 0 && allRequiredPassed;
    return Object.freeze({
      format: OFFLINE_RECOVERY_REPORT_FORMAT,
      bundleVersion: SUPPORTED_RECOVERY_BUNDLE_VERSION,
      verified,
      independentDirectChainRecoveryViable: verified,
      originIndependent: true as const,
      releaseEnabled: false as const,
      liveChainVerified: false as const,
      signingAuthorityGranted: false as const,
      archiveMode,
      termsHashVerification,
      chain,
      networkId,
      deploymentId,
      deploymentAddress,
      tradeId,
      walletAddress,
      matchedRole,
      archiveSha256,
      artifactRawSha256,
      artifactCanonicalSha256,
      backupProfileId,
      backupRevision,
      checks: Object.freeze(checks),
      passedCheckIds: Object.freeze(passed),
      failedCheckIds: Object.freeze(failed),
      skippedCheckIds: Object.freeze(skipped),
      blockingFailureCodes: Object.freeze(blockingFailureCodes),
      nonAuthorityWarnings: Object.freeze(warnings),
    });
  };

  // Validate options strictly before reading bundle data.
  const opts = readOwnPlainObject(
    optionsInput,
    ['archiveMode', 'nowSeconds', 'previousAnchor', 'requirePredecessorDigest', 'deploymentDigestKind', 'sha256', 'computeEvmTradeId'],
    [],
  );
  if (opts === null) {
    recordCheck('bundle-structure', 'fail', 'INVALID_OPTIONS', 'Verification options must be a plain data object.');
    return finalize();
  }
  const mode = opts.archiveMode === undefined ? 'historical-offline' : opts.archiveMode;
  if (mode !== 'current' && mode !== 'historical-offline') {
    recordCheck('bundle-structure', 'fail', 'INVALID_OPTIONS', 'Unsupported archive verification mode.');
    return finalize();
  }
  archiveMode = mode;
  if (mode === 'historical-offline') {
    warnings.push('Verified in historical-offline mode: archived deployment pins support existing escrow exits only and grant no current-release or new-funding authority.');
  }
  const sha256 = opts.sha256 === undefined ? undefined : (typeof opts.sha256 === 'function' ? opts.sha256 as Sha256DigestFn : null);
  if (sha256 === null) {
    recordCheck('bundle-structure', 'fail', 'INVALID_OPTIONS', 'SHA-256 digest provider must be a function.');
    return finalize();
  }
  if (opts.computeEvmTradeId !== undefined && typeof opts.computeEvmTradeId !== 'function') {
    recordCheck('bundle-structure', 'fail', 'INVALID_OPTIONS', 'EVM tradeId computation hook must be a function.');
    return finalize();
  }
  const computeEvmTradeId = opts.computeEvmTradeId as OfflineRecoveryVerifyOptions['computeEvmTradeId'];

  // 1. Bundle structure check.
  const bundle = readOwnPlainObject(bundleInput, BUNDLE_ALLOWED_KEYS, BUNDLE_REQUIRED_KEYS);
  if (bundle === null) {
    recordCheck('bundle-structure', 'fail', 'MALFORMED_BUNDLE', 'Recovery bundle must be a plain object with exact v1 fields.');
    return finalize();
  }
  recordCheck('bundle-structure', 'pass', 'OK', 'Recovery bundle container structure is valid.');

  // 2. Version compatibility check.
  if (bundle.format !== OFFLINE_RECOVERY_BUNDLE_FORMAT ||
      bundle.bundleVersion !== SUPPORTED_RECOVERY_BUNDLE_VERSION ||
      bundle.protocolVersion !== 1) {
    recordCheck('version-compatibility', 'fail', 'UNSUPPORTED_VERSION', 'Unsupported offline recovery bundle format or protocol version.');
    return finalize();
  }
  recordCheck('version-compatibility', 'pass', 'OK', 'Bundle format and protocol v1 compatibility verified.');

  // Parse tradeBinding and scalar pins cleanly before async verification.
  let tradeBinding: TradeBinding;
  try {
    tradeBinding = parseTradeBinding(bundle.tradeBinding);
  } catch {
    recordCheck('trade-terms-binding', 'fail', 'INVALID_TRADE_BINDING', 'Trade binding failed canonical schema validation.');
    return finalize();
  }
  if (!HEX64.test(tradeBinding.tradeId)) {
    recordCheck('trade-terms-binding', 'fail', 'INVALID_TRADE_BINDING', 'Trade ID must be a 64-character lowercase hex digest.');
    return finalize();
  }
  chain = tradeBinding.chain;
  networkId = tradeBinding.networkId;
  deploymentId = tradeBinding.deploymentId;
  tradeId = tradeBinding.tradeId;
  if (typeof bundle.walletAddress === 'string') walletAddress = bundle.walletAddress;

  // 3. Deployment archive & D2/D3 verification.
  const archiveOpts: {
    mode: 'current' | 'historical-offline';
    nowSeconds?: () => number;
    previousAnchor?: TrustedRegistryAnchor;
    requirePredecessorDigest?: boolean;
    deploymentDigestKind?: 'raw' | 'canonical';
    sha256?: Sha256DigestFn;
  } = { mode };
  if (opts.nowSeconds !== undefined) archiveOpts.nowSeconds = opts.nowSeconds as () => number;
  if (opts.previousAnchor !== undefined) archiveOpts.previousAnchor = opts.previousAnchor as TrustedRegistryAnchor;
  if (opts.requirePredecessorDigest === true) archiveOpts.requirePredecessorDigest = true;
  if (opts.deploymentDigestKind !== undefined) archiveOpts.deploymentDigestKind = opts.deploymentDigestKind as 'raw' | 'canonical';
  if (sha256 !== undefined) archiveOpts.sha256 = sha256;

  const archiveResult = await verifyDeploymentArchive(
    bundle.deploymentArchive as ImmutableDeploymentArchiveInput,
    trustRoot,
    archiveOpts,
  );
  if (!archiveResult.ok) {
    const code = archiveResult.error.code;
    const isContinuityFailure =
      code === 'ROLLBACK_DETECTED' ||
      code === 'DEPLOYMENT_ID_REBOUND' ||
      code === 'DEPLOYMENT_ADDRESS_REUSED' ||
      code === 'DEPLOYMENT_DROPPED' ||
      code === 'CHAIN_IDENTITY_MUTATED';
    if (isContinuityFailure) {
      recordCheck('deployment-archive', 'fail', code, 'Deployment archive failed monotonic continuity or D3 immutability verification.');
      recordCheck('registry-continuity', 'fail', code, 'Registry continuity check refused rollback, substitution, or rebinding.');
    } else {
      recordCheck('deployment-archive', 'fail', code, 'Deployment archive signature, trust-root, or integrity verification failed.');
      recordCheck('registry-continuity', opts.previousAnchor !== undefined ? 'fail' : 'skipped', opts.previousAnchor !== undefined ? code : 'SKIPPED',
        opts.previousAnchor !== undefined ? 'Skipped/failed due to invalid archive.' : 'No previous trusted anchor supplied.');
    }
    if (code === 'ARTIFACT_IDENTITY_INVALID') {
      recordCheck('abi-idl-identity', 'fail', code, 'Embedded ABI/IDL failed immutable escrow cryptographic identity verification.');
    }
    return finalize();
  }

  const verifiedArchive = archiveResult.value;
  archiveSha256 = verifiedArchive.archiveSha256;
  recordCheck('deployment-archive', 'pass', 'OK', 'Signed deployment archive, trust root, and manifest asset hashes verified offline.');

  if (verifiedArchive.continuity !== null) {
    recordCheck('registry-continuity', 'pass', 'OK', 'Monotonic sequence/epoch and D3 immutable deployment continuity verified against trusted anchor.');
  } else {
    recordCheck('registry-continuity', 'skipped', 'NO_ANCHOR_SUPPLIED', 'No prior trusted registry anchor supplied; rollback checks apply only relative to a caller anchor.');
  }

  // 4. Target deployment & ABI/IDL identity binding check.
  const targetDeployment = verifiedArchive.deployments.find(
    d => d.networkId === tradeBinding.networkId && d.deploymentId === tradeBinding.deploymentId,
  );
  const targetArtifact = verifiedArchive.verifiedArtifacts.find(
    a => a.networkId === tradeBinding.networkId && a.deploymentId === tradeBinding.deploymentId,
  );
  if (!targetDeployment || !targetArtifact || targetDeployment.chain !== tradeBinding.chain) {
    recordCheck('abi-idl-identity', 'fail', 'DEPLOYMENT_NOT_IN_ARCHIVE', 'Target trade deployment or verified ABI/IDL artifact is absent from the verified archive.');
    return finalize();
  }
  deploymentAddress = targetDeployment.address;
  artifactRawSha256 = targetArtifact.identity.rawSha256;
  artifactCanonicalSha256 = targetArtifact.identity.canonicalSha256;

  if (bundle.expectedArtifactSha256 !== undefined) {
    if (typeof bundle.expectedArtifactSha256 !== 'string' || !HEX64.test(bundle.expectedArtifactSha256) ||
        bundle.expectedArtifactSha256 !== targetArtifact.identity.rawSha256) {
      recordCheck('abi-idl-identity', 'fail', 'ARTIFACT_DIGEST_MISMATCH', 'Bundle expectedArtifactSha256 does not match verified archive artifact raw SHA-256.');
      return finalize();
    }
  }
  if (bundle.expectedArtifactCanonicalSha256 !== undefined) {
    if (typeof bundle.expectedArtifactCanonicalSha256 !== 'string' || !HEX64.test(bundle.expectedArtifactCanonicalSha256) ||
        bundle.expectedArtifactCanonicalSha256 !== targetArtifact.identity.canonicalSha256) {
      recordCheck('abi-idl-identity', 'fail', 'ARTIFACT_DIGEST_MISMATCH', 'Bundle expectedArtifactCanonicalSha256 does not match verified canonical RFC 8785 SHA-256.');
      return finalize();
    }
  }
  recordCheck('abi-idl-identity', 'pass', 'OK', 'Target deployment ABI/IDL cryptographic identity and immutable escrow surface verified.');

  // 5. Original trade terms hash binding check.
  let termsSeller: string | null = null;
  let termsBuyer: string | null = null;

  if (typeof bundle.termsHash !== 'string' || !HEX64.test(bundle.termsHash) || bundle.termsHash !== tradeBinding.tradeId) {
    recordCheck('trade-terms-binding', 'fail', 'TERMS_HASH_MISMATCH', 'Bundle termsHash does not equal tradeBinding.tradeId.');
  } else if (tradeBinding.chain === 'solana') {
    const solTerms = validateSolanaTermsObject(bundle.terms);
    if (!solTerms) {
      recordCheck('trade-terms-binding', 'fail', 'INVALID_TERMS', 'Solana trade terms failed strict canonical field validation.');
    } else {
      let encodedTerms: Uint8Array<ArrayBuffer> | null = null;
      try { encodedTerms = encodeSolanaTerms(solTerms); } catch { encodedTerms = null; }
      const computedHash = encodedTerms === null ? null : await computeSha256(encodedTerms, sha256);
      const net = verifiedArchive.registry.networks.find(n => n.id === targetDeployment.networkId);
      const dep = net?.deployments.find(d => d.id === targetDeployment.deploymentId);
      const assetSupported = (() => {
        if (!net || !dep) return false;
        if (solTerms.assetKind === 'native') {
          const entry = net.assets.find(a => a.kind === 'native');
          return entry !== undefined && dep.supportedAssetIds.includes(entry.id);
        }
        if (solTerms.tokenProgram !== ORIGINAL_SPL_TOKEN_PROGRAM || solTerms.mint === null ||
            FORBIDDEN_WRAPPED_SOL_MINTS.includes(solTerms.mint)) return false;
        const entry = net.assets.find(a => a.kind === 'spl' && a.address === solTerms.mint);
        return entry !== undefined && dep.supportedAssetIds.includes(entry.id);
      })();

      if (computedHash === null) {
        recordCheck('trade-terms-binding', 'fail', encodedTerms === null ? 'INVALID_TERMS' : 'UNAVAILABLE',
          encodedTerms === null ? 'Solana trade terms failed canonical G16 encoding.' : 'SHA-256 digest unavailable.');
      } else if (computedHash !== bundle.termsHash || computedHash !== tradeBinding.tradeId) {
        recordCheck('trade-terms-binding', 'fail', 'TERMS_HASH_MISMATCH', 'Recomputed G16 Solana terms SHA-256 does not match bundle termsHash/tradeId.');
      } else if (solTerms.genesisHash !== targetDeployment.genesisHash || solTerms.programId !== targetDeployment.address) {
        recordCheck('trade-terms-binding', 'fail', 'TERMS_DEPLOYMENT_MISMATCH', 'Solana terms genesisHash or programId does not match archived deployment.');
      } else if (!assetSupported) {
        recordCheck('trade-terms-binding', 'fail', 'UNSUPPORTED_ASSET', 'Solana terms asset is not supported or allowed by the archived deployment.');
      } else if (bundle.privateAgreement !== undefined) {
        let agreementBytes: Uint8Array<ArrayBuffer> | null = null;
        let capBytes: Uint8Array<ArrayBuffer> | null = null;
        let agreementObj: PrivateAgreementV1 | null = null;
        try {
          agreementObj = bundle.privateAgreement as PrivateAgreementV1;
          agreementBytes = encodePrivateAgreement(agreementObj);
          capBytes = encodeCapabilities(agreementObj.capabilities);
        } catch {
          agreementBytes = null;
          capBytes = null;
        }
        const agreementHash = agreementBytes === null ? null : await computeSha256(agreementBytes, sha256);
        const capHash = capBytes === null ? null : await computeSha256(capBytes, sha256);
        if (agreementObj === null || agreementHash === null || capHash === null) {
          recordCheck('trade-terms-binding', 'fail', 'INVALID_AGREEMENT', 'Private agreement failed canonical G16 encoding.');
        } else if (agreementObj.orderId !== solTerms.orderId || agreementObj.revision !== solTerms.revision) {
          recordCheck('trade-terms-binding', 'fail', 'AGREEMENT_MISMATCH', 'Private agreement orderId/revision disagrees with Solana terms.');
        } else if (agreementHash !== solTerms.privateAgreementHash || capHash !== solTerms.capabilitiesHash) {
          recordCheck('trade-terms-binding', 'fail', 'AGREEMENT_HASH_MISMATCH', 'Recomputed private agreement or capabilities SHA-256 disagrees with terms.');
        } else {
          termsHashVerification = 'local-sha256';
          termsSeller = solTerms.seller;
          termsBuyer = solTerms.buyer;
          recordCheck('trade-terms-binding', 'pass', 'OK', 'Solana G16 terms hash, deployment binding, asset, and private agreement SHA-256 verified.');
        }
      } else {
        termsHashVerification = 'local-sha256';
        termsSeller = solTerms.seller;
        termsBuyer = solTerms.buyer;
        recordCheck('trade-terms-binding', 'pass', 'OK', 'Solana G16 terms SHA-256 hash, deployment binding, and allowlisted asset verified.');
      }
    }
  } else {
    // EVM trade terms verification.
    const evmTerms = validateEvmTermsFields(bundle.terms);
    if (!evmTerms) {
      recordCheck('trade-terms-binding', 'fail', 'INVALID_TERMS', 'EVM trade terms failed canonical field validation.');
    } else if (evmTerms.networkId !== tradeBinding.networkId || evmTerms.deploymentId !== tradeBinding.deploymentId) {
      recordCheck('trade-terms-binding', 'fail', 'TERMS_DEPLOYMENT_MISMATCH', 'EVM terms networkId or deploymentId does not match tradeBinding.');
    } else {
      let termsValid = true;
      let failureCode = '';
      let failureDetail = '';

      if (bundle.privateAgreement !== undefined) {
        const reviewed = await reviewTermsDocument(
          registryLookupFromArchive(verifiedArchive),
          { format: TERMS_REVIEW_FORMAT, terms: evmTerms, privateAgreement: bundle.privateAgreement },
          sha256,
        );
        if (!reviewed.ok) {
          termsValid = false;
          failureCode = reviewed.code;
          failureDetail = 'EVM terms or private agreement failed G16 offline review against archived registry.';
        }
      } else {
        const net = verifiedArchive.registry.networks.find(n => n.id === targetDeployment.networkId);
        const dep = net?.deployments.find(d => d.id === targetDeployment.deploymentId);
        const assetEntry = evmTerms.assetKind === 'native'
          ? net?.assets.find(a => a.kind === 'native')
          : net?.assets.find(a => a.kind === 'erc20' && a.address === evmTerms.asset);
        if (!assetEntry || !dep || !dep.supportedAssetIds.includes(assetEntry.id)) {
          termsValid = false;
          failureCode = 'UNSUPPORTED_ASSET';
          failureDetail = 'EVM terms asset is not supported by the archived deployment.';
        }
      }

      if (!termsValid) {
        recordCheck('trade-terms-binding', 'fail', failureCode, failureDetail);
      } else if (computeEvmTradeId !== undefined) {
        let computed: unknown;
        try { computed = await computeEvmTradeId(evmTerms, targetDeployment); }
        catch { computed = null; }
        if (typeof computed !== 'string' || !HEX64.test(computed) || computed !== tradeBinding.tradeId) {
          recordCheck('trade-terms-binding', 'fail', 'TERMS_HASH_MISMATCH', 'Recomputed EIP-712 EVM tradeId does not match tradeBinding.tradeId.');
        } else {
          termsHashVerification = 'injected-eip712';
          termsSeller = evmTerms.seller;
          termsBuyer = evmTerms.buyer;
          recordCheck('trade-terms-binding', 'pass', 'OK', 'EVM terms, private agreement SHA-256, and EIP-712 tradeId verified against archived deployment.');
        }
      } else {
        termsHashVerification = 'agreement-and-structure-only';
        termsSeller = evmTerms.seller;
        termsBuyer = evmTerms.buyer;
        warnings.push('EVM EIP-712 Keccak-256 tradeId was not recomputed locally; confirm BasicEscrow.tradeIdOf(terms) on-chain before submitting an exit.');
        recordCheck('trade-terms-binding', 'pass', 'OK', 'EVM terms structure, archived asset membership, and SHA-256 agreement hashes verified.');
      }
    }
  }

  // 6. Original wallet & chain binding check.
  if (termsSeller === null || termsBuyer === null) {
    recordCheck('wallet-chain-binding', 'fail', 'TERMS_UNVERIFIED', 'Cannot verify wallet party binding without valid trade terms.');
  } else if (typeof bundle.expectedChainIdentity !== 'string' ||
      typeof bundle.expectedGenesisHash !== 'string' ||
      typeof bundle.expectedDeploymentAddress !== 'string' ||
      typeof bundle.walletAddress !== 'string') {
    recordCheck('wallet-chain-binding', 'fail', 'INVALID_INPUT', 'Expected chain, genesis, deployment, or wallet binding fields are malformed.');
  } else {
    const bindingRecord: {
      binding: TradeBinding;
      expectedChain: 'evm' | 'solana';
      expectedChainIdentity: string;
      expectedGenesisHash: string;
      expectedDeploymentAddress: string;
      walletAddress: string;
      sellerAddress: string;
      buyerAddress: string;
      expectedRole?: 'seller' | 'buyer';
      expectedRuntimeDigest?: string;
      expectedArtifactSha256?: string;
    } = {
      binding: tradeBinding,
      expectedChain: tradeBinding.chain,
      expectedChainIdentity: bundle.expectedChainIdentity,
      expectedGenesisHash: bundle.expectedGenesisHash,
      expectedDeploymentAddress: bundle.expectedDeploymentAddress,
      walletAddress: bundle.walletAddress,
      sellerAddress: termsSeller,
      buyerAddress: termsBuyer,
    };
    if (bundle.expectedRole !== undefined) bindingRecord.expectedRole = bundle.expectedRole as 'seller' | 'buyer';
    if (bundle.expectedRuntimeDigest !== undefined) bindingRecord.expectedRuntimeDigest = bundle.expectedRuntimeDigest as string;
    if (bundle.expectedArtifactSha256 !== undefined) bindingRecord.expectedArtifactSha256 = bundle.expectedArtifactSha256 as string;

    const bindingCheck = verifyRecoveryBinding(verifiedArchive, bindingRecord);
    if (!bindingCheck.ok) {
      recordCheck('wallet-chain-binding', 'fail', bindingCheck.error.code, 'Recovery wallet, role, chain, genesis, or deployment binding mismatch.');
    } else {
      walletAddress = bindingCheck.value.walletAddress;
      matchedRole = bindingCheck.value.matchedRole;
      recordCheck('wallet-chain-binding', 'pass', 'OK', 'Original wallet, party role, chain identity, genesis hash, and archived deployment binding verified.');
    }
  }

  // 7. Backup metadata consistency check (optional when absent, strictly verified when present).
  let parsedBackup: BackupV1 | null = null;
  if (bundle.backupBytes === undefined && bundle.backupReceipt === undefined) {
    recordCheck('backup-consistency', 'skipped', 'NO_BACKUP_SUPPLIED', 'No encrypted backup or verification receipt supplied in bundle.');
  } else {
    let parsedReceipt: BackupVerificationReceipt | null = null;
    if (bundle.backupReceipt !== undefined) {
      try {
        parsedReceipt = parseBackupVerificationReceipt(bundle.backupReceipt);
      } catch {
        recordCheck('backup-consistency', 'fail', 'INVALID_BACKUP_RECEIPT', 'Backup verification receipt failed strict schema parsing.');
        parsedReceipt = null;
      }
    }
    const receiptFailed = checks.some(c => c.id === 'backup-consistency' && c.status === 'fail');

    if (!receiptFailed && bundle.backupBytes !== undefined) {
      const backupCopy = snapshotOptionalBytes(bundle.backupBytes);
      if (backupCopy === null) {
        recordCheck('backup-consistency', 'fail', 'INVALID_BACKUP', 'Backup bytes must be a non-empty Uint8Array.');
      } else {
        try {
          parsedBackup = parseBackupBytes(backupCopy);
        } catch {
          parsedBackup = null;
        }
        if (parsedBackup === null) {
          recordCheck('backup-consistency', 'fail', 'INVALID_BACKUP', 'Encrypted backup failed strict G03 schema parsing.');
        } else {
          const envBytes = canonicalEnvelopeBytes(parsedBackup.envelope);
          const computedEnvSha = await computeSha256(envBytes, sha256);
          const computedBackupSha = await computeSha256(backupCopy, sha256);
          if (computedEnvSha === null || computedBackupSha === null) {
            recordCheck('backup-consistency', 'fail', 'UNAVAILABLE', 'SHA-256 digest unavailable while verifying backup.');
          } else if (computedEnvSha !== parsedBackup.checksum) {
            recordCheck('backup-consistency', 'fail', 'BACKUP_CHECKSUM_MISMATCH', 'Encrypted backup transport checksum does not match canonical vault envelope SHA-256.');
          } else if (parsedReceipt !== null && (
            parsedReceipt.profileId !== parsedBackup.envelope.profileId ||
            parsedReceipt.revision !== parsedBackup.envelope.revision ||
            parsedReceipt.envelopeSha256 !== computedEnvSha ||
            parsedReceipt.backupSha256 !== computedBackupSha
          )) {
            recordCheck('backup-consistency', 'fail', 'BACKUP_METADATA_MISMATCH', 'Backup verification receipt disagrees with encrypted backup profile, revision, or digests.');
          } else {
            backupProfileId = parsedBackup.envelope.profileId;
            backupRevision = parsedBackup.envelope.revision;
            warnings.push('Encrypted backup checksum verifies transport integrity only; decrypting with the owner passphrase is still required to access private vault records.');
            recordCheck('backup-consistency', 'pass', 'OK', 'Encrypted backup schema, envelope checksum, and receipt metadata are consistent.');
          }
        }
      }
    } else if (!receiptFailed && parsedReceipt !== null) {
      backupProfileId = parsedReceipt.profileId;
      backupRevision = parsedReceipt.revision;
      warnings.push('Backup receipt was checked structurally only without encrypted backup bytes; supply backupBytes to verify envelope checksum.');
      recordCheck('backup-consistency', 'pass', 'OK', 'Backup verification receipt structure is valid.');
    }
  }

  // 8. Offline recovery references consistency check (optional when absent, strictly verified when present).
  if (bundle.recoveryReferencesBytes === undefined) {
    recordCheck('recovery-references', 'skipped', 'NO_REFERENCES_SUPPLIED', 'No exported offline recovery references supplied in bundle.');
  } else {
    const refCopy = snapshotOptionalBytes(bundle.recoveryReferencesBytes);
    if (refCopy === null) {
      recordCheck('recovery-references', 'fail', 'INVALID_RECOVERY_REFERENCES', 'Recovery references payload must be a non-empty Uint8Array.');
    } else {
      let refs: ReturnType<typeof parseRecoveryReferenceExportBytes> | null = null;
      try {
        refs = parseRecoveryReferenceExportBytes(refCopy);
      } catch {
        refs = null;
      }
      if (refs === null) {
        recordCheck('recovery-references', 'fail', 'INVALID_RECOVERY_REFERENCES', 'Exported recovery references failed strict G12 schema validation.');
      } else {
        warnings.push('Exported recovery references carry authority="unverified-offline-reference" and are discovery hints only, never on-chain state authority.');
        const matchingItem = refs.items.find(item => sameBinding(item.binding, tradeBinding));
        if (!matchingItem) {
          recordCheck('recovery-references', 'fail', 'REFERENCE_BINDING_MISMATCH', 'Exported recovery references do not contain an entry for the target trade binding.');
        } else if (walletAddress !== null && (
          tradeBinding.chain === 'evm'
            ? matchingItem.account.toLowerCase() !== walletAddress.toLowerCase()
            : matchingItem.account !== walletAddress
        )) {
          recordCheck('recovery-references', 'fail', 'REFERENCE_WALLET_MISMATCH', 'Matched recovery reference account disagrees with the recovery wallet address.');
        } else if (parsedBackup !== null && refs.localSnapshotRevision > parsedBackup.envelope.revision) {
          recordCheck('recovery-references', 'fail', 'BACKUP_STALE_RELATIVE_TO_REFERENCES', 'Encrypted backup revision is older than the exported recovery references snapshot revision.');
        } else {
          recordCheck('recovery-references', 'pass', 'OK', 'Exported offline recovery references match trade binding, wallet account, and backup revision.');
        }
      }
    }
  }

  return finalize();
}
