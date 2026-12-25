/**
 * Public facade: G15 release-manifest verification and the registry binding it guards. Used by the Sepolia testnet
 * build's registry source (apps/web/src/testnet). No signing, trust-root choice, storage, network or install authority.
 */
export { verifyRelease, createReleaseRegistry, RELEASE_LIMITS } from './src/release-manifest.ts';
export { revalidateRelease } from './src/release-proof.ts';
export { verifyReleaseLocator, RELEASE_LOCATOR_LIMITS } from './src/release-locator.ts';
export type { ReleaseLocator, ReleaseLocatorOptions, ReleaseLocatorResult } from './src/release-locator.ts';
export { evaluateGate, ACCEPTANCE_LIMITS } from './src/acceptance-gates.ts';
export type { AcceptanceCandidate, AcceptanceRequirement, AcceptanceTarget, AcceptanceOptions, AcceptanceResult,
  GateRecord, GateEvaluation, AcceptanceFinding, AcceptanceCode, EvidenceOutcome, ReviewRole, TargetKind,
  Milestone, SpecDigest, ArtifactDigest } from './src/acceptance-gates.ts';
export type { ReleaseBoundRegistry, ReleaseErrorCode, ReleaseManifest, ReleaseResult, ReleaseRegistryResult } from './src/release-manifest.ts';

export {
  ABI_IDL_LIMITS,
  REQUIRED_EVM_ESCROW_FUNCTIONS,
  REQUIRED_EVM_ESCROW_EVENTS,
  REQUIRED_SOLANA_ESCROW_INSTRUCTIONS,
  parseStrictArtifactJson,
  canonicalizeJson,
  computeArtifactDigests,
  canonicalJsonSha256,
  verifyEvmAbiIdentity,
  verifySolanaIdlIdentity,
  verifyDeploymentArtifactIdentity,
} from './src/abi-idl-identity.ts';
export type {
  Sha256DigestFn,
  AbiIdlErrorCode,
  AbiIdlResult,
  EvmFunctionSpec,
  RequiredSolanaInstructionName,
  ArtifactDigests,
  VerifyEvmAbiOptions,
  VerifySolanaIdlOptions,
  VerifiedEvmAbiIdentity,
  VerifiedSolanaIdlIdentity,
} from './src/abi-idl-identity.ts';

export {
  DEPLOYMENT_ARCHIVE_FORMAT,
  DEPLOYMENT_ARCHIVE_LIMITS,
  extractDeploymentFingerprints,
  verifyRegistryContinuity,
  verifyDeploymentArchive,
  createTrustedRegistryAnchor,
  verifyRecoveryBinding,
} from './src/deployment-archive.ts';
export type {
  DeploymentArchiveErrorCode,
  DeploymentArchiveResult,
  DeploymentTrustRoot,
  DeploymentFingerprint,
  TrustedRegistryAnchor,
  RegistryContinuityCandidate,
  RegistryContinuityOptions,
  RegistryContinuityResult,
  ArchiveArtifactInput,
  ImmutableDeploymentArchiveInput,
  VerifyDeploymentArchiveOptions,
  VerifiedArchiveArtifact,
  VerifiedDeploymentArchive,
  RecoveryBindingRecord,
  VerifiedRecoveryBinding,
} from './src/deployment-archive.ts';

export {
  OFFLINE_RECOVERY_BUNDLE_FORMAT,
  OFFLINE_RECOVERY_REPORT_FORMAT,
  SUPPORTED_RECOVERY_BUNDLE_VERSION,
  verifyOfflineRecoveryBundle,
} from './src/offline-recovery-verifier.ts';
export type {
  RecoveryCheckId,
  RecoveryVerificationCheck,
  OfflineRecoveryBundleV1,
  OfflineRecoveryVerifyOptions,
  OfflineRecoveryVerificationReport,
} from './src/offline-recovery-verifier.ts';
