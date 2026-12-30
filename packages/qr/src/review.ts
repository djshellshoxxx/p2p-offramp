/**
 * Import review: the frozen object a UI shows before any import. It carries the full recipient, chain, amount and
 * expiry, the authentication state and warnings. Building it performs no navigation, signing, storage write or
 * network request, and it grants nothing (`authority: 'none'`). Committing an import is the caller's domain step.
 *
 * The replay ledger is local request-ID deduplication with bounded memory: it stops accidental repeated import of the
 * same code on this device and is not global anti-replay security (spec section 5).
 */
import {
  EXPIRY_SAFETY_MARGIN_SECONDS, MAX_FUTURE_SKEW_SECONDS, MAX_INVITE_LIFETIME_SECONDS, failure, parseAdReference,
  type QrEnvelope, type QrErrorCode, type QrFailure, type QrPayloads, type QrType,
} from './envelope.ts';

const FunctionCall = Function.prototype.call;
const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  FunctionCall.bind(fn) as (thisArg: T, ...args: A) => R;

const ObjectPrototype = Object.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectFreeze = Object.freeze;
const ObjectCreate = Object.create;
const ReflectOwnKeys = Reflect.ownKeys;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const MathMin = Math.min;
const StringCtor = String;
const stringStartsWith = uncurry(String.prototype.startsWith);
const stringSlice = uncurry(String.prototype.slice);

const NativeWeakSet = WeakSet;
const weakSetHas = uncurry(NativeWeakSet.prototype.has);
const weakSetAdd = uncurry(NativeWeakSet.prototype.add);

const NativeSet = Set;
const setHas = uncurry(NativeSet.prototype.has);
const setAdd = uncurry(NativeSet.prototype.add);

const NativeMap = Map;
const mapGet = uncurry(NativeMap.prototype.get);
const mapSet = uncurry(NativeMap.prototype.set);
const mapHas = uncurry(NativeMap.prototype.has);
const mapDelete = uncurry(NativeMap.prototype.delete);
const mapEntries = uncurry(NativeMap.prototype.entries);
const mapSizeGetter = ObjectGetOwnPropertyDescriptor(NativeMap.prototype, 'size')!.get!;
const mapSizeGet = uncurry(mapSizeGetter as (this: Map<unknown, unknown>) => number);
const mapIteratorProto = ObjectGetPrototypeOf(new NativeMap().entries());
const mapIteratorNext = uncurry(mapIteratorProto.next as (this: MapIterator<[string, LedgerEntry]>) => IteratorResult<[string, LedgerEntry]>);

const detectIsProxy = (): ((value: unknown) => boolean) => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util =
      typeof proc?.getBuiltinModule === 'function'
        ? (proc.getBuiltinModule('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined)
        : undefined;
    if (typeof util?.types?.isProxy === 'function') return util.types.isProxy;
  } catch {
    // Non-Node runtimes fall back to strict descriptor checks.
  }
  return () => false;
};
const isProxy = detectIsProxy();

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

export type QrWarning =
  | 'unauthenticated'
  | 'unsigned-invite'
  | 'no-invite-verifier'
  | 'signature-profile-unknown'
  | 'expiry-advisory'
  | 'origin-hint-display-only'
  | 'payload-hash-is-not-authentication'
  | 'invite-requires-terms-revalidation'
  | 'payment-request-is-not-escrow-funding'
  | 'address-ownership-unverified'
  | 'release-fingerprint-requires-release-verification'
  | 'recovery-fingerprint-is-not-a-download';

/** `field` is a stable key for UI localization; `grouped` is the same value split for lookalike-resistant reading. */
export interface QrDisplayField { readonly field: string; readonly value: string; readonly grouped: string }

export interface QrImportReviewOf<T extends QrType> {
  readonly authority: 'none';
  readonly type: T; readonly v: 1; readonly requestId: string;
  readonly createdAt: number; readonly expiresAt: number | null;
  /** True only when a verified signature binds expiresAt; for unsigned codes expiry is advisory. */
  readonly expiryAuthenticated: boolean;
  readonly secondsUntilExpiry: number | null;
  readonly chain: string | null;
  /** Display only; never trusted. */
  readonly originHint: string | null;
  readonly payload: QrPayloads[T];
  readonly payloadSha256: string;
  readonly authenticated: boolean;
  readonly signature: 'absent' | 'unverified' | 'verified';
  readonly signatureProfile: string | null;
  readonly envelopeBytes: number;
  readonly display: readonly QrDisplayField[];
  readonly warnings: readonly QrWarning[];
}
export type QrImportReview = { [T in QrType]: QrImportReviewOf<T> }[QrType];

const issued = new NativeWeakSet<object>();
/** True only for a review produced by this module's decoder (not a look-alike object). */
export function isQrImportReview(value: unknown): value is QrImportReview {
  return typeof value === 'object' && value !== null && !isProxy(value) && weakSetHas(issued, value);
}

/** Splits a lookalike-prone string into groups of four (after a `0x` prefix) for display. */
export function groupForDisplay(value: string, size = 4): string {
  if (typeof value !== 'string') throw new TypeError('Display value must be a string.');
  if (typeof size !== 'number' || !NumberIsSafeInteger(size) || ObjectIs(size, -0) || size <= 0) {
    throw new RangeError('Grouping size must be a positive safe integer.');
  }
  const hasPrefix = stringStartsWith(value, '0x');
  const body = hasPrefix ? stringSlice(value, 2) : value;
  let out = hasPrefix ? '0x' : '';
  for (let index = 0; index < body.length; index += size) {
    const part = stringSlice(body, index, index + size);
    out = out.length > 0 ? `${out} ${part}` : part;
  }
  return out;
}

/** Base-unit integer grouped in thousands from the right in linear O(N) time. */
export function groupDigits(value: string): string {
  if (typeof value !== 'string') throw new TypeError('Digit value must be a string.');
  const len = value.length;
  if (len <= 3) return value;
  const firstLen = len % 3 || 3;
  let out = stringSlice(value, 0, firstLen);
  let chunk = '';
  for (let index = firstLen; index < len; index += 3) {
    chunk += ` ${stringSlice(value, index, index + 3)}`;
    if (chunk.length >= 4096) {
      out += chunk;
      chunk = '';
    }
  }
  return out + chunk;
}

const field = (name: string, value: string, grouped = groupForDisplay(value)): QrDisplayField =>
  ObjectFreeze({ field: name, value, grouped });

function displayFields(envelope: QrEnvelope): readonly QrDisplayField[] {
  const out: QrDisplayField[] = [];
  let idx = 0;
  const add = (f: QrDisplayField) => defineElement(out, idx++, f);
  if (envelope.chain !== null) add(field('chain', envelope.chain, envelope.chain));
  switch (envelope.type) {
    case 'public-address':
      add(field('address', envelope.payload.address));
      break;
    case 'payment-request':
      add(field('recipient', envelope.payload.recipient));
      add(field('asset', envelope.payload.asset, envelope.payload.asset === 'native' ? 'native' : groupForDisplay(envelope.payload.asset)));
      add(field('amount-base-units', envelope.payload.amount, groupDigits(envelope.payload.amount)));
      break;
    case 'trade-invite': {
      const ad = parseAdReference(envelope.payload.ad);
      add(field('advertisement-author', ad?.author ?? ''));
      add(field('order-id', ad?.orderId ?? ''));
      add(field('terms-hash', envelope.payload.termsHash));
      const expStr = StringCtor(envelope.expiresAt);
      add(field('expires-at', expStr, expStr));
      break;
    }
    case 'release-fingerprint': {
      const seqStr = StringCtor(envelope.payload.sequence);
      add(field('channel', envelope.payload.channel, envelope.payload.channel));
      add(field('release-id', envelope.payload.releaseId, envelope.payload.releaseId));
      add(field('sequence', seqStr, seqStr));
      add(field('manifest-sha256', envelope.payload.manifestSha256));
      break;
    }
    case 'recovery-fingerprint': {
      const lenStr = StringCtor(envelope.payload.byteLength);
      add(field('format', envelope.payload.format, envelope.payload.format));
      add(field('byte-length', lenStr, groupDigits(lenStr)));
      add(field('sha256', envelope.payload.sha256));
      break;
    }
  }
  return ObjectFreeze(out);
}

const TYPE_WARNINGS: Readonly<Record<QrType, readonly QrWarning[]>> = (() => {
  const table = ObjectCreate(null) as Record<QrType, readonly QrWarning[]>;
  table['public-address'] = ObjectFreeze(['address-ownership-unverified'] as const);
  table['payment-request'] = ObjectFreeze(['payment-request-is-not-escrow-funding', 'address-ownership-unverified'] as const);
  table['trade-invite'] = ObjectFreeze(['invite-requires-terms-revalidation'] as const);
  table['release-fingerprint'] = ObjectFreeze(['release-fingerprint-requires-release-verification'] as const);
  table['recovery-fingerprint'] = ObjectFreeze(['recovery-fingerprint-is-not-a-download'] as const);
  return ObjectFreeze(table);
})();

export interface ReviewInput {
  readonly envelope: QrEnvelope; readonly envelopeBytes: number; readonly nowSeconds: number;
  readonly signature: 'absent' | 'unverified' | 'verified';
  readonly signatureWarnings: readonly QrWarning[];
}

export function buildReview(input: ReviewInput): QrImportReview {
  const { envelope, signature } = input;
  if (!ObjectHasOwn(TYPE_WARNINGS, envelope.type)) throw new TypeError('Unsupported QR envelope type.');
  const authenticated = signature === 'verified';
  const seenWarnings = new NativeSet<QrWarning>();
  const warnings: QrWarning[] = [];
  let wIdx = 0;
  const addWarning = (w: QrWarning) => {
    if (!setHas(seenWarnings, w)) {
      setAdd(seenWarnings, w);
      defineElement(warnings, wIdx++, w);
    }
  };
  if (!authenticated) addWarning('unauthenticated');
  if (envelope.type === 'trade-invite' && signature === 'absent') addWarning('unsigned-invite');
  for (let i = 0; i < input.signatureWarnings.length; i++) addWarning(input.signatureWarnings[i]!);
  if (envelope.expiresAt !== null && !authenticated) addWarning('expiry-advisory');
  if (envelope.originHint !== null) addWarning('origin-hint-display-only');
  addWarning('payload-hash-is-not-authentication');
  const typeWarnings = TYPE_WARNINGS[envelope.type];
  for (let i = 0; i < typeWarnings.length; i++) addWarning(typeWarnings[i]!);

  const review = ObjectFreeze({
    authority: 'none' as const,
    type: envelope.type, v: envelope.v, requestId: envelope.requestId,
    createdAt: envelope.createdAt, expiresAt: envelope.expiresAt, expiryAuthenticated: authenticated && envelope.expiresAt !== null,
    secondsUntilExpiry: envelope.expiresAt === null ? null : envelope.expiresAt - input.nowSeconds,
    chain: envelope.chain, originHint: envelope.originHint,
    payload: envelope.payload, payloadSha256: envelope.payloadSha256,
    authenticated, signature, signatureProfile: envelope.type === 'trade-invite' && ObjectHasOwn(envelope, 'signature') && envelope.signature !== undefined ? envelope.signature.profile : null,
    envelopeBytes: input.envelopeBytes,
    display: displayFields(envelope), warnings: ObjectFreeze(warnings),
  }) as QrImportReview;
  weakSetAdd(issued, review);
  return review;
}

// ---------------------------------------------------------------------------------------------------------------
export const DEFAULT_REPLAY_LEDGER_ENTRIES = 512;
export const MAX_REPLAY_LEDGER_ENTRIES = 65_536;
/**
 * Cap on how long an unauthenticated code is remembered (and the default). Its expiry is sender-chosen and only
 * invites have a lifetime limit, so a far-future or missing expiry must not pin an entry: such entries are kept for at
 * most 24 hours from admission.
 */
export const DEFAULT_REPLAY_RETENTION_SECONDS = MAX_INVITE_LIFETIME_SECONDS;
export const MAX_REPLAY_RETENTION_SECONDS = MAX_INVITE_LIFETIME_SECONDS;

const MAX_RETIRE_BEFORE_SKEW = Number.MAX_SAFE_INTEGER - MAX_FUTURE_SKEW_SECONDS;
const ReflectApply = Reflect.apply;

export interface ReplayLedgerOptions {
  readonly nowSeconds: () => number;
  readonly maxEntries?: number;
  /** 1..MAX_REPLAY_RETENTION_SECONDS; bounds how long an unauthenticated code is remembered. */
  readonly retentionSeconds?: number;
}
export type ReplayAdmitResult = { readonly ok: true } | QrFailure;
export interface ReplayLedger {
  /** Whether this requestId was already admitted and is still remembered. Fails closed (true) on an unusable clock. */
  seen(requestId: string): boolean;
  /**
   * Atomically refuses a seen requestId (REPLAYED) or records it, re-checking expiry at commit time (EXPIRED).
   *
   * Memory is bounded. A verified (authenticated) invite is protected: it is kept until its signed expiry (at most
   * 24 h) plus the skew allowance and is never evicted. Unauthenticated codes are kept for at most the retention cap
   * and, when the ledger is full, the oldest of them is evicted to make room, so attacker-chosen unsigned codes can
   * never lock out a verified invite. Only when every entry is a protected live invite does admission refuse
   * (REPLAY_LEDGER_FULL). Deduplication of unauthenticated codes is therefore best-effort under memory pressure, which
   * matches the spec: this prevents accidental repeat imports and is not anti-replay security.
   *
   * Pre-poisoning: if an unauthenticated code was admitted with some requestId, a verified invite with the same
   * requestId replaces that entry instead of being refused, so copying a public invite's requestId into an unsigned code
   * cannot block the real invite. A verified entry is never replaced.
   */
  admit(review: QrImportReview): ReplayAdmitResult;
  readonly size: number;
}

interface LedgerEntry { readonly retireAt: number; readonly protected: boolean }

function readLedgerOptionField(obj: object, key: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try { desc = ObjectGetOwnPropertyDescriptor(obj, key); } catch { throw new TypeError('Invalid replay ledger options.'); }
  if (desc === undefined) return undefined;
  if (!desc.enumerable || !ObjectHasOwn(desc, 'value')) throw new TypeError('Invalid replay ledger options.');
  return desc.value;
}

export function createReplayLedger(options: ReplayLedgerOptions): ReplayLedger {
  if (typeof options !== 'object' || options === null || isProxy(options)) {
    throw new TypeError('nowSeconds is required.');
  }
  try {
    if (ArrayIsArray(options)) throw new TypeError('nowSeconds is required.');
    const proto: unknown = ObjectGetPrototypeOf(options);
    if (proto !== ObjectPrototype && proto !== null) throw new TypeError('nowSeconds is required.');
    const optKeys = ReflectOwnKeys(options);
    for (let i = 0; i < optKeys.length; i++) {
      const desc = ObjectGetOwnPropertyDescriptor(options, optKeys[i]!);
      if (!desc || !ObjectHasOwn(desc, 'value')) throw new TypeError('Invalid replay ledger options.');
    }
  } catch {
    throw new TypeError('Invalid replay ledger options.');
  }
  const nowSecondsFn = readLedgerOptionField(options, 'nowSeconds');
  if (typeof nowSecondsFn !== 'function') throw new TypeError('nowSeconds is required.');
  const rawMaxEntries = readLedgerOptionField(options, 'maxEntries');
  const rawRetention = readLedgerOptionField(options, 'retentionSeconds');
  const maxEntries = rawMaxEntries === undefined ? DEFAULT_REPLAY_LEDGER_ENTRIES : rawMaxEntries;
  const retention = rawRetention === undefined ? DEFAULT_REPLAY_RETENTION_SECONDS : rawRetention;
  if (
    typeof maxEntries !== 'number' ||
    !NumberIsSafeInteger(maxEntries) ||
    ObjectIs(maxEntries, -0) ||
    maxEntries < 1 ||
    maxEntries > MAX_REPLAY_LEDGER_ENTRIES
  ) {
    throw new RangeError('maxEntries out of range.');
  }
  if (
    typeof retention !== 'number' ||
    !NumberIsSafeInteger(retention) ||
    ObjectIs(retention, -0) ||
    retention < 1 ||
    retention > MAX_REPLAY_RETENTION_SECONDS
  ) {
    throw new RangeError('retentionSeconds out of range.');
  }

  const entries = new NativeMap<string, LedgerEntry>();
  const clock = (): number => {
    const now = ReflectApply(nowSecondsFn as () => number, undefined, []);
    if (typeof now !== 'number' || !NumberIsSafeInteger(now) || ObjectIs(now, -0) || now < 0) {
      throw new RangeError('Invalid clock.');
    }
    return now;
  };
  const purge = (now: number): void => {
    const iter = mapEntries(entries) as MapIterator<[string, LedgerEntry]>;
    for (let step = mapIteratorNext(iter); !step.done; step = mapIteratorNext(iter)) {
      const pair = step.value;
      if (pair[1].retireAt <= now) mapDelete(entries, pair[0]);
    }
  };
  const evictOldestUnprotected = (): boolean => {
    const iter = mapEntries(entries) as MapIterator<[string, LedgerEntry]>;
    for (let step = mapIteratorNext(iter); !step.done; step = mapIteratorNext(iter)) {
      const pair = step.value;
      if (!pair[1].protected) {
        mapDelete(entries, pair[0]);
        return true;
      }
    }
    return false;
  };
  return ObjectFreeze({
    seen(requestId: string): boolean {
      if (typeof requestId !== 'string') return true;
      try { purge(clock()); } catch { return true; }
      return mapHas(entries, requestId);
    },
    admit(review: QrImportReview): ReplayAdmitResult {
      if (!isQrImportReview(review)) return failure('INVALID_INPUT');
      let now: number;
      try { now = clock(); } catch { return failure('UNAVAILABLE'); }
      purge(now);
      // Only a verified signature makes expiresAt trustworthy; it is bounded by the 24 h invite lifetime.
      const protectedEntry = review.authenticated && review.expiresAt !== null;
      const existing = mapGet(entries, review.requestId) as LedgerEntry | undefined;
      if (existing !== undefined) {
        // An unsigned code carrying a public invite's requestId must not pre-poison the real invite: a verified review
        // replaces an unverified entry. A verified entry is never replaced, and any replay of it is refused.
        if (existing.protected || !protectedEntry) return failure('REPLAYED');
      }
      if (review.expiresAt !== null && review.expiresAt - now <= EXPIRY_SAFETY_MARGIN_SECONDS) {
        return failure('EXPIRED');
      }
      if (existing !== undefined) mapDelete(entries, review.requestId);
      if (mapSizeGet(entries) >= maxEntries && !evictOldestUnprotected()) {
        return failure('REPLAY_LEDGER_FULL' satisfies QrErrorCode);
      }
      const retentionRetireAt =
        now > MAX_RETIRE_BEFORE_SKEW - retention ? Number.POSITIVE_INFINITY : now + retention + MAX_FUTURE_SKEW_SECONDS;
      const expiryRetireAt =
        review.expiresAt === null || review.expiresAt > MAX_RETIRE_BEFORE_SKEW
          ? Number.POSITIVE_INFINITY
          : review.expiresAt + MAX_FUTURE_SKEW_SECONDS;
      // Kept past expiry by the future-skew allowance so a clock stepped back slightly still refuses the replay.
      const retireAt = protectedEntry ? expiryRetireAt : MathMin(expiryRetireAt, retentionRetireAt);
      mapSet(entries, review.requestId, ObjectFreeze({ retireAt, protected: protectedEntry }));
      return ObjectFreeze({ ok: true });
    },
    get size(): number { return mapSizeGet(entries); },
  });
}
