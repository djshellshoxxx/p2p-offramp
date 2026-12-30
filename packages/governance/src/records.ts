/** Inert GOV01/GOV02 records. Validation is neither reviewer authentication nor release authority. */
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreError, CoreResult, RecoveryAction } from '../../schemas/index.ts';

type InvalidCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';

const nativeCreate = Object.create;
const nativeDefineProperty = Object.defineProperty;
const nativeFreeze = Object.freeze;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeHasOwn = Object.hasOwn;
const nativeObjectIs = Object.is;
const nativeOwnKeys = Reflect.ownKeys;
const nativeApply = Reflect.apply;
const nativeIsArray = Array.isArray;
const nativeArrayProto = Array.prototype;
const nativeObjectProto = Object.prototype;
const nativeIsSafeInteger = Number.isSafeInteger;
const nativeString = String;
const nativeCharCodeAt = String.prototype.charCodeAt;
const nativePadStart = String.prototype.padStart;
const nativeBigIntToString = BigInt.prototype.toString;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const NativeWeakMap = WeakMap;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const NativeError = Error;

export const GOVERNANCE_LIMITS = nativeFreeze({ entries: 128, identifierBytes: 64, pathBytes: 512, documentBytes: 131072 });

export interface AuthorityDecisionV1 {
  readonly version: 1;
  readonly decisionId: string;
  readonly scope: 'source' | 'release' | 'registry' | 'incident';
  readonly affectedCapability: string;
  readonly previousArtifactHash: string | null;
  readonly nextArtifactHash: string | null;
  readonly reviewers: readonly string[];
  readonly evidencePaths: readonly string[];
  readonly status: 'proposed' | 'accepted' | 'rejected' | 'withdrawn' | 'historical';
  readonly supersededBy?: string;
}

export interface ProtocolProposalV1 {
  readonly version: 1;
  readonly id: string;
  readonly kind: 'wire' | 'storage' | 'escrow' | 'crypto-profile' | 'ui-only';
  readonly priorVersion: string;
  readonly proposedVersion: string;
  readonly affectedSpecs: readonly string[];
  readonly compatibleReaders: readonly string[];
  readonly compatibleWriters: readonly string[];
  readonly migrationId: string | null;
  readonly recoveryArtifactHashes: readonly string[];
  readonly threatImpactPath: string;
  readonly testEvidencePaths: readonly string[];
  readonly status: 'draft' | 'review' | 'accepted' | 'rejected' | 'implemented' | 'retired' | 'historical';
  readonly supersededBy?: string;
}

const DECISION_SCOPES = nativeFreeze(['source', 'release', 'registry', 'incident'] as const);
const DECISION_STATUSES = nativeFreeze(['proposed', 'accepted', 'rejected', 'withdrawn', 'historical'] as const);
const PROPOSAL_KINDS = nativeFreeze(['wire', 'storage', 'escrow', 'crypto-profile', 'ui-only'] as const);
const PROPOSAL_STATUSES = nativeFreeze(['draft', 'review', 'accepted', 'rejected', 'implemented', 'retired', 'historical'] as const);
const DECISION_KEYS = nativeFreeze(['version', 'decisionId', 'scope', 'affectedCapability', 'previousArtifactHash', 'nextArtifactHash', 'reviewers', 'evidencePaths', 'status'] as const);
const PROPOSAL_KEYS = nativeFreeze(['version', 'id', 'kind', 'priorVersion', 'proposedVersion', 'affectedSpecs', 'compatibleReaders', 'compatibleWriters', 'migrationId', 'recoveryArtifactHashes', 'threatImpactPath', 'testEvidencePaths', 'status'] as const);

const ERROR_CODES: readonly InvalidCode[] = nativeFreeze(['INVALID_INPUT', 'UNSUPPORTED_VERSION', 'LIMIT_EXCEEDED']);
const ERROR_META: Record<string, Readonly<{ retryable: boolean; action: RecoveryAction; messageKey: string }>> =
  nativeCreate(null) as Record<string, Readonly<{ retryable: boolean; action: RecoveryAction; messageKey: string }>>;
for (let i = 0; i < ERROR_CODES.length; i++) {
  const code = ERROR_CODES[i]!;
  const sample = createCoreError(code, { operationId: '00000000000000000000000000000000', readOnly: true });
  ERROR_META[code] = nativeFreeze({ retryable: sample.retryable, action: sample.action, messageKey: sample.messageKey });
}
nativeFreeze(ERROR_META);

const errorCodes = new NativeWeakMap<object, InvalidCode>();

function stop(code: InvalidCode = 'INVALID_INPUT'): never {
  const error = new NativeError('Invalid governance record.');
  nativeApply(weakMapSet, errorCodes, [error, code]);
  throw error;
}

function readErrorCode(error: unknown): InvalidCode {
  if (typeof error !== 'object' || error === null) return 'INVALID_INPUT';
  try {
    return (nativeApply(weakMapGet, errorCodes, [error]) as InvalidCode | undefined) ?? 'INVALID_INPUT';
  } catch {
    return 'INVALID_INPUT';
  }
}

function defineIndex<T>(arr: T[], index: number, value: T): void {
  const desc = nativeCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  nativeDefineProperty(arr, index, desc);
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isUpper = (c: number): boolean => c >= 65 && c <= 90;
const isLower = (c: number): boolean => c >= 97 && c <= 122;
const isAlphaNum = (c: number): boolean => isUpper(c) || isLower(c) || isDigit(c);
const isHexLower = (c: number): boolean => isDigit(c) || (c >= 97 && c <= 102);

function isHexString(input: unknown, length: number): input is string {
  if (typeof input !== 'string' || input.length !== length) return false;
  for (let i = 0; i < length; i++) {
    if (!isHexLower(nativeApply(nativeCharCodeAt, input, [i]))) return false;
  }
  return true;
}

let fallbackOpSequence = 0n;
function safeOperationId(): string {
  try {
    const opId = createOperationId();
    if (isHexString(opId, 32)) return opId;
  } catch { /* Fall back to monotonic correlation ID if CSPRNG/intrinsics fail. */ }
  fallbackOpSequence = (fallbackOpSequence + 1n) & ((1n << 64n) - 1n);
  const tail = nativeApply(nativePadStart, nativeApply(nativeBigIntToString, fallbackOpSequence, [16]), [16, '0']);
  return `0000000000000000${tail}`;
}

function buildFailure(code: InvalidCode): CoreResult<never> {
  const validCode: InvalidCode = nativeHasOwn(ERROR_META, code) ? code : 'INVALID_INPUT';
  const meta = ERROR_META[validCode]!;
  const error: CoreError = nativeFreeze({
    code: validCode,
    retryable: meta.retryable,
    action: meta.action,
    correlationId: safeOperationId(),
    messageKey: meta.messageKey,
  });
  return nativeFreeze({ ok: false, error });
}

function id(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return stop();
  let prev = nativeApply(nativeCharCodeAt, input, [0]);
  if (!isAlphaNum(prev)) return stop();
  for (let i = 1; i < input.length; i++) {
    const c = nativeApply(nativeCharCodeAt, input, [i]);
    if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 58 && c !== 45) return stop();
    if (c === 46 && prev === 46) return stop();
    prev = c;
  }
  return input;
}

function hash(input: unknown): string {
  if (!isHexString(input, 64)) return stop();
  return input;
}

export function governancePath(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 512) return stop();
  if (nativeApply(nativeCharCodeAt, input, [0]) === 47) return stop();
  let start = 0;
  for (let i = 0; i <= input.length; i++) {
    if (i < input.length) {
      const c = nativeApply(nativeCharCodeAt, input, [i]);
      if (c !== 47) {
        if (!isAlphaNum(c) && c !== 95 && c !== 46 && c !== 45) return stop();
        continue;
      }
    }
    const segLen = i - start;
    if (segLen === 0) return stop();
    if (segLen === 1 && nativeApply(nativeCharCodeAt, input, [start]) === 46) return stop();
    if (
      segLen === 2 &&
      nativeApply(nativeCharCodeAt, input, [start]) === 46 &&
      nativeApply(nativeCharCodeAt, input, [start + 1]) === 46
    ) return stop();
    start = i + 1;
  }
  return input;
}

function listContains(values: readonly string[], target: string): boolean {
  for (let i = 0; i < values.length; i++) if (values[i] === target) return true;
  return false;
}

function choice<T extends string>(input: unknown, values: readonly T[]): T {
  if (typeof input !== 'string' || !listContains(values, input)) return stop();
  return input as T;
}

function list(input: unknown, parse: (value: unknown) => string): readonly string[] {
  if (!nativeIsArray(input) || nativeGetPrototypeOf(input) !== nativeArrayProto) return stop();
  const lengthDescriptor = nativeGetOwnPropertyDescriptor(input, 'length');
  if (!lengthDescriptor || !nativeHasOwn(lengthDescriptor, 'value')) return stop();
  const length: unknown = lengthDescriptor.value;
  if (typeof length !== 'number' || !nativeIsSafeInteger(length) || length < 0 || nativeObjectIs(length, -0)) return stop();
  if (length > 128) return stop('LIMIT_EXCEEDED');
  const own = nativeOwnKeys(input);
  if (own.length !== length + 1) return stop();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || nativeApply(setHas, ownSet, [k])) return stop();
    nativeApply(setAdd, ownSet, [k]);
  }
  if (!nativeApply(setHas, ownSet, ['length'])) return stop();
  const result: string[] = [];
  const seen = new NativeSet<string>();
  for (let i = 0; i < length; i++) {
    const key = nativeString(i);
    if (!nativeApply(setHas, ownSet, [key])) return stop();
    const descriptor = nativeGetOwnPropertyDescriptor(input, key);
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) return stop();
    const item = parse(descriptor.value);
    if (nativeApply(setHas, seen, [item])) return stop();
    nativeApply(setAdd, seen, [item]);
    defineIndex(result, i, item);
  }
  return nativeFreeze(result);
}

function guard<T>(work: () => T): CoreResult<T> {
  try {
    return nativeFreeze({ ok: true, value: work() });
  } catch (error) {
    return buildFailure(readErrorCode(error));
  }
}

/** Historical records predate the accepted owner decisions; the pointer names the index that now governs. */
function recordData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || nativeIsArray(input)) return stop();
  const proto: unknown = nativeGetPrototypeOf(input);
  if (proto !== nativeObjectProto && proto !== null) return stop();
  const own = nativeOwnKeys(input);
  if (own.length !== keys.length && own.length !== keys.length + 1) return stop();
  const ownSet = new NativeSet<string>();
  for (let i = 0; i < own.length; i++) {
    const k = own[i];
    if (typeof k !== 'string' || (!listContains(keys, k) && k !== 'supersededBy') || nativeApply(setHas, ownSet, [k])) return stop();
    nativeApply(setAdd, ownSet, [k]);
  }
  const out: Record<string, unknown> = nativeCreate(null) as Record<string, unknown>;
  let matched = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!nativeApply(setHas, ownSet, [k])) return stop();
    const descriptor = nativeGetOwnPropertyDescriptor(input, k);
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) return stop();
    out[k] = descriptor.value;
    matched++;
  }
  const hasPointer = nativeApply(setHas, ownSet, ['supersededBy']);
  if (hasPointer) {
    const descriptor = nativeGetOwnPropertyDescriptor(input, 'supersededBy');
    if (!descriptor || !nativeHasOwn(descriptor, 'value') || !nativeHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) return stop();
    out.supersededBy = descriptor.value;
    matched++;
  }
  if (matched !== own.length) return stop();
  // Classify the detached snapshot once: no status/supersededBy getter or second proxy read.
  if ((out.status === 'historical') !== hasPointer) return stop();
  return out;
}

export function validateAuthorityDecision(input: unknown): CoreResult<AuthorityDecisionV1> {
  return guard(() => {
    const r = recordData(input, DECISION_KEYS);
    if (r.version !== 1) return stop('UNSUPPORTED_VERSION');
    if (!isHexString(r.decisionId, 32)) return stop();
    const scope = choice(r.scope, DECISION_SCOPES);
    const affectedCapability = id(r.affectedCapability);
    const previousArtifactHash = r.previousArtifactHash === null ? null : hash(r.previousArtifactHash);
    const nextArtifactHash = r.nextArtifactHash === null ? null : hash(r.nextArtifactHash);
    const reviewers = list(r.reviewers, id);
    const evidencePaths = list(r.evidencePaths, governancePath);
    const status = choice(r.status, DECISION_STATUSES);
    if (status === 'historical') {
      return nativeFreeze({
        version: 1,
        decisionId: r.decisionId,
        scope,
        affectedCapability,
        previousArtifactHash,
        nextArtifactHash,
        reviewers,
        evidencePaths,
        status,
        supersededBy: governancePath(r.supersededBy),
      });
    }
    return nativeFreeze({
      version: 1,
      decisionId: r.decisionId,
      scope,
      affectedCapability,
      previousArtifactHash,
      nextArtifactHash,
      reviewers,
      evidencePaths,
      status,
    });
  });
}

export function validateProposal(input: unknown): CoreResult<ProtocolProposalV1> {
  return guard(() => {
    const r = recordData(input, PROPOSAL_KEYS);
    if (r.version !== 1) return stop('UNSUPPORTED_VERSION');
    const proposalId = id(r.id);
    const kind = choice(r.kind, PROPOSAL_KINDS);
    const priorVersion = id(r.priorVersion);
    const proposedVersion = id(r.proposedVersion);
    const affectedSpecs = list(r.affectedSpecs, governancePath);
    const compatibleReaders = list(r.compatibleReaders, id);
    const compatibleWriters = list(r.compatibleWriters, id);
    const migrationId = r.migrationId === null ? null : id(r.migrationId);
    const recoveryArtifactHashes = list(r.recoveryArtifactHashes, hash);
    const threatImpactPath = governancePath(r.threatImpactPath);
    const testEvidencePaths = list(r.testEvidencePaths, governancePath);
    const status = choice(r.status, PROPOSAL_STATUSES);
    if (status === 'historical') {
      return nativeFreeze({
        version: 1,
        id: proposalId,
        kind,
        priorVersion,
        proposedVersion,
        affectedSpecs,
        compatibleReaders,
        compatibleWriters,
        migrationId,
        recoveryArtifactHashes,
        threatImpactPath,
        testEvidencePaths,
        status,
        supersededBy: governancePath(r.supersededBy),
      });
    }
    return nativeFreeze({
      version: 1,
      id: proposalId,
      kind,
      priorVersion,
      proposedVersion,
      affectedSpecs,
      compatibleReaders,
      compatibleWriters,
      migrationId,
      recoveryArtifactHashes,
      threatImpactPath,
      testEvidencePaths,
      status,
    });
  });
}

export type Compatibility = Readonly<{
  kind: 'compatible' | 'read-only' | 'unsupported';
  rationale: 'EXACT_MATCH' | 'WRITER_UNSUPPORTED' | 'READER_UNSUPPORTED' | 'PROPOSAL_INACTIVE';
  economicPreparationAllowed: false;
  authority: 'inert-record-only';
}>;

export function evaluateCompatibility(readerVersion: unknown, writerVersion: unknown, proposal: unknown): CoreResult<Compatibility> {
  const checked = validateProposal(proposal);
  if (!checked.ok) return checked;
  return guard(() => {
    const reader = id(readerVersion);
    const writer = id(writerVersion);
    const p = checked.value;
    const rationale = p.status === 'rejected' || p.status === 'retired' || p.status === 'historical'
      ? 'PROPOSAL_INACTIVE'
      : !listContains(p.compatibleReaders, reader)
        ? 'READER_UNSUPPORTED'
        : !listContains(p.compatibleWriters, writer)
          ? 'WRITER_UNSUPPORTED'
          : 'EXACT_MATCH';
    return nativeFreeze({
      kind: rationale === 'EXACT_MATCH' ? 'compatible' : rationale === 'WRITER_UNSUPPORTED' ? 'read-only' : 'unsupported',
      rationale,
      economicPreparationAllowed: false,
      authority: 'inert-record-only',
    });
  });
}
