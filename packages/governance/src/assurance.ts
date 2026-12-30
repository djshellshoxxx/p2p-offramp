/** LEGAL01/02, ATTACK01 and G26 local record validation. Imported labels confer no authority. */
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreResult } from '../../schemas/index.ts';

export const ASSURANCE_LIMITS = Object.freeze({
  roles: 128,
  matrix: 256,
  sources: 32,
  roleReferences: 32,
  evidencePaths: 64,
  records: 128,
  textBytes: 2048,
});

export type OperationalRole =
  | 'publisher'
  | 'host'
  | 'relay-operator'
  | 'matcher'
  | 'liquidity-provider'
  | 'payment-processor'
  | 'courier'
  | 'arbiter';

export interface RoleFactsV1 {
  readonly version: 1;
  readonly id: string;
  readonly role: OperationalRole;
  readonly controlsSpendingKeys: boolean;
  readonly canRedirectEscrow: boolean;
  readonly canChangeExistingTerms: boolean;
  readonly handlesFiat: boolean;
  readonly holdsPhysicalCash: boolean;
  readonly receivesFees: boolean;
  readonly setsCounterpartyTerms: boolean;
  readonly selectsCounterparties: boolean;
  readonly deploymentIds: readonly string[];
  readonly jurisdictionsClaimed: readonly string[];
  readonly evidencePaths: readonly string[];
  readonly revision: number;
}

export interface JurisdictionAssessmentV1 {
  readonly version: 1;
  readonly jurisdiction: string;
  readonly roleAssessmentId: string;
  readonly activity:
    | 'software-publication'
    | 'matching'
    | 'liquidity'
    | 'fiat-processing'
    | 'custody'
    | 'courier'
    | 'arbitration';
  readonly operationProfile: string;
  readonly requirementClass:
    | 'financial-services'
    | 'sanctions'
    | 'consumer'
    | 'privacy'
    | 'cash-handling'
    | 'tax-records';
  readonly sources: readonly Readonly<{
    url: string;
    title: string;
    retrievedAt: string;
    effectiveDate: string | null;
    sourceDigest: string;
  }>[];
  readonly status: 'unassessed' | 'needs-review' | 'approved-profile' | 'unsupported';
  readonly reviewer: string | null;
  readonly rationalePath: string | null;
  readonly reviewedAt: string | null;
  readonly nextReviewAt: string | null;
}

export interface AttackCase {
  readonly id: string;
  readonly capability: string;
  readonly preconditions: readonly string[];
  readonly invariant: string;
  readonly fixturePaths: readonly string[];
  readonly evidencePaths: readonly string[];
  readonly status: 'specified' | 'reproduced' | 'mitigated' | 'verified' | 'not-applicable';
  readonly rationale: string;
}

export interface IncidentRecord {
  readonly incidentId: string;
  readonly severity: 'critical' | 'high' | 'medium' | 'low';
  readonly reportedAt: string;
  readonly affectedManifestDigests: readonly string[];
  readonly affectedDeploymentIds: readonly string[];
  readonly impact: string;
  readonly hypothesis: string;
  readonly containment: string;
  readonly recovery: string;
  readonly reviewer: string | null;
  readonly status: 'detected' | 'triaged' | 'contained' | 'recovering' | 'reviewed' | 'closed';
  readonly advisoryDigest: string | null;
}

type AssuranceErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';

const MAX_OBJECT_KEYS = 64;
const MAX_PATH_BYTES = 512;
const MAX_REVIEW_WINDOW_MS = 90 * 86_400_000;

// Capture intrinsics at module initialization so global/prototype tampering cannot corrupt validation.
const FunctionCall = Function.prototype.call;
const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  FunctionCall.bind(fn) as (thisArg: T, ...args: A) => R;

const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectFreeze = Object.freeze;
const ObjectCreate = Object.create;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ReflectOwnKeys = Reflect.ownKeys;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const MathFloor = Math.floor;
const ErrorCtor = Error;

const NativeSet = Set;
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);

const NativeWeakMap = WeakMap;
const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapSet = uncurry(WeakMap.prototype.set);

const NativeURL = URL;
const urlGetter = (prop: 'protocol' | 'username' | 'password' | 'hash' | 'hostname' | 'href') => {
  const getter = ObjectGetOwnPropertyDescriptor(NativeURL.prototype, prop)?.get;
  if (typeof getter !== 'function') throw new ErrorCtor(`Missing URL.prototype.${prop} getter`);
  return uncurry(getter as (this: URL) => string);
};
const urlProtocolGet = urlGetter('protocol');
const urlUsernameGet = urlGetter('username');
const urlPasswordGet = urlGetter('password');
const urlHashGet = urlGetter('hash');
const urlHostnameGet = urlGetter('hostname');
const urlHrefGet = urlGetter('href');

const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const typedArrayByteLengthGetter = ObjectGetOwnPropertyDescriptor(
  ObjectGetPrototypeOf(Uint8Array.prototype),
  'byteLength',
)?.get;
if (typeof typedArrayByteLengthGetter !== 'function') {
  throw new ErrorCtor('Missing TypedArray.prototype.byteLength getter');
}
const typedArrayByteLengthGet = uncurry(typedArrayByteLengthGetter as (this: Uint8Array) => number);

const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, str: string): boolean => regexpExec(re, str) !== null;

const stringTrim = uncurry(String.prototype.trim);
const stringIncludes = uncurry(String.prototype.includes);
const stringStartsWith = uncurry(String.prototype.startsWith);
const stringSlice = uncurry(String.prototype.slice);
const stringIndexOf = uncurry(String.prototype.indexOf);
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);

const detectIsProxy = (): ((value: unknown) => boolean) => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util =
      typeof proc?.getBuiltinModule === 'function'
        ? (proc.getBuiltinModule('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined)
        : undefined;
    if (typeof util?.types?.isProxy === 'function') return util.types.isProxy;
  } catch {
    // Non-Node environments fall back to single-snapshot descriptor inspection.
  }
  return () => false;
};
const isProxy = detectIsProxy();

const FORBIDDEN_TEXT_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\uffff\ud800-\udfff\u{e0000}-\u{e007f}\p{Noncharacter_Code_Point}]/u;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const INCIDENT_ID_RE = /^[0-9a-f]{32}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const DOT_SEGMENT_RE = /(?:^|\/)\.{1,2}(?:\/|$)/;
const URL_UNSAFE_RE = /[\s\\#]/;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z)?$/;
const DAYS_IN_MONTH = ObjectFreeze([0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const);

const OPERATIONAL_ROLES: readonly OperationalRole[] = ObjectFreeze([
  'publisher',
  'host',
  'relay-operator',
  'matcher',
  'liquidity-provider',
  'payment-processor',
  'courier',
  'arbiter',
]);
const ACTIVITIES: readonly JurisdictionAssessmentV1['activity'][] = ObjectFreeze([
  'software-publication',
  'matching',
  'liquidity',
  'fiat-processing',
  'custody',
  'courier',
  'arbitration',
]);
const REQUIREMENT_CLASSES: readonly JurisdictionAssessmentV1['requirementClass'][] = ObjectFreeze([
  'financial-services',
  'sanctions',
  'consumer',
  'privacy',
  'cash-handling',
  'tax-records',
]);
const ASSESSMENT_STATUSES: readonly JurisdictionAssessmentV1['status'][] = ObjectFreeze([
  'unassessed',
  'needs-review',
  'approved-profile',
  'unsupported',
]);
const ATTACK_STATUSES: readonly AttackCase['status'][] = ObjectFreeze([
  'specified',
  'reproduced',
  'mitigated',
  'verified',
  'not-applicable',
]);
const INCIDENT_SEVERITIES: readonly IncidentRecord['severity'][] = ObjectFreeze([
  'critical',
  'high',
  'medium',
  'low',
]);
const INCIDENT_STATUSES: readonly IncidentRecord['status'][] = ObjectFreeze([
  'detected',
  'triaged',
  'contained',
  'recovering',
  'reviewed',
  'closed',
]);

const factFields = ObjectFreeze([
  'controlsSpendingKeys',
  'canRedirectEscrow',
  'canChangeExistingTerms',
  'handlesFiat',
  'holdsPhysicalCash',
  'receivesFees',
  'setsCounterpartyTerms',
  'selectsCounterparties',
] as const);

const DIFF_FIELDS = ObjectFreeze([
  'role',
  'controlsSpendingKeys',
  'canRedirectEscrow',
  'canChangeExistingTerms',
  'handlesFiat',
  'holdsPhysicalCash',
  'receivesFees',
  'setsCounterpartyTerms',
  'selectsCounterparties',
  'deploymentIds',
  'jurisdictionsClaimed',
  'evidencePaths',
] as const);

const SOURCE_KEYS = ObjectFreeze(['url', 'title', 'retrievedAt', 'effectiveDate', 'sourceDigest'] as const);
const ROLE_KEYS = ObjectFreeze([
  'version',
  'id',
  'role',
  ...factFields,
  'deploymentIds',
  'jurisdictionsClaimed',
  'evidencePaths',
  'revision',
] as const);
const ASSESSMENT_KEYS = ObjectFreeze([
  'version',
  'jurisdiction',
  'roleAssessmentId',
  'activity',
  'operationProfile',
  'requirementClass',
  'sources',
  'status',
  'reviewer',
  'rationalePath',
  'reviewedAt',
  'nextReviewAt',
] as const);
const ATTACK_KEYS = ObjectFreeze([
  'id',
  'capability',
  'preconditions',
  'invariant',
  'fixturePaths',
  'evidencePaths',
  'status',
  'rationale',
] as const);
const INCIDENT_KEYS = ObjectFreeze([
  'incidentId',
  'severity',
  'reportedAt',
  'affectedManifestDigests',
  'affectedDeploymentIds',
  'impact',
  'hypothesis',
  'containment',
  'recovery',
  'reviewer',
  'status',
  'advisoryDigest',
] as const);
const PACKET_KEYS = ObjectFreeze(['roles', 'assessments', 'attacks', 'incidents', 'asOf'] as const);

const codes = new NativeWeakMap<object, AssuranceErrorCode>();

const stop = (code: AssuranceErrorCode = 'INVALID_INPUT'): never => {
  const error = new ErrorCtor('Invalid assurance record.');
  weakMapSet(codes, error, code);
  throw error;
};

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(target: T[], index: number, value: T): void {
  ObjectDefineProperty(target, index, dataDescriptor(value));
}

function result<T>(work: () => T): CoreResult<T> {
  try {
    return ObjectFreeze({ ok: true, value: work() });
  } catch (error) {
    let code: AssuranceErrorCode = 'INVALID_INPUT';
    try {
      if (typeof error === 'object' && error !== null) {
        const mapped = weakMapGet(codes, error) as AssuranceErrorCode | undefined;
        if (mapped !== undefined) code = mapped;
      }
    } catch {
      code = 'INVALID_INPUT';
    }
    return ObjectFreeze({
      ok: false,
      error: createCoreError(code, { operationId: createOperationId(), readOnly: true }),
    });
  }
}

function plainRecord(input: unknown, keys: readonly string[], expectedVersion?: number): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || isProxy(input) || ArrayIsArray(input)) return stop();
  const proto: unknown = ObjectGetPrototypeOf(input);
  if (proto !== ObjectPrototype && proto !== null) return stop();
  const actual = ReflectOwnKeys(input);
  if (actual.length > MAX_OBJECT_KEYS) return stop();

  const snapshot = ObjectCreate(null) as Record<string, unknown>;
  let hasVersion = false;
  let versionValue: unknown;
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== 'string') return stop();
    const desc = ObjectGetOwnPropertyDescriptor(input, key);
    if (!desc || !desc.enumerable || !ObjectHasOwn(desc, 'value')) return stop();
    if (key === 'version') {
      hasVersion = true;
      versionValue = desc.value;
    }
    ObjectDefineProperty(snapshot, key, dataDescriptor(desc.value));
  }
  if (expectedVersion !== undefined && hasVersion && versionValue !== expectedVersion) {
    return stop('UNSUPPORTED_VERSION');
  }
  if (actual.length !== keys.length) return stop();
  const allowed = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) setAdd(allowed, keys[i]!);
  for (let i = 0; i < actual.length; i++) {
    if (!setHas(allowed, actual[i] as string)) return stop();
  }
  return snapshot;
}

function text(value: unknown, max: number = ASSURANCE_LIMITS.textBytes): string {
  if (typeof value !== 'string' || !value.length) return stop();
  if (value.length > max) return stop('LIMIT_EXCEEDED');
  if (!stringTrim(value).length || regexpTest(FORBIDDEN_TEXT_RE, value)) return stop();
  if (typedArrayByteLengthGet(utf8Encode(utf8Encoder, value)) > max) return stop('LIMIT_EXCEEDED');
  return value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !regexpTest(ID_RE, value) || stringIncludes(value, '..')) return stop();
  return value;
}

function hash(value: unknown): string {
  if (typeof value !== 'string' || !regexpTest(HASH_RE, value)) return stop();
  return value;
}

function assurancePath(value: unknown): string {
  if (typeof value !== 'string' || !value.length) return stop();
  if (value.length > MAX_PATH_BYTES) return stop('LIMIT_EXCEEDED');
  if (!regexpTest(SAFE_PATH_RE, value) || regexpTest(DOT_SEGMENT_RE, value)) return stop();
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') return stop();
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !NumberIsSafeInteger(value) || value < 0 || ObjectIs(value, -0)) return stop();
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (typeof value !== 'string') return stop();
  for (let i = 0; i < choices.length; i++) {
    if (choices[i] === value) return value as T;
  }
  return stop();
}

const nullable = <T>(value: unknown, parse: (value: unknown) => T): T | null =>
  value === null ? null : parse(value);

const identityString = (v: string): string => v;

function list<T>(
  value: unknown,
  max: number,
  parse: (value: unknown) => T,
  key: (v: T) => string,
): readonly T[] {
  if (isProxy(value) || !ArrayIsArray(value) || ObjectGetPrototypeOf(value) !== ArrayPrototype) return stop();
  const lengthDesc = ObjectGetOwnPropertyDescriptor(value, 'length');
  const length = lengthDesc && ObjectHasOwn(lengthDesc, 'value') ? lengthDesc.value : undefined;
  if (typeof length !== 'number' || !NumberIsSafeInteger(length) || length < 0) return stop();
  if (length > max) return stop('LIMIT_EXCEEDED');
  if (ReflectOwnKeys(value).length !== length + 1) return stop();

  const out: T[] = [];
  const seen = new NativeSet<string>();
  for (let i = 0; i < length; i++) {
    const d = ObjectGetOwnPropertyDescriptor(value, i);
    if (!d || !d.enumerable || !ObjectHasOwn(d, 'value')) return stop();
    const item = parse(d.value);
    const dedupKey = key(item);
    if (setHas(seen, dedupKey)) return stop();
    setAdd(seen, dedupKey);
    defineElement(out, i, item);
  }
  return ObjectFreeze(out);
}

function parseAsciiDigits(str: string): number {
  let out = 0;
  for (let i = 0; i < str.length; i++) {
    out = out * 10 + (stringCharCodeAt(str, i) - 48);
  }
  return out;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = MathFloor(y / 400);
  const yoe = y - era * 400;
  const doy = MathFloor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + MathFloor(yoe / 4) - MathFloor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Exact calendar date or UTC ISO timestamp via pure calendar math, never locale-dependent parsing. */
function parseDateWithMillis(value: unknown): { readonly raw: string; readonly millis: number } {
  if (typeof value !== 'string') return stop();
  const match = regexpExec(ISO_UTC_RE, value);
  if (!match) return stop();
  const year = parseAsciiDigits(match[1]!);
  const month = parseAsciiDigits(match[2]!);
  const day = parseAsciiDigits(match[3]!);
  if (month < 1 || month > 12) return stop();
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month]!;
  if (day < 1 || day > maxDay) return stop();
  let timeMs = 0;
  if (match[4] !== undefined) {
    const hour = parseAsciiDigits(match[4]);
    const minute = parseAsciiDigits(match[5]!);
    const second = parseAsciiDigits(match[6]!);
    const ms = match[7] !== undefined ? parseAsciiDigits(match[7]) : 0;
    if (hour > 23 || minute > 59 || second > 59 || ms > 999) return stop();
    timeMs = ((hour * 60 + minute) * 60 + second) * 1000 + ms;
  }
  return { raw: value, millis: daysFromCivil(year, month, day) * 86_400_000 + timeMs };
}

function date(value: unknown): string {
  return parseDateWithMillis(value).raw;
}

function parseSource(
  input: unknown,
): { readonly item: JurisdictionAssessmentV1['sources'][number]; readonly canonicalUrl: string } {
  const r = plainRecord(input, SOURCE_KEYS);
  const url = text(r.url, ASSURANCE_LIMITS.textBytes);
  if (!stringStartsWith(url, 'https://') || regexpTest(URL_UNSAFE_RE, url)) return stop();
  const slashIdx = stringIndexOf(url, '/', 8);
  const queryIdx = stringIndexOf(url, '?', 8);
  let authorityEnd = url.length;
  if (slashIdx !== -1 && slashIdx < authorityEnd) authorityEnd = slashIdx;
  if (queryIdx !== -1 && queryIdx < authorityEnd) authorityEnd = queryIdx;
  const authority = stringSlice(url, 8, authorityEnd);
  if (!authority.length || stringIncludes(authority, '@')) return stop();

  let parsed: URL;
  try {
    parsed = new NativeURL(url);
  } catch {
    return stop();
  }
  if (
    urlProtocolGet(parsed) !== 'https:' ||
    urlUsernameGet(parsed) !== '' ||
    urlPasswordGet(parsed) !== '' ||
    urlHashGet(parsed) !== '' ||
    !urlHostnameGet(parsed)
  ) {
    return stop();
  }
  const item = ObjectFreeze({
    url,
    title: text(r.title, 512),
    retrievedAt: date(r.retrievedAt),
    effectiveDate: nullable(r.effectiveDate, date),
    sourceDigest: hash(r.sourceDigest),
  });
  return { item, canonicalUrl: urlHrefGet(parsed) };
}

function roleFacts(input: unknown): RoleFactsV1 {
  const r = plainRecord(input, ROLE_KEYS, 1);
  if (r.version !== 1) return stop('UNSUPPORTED_VERSION');
  const evidencePaths = list(r.evidencePaths, ASSURANCE_LIMITS.evidencePaths, assurancePath, identityString);
  if (!evidencePaths.length) return stop();
  return ObjectFreeze({
    version: 1,
    id: id(r.id),
    role: choice(r.role, OPERATIONAL_ROLES),
    controlsSpendingKeys: bool(r.controlsSpendingKeys),
    canRedirectEscrow: bool(r.canRedirectEscrow),
    canChangeExistingTerms: bool(r.canChangeExistingTerms),
    handlesFiat: bool(r.handlesFiat),
    holdsPhysicalCash: bool(r.holdsPhysicalCash),
    receivesFees: bool(r.receivesFees),
    setsCounterpartyTerms: bool(r.setsCounterpartyTerms),
    selectsCounterparties: bool(r.selectsCounterparties),
    deploymentIds: list(r.deploymentIds, ASSURANCE_LIMITS.roleReferences, id, identityString),
    jurisdictionsClaimed: list(r.jurisdictionsClaimed, ASSURANCE_LIMITS.roleReferences, id, identityString),
    evidencePaths,
    revision: integer(r.revision),
  });
}

export const validateRoleFacts = (input: unknown): CoreResult<RoleFactsV1> => result(() => roleFacts(input));

function assessment(input: unknown): JurisdictionAssessmentV1 {
  const r = plainRecord(input, ASSESSMENT_KEYS, 1);
  if (r.version !== 1) return stop('UNSUPPORTED_VERSION');
  const status = choice(r.status, ASSESSMENT_STATUSES);
  const parsedSources = list(r.sources, ASSURANCE_LIMITS.sources, parseSource, v => v.canonicalUrl);
  const sourcesArr: JurisdictionAssessmentV1['sources'][number][] = [];
  for (let i = 0; i < parsedSources.length; i++) defineElement(sourcesArr, i, parsedSources[i]!.item);
  const sources = ObjectFreeze(sourcesArr);
  const reviewer = nullable(r.reviewer, v => text(v, 128));
  const rationalePath = nullable(r.rationalePath, assurancePath);
  const reviewed = nullable(r.reviewedAt, parseDateWithMillis);
  const nextReview = nullable(r.nextReviewAt, parseDateWithMillis);
  const reviewedAt = reviewed === null ? null : reviewed.raw;
  const nextReviewAt = nextReview === null ? null : nextReview.raw;

  if (reviewed !== null && reviewer === null) return stop();
  if (status === 'unassessed' && (reviewed !== null || nextReview !== null)) return stop();
  if (
    nextReview !== null &&
    (reviewed === null || nextReview.millis <= reviewed.millis || nextReview.millis - reviewed.millis > MAX_REVIEW_WINDOW_MS)
  ) {
    return stop();
  }
  if (
    status === 'approved-profile' &&
    (!sources.length || reviewer === null || rationalePath === null || reviewedAt === null || nextReviewAt === null)
  ) {
    return stop();
  }
  return ObjectFreeze({
    version: 1,
    jurisdiction: id(r.jurisdiction),
    roleAssessmentId: id(r.roleAssessmentId),
    activity: choice(r.activity, ACTIVITIES),
    operationProfile: id(r.operationProfile),
    requirementClass: choice(r.requirementClass, REQUIREMENT_CLASSES),
    sources,
    status,
    reviewer,
    rationalePath,
    reviewedAt,
    nextReviewAt,
  });
}

export const validateJurisdictionAssessment = (input: unknown): CoreResult<JurisdictionAssessmentV1> =>
  result(() => assessment(input));

const assessmentKey = (v: JurisdictionAssessmentV1): string =>
  `${v.roleAssessmentId}\0${v.jurisdiction}\0${v.activity}\0${v.operationProfile}\0${v.requirementClass}`;

export const validateJurisdictionMatrix = (input: unknown): CoreResult<readonly JurisdictionAssessmentV1[]> =>
  result(() => list(input, ASSURANCE_LIMITS.matrix, assessment, assessmentKey));

function attack(input: unknown): AttackCase {
  const r = plainRecord(input, ATTACK_KEYS);
  const status = choice(r.status, ATTACK_STATUSES);
  const fixturePaths = list(r.fixturePaths, ASSURANCE_LIMITS.evidencePaths, assurancePath, identityString);
  const evidencePaths = list(r.evidencePaths, ASSURANCE_LIMITS.evidencePaths, assurancePath, identityString);
  if ((status === 'mitigated' || status === 'verified') && (!fixturePaths.length || !evidencePaths.length)) {
    return stop();
  }
  return ObjectFreeze({
    id: id(r.id),
    capability: id(r.capability),
    preconditions: list(r.preconditions, ASSURANCE_LIMITS.roleReferences, v => text(v, 512), identityString),
    invariant: text(r.invariant),
    fixturePaths,
    evidencePaths,
    status,
    rationale: text(r.rationale),
  });
}

export const validateAttackCase = (input: unknown): CoreResult<AttackCase> => result(() => attack(input));

function incident(input: unknown): IncidentRecord {
  const r = plainRecord(input, INCIDENT_KEYS);
  if (typeof r.incidentId !== 'string' || !regexpTest(INCIDENT_ID_RE, r.incidentId)) return stop();
  const reviewer = nullable(r.reviewer, v => text(v, 128));
  const status = choice(r.status, INCIDENT_STATUSES);
  if ((status === 'reviewed' || status === 'closed') && reviewer === null) return stop();
  return ObjectFreeze({
    incidentId: r.incidentId,
    severity: choice(r.severity, INCIDENT_SEVERITIES),
    reportedAt: date(r.reportedAt),
    affectedManifestDigests: list(r.affectedManifestDigests, ASSURANCE_LIMITS.records, hash, identityString),
    affectedDeploymentIds: list(r.affectedDeploymentIds, ASSURANCE_LIMITS.roleReferences, id, identityString),
    impact: text(r.impact),
    hypothesis: text(r.hypothesis),
    containment: text(r.containment),
    recovery: text(r.recovery),
    reviewer,
    status,
    advisoryDigest: nullable(r.advisoryDigest, hash),
  });
}

export const validateIncidentRecord = (input: unknown): CoreResult<IncidentRecord> => result(() => incident(input));

function fieldValuesEqual(a: RoleFactsV1[typeof DIFF_FIELDS[number]], b: RoleFactsV1[typeof DIFF_FIELDS[number]]): boolean {
  if (ArrayIsArray(a) && ArrayIsArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return a === b;
}

/** Revision comparison is advisory; no jurisdiction conclusion or assessed revision hash is invented. */
export function diffRoleFacts(previous: unknown, next: unknown) {
  return result(() => {
    const a = roleFacts(previous);
    const b = roleFacts(next);
    if (a.id !== b.id || b.revision <= a.revision) return stop();
    const changed: (typeof DIFF_FIELDS[number])[] = [];
    let outIdx = 0;
    for (let i = 0; i < DIFF_FIELDS.length; i++) {
      const k = DIFF_FIELDS[i]!;
      if (!fieldValuesEqual(a[k], b[k])) {
        defineElement(changed, outIdx++, k);
      }
    }
    return ObjectFreeze({
      id: a.id,
      previousRevision: a.revision,
      nextRevision: b.revision,
      changedFields: ObjectFreeze(changed),
      requiresAssessmentReview: true as const,
      invalidatesAssessmentBindings: true as const,
      legalAuthorization: false as const,
    });
  });
}

/** Structure and freshness projection only. Claims, source digests and reviewer names are never authenticated here. */
export function buildAssuranceReviewPacket(input: unknown) {
  return result(() => {
    const r = plainRecord(input, PACKET_KEYS);
    const roles = list(r.roles, ASSURANCE_LIMITS.roles, roleFacts, v => v.id);
    const assessments = list(r.assessments, ASSURANCE_LIMITS.matrix, assessment, assessmentKey);
    const attacks = list(r.attacks, ASSURANCE_LIMITS.records, attack, v => v.id);
    const incidents = list(r.incidents, ASSURANCE_LIMITS.records, incident, v => v.incidentId);
    const asOfParsed = parseDateWithMillis(r.asOf);

    const roleIds = new NativeSet<string>();
    for (let i = 0; i < roles.length; i++) setAdd(roleIds, roles[i]!.id);
    const assessedRoleIds = new NativeSet<string>();
    for (let i = 0; i < assessments.length; i++) {
      const roleId = assessments[i]!.roleAssessmentId;
      if (!setHas(roleIds, roleId)) return stop();
      setAdd(assessedRoleIds, roleId);
    }

    const jurisdictions: Readonly<{
      roleAssessmentId: string;
      roleRevision: number;
      state: 'claims-only' | 'unassessed';
    }>[] = [];
    for (let i = 0; i < roles.length; i++) {
      const role = roles[i]!;
      defineElement(
        jurisdictions,
        i,
        ObjectFreeze({
          roleAssessmentId: role.id,
          roleRevision: role.revision,
          state: setHas(assessedRoleIds, role.id) ? ('claims-only' as const) : ('unassessed' as const),
        }),
      );
    }

    const assessmentClaims: Readonly<{
      roleAssessmentId: string;
      jurisdiction: string;
      activity: JurisdictionAssessmentV1['activity'];
      operationProfile: string;
      requirementClass: JurisdictionAssessmentV1['requirementClass'];
      statusClaim: JurisdictionAssessmentV1['status'];
      reviewFreshness: 'missing' | 'stale' | 'within-claimed-window';
    }>[] = [];
    for (let i = 0; i < assessments.length; i++) {
      const a = assessments[i]!;
      let reviewFreshness: 'missing' | 'stale' | 'within-claimed-window';
      if (a.reviewedAt === null || a.nextReviewAt === null) {
        reviewFreshness = 'missing';
      } else {
        const reviewedMs = parseDateWithMillis(a.reviewedAt).millis;
        const nextReviewMs = parseDateWithMillis(a.nextReviewAt).millis;
        reviewFreshness =
          asOfParsed.millis < reviewedMs || asOfParsed.millis >= nextReviewMs ? 'stale' : 'within-claimed-window';
      }
      defineElement(
        assessmentClaims,
        i,
        ObjectFreeze({
          roleAssessmentId: a.roleAssessmentId,
          jurisdiction: a.jurisdiction,
          activity: a.activity,
          operationProfile: a.operationProfile,
          requirementClass: a.requirementClass,
          statusClaim: a.status,
          reviewFreshness,
        }),
      );
    }

    return ObjectFreeze({
      recordOnly: true as const,
      legalAuthorization: false as const,
      releaseAuthorization: false as const,
      custodyAuthorization: false as const,
      evidenceIntegrityVerified: false as const,
      intakeState: roles.length === 0 ? ('unassessed' as const) : ('facts-recorded' as const),
      asOf: asOfParsed.raw,
      roleCount: roles.length,
      attackCount: attacks.length,
      incidentCount: incidents.length,
      jurisdictions: ObjectFreeze(jurisdictions),
      assessmentClaims: ObjectFreeze(assessmentClaims),
    });
  });
}
