/**
 * Connected, accessible offline recovery, deployment archive, rollback-continuity, and ABI/IDL
 * cryptographic integrity verifier UI wired directly to `packages/security/index.ts`.
 *
 * Non-authority guarantee:
 * - Zero network calls (100% offline, CSP `connect-src 'none'` compatible).
 * - Never invents or hardcodes release trust roots (D2 fail-closed `KEY_UNPINNED`).
 * - Always reports `releaseEnabled: false`, `liveChainVerified: false`, `signingAuthorityGranted: false`.
 */
import { Fragment, useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  ABI_IDL_LIMITS,
  computeArtifactDigests,
  DEPLOYMENT_ARCHIVE_FORMAT,
  OFFLINE_RECOVERY_BUNDLE_FORMAT,
  OFFLINE_RECOVERY_REPORT_FORMAT,
  verifyDeploymentArchive,
  verifyEvmAbiIdentity,
  verifyOfflineRecoveryBundle,
  verifySolanaIdlIdentity,
  type DeploymentTrustRoot,
  type ImmutableDeploymentArchiveInput,
  type OfflineRecoveryBundleV1,
  type OfflineRecoveryVerificationReport,
  type RecoveryVerificationCheck,
  type Sha256DigestFn,
  type TrustedRegistryAnchor,
} from '../../../../packages/security/index.ts';
import {
  MAX_RECOVERY_REFERENCE_EXPORT_BYTES,
  parseRecoveryReferenceExportBytes,
} from '../../../../packages/schemas/index.ts';

export const OFFLINE_VERIFIER_MAX_INPUT_BYTES = 2 * 1024 * 1024;

export type OfflineVerifierMode =
  | 'auto'
  | 'recovery-bundle'
  | 'deployment-archive'
  | 'recovery-references'
  | 'evm-abi'
  | 'solana-idl';

export type OfflineVerifierStatus = 'verified' | 'refused' | 'unpinned' | 'unverified-reference';

export interface OfflineVerifierCheckRow {
  readonly id: string;
  readonly status: 'pass' | 'fail' | 'skipped' | 'unpinned';
  readonly code: string;
  readonly detail: string;
}

export interface OfflineVerifierFact {
  readonly label: string;
  readonly value: string;
}

export interface OfflineVerifierOutcome {
  readonly kind: Exclude<OfflineVerifierMode, 'auto'> | 'unknown';
  readonly status: OfflineVerifierStatus;
  readonly code: string;
  readonly summary: string;
  readonly offline: true;
  readonly networkCallsMade: 0;
  readonly releaseEnabled: false;
  readonly liveChainVerified: false;
  readonly signingAuthorityGranted: false;
  readonly checks: readonly OfflineVerifierCheckRow[];
  readonly facts: readonly OfflineVerifierFact[];
  readonly warnings: readonly string[];
  readonly bundleReport: OfflineRecoveryVerificationReport | null;
  readonly reportJson: string;
}

export interface VerifyOfflineRecoveryInput {
  readonly payloadText: string;
  readonly mode?: OfflineVerifierMode;
  readonly archiveMode?: 'historical-offline' | 'current';
  readonly trustRootJson?: string;
  readonly previousAnchorJson?: string;
  readonly expectedDigestHex?: string;
  readonly digestKind?: 'raw' | 'canonical';
  readonly expectedSolanaProgram?: string;
}

export const offlineRecoveryVerifierMessages = Object.freeze({
  title: 'Offline recovery & ABI/IDL integrity verifier',
  intro:
    'Verify exported recovery references, signed deployment archives, offline recovery bundles, rollback continuity anchors, and EVM ABI or Solana IDL artifacts locally with zero network requests.',
  nonAuthoritySummary:
    'Offline checks never inspect live chain state, invent trust roots (D2), or grant signing, broadcast, or release authority.',
  toggleSummary: 'Offline recovery & ABI/IDL verifier',
  modeLabel: 'Artifact type',
  modeOptions: Object.freeze({
    auto: 'Auto-detect JSON format',
    'recovery-bundle': 'Offline recovery bundle (v1)',
    'deployment-archive': 'Deployment archive (v1)',
    'recovery-references': 'Recovery references (v1 or v2)',
    'evm-abi': 'EVM BasicEscrow ABI',
    'solana-idl': 'Solana basic_escrow IDL',
  } as Readonly<Record<OfflineVerifierMode, string>>),
  archiveModeLabel: 'Archive verification mode',
  archiveModeHistorical: 'Historical offline (exits for archived escrows)',
  archiveModeCurrent: 'Current release window (enforces expiry)',
  fileLabel: 'Load JSON artifact file (optional)',
  payloadLabel: 'Recovery package, archive, references, or ABI/IDL JSON',
  payloadPlaceholder: '{"format":"p2p-offramp/offline-recovery-references/v1",...}',
  trustRootLabel: 'Pinned trust root JSON (required out of band for signed bundles & archives)',
  trustRootPlaceholder: '{"pinnedKeyId":"...","trustedKeys":[...],"expectedChannel":"..."}',
  anchorLabel: 'Previous trusted registry anchor JSON (optional anti-rollback check)',
  anchorPlaceholder: '{"channel":"...","sequence":1,"epoch":1,...}',
  pinDigestLabel: 'Expected SHA-256 digest pin (required to verify standalone EVM ABI or Solana IDL)',
  pinDigestPlaceholder: '64 lowercase hex characters',
  digestKindLabel: 'Digest pin kind',
  digestKindRaw: 'Raw file SHA-256',
  digestKindCanonical: 'Canonical RFC 8785 JSON SHA-256',
  solanaProgramLabel: 'Expected Solana program address (required for standalone Solana IDL)',
  solanaProgramPlaceholder: 'Base58 program pubkey',
  verifyButton: 'Verify offline',
  verifyingButton: 'Verifying offline…',
  clearButton: 'Clear verifier',
  fileReadError: 'The selected file could not be read or exceeds the 2 MiB offline verification limit.',
  resultHeading: 'Offline verification result',
  statusBadges: Object.freeze({
    verified: '✓ Verified offline (non-authoritative)',
    refused: '✕ Verification refused',
    unpinned: '⚠ Unpinned — caller trust root or digest pin required',
    'unverified-reference': 'ℹ Schema valid — unverified offline reference only',
  } as Readonly<Record<OfflineVerifierStatus, string>>),
  statusTones: Object.freeze({
    verified: 'tone-success',
    refused: 'tone-danger',
    unpinned: 'tone-warning',
    'unverified-reference': 'tone-info',
  } as Readonly<Record<OfflineVerifierStatus, string>>),
  checksHeading: 'Verification checks',
  factsHeading: 'Verified metadata & digests',
  warningsHeading: 'Non-authority & recovery notices',
  reportLabel: 'Offline verification report (UTF-8 JSON)',
  copyReportButton: 'Copy verification report JSON',
  copiedReport: 'Copied verification report JSON to clipboard.',
  copyFallbackReport: 'Clipboard access is unavailable. Select and copy the verification report JSON above.',
  codeLabel: 'Result code',
  modeCheckSeparator: ' · ',
  checkStatusLabels: Object.freeze({
    pass: 'PASS',
    fail: 'FAIL',
    skipped: 'SKIPPED',
    unpinned: 'UNPINNED',
  }),
  nonAuthorityFooter:
    'releaseEnabled=false · liveChainVerified=false · signingAuthorityGranted=false · networkCallsMade=0',
});

const utf8 = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function decodeBase64(data: string): Uint8Array<ArrayBuffer> | null {
  if (typeof data !== 'string' || data.length === 0 || data.length > OFFLINE_VERIFIER_MAX_INPUT_BYTES * 2) return null;
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const pad = normalized.length % 4;
  if (pad === 1) return null;
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const paddingLen = padded.endsWith('==') ? 2 : padded.endsWith('=') ? 1 : 0;
  const byteLength = (padded.length / 4) * 3 - paddingLen;
  const out = new Uint8Array(new ArrayBuffer(byteLength));
  let outOffset = 0;
  for (let i = 0; i < padded.length; i += 4) {
    const a = alphabet.indexOf(padded[i]!);
    const b = alphabet.indexOf(padded[i + 1]!);
    const c = padded[i + 2] === '=' ? 0 : alphabet.indexOf(padded[i + 2]!);
    const d = padded[i + 3] === '=' ? 0 : alphabet.indexOf(padded[i + 3]!);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    out[outOffset++] = (triple >>> 16) & 0xff;
    if (padded[i + 2] !== '=') out[outOffset++] = (triple >>> 8) & 0xff;
    if (padded[i + 3] !== '=') out[outOffset++] = triple & 0xff;
  }
  return out;
}

function decodeHexBytes(data: string): Uint8Array<ArrayBuffer> | null {
  if (typeof data !== 'string' || data.length === 0 || data.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(data)) {
    return null;
  }
  const out = new Uint8Array(new ArrayBuffer(data.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(data.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function hydrateByteField(input: unknown): Uint8Array<ArrayBuffer> | null {
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
    copy.set(input);
    return copy;
  }
  if (typeof input === 'string') {
    const encoded = utf8.encode(input);
    const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    copy.set(encoded);
    return copy;
  }
  if (Array.isArray(input)) {
    if (input.length === 0 || input.length > OFFLINE_VERIFIER_MAX_INPUT_BYTES) return null;
    const out = new Uint8Array(new ArrayBuffer(input.length));
    for (let i = 0; i < input.length; i++) {
      const val = input[i];
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 255) return null;
      out[i] = val;
    }
    return out;
  }
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if (obj.encoding === 'base64' && typeof obj.data === 'string') return decodeBase64(obj.data);
    if (obj.encoding === 'hex' && typeof obj.data === 'string') return decodeHexBytes(obj.data);
    if (obj.encoding === 'utf8' && typeof obj.data === 'string') {
      const encoded = utf8.encode(obj.data);
      const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
      copy.set(encoded);
      return copy;
    }
  }
  return null;
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const proto = Object.getPrototypeOf(input);
  return proto === Object.prototype || proto === null;
}

function sanitizeJsonObject(value: unknown, depth = 0): unknown {
  if (depth > 20) throw new Error('LIMIT_EXCEEDED');
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => sanitizeJsonObject(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error('MALFORMED_JSON');
    out[key] = sanitizeJsonObject((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function parseJsonSafe(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string } {
  const bytes = utf8.encode(text);
  if (bytes.byteLength === 0) return { ok: false, code: 'EMPTY_INPUT' };
  if (bytes.byteLength > OFFLINE_VERIFIER_MAX_INPUT_BYTES) return { ok: false, code: 'LIMIT_EXCEEDED' };
  if (text.charCodeAt(0) === 0xfeff) return { ok: false, code: 'MALFORMED_JSON' };
  // Reject obvious prototype keys before parsing.
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(text)) return { ok: false, code: 'MALFORMED_JSON' };
  try {
    const parsed = JSON.parse(text) as unknown;
    return { ok: true, value: sanitizeJsonObject(parsed) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'MALFORMED_JSON';
    return { ok: false, code: msg === 'LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : 'MALFORMED_JSON' };
  }
}

function hydrateArchiveInput(raw: unknown): ImmutableDeploymentArchiveInput | null {
  if (!isPlainRecord(raw)) return null;
  const manifestBytes = hydrateByteField(raw.manifestBytes);
  const registryBytes = hydrateByteField(raw.registryBytes);
  if (!manifestBytes || !registryBytes || !Array.isArray(raw.artifacts)) return null;
  const artifacts: Array<{
    readonly path: string;
    readonly networkId: string;
    readonly deploymentId: string;
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly expectedCanonicalSha256?: string;
  }> = [];
  for (const item of raw.artifacts) {
    if (!isPlainRecord(item)) return null;
    const bytes = hydrateByteField(item.bytes);
    if (!bytes || typeof item.path !== 'string' || typeof item.networkId !== 'string' || typeof item.deploymentId !== 'string') {
      return null;
    }
    artifacts.push({
      path: item.path,
      networkId: item.networkId,
      deploymentId: item.deploymentId,
      bytes,
      ...(typeof item.expectedCanonicalSha256 === 'string'
        ? { expectedCanonicalSha256: item.expectedCanonicalSha256 }
        : {}),
    });
  }
  let extraManifestAssets: Array<{ readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }> | undefined;
  if (raw.extraManifestAssets !== undefined) {
    if (!Array.isArray(raw.extraManifestAssets)) return null;
    extraManifestAssets = [];
    for (const item of raw.extraManifestAssets) {
      if (!isPlainRecord(item) || typeof item.path !== 'string') return null;
      const bytes = hydrateByteField(item.bytes);
      if (!bytes) return null;
      extraManifestAssets.push({ path: item.path, bytes });
    }
  }
  const hydrated: Record<string, unknown> = {
    format: raw.format,
    epoch: raw.epoch,
    manifestBytes,
    manifestEnvelope: raw.manifestEnvelope,
    registryPath: raw.registryPath,
    registryBytes,
    artifacts,
  };
  if (raw.expectedArchiveSha256 !== undefined) hydrated.expectedArchiveSha256 = raw.expectedArchiveSha256;
  if (extraManifestAssets !== undefined) hydrated.extraManifestAssets = extraManifestAssets;
  return hydrated as unknown as ImmutableDeploymentArchiveInput;
}

function hydrateBundleInput(raw: unknown): OfflineRecoveryBundleV1 | null {
  if (!isPlainRecord(raw)) return null;
  const deploymentArchive = hydrateArchiveInput(raw.deploymentArchive);
  if (!deploymentArchive) return null;
  const hydrated: Record<string, unknown> = {
    ...raw,
    deploymentArchive,
  };
  if (raw.backupBytes !== undefined) {
    const bytes = hydrateByteField(raw.backupBytes);
    if (!bytes) return null;
    hydrated.backupBytes = bytes;
  }
  if (raw.recoveryReferencesBytes !== undefined) {
    const bytes = hydrateByteField(raw.recoveryReferencesBytes);
    if (!bytes) return null;
    hydrated.recoveryReferencesBytes = bytes;
  }
  return hydrated as unknown as OfflineRecoveryBundleV1;
}

function detectMode(parsed: unknown): Exclude<OfflineVerifierMode, 'auto'> | 'unknown' {
  if (Array.isArray(parsed)) return 'evm-abi';
  if (!isPlainRecord(parsed)) return 'unknown';
  if (parsed.format === OFFLINE_RECOVERY_BUNDLE_FORMAT || isPlainRecord(parsed.bundle)) return 'recovery-bundle';
  if (parsed.format === DEPLOYMENT_ARCHIVE_FORMAT || isPlainRecord(parsed.archive)) return 'deployment-archive';
  if (parsed.format === 'p2p-offramp/offline-recovery-references/v1' || parsed.format === 'p2p-offramp/offline-recovery-references/v2') return 'recovery-references';
  if (typeof parsed.address === 'string' && isPlainRecord(parsed.metadata) && Array.isArray(parsed.instructions)) {
    return 'solana-idl';
  }
  return 'unknown';
}

function buildOutcome(params: Omit<OfflineVerifierOutcome, 'offline' | 'networkCallsMade' | 'releaseEnabled' | 'liveChainVerified' | 'signingAuthorityGranted' | 'reportJson'>): OfflineVerifierOutcome {
  const base = {
    ...params,
    offline: true as const,
    networkCallsMade: 0 as const,
    releaseEnabled: false as const,
    liveChainVerified: false as const,
    signingAuthorityGranted: false as const,
  };
  const reportObj = {
    format: OFFLINE_RECOVERY_REPORT_FORMAT,
    kind: base.kind,
    status: base.status,
    code: base.code,
    summary: base.summary,
    offline: true,
    networkCallsMade: 0,
    releaseEnabled: false,
    liveChainVerified: false,
    signingAuthorityGranted: false,
    facts: base.facts,
    checks: base.checks,
    warnings: base.warnings,
    ...(base.bundleReport ? { bundleReport: base.bundleReport } : {}),
  };
  return Object.freeze({
    ...base,
    checks: Object.freeze(base.checks),
    facts: Object.freeze(base.facts),
    warnings: Object.freeze(base.warnings),
    reportJson: JSON.stringify(reportObj, null, 2),
  });
}

function mapBundleChecks(checks: readonly RecoveryVerificationCheck[]): readonly OfflineVerifierCheckRow[] {
  return checks.map(c =>
    Object.freeze({
      id: c.id,
      status: c.code === 'KEY_UNPINNED' ? ('unpinned' as const) : c.status,
      code: c.code,
      detail: c.detail,
    }),
  );
}

/**
 * Pure offline verification engine wired directly to `packages/security/index.ts` and `packages/schemas/index.ts`.
 * Never performs network I/O, never invents trust roots, and never throws on untrusted input.
 */
export async function verifyOfflineRecoveryInput(
  input: VerifyOfflineRecoveryInput,
  sha256?: Sha256DigestFn,
): Promise<OfflineVerifierOutcome> {
  const payloadText = typeof input.payloadText === 'string' ? input.payloadText : '';
  const rawBytes = new Uint8Array(new ArrayBuffer(utf8.encode(payloadText).byteLength));
  rawBytes.set(utf8.encode(payloadText));

  if (rawBytes.byteLength === 0) {
    return buildOutcome({
      kind: 'unknown',
      status: 'refused',
      code: 'EMPTY_INPUT',
      summary: 'Paste or upload a JSON recovery artifact to verify offline.',
      checks: [{ id: 'input', status: 'fail', code: 'EMPTY_INPUT', detail: 'No JSON payload was supplied.' }],
      facts: [],
      warnings: [],
      bundleReport: null,
    });
  }

  if (rawBytes.byteLength > OFFLINE_VERIFIER_MAX_INPUT_BYTES) {
    return buildOutcome({
      kind: 'unknown',
      status: 'refused',
      code: 'LIMIT_EXCEEDED',
      summary: 'Input exceeds the 2 MiB offline verification size limit.',
      checks: [{ id: 'size-limit', status: 'fail', code: 'LIMIT_EXCEEDED', detail: 'Payload exceeds 2 MiB.' }],
      facts: [],
      warnings: [],
      bundleReport: null,
    });
  }

  const parsedPayload = parseJsonSafe(payloadText);
  if (!parsedPayload.ok) {
    return buildOutcome({
      kind: 'unknown',
      status: 'refused',
      code: parsedPayload.code,
      summary: 'Input is not valid, bounded JSON and was refused.',
      checks: [{ id: 'json-parse', status: 'fail', code: parsedPayload.code, detail: 'Malformed or unsafe JSON structure.' }],
      facts: [],
      warnings: [],
      bundleReport: null,
    });
  }

  const requestedMode = input.mode ?? 'auto';
  const kind = requestedMode === 'auto' ? detectMode(parsedPayload.value) : requestedMode;

  if (kind === 'unknown') {
    return buildOutcome({
      kind: 'unknown',
      status: 'refused',
      code: 'UNRECOGNIZED_FORMAT',
      summary: 'JSON format was not recognized as a recovery bundle, deployment archive, recovery references export, EVM ABI, or Solana IDL.',
      checks: [{ id: 'format-detect', status: 'fail', code: 'UNRECOGNIZED_FORMAT', detail: 'Select a specific artifact type or supply a supported JSON document.' }],
      facts: [],
      warnings: [],
      bundleReport: null,
    });
  }

  // Parse optional trust root and optional previous anchor supplied in UI fields.
  let uiTrustRoot: DeploymentTrustRoot | null = null;
  if (typeof input.trustRootJson === 'string' && input.trustRootJson.trim().length > 0) {
    const parsedRoot = parseJsonSafe(input.trustRootJson);
    if (!parsedRoot.ok || !isPlainRecord(parsedRoot.value)) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_TRUST_ROOT',
        summary: 'Pinned trust root JSON is malformed.',
        checks: [{ id: 'trust-root', status: 'fail', code: 'INVALID_TRUST_ROOT', detail: 'Trust root must be a valid JSON object.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    uiTrustRoot = parsedRoot.value as unknown as DeploymentTrustRoot;
  }

  let uiAnchor: TrustedRegistryAnchor | undefined;
  if (typeof input.previousAnchorJson === 'string' && input.previousAnchorJson.trim().length > 0) {
    const parsedAnchor = parseJsonSafe(input.previousAnchorJson);
    if (!parsedAnchor.ok || !isPlainRecord(parsedAnchor.value)) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_PREVIOUS_ANCHOR',
        summary: 'Previous trusted registry anchor JSON is malformed.',
        checks: [{ id: 'previous-anchor', status: 'fail', code: 'INVALID_PREVIOUS_ANCHOR', detail: 'Previous anchor must be a valid JSON object.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    uiAnchor = parsedAnchor.value as unknown as TrustedRegistryAnchor;
  }

  if (kind === 'recovery-references') {
    if (rawBytes.byteLength > MAX_RECOVERY_REFERENCE_EXPORT_BYTES) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'LIMIT_EXCEEDED',
        summary: 'Recovery references file exceeds the maximum allowed export byte size.',
        checks: [{ id: 'recovery-references', status: 'fail', code: 'LIMIT_EXCEEDED', detail: 'Exceeds MAX_RECOVERY_REFERENCE_EXPORT_BYTES.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    try {
      const refs = parseRecoveryReferenceExportBytes(rawBytes);
      const unresolved = refs.unresolvedSubmissions;
      const chains = [...new Set(refs.items.map(item => item.binding.chain))].join(', ') || 'none';
      const networks = [...new Set(refs.items.map(item => `${item.binding.networkId}/${item.binding.deploymentId}`))].join(', ') || 'none';
      return buildOutcome({
        kind,
        status: 'unverified-reference',
        code: 'UNVERIFIED_OFFLINE_REFERENCE',
        summary: `Recovery references schema is valid (${refs.items.length} item(s), local snapshot revision ${refs.localSnapshotRevision}), but recovery references are unverified discovery hints only.`,
        checks: [
          { id: 'schema-validation', status: 'pass', code: 'OK', detail: 'Passed strict G12 offline recovery references schema validation.' },
          { id: 'authority-boundary', status: 'unpinned', code: 'UNVERIFIED_OFFLINE_REFERENCE', detail: 'Exported recovery references carry authority="unverified-offline-reference" and are not signed by a release trust root.' },
        ],
        facts: [
          { label: 'Format', value: refs.format },
          { label: 'Authority', value: refs.authority },
          { label: 'Local snapshot revision', value: String(refs.localSnapshotRevision) },
          { label: 'Reference items', value: String(refs.items.length) },
          { label: 'Unresolved submissions', value: unresolved === undefined ? 'Not recorded in this file' : `${unresolved.length} (listed items only)` },
          { label: 'Chains', value: chains },
          { label: 'Networks / deployments', value: networks },
        ],
        warnings: [
          unresolved === undefined ? 'This file does not record unresolved submissions. That does not mean that nothing is pending.'
            : unresolved.length === 0 ? 'No unresolved submission is listed for the items in this file. That does not mean that nothing is pending.'
              : `${unresolved.length} listed transaction(s) may have been sent and have no final result. Do not send them again; check the original network first.`,
          'Exported recovery references are private local discovery hints only, never on-chain state authority.',
          'Confirm the deployment archive, ABI/IDL identity, and live finalized chain state independently before signing any exit transaction.',
        ],
        bundleReport: null,
      });
    } catch {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_RECOVERY_REFERENCES',
        summary: 'Recovery references JSON failed strict G12 schema validation and was refused.',
        checks: [{ id: 'schema-validation', status: 'fail', code: 'INVALID_RECOVERY_REFERENCES', detail: 'Malformed or tampered recovery references payload.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
  }

  if (kind === 'evm-abi') {
    if (rawBytes.byteLength > ABI_IDL_LIMITS.artifactBytes) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'LIMIT_EXCEEDED',
        summary: 'ABI file exceeds the maximum allowed artifact byte size.',
        checks: [{ id: 'abi-size', status: 'fail', code: 'LIMIT_EXCEEDED', detail: 'Exceeds ABI_IDL_LIMITS.artifactBytes.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    const digests = await computeArtifactDigests(rawBytes, sha256);
    if (!digests.ok) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: digests.error.code,
        summary: `EVM ABI JSON failed strict offline canonical parsing (${digests.error.code}).`,
        checks: [{ id: 'abi-parse', status: 'fail', code: digests.error.code, detail: 'Artifact failed strict RFC 8259 / RFC 8785 digest computation.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    const pin = (input.expectedDigestHex ?? '').trim().toLowerCase();
    const digestKind = input.digestKind === 'canonical' ? 'canonical' : 'raw';
    if (pin.length === 0) {
      return buildOutcome({
        kind,
        status: 'unpinned',
        code: 'DIGEST_UNPINNED',
        summary: 'Computed raw and canonical SHA-256 digests, but no expected digest pin was supplied to authenticate this EVM ABI.',
        checks: [
          { id: 'artifact-digests', status: 'pass', code: 'OK', detail: 'Strict JSON parse and RFC 8785 canonical SHA-256 succeeded.' },
          { id: 'abi-pin', status: 'unpinned', code: 'DIGEST_UNPINNED', detail: 'Supply an out-of-band expected raw or canonical SHA-256 pin to verify BasicEscrow v1 ABI identity.' },
        ],
        facts: [
          { label: 'Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Canonical RFC 8785 SHA-256', value: digests.value.canonicalSha256 },
          { label: 'Byte length', value: String(digests.value.byteLength) },
        ],
        warnings: ['Never trust an unpinned ABI. Compare raw or canonical SHA-256 against a signed deployment archive before interacting with a contract.'],
        bundleReport: null,
      });
    }
    if (!HEX64.test(pin)) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_INPUT',
        summary: 'Expected SHA-256 pin must be 64 lowercase hexadecimal characters.',
        checks: [{ id: 'abi-pin', status: 'fail', code: 'INVALID_INPUT', detail: 'Malformed expected SHA-256 digest pin.' }],
        facts: [
          { label: 'Computed Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Computed Canonical SHA-256', value: digests.value.canonicalSha256 },
        ],
        warnings: [],
        bundleReport: null,
      });
    }
    const verified = await verifyEvmAbiIdentity(rawBytes, {
      ...(digestKind === 'raw' ? { expectedRawSha256: pin } : { expectedCanonicalSha256: pin }),
      ...(sha256 ? { sha256 } : {}),
    });
    if (!verified.ok) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: verified.error.code,
        summary: `EVM BasicEscrow ABI identity verification was refused (${verified.error.code}).`,
        checks: [{ id: 'abi-idl-identity', status: 'fail', code: verified.error.code, detail: 'ABI digest mismatch, forbidden capability, or mutated immutable escrow surface.' }],
        facts: [
          { label: 'Computed Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Computed Canonical SHA-256', value: digests.value.canonicalSha256 },
        ],
        warnings: ['Refuse contract interaction when ABI digest or immutable BasicEscrow v1 signature inventory fails verification.'],
        bundleReport: null,
      });
    }
    const v = verified.value;
    return buildOutcome({
      kind,
      status: 'verified',
      code: 'OK',
      summary: `Verified immutable EVM BasicEscrow v1 ABI (${v.functionSignatures.length} functions, ${v.eventSignatures.length} events, zero fallback/receive or admin/arbitrator functions).`,
      checks: [
        { id: 'abi-digest', status: 'pass', code: 'OK', detail: `Matched caller-pinned ${v.digestBinding} SHA-256 digest.` },
        { id: 'abi-surface', status: 'pass', code: 'OK', detail: 'Exact BasicEscrow v1 function/event inventory verified with zero privileged/arbitrator capabilities.' },
      ],
      facts: [
        { label: 'Chain / protocol', value: `${v.chain} / v${v.protocolVersion}` },
        { label: 'Raw SHA-256', value: v.rawSha256 },
        { label: 'Canonical RFC 8785 SHA-256', value: v.canonicalSha256 },
        { label: 'Functions / events', value: `${v.functionSignatures.length} functions · ${v.eventSignatures.length} events` },
        { label: 'Key selectors', value: `release=${v.functionSelectors['release(bytes32)'] ?? '-'} · refund=${v.functionSelectors['refund(bytes32)'] ?? '-'} · withdraw=${v.functionSelectors['withdraw(address,address)'] ?? '-'}` },
      ],
      warnings: ['ABI verification proves artifact identity against your supplied pin only; confirm deployed contract bytecode and finalized chain state before signing.'],
      bundleReport: null,
    });
  }

  if (kind === 'solana-idl') {
    if (rawBytes.byteLength > ABI_IDL_LIMITS.artifactBytes) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'LIMIT_EXCEEDED',
        summary: 'IDL file exceeds the maximum allowed artifact byte size.',
        checks: [{ id: 'idl-size', status: 'fail', code: 'LIMIT_EXCEEDED', detail: 'Exceeds ABI_IDL_LIMITS.artifactBytes.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    const digests = await computeArtifactDigests(rawBytes, sha256);
    if (!digests.ok) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: digests.error.code,
        summary: `Solana IDL JSON failed strict offline canonical parsing (${digests.error.code}).`,
        checks: [{ id: 'idl-parse', status: 'fail', code: digests.error.code, detail: 'Artifact failed strict RFC 8259 / RFC 8785 digest computation.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }
    const pin = (input.expectedDigestHex ?? '').trim().toLowerCase();
    const expectedProgram = (input.expectedSolanaProgram ?? '').trim();
    const digestKind = input.digestKind === 'canonical' ? 'canonical' : 'raw';
    if (pin.length === 0 || expectedProgram.length === 0) {
      return buildOutcome({
        kind,
        status: 'unpinned',
        code: 'DIGEST_UNPINNED',
        summary: 'Computed raw and canonical SHA-256 digests, but both an expected digest pin and expected Solana program address are required to authenticate this IDL.',
        checks: [
          { id: 'artifact-digests', status: 'pass', code: 'OK', detail: 'Strict JSON parse and RFC 8785 canonical SHA-256 succeeded.' },
          { id: 'idl-pin', status: 'unpinned', code: 'DIGEST_UNPINNED', detail: 'Supply an expected SHA-256 pin and expected Solana program pubkey.' },
        ],
        facts: [
          { label: 'Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Canonical RFC 8785 SHA-256', value: digests.value.canonicalSha256 },
          { label: 'Byte length', value: String(digests.value.byteLength) },
        ],
        warnings: ['Never trust an unpinned Solana IDL. Verify program address and digest against a signed deployment archive.'],
        bundleReport: null,
      });
    }
    if (!HEX64.test(pin)) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_INPUT',
        summary: 'Expected SHA-256 pin must be 64 lowercase hexadecimal characters.',
        checks: [{ id: 'idl-pin', status: 'fail', code: 'INVALID_INPUT', detail: 'Malformed expected SHA-256 digest pin.' }],
        facts: [
          { label: 'Computed Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Computed Canonical SHA-256', value: digests.value.canonicalSha256 },
        ],
        warnings: [],
        bundleReport: null,
      });
    }
    const verified = await verifySolanaIdlIdentity(rawBytes, {
      expectedProgramAddress: expectedProgram,
      ...(digestKind === 'raw' ? { expectedRawSha256: pin } : { expectedCanonicalSha256: pin }),
      ...(sha256 ? { sha256 } : {}),
    });
    if (!verified.ok) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: verified.error.code,
        summary: `Solana basic_escrow IDL identity verification was refused (${verified.error.code}).`,
        checks: [{ id: 'abi-idl-identity', status: 'fail', code: verified.error.code, detail: 'IDL digest mismatch, program mismatch, bad discriminator, or forbidden capability.' }],
        facts: [
          { label: 'Computed Raw SHA-256', value: digests.value.rawSha256 },
          { label: 'Computed Canonical SHA-256', value: digests.value.canonicalSha256 },
        ],
        warnings: ['Refuse Solana program interaction when IDL digest, Anchor discriminators, or immutable account rules fail verification.'],
        bundleReport: null,
      });
    }
    const v = verified.value;
    return buildOutcome({
      kind,
      status: 'verified',
      code: 'OK',
      summary: `Verified immutable Solana basic_escrow v1 IDL (${v.instructions.length} instructions, authentic Anchor discriminators, zero admin/upgrade/arbitrator accounts).`,
      checks: [
        { id: 'idl-digest', status: 'pass', code: 'OK', detail: `Matched caller-pinned ${v.digestBinding} SHA-256 digest and program pubkey.` },
        { id: 'idl-surface', status: 'pass', code: 'OK', detail: 'Verified exact 6-instruction immutable escrow surface and original SPL Token program bindings.' },
      ],
      facts: [
        { label: 'Program', value: `${v.programName} v${v.idlVersion} (${v.programAddress})` },
        { label: 'Raw SHA-256', value: v.rawSha256 },
        { label: 'Canonical RFC 8785 SHA-256', value: v.canonicalSha256 },
        { label: 'Instructions', value: v.instructions.join(', ') },
        { label: 'Accounts', value: v.accounts.join(', ') },
      ],
      warnings: ['IDL verification proves artifact identity against your supplied pin only; confirm finalized on-chain program state before signing.'],
      bundleReport: null,
    });
  }

  if (kind === 'deployment-archive') {
    const payloadObj = parsedPayload.value;
    const isWrapper = isPlainRecord(payloadObj) && isPlainRecord(payloadObj.archive);
    const rawArchive = isWrapper ? payloadObj.archive : payloadObj;
    // Security (D2 fail-closed): NEVER read trustRoot, previousAnchor, or verification mode
    // from inside the untrusted payload being verified. Only caller/UI-supplied out-of-band pins are trusted.
    const trustRoot = uiTrustRoot;
    const previousAnchor = uiAnchor;
    const archiveMode = input.archiveMode ?? 'historical-offline';

    const hydratedArchive = hydrateArchiveInput(rawArchive);
    if (!hydratedArchive) {
      return buildOutcome({
        kind,
        status: 'refused',
        code: 'INVALID_INPUT',
        summary: 'Deployment archive JSON is missing required archive fields or contains unreadable byte fields.',
        checks: [{ id: 'deployment-archive', status: 'fail', code: 'INVALID_INPUT', detail: 'Could not hydrate manifestBytes, registryBytes, or artifacts.' }],
        facts: [],
        warnings: [],
        bundleReport: null,
      });
    }

    const res = await verifyDeploymentArchive(hydratedArchive, trustRoot, {
      mode: archiveMode,
      ...(previousAnchor ? { previousAnchor } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
    if (!res.ok) {
      const unpinned = res.error.code === 'KEY_UNPINNED';
      return buildOutcome({
        kind,
        status: unpinned ? 'unpinned' : 'refused',
        code: res.error.code,
        summary: unpinned
          ? 'Deployment archive verification failed closed (KEY_UNPINNED): supply a pinned release trust root to verify signatures.'
          : `Deployment archive verification was refused (${res.error.code}).`,
        checks: [
          {
            id: 'deployment-archive',
            status: unpinned ? 'unpinned' : 'fail',
            code: res.error.code,
            detail: unpinned
              ? 'D2 governance forbids inventing or hardcoding a release trust root. Supply pinnedKeyId, trustedKeys, and expectedChannel.'
              : 'Archive signature, trust root, manifest digest, ABI/IDL identity, or D3 rollback continuity check failed.',
          },
        ],
        facts: [],
        warnings: [
          'Do not trust an unpinned or refused deployment archive. Confirm release trust roots out of band.',
        ],
        bundleReport: null,
      });
    }
    const v = res.value;
    const continuityDetail = v.continuity
      ? `Verified monotonic progression (seq ${v.continuity.previousSequence} -> ${v.continuity.currentSequence}, epoch ${v.continuity.previousEpoch} -> ${v.continuity.currentEpoch}, ${v.continuity.preservedDeploymentCount} preserved).`
      : 'No prior anchor supplied; rollback continuity check was skipped.';
    return buildOutcome({
      kind,
      status: 'verified',
      code: 'OK',
      summary: `Verified signed deployment archive (${v.channel}, seq ${v.sequence}, epoch ${v.epoch}, ${v.deployments.length} deployment(s), ${v.verifiedArtifacts.length} verified ABI/IDL artifact(s)).`,
      checks: [
        { id: 'deployment-archive', status: 'pass', code: 'OK', detail: 'Signed manifest, trust root, registry digest, and archive SHA-256 verified offline.' },
        { id: 'abi-idl-identity', status: 'pass', code: 'OK', detail: `All ${v.verifiedArtifacts.length} embedded ABI/IDL artifact(s) passed immutable BasicEscrow v1 identity checks.` },
        { id: 'registry-continuity', status: v.continuity ? 'pass' : 'skipped', code: v.continuity ? 'OK' : 'NO_ANCHOR_SUPPLIED', detail: continuityDetail },
      ],
      facts: [
        { label: 'Channel / release', value: `${v.channel} · ${v.releaseId} (seq ${v.sequence}, epoch ${v.epoch})` },
        { label: 'Mode', value: v.mode },
        { label: 'Archive SHA-256', value: v.archiveSha256 },
        { label: 'Manifest SHA-256', value: v.manifestSha256 },
        { label: 'Registry SHA-256', value: v.registrySha256 },
        { label: 'Verified deployments', value: v.deployments.map(d => `${d.networkId}/${d.deploymentId} (${d.address})`).join(', ') },
      ],
      warnings: [
        v.historicalOnly
          ? 'Verified in historical-offline mode for archived escrow exits only; grants no current-release or new-funding authority.'
          : 'Offline archive verification grants no live-chain or signing authority.',
      ],
      bundleReport: null,
    });
  }

  // kind === 'recovery-bundle'
  const payloadObj = parsedPayload.value;
  const isWrapper = isPlainRecord(payloadObj) && isPlainRecord(payloadObj.bundle);
  const rawBundle = isWrapper ? payloadObj.bundle : payloadObj;
  // Security (D2 fail-closed): NEVER read trustRoot, previousAnchor, or archiveMode from untrusted payload JSON.
  const trustRoot = uiTrustRoot;
  const previousAnchor = uiAnchor;
  const archiveMode = input.archiveMode ?? 'historical-offline';

  const hydratedBundle = hydrateBundleInput(rawBundle);
  if (!hydratedBundle) {
    return buildOutcome({
      kind: 'recovery-bundle',
      status: 'refused',
      code: 'MALFORMED_BUNDLE',
      summary: 'Offline recovery bundle JSON is missing required v1 fields or contains unreadable byte payloads.',
      checks: [{ id: 'bundle-structure', status: 'fail', code: 'MALFORMED_BUNDLE', detail: 'Could not hydrate recovery bundle deploymentArchive or byte fields.' }],
      facts: [],
      warnings: [],
      bundleReport: null,
    });
  }

  const report = await verifyOfflineRecoveryBundle(hydratedBundle, trustRoot, {
    archiveMode,
    ...(previousAnchor ? { previousAnchor } : {}),
    ...(sha256 ? { sha256 } : {}),
  });

  const isUnpinned = !report.verified && report.blockingFailureCodes.includes('KEY_UNPINNED');
  const status: OfflineVerifierStatus = report.verified ? 'verified' : isUnpinned ? 'unpinned' : 'refused';
  const primaryCode = report.verified ? 'OK' : (report.blockingFailureCodes[0] ?? 'VERIFICATION_FAILED');

  const facts: OfflineVerifierFact[] = [];
  if (report.chain || report.networkId || report.deploymentId) {
    facts.push({ label: 'Chain / network / deployment', value: `${report.chain ?? '-'} · ${report.networkId ?? '-'} / ${report.deploymentId ?? '-'}` });
  }
  if (report.deploymentAddress) facts.push({ label: 'Deployment address', value: report.deploymentAddress });
  if (report.tradeId) facts.push({ label: 'Trade ID (terms hash)', value: report.tradeId });
  if (report.walletAddress) {
    facts.push({ label: 'Wallet & role', value: `${report.walletAddress}${report.matchedRole ? ` (${report.matchedRole})` : ''}` });
  }
  facts.push({ label: 'Terms hash verification', value: report.termsHashVerification });
  if (report.archiveSha256) facts.push({ label: 'Archive SHA-256', value: report.archiveSha256 });
  if (report.artifactRawSha256) facts.push({ label: 'Artifact raw SHA-256', value: report.artifactRawSha256 });
  if (report.artifactCanonicalSha256) facts.push({ label: 'Artifact canonical SHA-256', value: report.artifactCanonicalSha256 });
  if (report.backupProfileId) {
    facts.push({ label: 'Encrypted backup', value: `profile ${report.backupProfileId} · revision ${report.backupRevision ?? '-'}` });
  }

  const summary = report.verified
    ? `Offline recovery bundle verified (${report.passedCheckIds.length} check(s) passed, independent direct-chain recovery viable).`
    : isUnpinned
      ? 'Offline recovery bundle verification failed closed (KEY_UNPINNED): supply a pinned trust root to verify signatures.'
      : `Offline recovery bundle verification refused (${report.blockingFailureCodes.join(', ')}).`;

  return buildOutcome({
    kind: 'recovery-bundle',
    status,
    code: primaryCode,
    summary,
    checks: mapBundleChecks(report.checks),
    facts,
    warnings: report.nonAuthorityWarnings,
    bundleReport: report,
  });
}

export interface OfflineRecoveryVerifierPanelProps {
  /** When false, renders collapsed inside a `<details>` element with zero form controls in the closed DOM. */
  readonly defaultOpen?: boolean;
  readonly sha256?: Sha256DigestFn;
}

export function OfflineRecoveryVerifierPanel({ defaultOpen = true, sha256 }: OfflineRecoveryVerifierPanelProps) {
  const v = offlineRecoveryVerifierMessages;
  const uid = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [mode, setMode] = useState<OfflineVerifierMode>('auto');
  const [archiveMode, setArchiveMode] = useState<'historical-offline' | 'current'>('historical-offline');
  const [payloadText, setPayloadText] = useState('');
  const [trustRootJson, setTrustRootJson] = useState('');
  const [previousAnchorJson, setPreviousAnchorJson] = useState('');
  const [expectedDigestHex, setExpectedDigestHex] = useState('');
  const [digestKind, setDigestKind] = useState<'raw' | 'canonical'>('raw');
  const [expectedSolanaProgram, setExpectedSolanaProgram] = useState('');
  const [busy, setBusy] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<OfflineVerifierOutcome | null>(null);
  const [copyNotice, setCopyNotice] = useState<'copied' | 'fallback' | null>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const reportTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    setFileError(null);
    setOutcome(null);
    setCopyNotice(null);
    if (file.size === 0 || file.size > OFFLINE_VERIFIER_MAX_INPUT_BYTES) {
      setFileError(v.fileReadError);
      return;
    }
    try {
      const text = await file.text();
      setPayloadText(text);
    } catch {
      setFileError(v.fileReadError);
    }
  }

  async function handleVerify(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFileError(null);
    setCopyNotice(null);
    try {
      const result = await verifyOfflineRecoveryInput(
        {
          payloadText,
          mode,
          archiveMode,
          trustRootJson,
          previousAnchorJson,
          expectedDigestHex,
          digestKind,
          expectedSolanaProgram,
        },
        sha256,
      );
      setOutcome(result);
      queueMicrotask(() => resultHeadingRef.current?.focus());
    } finally {
      setBusy(false);
    }
  }

  function handleClear(): void {
    setPayloadText('');
    setTrustRootJson('');
    setPreviousAnchorJson('');
    setExpectedDigestHex('');
    setExpectedSolanaProgram('');
    setFileError(null);
    setOutcome(null);
    setCopyNotice(null);
  }

  async function handleCopyReport(): Promise<void> {
    if (!outcome) return;
    setCopyNotice(null);
    let copied = false;
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined;
      if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
        await nav.clipboard.writeText(outcome.reportJson);
        copied = true;
      }
    } catch {
      /* Fixed manual fallback never leaks browser or private exception messages. */
    }
    if (copied) {
      setCopyNotice('copied');
    } else {
      reportTextareaRef.current?.focus();
      reportTextareaRef.current?.select();
      setCopyNotice('fallback');
    }
  }

  const headingId = `${uid}-offline-verifier-title`;
  const modeId = `${uid}-mode`;
  const archiveModeId = `${uid}-archive-mode`;
  const fileId = `${uid}-file`;
  const payloadId = `${uid}-payload`;
  const trustRootId = `${uid}-trust-root`;
  const anchorId = `${uid}-anchor`;
  const pinDigestId = `${uid}-pin-digest`;
  const digestKindId = `${uid}-digest-kind`;
  const solanaProgramId = `${uid}-solana-program`;
  const reportId = `${uid}-report-json`;

  const showArchiveInputs = mode === 'auto' || mode === 'recovery-bundle' || mode === 'deployment-archive';
  const showArtifactPinInputs = mode === 'auto' || mode === 'evm-abi' || mode === 'solana-idl';
  const showSolanaProgramInput = mode === 'auto' || mode === 'solana-idl';

  return (
    <section
      className="panel trade-draft-panel"
      aria-labelledby={headingId}
      data-testid="offline-recovery-verifier-panel"
    >
      <h2 id={headingId}>{v.title}</h2>
      <p>{v.intro}</p>
      <p className="helper">{v.nonAuthoritySummary}</p>

      <details
        className="disclosure"
        open={open}
        onToggle={event => { setOpen(event.currentTarget.open); }}
      >
        <summary>{v.toggleSummary}</summary>
        {open ? (
          <div className="plain-section">
            <form onSubmit={event => { void handleVerify(event); }} autoComplete="off">
              <label htmlFor={modeId}>{v.modeLabel}</label>
              <select
                id={modeId}
                className="recovery-export"
                value={mode}
                disabled={busy}
                onChange={event => {
                  setMode(event.currentTarget.value as OfflineVerifierMode);
                  setOutcome(null);
                  setCopyNotice(null);
                }}
              >
                {(Object.keys(v.modeOptions) as OfflineVerifierMode[]).map(option => (
                  <option key={option} value={option}>
                    {v.modeOptions[option]}
                  </option>
                ))}
              </select>

              {showArchiveInputs ? (
                <>
                  <label htmlFor={archiveModeId}>{v.archiveModeLabel}</label>
                  <select
                    id={archiveModeId}
                    className="recovery-export"
                    value={archiveMode}
                    disabled={busy}
                    onChange={event => setArchiveMode(event.currentTarget.value as 'historical-offline' | 'current')}
                  >
                    <option value="historical-offline">{v.archiveModeHistorical}</option>
                    <option value="current">{v.archiveModeCurrent}</option>
                  </select>
                </>
              ) : null}

              <label htmlFor={fileId}>{v.fileLabel}</label>
              <input
                id={fileId}
                className="recovery-export"
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={event => { void handleFileChange(event); }}
              />

              <label htmlFor={payloadId}>{v.payloadLabel}</label>
              <textarea
                id={payloadId}
                className="recovery-export"
                rows={8}
                disabled={busy}
                placeholder={v.payloadPlaceholder}
                value={payloadText}
                onChange={event => setPayloadText(event.currentTarget.value)}
              />

              {showArchiveInputs ? (
                <>
                  <label htmlFor={trustRootId}>{v.trustRootLabel}</label>
                  <textarea
                    id={trustRootId}
                    className="recovery-export"
                    rows={3}
                    disabled={busy}
                    placeholder={v.trustRootPlaceholder}
                    value={trustRootJson}
                    onChange={event => setTrustRootJson(event.currentTarget.value)}
                  />

                  <label htmlFor={anchorId}>{v.anchorLabel}</label>
                  <textarea
                    id={anchorId}
                    className="recovery-export"
                    rows={3}
                    disabled={busy}
                    placeholder={v.anchorPlaceholder}
                    value={previousAnchorJson}
                    onChange={event => setPreviousAnchorJson(event.currentTarget.value)}
                  />
                </>
              ) : null}

              {showArtifactPinInputs ? (
                <>
                  <label htmlFor={pinDigestId}>{v.pinDigestLabel}</label>
                  <input
                    id={pinDigestId}
                    type="text"
                    dir="ltr"
                    spellCheck={false}
                    maxLength={64}
                    disabled={busy}
                    placeholder={v.pinDigestPlaceholder}
                    value={expectedDigestHex}
                    onChange={event => setExpectedDigestHex(event.currentTarget.value)}
                  />

                  <label htmlFor={digestKindId}>{v.digestKindLabel}</label>
                  <select
                    id={digestKindId}
                    className="recovery-export"
                    value={digestKind}
                    disabled={busy}
                    onChange={event => setDigestKind(event.currentTarget.value as 'raw' | 'canonical')}
                  >
                    <option value="raw">{v.digestKindRaw}</option>
                    <option value="canonical">{v.digestKindCanonical}</option>
                  </select>
                </>
              ) : null}

              {showSolanaProgramInput ? (
                <>
                  <label htmlFor={solanaProgramId}>{v.solanaProgramLabel}</label>
                  <input
                    id={solanaProgramId}
                    type="text"
                    dir="ltr"
                    spellCheck={false}
                    maxLength={64}
                    disabled={busy}
                    placeholder={v.solanaProgramPlaceholder}
                    value={expectedSolanaProgram}
                    onChange={event => setExpectedSolanaProgram(event.currentTarget.value)}
                  />
                </>
              ) : null}

              <div className="actions">
                <button
                  type="submit"
                  className="primary"
                  disabled={busy || payloadText.trim().length === 0}
                  aria-busy={busy}
                >
                  {busy ? v.verifyingButton : v.verifyButton}
                </button>
                <button type="button" disabled={busy} onClick={handleClear}>
                  {v.clearButton}
                </button>
              </div>
            </form>

            {fileError ? (
              <p className="notice error" role="alert">
                {fileError}
              </p>
            ) : null}

            {outcome ? (
              <section
                className={outcome.status === 'refused' ? 'notice error' : 'notice'}
                aria-labelledby={`${uid}-result-heading`}
                role={outcome.status === 'refused' ? 'alert' : 'status'}
                data-testid="offline-verifier-result"
                data-verifier-status={outcome.status}
              >
                <h3 id={`${uid}-result-heading`} ref={resultHeadingRef} tabIndex={-1}>
                  {v.resultHeading}
                </h3>
                <p>
                  <span className={`status-badge ${v.statusTones[outcome.status]}`}>
                    {v.statusBadges[outcome.status]}
                  </span>
                </p>
                <p>{outcome.summary}</p>
                <p className="helper">
                  {v.codeLabel}
                  {v.modeCheckSeparator}
                  <code>{outcome.code}</code>
                </p>
                <p className="helper">{v.nonAuthorityFooter}</p>

                {outcome.facts.length > 0 ? (
                  <>
                    <h4>{v.factsHeading}</h4>
                    <dl className="terms">
                      {outcome.facts.map(fact => (
                        <Fragment key={fact.label}>
                          <dt>{fact.label}</dt>
                          <dd>
                            <code>
                              <bdi dir="ltr">{fact.value}</bdi>
                            </code>
                          </dd>
                        </Fragment>
                      ))}
                    </dl>
                  </>
                ) : null}

                {outcome.checks.length > 0 ? (
                  <>
                    <h4>{v.checksHeading}</h4>
                    <ul className="check-list">
                      {outcome.checks.map(check => (
                        <li key={`${check.id}-${check.code}`}>
                          <strong>{v.checkStatusLabels[check.status]}</strong>
                          {v.modeCheckSeparator}
                          <code>{check.id}</code>
                          {v.modeCheckSeparator}
                          <code>{check.code}</code>
                          {v.modeCheckSeparator}
                          <span>{check.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}

                {outcome.warnings.length > 0 ? (
                  <>
                    <h4>{v.warningsHeading}</h4>
                    <ul className="check-list">
                      {outcome.warnings.map((warning, idx) => (
                        <li key={idx}>{warning}</li>
                      ))}
                    </ul>
                  </>
                ) : null}

                <label htmlFor={reportId}>{v.reportLabel}</label>
                <textarea
                  id={reportId}
                  ref={reportTextareaRef}
                  className="recovery-export"
                  rows={8}
                  readOnly
                  value={outcome.reportJson}
                />
                <div className="actions">
                  <button type="button" onClick={() => { void handleCopyReport(); }}>
                    {v.copyReportButton}
                  </button>
                </div>
                {copyNotice ? (
                  <p className="helper" role="status" data-testid="offline-verifier-copy-notice">
                    {copyNotice === 'copied' ? v.copiedReport : v.copyFallbackReport}
                  </p>
                ) : null}
              </section>
            ) : null}
          </div>
        ) : null}
      </details>
    </section>
  );
}
