/** Offline G24 evidence consistency checks. This local-v1 profile is not a release manifest wire protocol.
 * Imported decisions/names are data. Only a separately injected trusted review verifier can authenticate review.
 * Even a passing report grants no runtime, deployment, signing or promotion authority.
 */
const NativeArray = Array;
const NativePromise = Promise;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const promiseProto = NativePromise.prototype;
const abortSignalAbortedGet = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;
const dateNow = Date.now;
const mathFloor = Math.floor;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectHas = Reflect.has;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;
const stringValueOf = String.prototype.valueOf;
const typedArrayProto = objectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function isOwnEnumData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
    objectHasOwn(desc, 'value');
}

function isTypedArray(value: object): boolean {
  try { return reflectApply(typedArrayTagGet, value, []) !== undefined; } catch { return false; }
}

function isBoxedString(value: object): boolean {
  try { reflectApply(stringValueOf, value, []); return true; } catch { return false; }
}

function isCanonicalIndexBelow(key: string, len: number): boolean {
  if (key.length < 1 || key.length > 16) return false;
  const first = reflectApply(stringCharCodeAt, key, [0]) as number;
  if (first < 48 || first > 57) return false;
  if (key.length > 1 && first === 48) return false;
  let value = first - 48;
  for (let i = 1; i < key.length; i++) {
    const ch = reflectApply(stringCharCodeAt, key, [i]) as number;
    if (ch < 48 || ch > 57) return false;
    value = value * 10 + (ch - 48);
    if (value >= len) return false;
  }
  return value >= 0 && value < len;
}

function asciiLower(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    out += stringFromCharCode(ch >= 65 && ch <= 90 ? ch + 32 : ch);
  }
  return out;
}

function mergeSort<T>(
  items: Record<number, T>,
  n: number,
  compare: (a: T, b: T) => number,
): Record<number, T> {
  if (n <= 1) return items;
  let src = items;
  let dst = objectCreate(null) as Record<number, T>;
  for (let width = 1; width < n; width <<= 1) {
    for (let left = 0; left < n; left += width << 1) {
      const mid = left + width < n ? left + width : n;
      const right = left + (width << 1) < n ? left + (width << 1) : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (compare(src[i]!, src[j]!) <= 0) dst[k++] = src[i++]!;
        else dst[k++] = src[j++]!;
      }
      while (i < mid) dst[k++] = src[i++]!;
      while (j < right) dst[k++] = src[j++]!;
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src;
}

function freezeArrayFromDict<T>(dict: Record<number, T>, n: number): readonly T[] {
  const out = new NativeArray<T>(n);
  for (let i = 0; i < n; i++) def(out, i, dict[i]!);
  return objectFreeze(out);
}

export const ACCEPTANCE_LIMITS = (() => {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'records', 128);
  def(out, 'requirements', 128);
  def(out, 'targets', 32);
  def(out, 'testCases', 256);
  def(out, 'digests', 256);
  def(out, 'textUnits', 2 * 1024 * 1024);
  def(out, 'nodes', 60_000);
  def(out, 'findings', 4096);
  return objectFreeze(out) as Readonly<{
    readonly records: 128; readonly requirements: 128; readonly targets: 32; readonly testCases: 256;
    readonly digests: 256; readonly textUnits: 2097152; readonly nodes: 60000; readonly findings: 4096;
  }>;
})();

export type AcceptanceCode = 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'GATE_INCOMPLETE' | 'TARGET_UNTESTED' |
  'REVIEW_SCOPE_MISMATCH' | 'STALE_EVIDENCE' | 'EVIDENCE_FAILED' | 'CANCELLED' | 'UNAVAILABLE';
export type EvidenceOutcome = 'pass' | 'fail' | 'unsupported' | 'not-run';
export type ReviewRole = 'designer' | 'implementer' | 'independent-reviewer';
export type TargetKind = 'automated' | 'emulated-device' | 'physical-device';
export type Milestone = 'M0' | 'M1' | 'M2A' | 'M2B' | 'M2C' | 'M3' | 'M4' | 'M5' | 'M6';
export interface SpecDigest { readonly id: string; readonly sha256: string; }
export interface ArtifactDigest extends SpecDigest { readonly kind: 'asset' | 'compiler' | 'dependencies' | 'build-recipe' | 'deployment'; }
export interface AcceptanceTarget { readonly id: string; readonly kind: TargetKind; }
export interface AcceptanceRequirement {
  readonly id: string; readonly milestone: Milestone; readonly mandatory: boolean; readonly advertised: boolean;
  readonly targets: readonly AcceptanceTarget[]; readonly reviewRole: ReviewRole;
}
export interface AcceptanceCandidate {
  readonly format: 'p2p-offramp/acceptance-candidate/v1'; readonly sourceCommit: string;
  readonly specDigests: readonly SpecDigest[]; readonly artifactDigests: readonly ArtifactDigest[];
  readonly contributors: Readonly<{ designers: readonly string[]; implementers: readonly string[] }>;
  readonly requirements: readonly AcceptanceRequirement[];
}
export interface GateRecord {
  readonly id: string; readonly milestone: Milestone; readonly requirementIds: readonly string[];
  readonly specDigests: readonly SpecDigest[]; readonly sourceCommit: string; readonly artifactDigests: readonly ArtifactDigest[];
  readonly testCases: readonly Readonly<{ id: string; requirementId: string; targetId: string; result: EvidenceOutcome; reportDigest: string }>[];
  readonly targetMatrix: readonly Readonly<AcceptanceTarget & { environment: string }>[]; readonly reportDigests: readonly string[];
  readonly reviewer: Readonly<{ id: string; role: ReviewRole; scope: readonly string[] }>;
  readonly decision: 'pending' | 'failed' | 'passed'; readonly decidedAt: number; readonly expiresOnChange: boolean;
  /** Local-v1 append-only linkage. Only a fully covered, current, trusted passing successor suppresses a record. */
  readonly supersedes: readonly string[];
}
export interface AcceptanceFinding {
  readonly code: AcceptanceCode; readonly recordId?: string; readonly requirementId?: string; readonly targetId?: string;
}
export interface GateEvaluation {
  readonly format: 'p2p-offramp/acceptance-report/v1'; readonly sourceCommit: string;
  readonly specDigests: readonly SpecDigest[]; readonly artifactDigests: readonly ArtifactDigest[];
  readonly decision: 'pending' | 'failed' | 'passed'; readonly scopeOnly: true;
  readonly releaseEnabled: false; readonly promotionAllowed: false;
  readonly findings: readonly AcceptanceFinding[]; readonly supersededRecordIds: readonly string[];
  readonly requirements: readonly Readonly<{ id: string; result: EvidenceOutcome;
    targets: readonly Readonly<AcceptanceTarget & { result: EvidenceOutcome }>[] }>[];
  /** Counts evaluated requirements, not raw test cases. */
  readonly totals: Readonly<{ requirements: number; pass: number; fail: number; unsupported: number; 'not-run': number }>;
}
export type AcceptanceResult = Readonly<{ ok: true; value: GateEvaluation }> | Readonly<{ ok: false; error: Readonly<{ code: AcceptanceCode }> }>;
export interface AcceptanceOptions {
  /** Trusted composition capability; never read from an evidence/candidate file. Must authenticate the exact record and scope. */
  readonly verifyReview?: (record: GateRecord, candidate: AcceptanceCandidate) => boolean | Promise<boolean>;
  readonly nowSeconds?: () => number;
  readonly signal?: AbortSignal;
}
type Data = Record<string, unknown>;
interface Budget { units: number; nodes: number; }

const EMPTY_FIELDS = objectFreeze([] as readonly string[]);
const EMPTY_STRINGS = objectFreeze(new NativeArray<string>(0));
const EMPTY_OPTIONS = objectFreeze(objectCreate(objectProto)) as AcceptanceOptions;
const SPEC_DIGEST_FIELDS = objectFreeze(['id', 'sha256']);
const ARTIFACT_DIGEST_FIELDS = objectFreeze(['id', 'kind', 'sha256']);
const CANDIDATE_FIELDS = objectFreeze([
  'format', 'sourceCommit', 'specDigests', 'artifactDigests', 'contributors', 'requirements',
]);
const CONTRIBUTOR_FIELDS = objectFreeze(['designers', 'implementers']);
const REQUIREMENT_FIELDS = objectFreeze(['id', 'milestone', 'mandatory', 'advertised', 'targets', 'reviewRole']);
const TARGET_FIELDS = objectFreeze(['id', 'kind']);
const RECORD_FIELDS = objectFreeze([
  'id', 'milestone', 'requirementIds', 'specDigests', 'sourceCommit', 'artifactDigests', 'testCases', 'targetMatrix',
  'reportDigests', 'reviewer', 'decision', 'decidedAt', 'expiresOnChange',
]);
const RECORD_OPTIONAL_FIELDS = objectFreeze(['supersedes']);
const REVIEWER_FIELDS = objectFreeze(['id', 'role', 'scope']);
const TARGET_MATRIX_FIELDS = objectFreeze(['id', 'kind', 'environment']);
const TEST_CASE_FIELDS = objectFreeze(['id', 'requirementId', 'targetId', 'result', 'reportDigest']);
const OPTION_OPTIONAL_FIELDS = objectFreeze(['verifyReview', 'nowSeconds', 'signal']);
const REQUIRED_ARTIFACT_KINDS = objectFreeze(['compiler', 'dependencies', 'build-recipe']);
const ARTIFACT_KINDS = objectFreeze(['asset', 'compiler', 'dependencies', 'build-recipe', 'deployment'] as const);
const OUTCOMES = objectFreeze(['pass', 'fail', 'unsupported', 'not-run'] as const);
const DECISIONS = objectFreeze(['pending', 'failed', 'passed'] as const);
const ROLES = objectFreeze(['designer', 'implementer', 'independent-reviewer'] as const);
const KINDS = objectFreeze(['automated', 'emulated-device', 'physical-device'] as const);
const MILESTONES = objectFreeze(['M0', 'M1', 'M2A', 'M2B', 'M2C', 'M3', 'M4', 'M5', 'M6'] as const);

const refusals = new NativeWeakMap<object, AcceptanceCode>();
class Refused extends Error {
  constructor(code: AcceptanceCode) {
    super('Acceptance evaluation refused.');
    reflectApply(weakMapSet, refusals, [this, code]);
  }
}
const refusedProto = Refused.prototype;
function makeRefused(code: AcceptanceCode): object {
  const err = objectCreate(refusedProto) as Record<string, unknown>;
  def(err, 'name', 'Error');
  def(err, 'message', 'Acceptance evaluation refused.');
  reflectApply(weakMapSet, refusals, [err, code]);
  return err;
}
function stop(code: AcceptanceCode = 'INVALID_INPUT'): never {
  throw makeRefused(code);
}
function makeOk(value: GateEvaluation): AcceptanceResult {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', value);
  return objectFreeze(out) as unknown as AcceptanceResult;
}
function makeErr(code: AcceptanceCode): AcceptanceResult {
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', code);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', objectFreeze(err));
  return objectFreeze(out) as unknown as AcceptanceResult;
}
const nativeUtcSeconds = (): number => mathFloor(dateNow() / 1000);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function count(budget: Budget): void {
  if (++budget.nodes > ACCEPTANCE_LIMITS.nodes) stop('LIMIT_EXCEEDED');
}

const OBJECT_INDEX_PROBES = objectFreeze(['0', '1', '1024', '65535', '1048575']);

function object(
  input: unknown,
  required: readonly string[],
  budget: Budget,
  optional: readonly string[] = EMPTY_FIELDS,
): Data {
  count(budget);
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return stop();
  if (isTypedArray(input) || isBoxedString(input)) return stop();
  const proto: unknown = objectGetPrototypeOf(input);
  if (proto !== objectProto && proto !== null) return stop();
  const expected = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < required.length; i++) expected[required[i]!] = true;
  for (let i = 0; i < optional.length; i++) expected[optional[i]!] = true;
  for (let i = 0; i < OBJECT_INDEX_PROBES.length; i++) {
    const idx = OBJECT_INDEX_PROBES[i]!;
    if (
      expected[idx] !== true &&
      (objectHasOwn(input, idx) ||
        ((proto === null || !objectHasOwn(objectProto, idx)) && reflectHas(input, idx)))
    ) {
      return stop();
    }
  }
  if (expected['length'] !== true && objectHasOwn(input, 'length')) return stop();
  const out: Data = objectCreate(null) as Data;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(input, key);
    if (!isOwnEnumData(descriptor)) return stop();
    def(out, key, descriptor.value);
  }
  for (let i = 0; i < optional.length; i++) {
    const key = optional[i]!;
    const descriptor = objectGetOwnPropertyDescriptor(input, key);
    if (!descriptor) continue;
    if (!isOwnEnumData(descriptor)) return stop();
    def(out, key, descriptor.value);
  }
  const keys = reflectOwnKeys(input);
  if (keys.length > required.length + optional.length) return stop();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string' || expected[key] !== true) return stop();
  }
  return out;
}

function list(input: unknown, max: number, budget: Budget, min = 0): unknown[] {
  count(budget);
  if (typeof input !== 'object' || input === null || !arrayIsArray(input) ||
      objectGetPrototypeOf(input) !== arrayProto) {
    return stop();
  }
  const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
  if (!lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
      !numberIsSafeInteger(lenDesc.value) || lenDesc.value < min) {
    return stop();
  }
  const size = lenDesc.value;
  if (size > max) return stop('LIMIT_EXCEEDED');
  const keys = reflectOwnKeys(input);
  if (keys.length !== size + 1) return stop();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'string' || (key !== 'length' && !isCanonicalIndexBelow(key, size))) return stop();
  }
  const out = new NativeArray<unknown>(size);
  for (let index = 0; index < size; index++) {
    const descriptor = objectGetOwnPropertyDescriptor(input, index);
    if (!isOwnEnumData(descriptor)) return stop();
    def(out, index, descriptor.value);
  }
  return out;
}

function isAlphaNum(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function text(input: unknown, budget: Budget, max = 240): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > max) return stop();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (!isAlphaNum(first)) return stop();
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!isAlphaNum(ch) && ch !== 46 && ch !== 95 && ch !== 58 && ch !== 64 && ch !== 47 && ch !== 45) return stop();
  }
  budget.units += input.length;
  if (budget.units > ACCEPTANCE_LIMITS.textUnits) return stop('LIMIT_EXCEEDED');
  return input;
}

function isHexLower(value: string, length: number): boolean {
  if (value.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const ch = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

function hex(input: unknown, budget: Budget): string {
  const value = text(input, budget, 64);
  return isHexLower(value, 64) ? value : stop();
}

function commit(input: unknown, budget: Budget): string {
  const value = text(input, budget, 64);
  return isHexLower(value, 40) || isHexLower(value, 64) ? value : stop();
}

function choice<T extends string>(input: unknown, choices: readonly T[]): T {
  if (typeof input !== 'string') return stop();
  for (let i = 0; i < choices.length; i++) {
    if (choices[i] === input) return input as T;
  }
  return stop();
}

function bool(input: unknown): boolean {
  return typeof input === 'boolean' ? input : stop();
}

function unique<T>(items: readonly T[], key: (item: T) => string): readonly T[] {
  const seen = objectCreate(null) as Record<string, true>;
  const out = new NativeArray<T>(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const k = key(item);
    if (seen[k] === true) return stop();
    seen[k] = true;
    def(out, i, item);
  }
  return objectFreeze(out);
}

function hasString(items: readonly string[], needle: string): boolean {
  for (let i = 0; i < items.length; i++) {
    if (items[i] === needle) return true;
  }
  return false;
}

function ids(input: unknown, budget: Budget, min = 0, max = ACCEPTANCE_LIMITS.requirements): readonly string[] {
  const raw = list(input, max, budget, min);
  const seen = objectCreate(null) as Record<string, true>;
  const out = new NativeArray<string>(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const value = text(raw[i], budget);
    if (seen[value] === true) return stop();
    seen[value] = true;
    def(out, i, value);
  }
  return objectFreeze(out);
}

function digests(input: unknown, budget: Budget, artifacts: true): readonly ArtifactDigest[];
function digests(input: unknown, budget: Budget, artifacts: false): readonly SpecDigest[];
function digests(input: unknown, budget: Budget, artifacts: boolean): readonly (ArtifactDigest | SpecDigest)[] {
  const rawList = list(input, ACCEPTANCE_LIMITS.digests, budget, 1);
  const seen = objectCreate(null) as Record<string, true>;
  const out = new NativeArray<ArtifactDigest | SpecDigest>(rawList.length);
  for (let i = 0; i < rawList.length; i++) {
    const raw = object(rawList[i], artifacts ? ARTIFACT_DIGEST_FIELDS : SPEC_DIGEST_FIELDS, budget);
    const idValue = text(raw.id, budget);
    if (seen[idValue] === true) return stop();
    seen[idValue] = true;
    const shaValue = hex(raw.sha256, budget);
    const entry = objectCreate(objectProto) as Record<string, unknown>;
    def(entry, 'id', idValue);
    def(entry, 'sha256', shaValue);
    if (artifacts) def(entry, 'kind', choice(raw.kind, ARTIFACT_KINDS));
    def(out, i, objectFreeze(entry) as unknown as ArtifactDigest | SpecDigest);
  }
  return objectFreeze(out);
}

function candidate(input: unknown, budget: Budget): AcceptanceCandidate {
  const raw = object(input, CANDIDATE_FIELDS, budget);
  if (raw.format !== 'p2p-offramp/acceptance-candidate/v1') return stop();
  const contributors = object(raw.contributors, CONTRIBUTOR_FIELDS, budget);
  const artifacts = digests(raw.artifactDigests, budget, true);
  let hasAsset = false;
  for (let k = 0; k < REQUIRED_ARTIFACT_KINDS.length; k++) {
    const kind = REQUIRED_ARTIFACT_KINDS[k]!;
    let matches = 0;
    for (let i = 0; i < artifacts.length; i++) {
      if (artifacts[i]!.kind === kind) matches++;
    }
    if (matches !== 1) return stop();
  }
  for (let i = 0; i < artifacts.length; i++) {
    if (artifacts[i]!.kind === 'asset') { hasAsset = true; break; }
  }
  if (!hasAsset) return stop();

  const rawReqs = list(raw.requirements, ACCEPTANCE_LIMITS.requirements, budget, 1);
  const reqSeen = objectCreate(null) as Record<string, true>;
  const reqs = new NativeArray<AcceptanceRequirement>(rawReqs.length);
  for (let i = 0; i < rawReqs.length; i++) {
    const r = object(rawReqs[i], REQUIREMENT_FIELDS, budget);
    const rawTargets = list(r.targets, ACCEPTANCE_LIMITS.targets, budget, 1);
    const targetSeen = objectCreate(null) as Record<string, true>;
    const targets = new NativeArray<AcceptanceTarget>(rawTargets.length);
    for (let j = 0; j < rawTargets.length; j++) {
      const t = object(rawTargets[j], TARGET_FIELDS, budget);
      const tId = text(t.id, budget);
      if (targetSeen[tId] === true) return stop();
      targetSeen[tId] = true;
      const tObj = objectCreate(objectProto) as Record<string, unknown>;
      def(tObj, 'id', tId);
      def(tObj, 'kind', choice(t.kind, KINDS));
      def(targets, j, objectFreeze(tObj) as unknown as AcceptanceTarget);
    }
    const reqId = text(r.id, budget);
    if (reqSeen[reqId] === true) return stop();
    reqSeen[reqId] = true;
    const reqObj = objectCreate(objectProto) as Record<string, unknown>;
    def(reqObj, 'id', reqId);
    def(reqObj, 'milestone', choice(r.milestone, MILESTONES));
    def(reqObj, 'mandatory', bool(r.mandatory));
    def(reqObj, 'advertised', bool(r.advertised));
    def(reqObj, 'targets', objectFreeze(targets));
    def(reqObj, 'reviewRole', choice(r.reviewRole, ROLES));
    def(reqs, i, objectFreeze(reqObj) as unknown as AcceptanceRequirement);
  }

  const contribObj = objectCreate(objectProto) as Record<string, unknown>;
  def(contribObj, 'designers', ids(contributors.designers, budget, 1));
  def(contribObj, 'implementers', ids(contributors.implementers, budget, 1));

  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'format', 'p2p-offramp/acceptance-candidate/v1');
  def(out, 'sourceCommit', commit(raw.sourceCommit, budget));
  def(out, 'specDigests', digests(raw.specDigests, budget, false));
  def(out, 'artifactDigests', artifacts);
  def(out, 'contributors', objectFreeze(contribObj));
  def(out, 'requirements', objectFreeze(reqs));
  return objectFreeze(out) as unknown as AcceptanceCandidate;
}

function record(input: unknown, budget: Budget): GateRecord {
  const raw = object(input, RECORD_FIELDS, budget, RECORD_OPTIONAL_FIELDS);
  const reviewer = object(raw.reviewer, REVIEWER_FIELDS, budget);
  const requirementIds = ids(raw.requirementIds, budget, 1);

  const rawReportDigests = list(raw.reportDigests, ACCEPTANCE_LIMITS.digests, budget, 1);
  const reportSeen = objectCreate(null) as Record<string, true>;
  const reportDigests = new NativeArray<string>(rawReportDigests.length);
  for (let i = 0; i < rawReportDigests.length; i++) {
    const d = hex(rawReportDigests[i], budget);
    if (reportSeen[d] === true) return stop();
    reportSeen[d] = true;
    def(reportDigests, i, d);
  }
  const frozenReportDigests = objectFreeze(reportDigests);

  const rawTargets = list(raw.targetMatrix, ACCEPTANCE_LIMITS.targets, budget, 1);
  const targetSeen = objectCreate(null) as Record<string, true>;
  const targets = new NativeArray<Readonly<AcceptanceTarget & { environment: string }>>(rawTargets.length);
  for (let i = 0; i < rawTargets.length; i++) {
    const t = object(rawTargets[i], TARGET_MATRIX_FIELDS, budget);
    const tId = text(t.id, budget);
    if (targetSeen[tId] === true) return stop();
    targetSeen[tId] = true;
    const tObj = objectCreate(objectProto) as Record<string, unknown>;
    def(tObj, 'id', tId);
    def(tObj, 'kind', choice(t.kind, KINDS));
    def(tObj, 'environment', text(t.environment, budget));
    def(targets, i, objectFreeze(tObj) as unknown as Readonly<AcceptanceTarget & { environment: string }>);
  }
  const frozenTargets = objectFreeze(targets);

  const rawCases = list(raw.testCases, ACCEPTANCE_LIMITS.testCases, budget, 1);
  const caseSeen = objectCreate(null) as Record<string, true>;
  const cases = new NativeArray<GateRecord['testCases'][number]>(rawCases.length);
  for (let i = 0; i < rawCases.length; i++) {
    const c = object(rawCases[i], TEST_CASE_FIELDS, budget);
    const requirementId = text(c.requirementId, budget);
    const targetId = text(c.targetId, budget);
    const reportDigest = hex(c.reportDigest, budget);
    if (!hasString(requirementIds, requirementId) || targetSeen[targetId] !== true || reportSeen[reportDigest] !== true) {
      return stop();
    }
    const caseId = text(c.id, budget);
    if (caseSeen[caseId] === true) return stop();
    caseSeen[caseId] = true;
    const cObj = objectCreate(objectProto) as Record<string, unknown>;
    def(cObj, 'id', caseId);
    def(cObj, 'requirementId', requirementId);
    def(cObj, 'targetId', targetId);
    def(cObj, 'result', choice(c.result, OUTCOMES));
    def(cObj, 'reportDigest', reportDigest);
    def(cases, i, objectFreeze(cObj) as unknown as GateRecord['testCases'][number]);
  }
  const frozenCases = objectFreeze(cases);

  if (typeof raw.decidedAt !== 'number' || !numberIsSafeInteger(raw.decidedAt) || raw.decidedAt < 0) return stop();

  const reviewerObj = objectCreate(objectProto) as Record<string, unknown>;
  def(reviewerObj, 'id', text(reviewer.id, budget));
  def(reviewerObj, 'role', choice(reviewer.role, ROLES));
  def(reviewerObj, 'scope', ids(reviewer.scope, budget, 1));

  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'id', text(raw.id, budget));
  def(out, 'milestone', choice(raw.milestone, MILESTONES));
  def(out, 'requirementIds', requirementIds);
  def(out, 'sourceCommit', commit(raw.sourceCommit, budget));
  def(out, 'specDigests', digests(raw.specDigests, budget, false));
  def(out, 'artifactDigests', digests(raw.artifactDigests, budget, true));
  def(out, 'testCases', frozenCases);
  def(out, 'targetMatrix', frozenTargets);
  def(out, 'reportDigests', frozenReportDigests);
  def(out, 'reviewer', objectFreeze(reviewerObj));
  def(out, 'decision', choice(raw.decision, DECISIONS));
  def(out, 'decidedAt', raw.decidedAt);
  def(out, 'expiresOnChange', bool(raw.expiresOnChange));
  def(
    out,
    'supersedes',
    raw.supersedes === undefined ? EMPTY_STRINGS : ids(raw.supersedes, budget, 0, ACCEPTANCE_LIMITS.records),
  );
  return objectFreeze(out) as unknown as GateRecord;
}

function fingerprint(items: readonly (SpecDigest | ArtifactDigest)[], isArtifact: boolean): string {
  const n = items.length;
  const parts = objectCreate(null) as Record<number, string>;
  for (let i = 0; i < n; i++) {
    const item = items[i]!;
    const kind = isArtifact ? (item as ArtifactDigest).kind : 'spec';
    parts[i] = kind + '\0' + item.id + '\0' + item.sha256;
  }
  const sorted = mergeSort(parts, n, cmp);
  let out = '';
  for (let i = 0; i < n; i++) {
    if (i > 0) out += '|';
    out += sorted[i]!;
  }
  return out;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!hasString(right, left[i]!)) return false;
  }
  return true;
}

function checkAbort(signal: unknown): void {
  if (signal === undefined) return;
  try {
    if (reflectApply(abortSignalAbortedGet, signal, []) === true) return stop('CANCELLED');
  } catch { return stop('CANCELLED'); }
}

function pinPromiseCtor<T>(p: Promise<T>): Promise<T> {
  const d = objectCreate(null) as PropertyDescriptor;
  d.value = NativePromise;
  d.writable = false;
  d.enumerable = false;
  d.configurable = false;
  try { objectDefineProperty(p, 'constructor', d); } catch { /* ignore */ }
  return p;
}

function isSafeNativePromise(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then') !== undefined) return false;
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor !== undefined) {
    return objectHasOwn(ownCtor, 'value') && ownCtor.value === NativePromise;
  }
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return protoCtor !== undefined && objectHasOwn(protoCtor, 'value') && protoCtor.value === NativePromise;
}

function runVerify(
  verify: NonNullable<AcceptanceOptions['verifyReview']>,
  r: GateRecord,
  c: AcceptanceCandidate,
): Promise<boolean> {
  return pinPromiseCtor((async (): Promise<boolean> => {
    try {
      const raw: unknown = verify(r, c);
      if (typeof raw === 'boolean') return raw;
      if (!isSafeNativePromise(raw)) return false;
      const resolved: unknown = await raw;
      return resolved === true;
    } catch {
      return false;
    }
  })());
}

function reviewed(
  verify: NonNullable<AcceptanceOptions['verifyReview']>,
  r: GateRecord,
  c: AcceptanceCandidate,
  signal?: AbortSignal,
): Promise<boolean> {
  const pending = runVerify(verify, r, c);
  if (!signal) return pending;
  return pinPromiseCtor(new NativePromise<boolean>((resolve, reject) => {
    let settled = false;
    let abort: (() => void) | undefined;
    const cleanup = (): void => {
      if (abort) {
        const fn = abort;
        abort = undefined;
        try { reflectApply(removeListener, signal, ['abort', fn]); } catch { /* ignore */ }
      }
    };
    abort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeRefused('CANCELLED'));
    };
    const listenOpts = objectCreate(null) as AddEventListenerOptions;
    listenOpts.once = true;
    try {
      reflectApply(addListener, signal, ['abort', abort, listenOpts]);
      if (reflectApply(abortSignalAbortedGet, signal, []) === true) {
        abort();
        return;
      }
    } catch {
      abort();
      return;
    }
    void (async (): Promise<void> => {
      const ok = await pending;
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    })();
  }));
}

interface Checked {
  record: GateRecord;
  findings: Record<number, AcceptanceFinding>;
  findingCount: number;
  trusted: boolean;
  full: boolean;
}

function makeFinding(
  code: AcceptanceCode,
  recordId?: string,
  requirementId?: string,
  targetId?: string,
): AcceptanceFinding {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'code', code);
  if (recordId !== undefined) def(out, 'recordId', recordId);
  if (requirementId !== undefined) def(out, 'requirementId', requirementId);
  if (targetId !== undefined) def(out, 'targetId', targetId);
  return objectFreeze(out) as unknown as AcceptanceFinding;
}

function ownString(target: object, key: string): string {
  const desc = objectGetOwnPropertyDescriptor(target, key);
  return desc !== undefined && objectHasOwn(desc, 'value') && typeof desc.value === 'string' ? desc.value : '';
}

function findingSortKey(f: AcceptanceFinding): string {
  return ownString(f, 'requirementId') + ':' + ownString(f, 'recordId') + ':' + ownString(f, 'targetId') + ':' + f.code;
}

function findingDedupKey(f: AcceptanceFinding): string {
  return f.code + '\0' + ownString(f, 'recordId') + '\0' + ownString(f, 'requirementId') + '\0' + ownString(f, 'targetId');
}

/** Every input is detached before review callbacks run; foreign getters, toJSON and thrown values are never read. */
export function evaluateGate(
  records: unknown,
  releaseCandidate: unknown,
  options: AcceptanceOptions = EMPTY_OPTIONS,
): Promise<AcceptanceResult> {
  return pinPromiseCtor(evaluateGateInner(records, releaseCandidate, options));
}

async function evaluateGateInner(
  records: unknown,
  releaseCandidate: unknown,
  options: AcceptanceOptions,
): Promise<AcceptanceResult> {
  try {
    const budget = objectCreate(null) as Budget;
    budget.units = 0;
    budget.nodes = 0;
    const opts = object(options, EMPTY_FIELDS, budget, OPTION_OPTIONAL_FIELDS);
    const verify = opts.verifyReview;
    const clock = opts.nowSeconds === undefined ? nativeUtcSeconds : opts.nowSeconds;
    if ((verify !== undefined && typeof verify !== 'function') || typeof clock !== 'function') return stop();
    const signal = opts.signal as AbortSignal | undefined;
    checkAbort(signal);
    let previous = -1;
    const time = (): number => {
      let value: unknown;
      try { value = (clock as () => unknown)(); } catch { checkAbort(signal); return stop('UNAVAILABLE'); }
      checkAbort(signal);
      if (typeof value !== 'number' || !numberIsSafeInteger(value) || value < 0 || value < previous) {
        return stop('UNAVAILABLE');
      }
      previous = value;
      return value;
    };
    const now = time();
    const c = candidate(releaseCandidate, budget);

    const rawRecords = list(records, ACCEPTANCE_LIMITS.records, budget);
    const parsedRaw = new NativeArray<GateRecord>(rawRecords.length);
    for (let i = 0; i < rawRecords.length; i++) def(parsedRaw, i, record(rawRecords[i], budget));
    const uniqueRecords = unique(parsedRaw, item => item.id);
    const recDict = objectCreate(null) as Record<number, GateRecord>;
    for (let i = 0; i < uniqueRecords.length; i++) recDict[i] = uniqueRecords[i]!;
    const sortedRecs = mergeSort(recDict, uniqueRecords.length, (a, b) => cmp(a.id, b.id));
    const parsedLen = uniqueRecords.length;
    checkAbort(signal);

    const byId = objectCreate(null) as Record<string, GateRecord>;
    for (let i = 0; i < parsedLen; i++) {
      const r = sortedRecs[i]!;
      byId[r.id] = r;
    }

    const reqById = objectCreate(null) as Record<string, AcceptanceRequirement>;
    for (let i = 0; i < c.requirements.length; i++) {
      const req = c.requirements[i]!;
      reqById[req.id] = req;
    }

    for (let i = 0; i < parsedLen; i++) {
      const r = sortedRecs[i]!;
      for (let j = 0; j < r.requirementIds.length; j++) {
        const req = reqById[r.requirementIds[j]!];
        if (!req || req.milestone !== r.milestone) return stop();
      }
      for (let j = 0; j < r.supersedes.length; j++) {
        const old = byId[r.supersedes[j]!];
        if (!old || old.id === r.id || old.milestone !== r.milestone ||
            !sameIds(old.requirementIds, r.requirementIds) || old.decidedAt > r.decidedAt) {
          return stop();
        }
      }
    }

    const visiting = objectCreate(null) as Record<string, true>;
    const visited = objectCreate(null) as Record<string, true>;
    const visit = (r: GateRecord): void => {
      if (visiting[r.id] === true) return stop();
      if (visited[r.id] === true) return;
      visiting[r.id] = true;
      for (let i = 0; i < r.supersedes.length; i++) visit(byId[r.supersedes[i]!]!);
      delete visiting[r.id];
      visited[r.id] = true;
    };
    for (let i = 0; i < parsedLen; i++) visit(sortedRecs[i]!);

    const contributorLower = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < c.contributors.designers.length; i++) {
      contributorLower[asciiLower(c.contributors.designers[i]!)] = true;
    }
    for (let i = 0; i < c.contributors.implementers.length; i++) {
      contributorLower[asciiLower(c.contributors.implementers[i]!)] = true;
    }

    const candSpecFp = fingerprint(c.specDigests, false);
    const candArtFp = fingerprint(c.artifactDigests, true);

    const checked = objectCreate(null) as Record<number, Checked>;
    let findingCount = 0;
    const allocFinding = (
      code: AcceptanceCode,
      recordId?: string,
      requirementId?: string,
      targetId?: string,
    ): AcceptanceFinding => {
      if (++findingCount > ACCEPTANCE_LIMITS.findings) return stop('LIMIT_EXCEEDED');
      return makeFinding(code, recordId, requirementId, targetId);
    };

    for (let i = 0; i < parsedLen; i++) {
      checkAbort(signal);
      const r = sortedRecs[i]!;
      const itemFindings = objectCreate(null) as Record<number, AcceptanceFinding>;
      const item = objectCreate(null) as Checked;
      item.record = r;
      item.findings = itemFindings;
      item.findingCount = 0;
      item.trusted = false;
      item.full = true;
      const add = (code: AcceptanceCode, requirementId?: string, targetId?: string): void => {
        itemFindings[item.findingCount++] = allocFinding(code, r.id, requirementId, targetId);
      };
      if (
        r.sourceCommit !== c.sourceCommit ||
        fingerprint(r.specDigests, false) !== candSpecFp ||
        fingerprint(r.artifactDigests, true) !== candArtFp ||
        !r.expiresOnChange ||
        r.decidedAt > now
      ) {
        add('STALE_EVIDENCE');
      }
      if (r.decision !== 'passed') add(r.decision === 'failed' ? 'EVIDENCE_FAILED' : 'GATE_INCOMPLETE');

      const actualTargetKind = objectCreate(null) as Record<string, TargetKind>;
      for (let t = 0; t < r.targetMatrix.length; t++) {
        const tm = r.targetMatrix[t]!;
        actualTargetKind[tm.id] = tm.kind;
      }

      for (let j = 0; j < r.requirementIds.length; j++) {
        const id = r.requirementIds[j]!;
        const req = reqById[id]!;
        if (
          r.reviewer.role !== req.reviewRole ||
          !hasString(r.reviewer.scope, id) ||
          (req.reviewRole === 'independent-reviewer' && contributorLower[asciiLower(r.reviewer.id)] === true)
        ) {
          add('REVIEW_SCOPE_MISMATCH', id);
        }

        const expectedTargetKind = objectCreate(null) as Record<string, TargetKind>;
        for (let t = 0; t < req.targets.length; t++) {
          const et = req.targets[t]!;
          expectedTargetKind[et.id] = et.kind;
        }

        for (let tc = 0; tc < r.testCases.length; tc++) {
          const test = r.testCases[tc]!;
          if (test.requirementId !== id) continue;
          const expectedKind = expectedTargetKind[test.targetId];
          const actualKind = actualTargetKind[test.targetId];
          if (expectedKind === undefined || expectedKind !== actualKind) add('TARGET_UNTESTED', id, test.targetId);
          if (test.result === 'fail') add('EVIDENCE_FAILED', id, test.targetId);
          if (test.result === 'not-run' || (test.result === 'unsupported' && (req.mandatory || req.advertised))) {
            add('TARGET_UNTESTED', id, test.targetId);
          }
        }

        for (let t = 0; t < req.targets.length; t++) {
          const target = req.targets[t]!;
          let targetCovered = false;
          if (actualTargetKind[target.id] === target.kind) {
            for (let tc = 0; tc < r.testCases.length; tc++) {
              const test = r.testCases[tc]!;
              if (test.requirementId === id && test.targetId === target.id &&
                  (test.result === 'pass' || (test.result === 'unsupported' && !req.mandatory && !req.advertised))) {
                targetCovered = true;
                break;
              }
            }
          }
          if (!targetCovered) {
            item.full = false;
            break;
          }
        }
      }

      if (item.findingCount === 0 && typeof verify === 'function') {
        item.trusted = await reviewed(verify as NonNullable<AcceptanceOptions['verifyReview']>, r, c, signal);
      }
      checkAbort(signal);
      time();
      if (item.findingCount === 0 && !item.trusted) add('REVIEW_SCOPE_MISMATCH');
      checked[i] = item;
    }

    const suppressed = objectCreate(null) as Record<string, true>;
    const suppressedList = objectCreate(null) as Record<number, string>;
    let suppressedCount = 0;
    const suppress = (id: string): void => {
      if (suppressed[id] === true) return;
      suppressed[id] = true;
      suppressedList[suppressedCount++] = id;
      const old = byId[id]!;
      for (let i = 0; i < old.supersedes.length; i++) suppress(old.supersedes[i]!);
    };
    for (let i = 0; i < parsedLen; i++) {
      const item = checked[i]!;
      if (item.trusted && item.full && item.findingCount === 0) {
        for (let j = 0; j < item.record.supersedes.length; j++) suppress(item.record.supersedes[j]!);
      }
    }

    const active = objectCreate(null) as Record<number, Checked>;
    let activeCount = 0;
    const allFindings = objectCreate(null) as Record<number, AcceptanceFinding>;
    let allFindingCount = 0;
    for (let i = 0; i < parsedLen; i++) {
      const item = checked[i]!;
      if (suppressed[item.record.id] === true) continue;
      active[activeCount++] = item;
      for (let f = 0; f < item.findingCount; f++) allFindings[allFindingCount++] = item.findings[f]!;
    }

    const reqResults = new NativeArray<GateEvaluation['requirements'][number]>(c.requirements.length);
    let passCount = 0;
    let failCount = 0;
    let unsupportedCount = 0;
    let notRunCount = 0;

    for (let rIdx = 0; rIdx < c.requirements.length; rIdx++) {
      const req = c.requirements[rIdx]!;
      const relevant = objectCreate(null) as Record<number, Checked>;
      let relevantCount = 0;
      for (let i = 0; i < activeCount; i++) {
        const item = active[i]!;
        if (hasString(item.record.requirementIds, req.id)) relevant[relevantCount++] = item;
      }
      if (relevantCount === 0) {
        allFindings[allFindingCount++] = allocFinding('GATE_INCOMPLETE', undefined, req.id, undefined);
      }
      let unsupported = 0;
      let covered = 0;
      const targetResults = new NativeArray<Readonly<AcceptanceTarget & { result: EvidenceOutcome }>>(req.targets.length);
      for (let tIdx = 0; tIdx < req.targets.length; tIdx++) {
        const target = req.targets[tIdx]!;
        let hasPass = false;
        let hasUnsupported = false;
        let hasTargetFail = false;
        for (let i = 0; i < relevantCount; i++) {
          const item = relevant[i]!;
          const rec = item.record;
          if (rec.decision === 'failed') hasTargetFail = true;
          let targetKindMatches = false;
          for (let tm = 0; tm < rec.targetMatrix.length; tm++) {
            const actual = rec.targetMatrix[tm]!;
            if (actual.id === target.id && actual.kind === target.kind) { targetKindMatches = true; break; }
          }
          for (let tc = 0; tc < rec.testCases.length; tc++) {
            const test = rec.testCases[tc]!;
            if (test.requirementId !== req.id || test.targetId !== target.id) continue;
            if (test.result === 'fail') hasTargetFail = true;
            if (item.trusted && item.findingCount === 0 && targetKindMatches) {
              if (test.result === 'pass') hasPass = true;
              else if (test.result === 'unsupported') hasUnsupported = true;
            }
          }
        }
        let result: EvidenceOutcome = 'not-run';
        if (hasPass) { covered++; result = 'pass'; }
        else if (!req.mandatory && !req.advertised && hasUnsupported) { covered++; unsupported++; result = 'unsupported'; }
        else { allFindings[allFindingCount++] = allocFinding('TARGET_UNTESTED', undefined, req.id, target.id); }
        if (hasTargetFail) result = 'fail';
        const trObj = objectCreate(objectProto) as Record<string, unknown>;
        def(trObj, 'id', target.id);
        def(trObj, 'kind', target.kind);
        def(trObj, 'result', result);
        def(targetResults, tIdx, objectFreeze(trObj) as unknown as Readonly<AcceptanceTarget & { result: EvidenceOutcome }>);
      }

      let reqFailed = false;
      for (let i = 0; i < relevantCount; i++) {
        const rec = relevant[i]!.record;
        if (rec.decision === 'failed') { reqFailed = true; break; }
        for (let tc = 0; tc < rec.testCases.length; tc++) {
          const test = rec.testCases[tc]!;
          if (test.requirementId === req.id && test.result === 'fail') { reqFailed = true; break; }
        }
        if (reqFailed) break;
      }
      const reqResult: EvidenceOutcome = reqFailed
        ? 'fail'
        : covered !== req.targets.length
          ? 'not-run'
          : unsupported === req.targets.length
            ? 'unsupported'
            : 'pass';
      if (reqResult === 'pass') passCount++;
      else if (reqResult === 'fail') failCount++;
      else if (reqResult === 'unsupported') unsupportedCount++;
      else notRunCount++;

      const rrObj = objectCreate(objectProto) as Record<string, unknown>;
      def(rrObj, 'id', req.id);
      def(rrObj, 'result', reqResult);
      def(rrObj, 'targets', objectFreeze(targetResults));
      def(reqResults, rIdx, objectFreeze(rrObj) as unknown as GateEvaluation['requirements'][number]);
    }

    if (allFindingCount > ACCEPTANCE_LIMITS.findings) return stop('LIMIT_EXCEEDED');

    const dedupMap = objectCreate(null) as Record<string, AcceptanceFinding>;
    const dedupKeys = objectCreate(null) as Record<number, string>;
    let dedupCount = 0;
    for (let i = 0; i < allFindingCount; i++) {
      const f = allFindings[i]!;
      const dk = findingDedupKey(f);
      if (dedupMap[dk] === undefined) dedupKeys[dedupCount++] = dk;
      dedupMap[dk] = f;
    }
    const distinctDict = objectCreate(null) as Record<number, AcceptanceFinding>;
    let hasEvidenceFailed = false;
    for (let i = 0; i < dedupCount; i++) {
      const f = dedupMap[dedupKeys[i]!]!;
      distinctDict[i] = f;
      if (f.code === 'EVIDENCE_FAILED') hasEvidenceFailed = true;
    }
    const sortedDistinct = mergeSort(distinctDict, dedupCount, (a, b) => cmp(findingSortKey(a), findingSortKey(b)));
    const decision: 'pending' | 'failed' | 'passed' = hasEvidenceFailed
      ? 'failed'
      : dedupCount > 0
        ? 'pending'
        : 'passed';

    const sortedSuppressed = mergeSort(suppressedList, suppressedCount, cmp);
    checkAbort(signal);

    const totalsObj = objectCreate(objectProto) as Record<string, unknown>;
    def(totalsObj, 'requirements', c.requirements.length);
    def(totalsObj, 'pass', passCount);
    def(totalsObj, 'fail', failCount);
    def(totalsObj, 'unsupported', unsupportedCount);
    def(totalsObj, 'not-run', notRunCount);

    const evalObj = objectCreate(objectProto) as Record<string, unknown>;
    def(evalObj, 'format', 'p2p-offramp/acceptance-report/v1');
    def(evalObj, 'sourceCommit', c.sourceCommit);
    def(evalObj, 'specDigests', c.specDigests);
    def(evalObj, 'artifactDigests', c.artifactDigests);
    def(evalObj, 'decision', decision);
    def(evalObj, 'scopeOnly', true);
    def(evalObj, 'releaseEnabled', false);
    def(evalObj, 'promotionAllowed', false);
    def(evalObj, 'findings', freezeArrayFromDict(sortedDistinct, dedupCount));
    def(evalObj, 'supersededRecordIds', freezeArrayFromDict(sortedSuppressed, suppressedCount));
    def(evalObj, 'requirements', objectFreeze(reqResults));
    def(evalObj, 'totals', objectFreeze(totalsObj));
    return makeOk(objectFreeze(evalObj) as unknown as GateEvaluation);
  } catch (error) {
    const code: AcceptanceCode = typeof error === 'object' && error !== null
      ? (reflectApply(weakMapGet, refusals, [error]) as AcceptanceCode | undefined) ?? 'INVALID_INPUT'
      : 'INVALID_INPUT';
    return makeErr(code);
  }
}
