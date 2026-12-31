/**
 * Injected journal port for Solana intents. The app implements it inside the encrypted vault (packages/storage);
 * this package never stores anything itself. Semantics:
 *
 * - One compare-and-swap revision per trade binding. `write` upserts one record (keyed by `intentId`) only while
 *   the binding's stored revision equals `expectedRevision`, and returns the new, larger revision. Every write of
 *   any record of the trade bumps it, so two tabs can never both reserve, mark or settle from the same snapshot.
 * - Records come back as untrusted data and are re-validated (`parseSolanaIntent` + `verifyIntentForTrade`).
 * - `profileId` names the vault profile; a backup restore yields a different id, so restored records are never
 *   treated as this profile's own never-sent preparations. It must be 32 lowercase hex and not all zero.
 * - A write whose outcome is unknown (thrown, TIMEOUT, UNAVAILABLE, CANCELLED) is reported as uncertain; callers
 *   never send after an uncertain marker write.
 */
import type { CoreErrorCode, CoreResult, TradeBinding } from '../../schemas/index.ts';
import type { BoundSolanaTrade } from './bind.ts';
import { SolanaFailure } from './codec.ts';
import {
  parseSolanaIntent, SOLANA_INTENT_FORMAT, UNKNOWN_ORIGIN, verifyIntentForTrade, type SolanaIntentRecord,
} from './intent.ts';
import {
  arrayLength, identityFromEntry, MAX_INTENTS_PER_TRADE, MAX_RESERVATION_REVISION, parseReservationEntries,
  parseReservationIdentity, parseReservationRef, selectRetirementCandidate, type SolanaReservationEntry,
  type SolanaReservationIdentity, type SolanaReservationRef, type SolanaReservedIntent,
} from './reservation.ts';
export {
  MAX_INTENTS_PER_TRADE, parseReservationIdentity, parseReservationRef, reservationRef, sameReservationIdentity,
  type SolanaReservationEntry, type SolanaReservationIdentity, type SolanaReservationRef, type SolanaReservedIntent,
} from './reservation.ts';

export interface SolanaJournalSnapshotV1 { readonly revision: number; readonly records: readonly unknown[] }
export interface SolanaJournalSnapshotV2 {
  readonly version: 2; readonly revision: number; readonly entries: readonly unknown[];
}
export type SolanaJournalSnapshot = SolanaJournalSnapshotV1 | SolanaJournalSnapshotV2;
export interface SolanaJournalPort {
  profileId(): string;
  read(binding: TradeBinding, signal?: AbortSignal): Promise<CoreResult<SolanaJournalSnapshot>>;
  write(binding: TradeBinding, expectedRevision: number, record: SolanaIntentRecord, signal?: AbortSignal):
    Promise<CoreResult<number>>;
  reserve?(binding: TradeBinding, expectedRevision: number, prepared: SolanaIntentRecord,
    replaces: SolanaReservationRef | null, retire: SolanaReservationRef | null, signal?: AbortSignal):
    Promise<CoreResult<SolanaReservedIntent>>;
  update?(binding: TradeBinding, expectedRevision: number, identity: SolanaReservationIdentity,
    next: SolanaIntentRecord, signal?: AbortSignal): Promise<CoreResult<number>>;
  migrate?(binding: TradeBinding, expectedRevision: number, signal?: AbortSignal):
    Promise<CoreResult<SolanaJournalSnapshotV2>>;
}
export interface LoadedIntents {
  readonly version: 1 | 2; readonly revision: number; readonly records: readonly SolanaIntentRecord[];
  readonly reservations: readonly SolanaReservationEntry[];
}

const NativeArray = Array;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringValueOf = String.prototype.valueOf;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const solanaFailureProto = SolanaFailure.prototype;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;

const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
const CODES: readonly CoreErrorCode[] = objectFreeze([
  'INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED', 'USER_REJECTED',
  'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'LIMIT_EXCEEDED', 'INTEGRITY_FAILURE',
  'BROADCAST_UNKNOWN', 'EXPIRED',
]);
const UNCERTAIN: readonly CoreErrorCode[] = objectFreeze(['UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'BROADCAST_UNKNOWN']);
const SNAPSHOT_V1_FIELDS = objectFreeze(['revision', 'records']);
const SNAPSHOT_V2_FIELDS = objectFreeze(['version', 'revision', 'entries']);
const RESERVE_RESULT_FIELDS = objectFreeze(['identity', 'record', 'revision']);
const BINDING_FIELDS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId']);
const OUTCOME_FIELDS = objectFreeze(['slot', 'err']);
const INTENT_KEYS = objectFreeze([
  'format', 'intentId', 'binding', 'genesisHash', 'programId', 'programDataSha256', 'escrow', 'action', 'role',
  'feePayer', 'expectedEscrowState', 'message', 'blockhash', 'blockhashSlot', 'lastValidBlockHeight', 'signature',
  'state', 'sendMarkedAt', 'outcome', 'replacementOf', 'originProfileId', 'createdAt', 'updatedAt',
]);
const SCALAR_INTENT_KEYS = objectFreeze([
  'format', 'intentId', 'genesisHash', 'programId', 'programDataSha256', 'escrow', 'action', 'role', 'feePayer',
  'expectedEscrowState', 'message', 'blockhash', 'blockhashSlot', 'lastValidBlockHeight', 'signature', 'state',
  'sendMarkedAt', 'replacementOf', 'originProfileId', 'createdAt', 'updatedAt',
]);
const EMPTY_RESERVATIONS = objectFreeze(new NativeArray<SolanaReservationEntry>(0));

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function ownProp(target: object, key: PropertyKey): unknown {
  const desc = objectGetOwnPropertyDescriptor(target, key);
  return desc !== undefined && objectHasOwn(desc, 'value') ? desc.value : undefined;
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

function failLocal(code: CoreErrorCode = 'INTEGRITY_FAILURE'): never {
  const err = objectCreate(solanaFailureProto) as Record<string, unknown>;
  def(err, 'name', 'SolanaFailure');
  def(err, 'message', 'Solana read failed.');
  def(err, 'code', code);
  reflectApply(weakMapSet, OWNED_FAILURES, [err, code]);
  throw err;
}

function ownFailureCode(error: unknown, fallback: CoreErrorCode): CoreErrorCode {
  if (typeof error !== 'object' || error === null) return fallback;
  const owned = reflectApply(weakMapGet, OWNED_FAILURES, [error]) as CoreErrorCode | undefined;
  return owned !== undefined ? owned : fallback;
}

/** Raised when a journal write may or may not have committed. */
export class UncertainWrite extends SolanaFailure {
  constructor() {
    super('UNAVAILABLE');
    def(this, 'name', 'UncertainWrite');
    reflectApply(weakMapSet, OWNED_FAILURES, [this, 'UNAVAILABLE']);
  }
}
const uncertainWriteProto = UncertainWrite.prototype;

function makeUncertainWrite(): UncertainWrite {
  const err = objectCreate(uncertainWriteProto) as Record<string, unknown>;
  def(err, 'name', 'UncertainWrite');
  def(err, 'message', 'Solana read failed.');
  def(err, 'code', 'UNAVAILABLE');
  reflectApply(weakMapSet, OWNED_FAILURES, [err, 'UNAVAILABLE']);
  return err as unknown as UncertainWrite;
}

function hasCode(list: readonly CoreErrorCode[], value: unknown): value is CoreErrorCode {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === value) return true;
  }
  return false;
}

function isHex32Lower(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

function hasTerminalState(state: unknown): boolean {
  return state === 'finalized' || state === 'failed' || state === 'dropped' || state === 'cancelled';
}

function isTerminalLocal(record: SolanaIntentRecord): boolean {
  const state = ownProp(record, 'state');
  const sig = ownProp(record, 'signature');
  return hasTerminalState(state) && !(state === 'cancelled' && sig !== null);
}

function sameBindingLocal(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const ac = ownProp(a, 'chain');
  const an = ownProp(a, 'networkId');
  const ad = ownProp(a, 'deploymentId');
  const at = ownProp(a, 'tradeId');
  return typeof ac === 'string' && ac === ownProp(b, 'chain') &&
    typeof an === 'string' && an === ownProp(b, 'networkId') &&
    typeof ad === 'string' && ad === ownProp(b, 'deploymentId') &&
    typeof at === 'string' && at === ownProp(b, 'tradeId');
}

function sameIntentRecord(a: SolanaIntentRecord, b: SolanaIntentRecord): boolean {
  if (!sameBindingLocal(ownProp(a, 'binding'), ownProp(b, 'binding'))) return false;
  for (let i = 0; i < SCALAR_INTENT_KEYS.length; i++) {
    const k = SCALAR_INTENT_KEYS[i]!;
    if (ownProp(a, k) !== ownProp(b, k)) return false;
  }
  const ao = ownProp(a, 'outcome');
  const bo = ownProp(b, 'outcome');
  if (ao === null || bo === null) return ao === bo;
  if (typeof ao !== 'object' || typeof bo !== 'object') return false;
  return ownProp(ao, 'slot') === ownProp(bo, 'slot') && ownProp(ao, 'err') === ownProp(bo, 'err');
}

function sameIntentList(a: readonly SolanaIntentRecord[], b: readonly SolanaIntentRecord[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameIntentRecord(a[i]!, b[i]!)) return false;
  }
  return true;
}

function exactDataLocal(input: unknown, fields: readonly string[], code: CoreErrorCode): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal(code);
    if (isTypedArray(input) || isBoxedString(input)) return failLocal(code);
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return failLocal(code);
    const expected = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
    if (expected['0'] !== true && objectHasOwn(input, '0')) return failLocal(code);
    if (expected['length'] !== true && objectHasOwn(input, 'length')) return failLocal(code);
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, f);
      if (!isOwnEnumData(desc)) return failLocal(code);
      def(copy, f, desc.value);
    }
    const keys = reflectOwnKeys(input);
    if (keys.length !== fields.length) return failLocal(code);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || expected[k] !== true) return failLocal(code);
    }
    return copy;
  } catch { return failLocal(code); }
}

function snapshotIntentRaw(input: unknown, code: CoreErrorCode): Record<string, unknown> {
  const raw = exactDataLocal(input, INTENT_KEYS, code);
  if (raw.format !== SOLANA_INTENT_FORMAT) return failLocal('UNSUPPORTED_VERSION');
  const binding = exactDataLocal(raw.binding, BINDING_FIELDS, code);
  const outcome = raw.outcome === null ? null : exactDataLocal(raw.outcome, OUTCOME_FIELDS, code);
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < INTENT_KEYS.length; i++) {
    const k = INTENT_KEYS[i]!;
    def(out, k, k === 'binding' ? binding : k === 'outcome' ? outcome : raw[k]);
  }
  return out;
}

function parseIntentClean(input: unknown, code: CoreErrorCode): SolanaIntentRecord {
  const clean = snapshotIntentRaw(input, code);
  try {
    return parseSolanaIntent(clean);
  } catch (error) {
    if (
      typeof error === 'object' && error !== null &&
      objectGetPrototypeOf(error) === solanaFailureProto &&
      ownProp(error, 'code') === 'INTEGRITY_FAILURE'
    ) {
      return failLocal('INTEGRITY_FAILURE');
    }
    return failLocal(code);
  }
}

function supportsV2Writes(journal: SolanaJournalPort): boolean {
  try {
    return typeof journal === 'object' && journal !== null &&
      typeof journal.reserve === 'function' && typeof journal.update === 'function';
  } catch { return false; }
}
/** Migration is usable only when the same port can reserve and update the resulting v2 records. */
export function supportsJournalMigration(journal: SolanaJournalPort): boolean {
  try { return supportsV2Writes(journal) && typeof journal.migrate === 'function'; } catch { return false; }
}

function own(input: unknown, key: string): unknown {
  try {
    if (typeof input !== 'object' || input === null) return failLocal('INTEGRITY_FAILURE');
    const field = objectGetOwnPropertyDescriptor(input, key);
    if (!field || !objectHasOwn(field, 'value')) return failLocal('INTEGRITY_FAILURE');
    return field.value;
  } catch { return failLocal('INTEGRITY_FAILURE'); }
}

/** A CoreResult from injected code, read through own data properties; foreign error detail is dropped. */
function portValue(result: unknown): unknown {
  const ok = own(result, 'ok');
  if (ok === true) return own(result, 'value');
  if (ok !== false) return failLocal('INTEGRITY_FAILURE');
  const code = own(own(result, 'error'), 'code');
  return failLocal(hasCode(CODES, code) ? code : 'UNAVAILABLE');
}

function revisionOf(input: unknown): number {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || input < 0) return failLocal('INTEGRITY_FAILURE');
  return input;
}

export function checkedProfileId(journal: SolanaJournalPort): string {
  let id: unknown;
  try {
    if (typeof journal !== 'object' || journal === null || typeof journal.profileId !== 'function') {
      return failLocal('LOCKED');
    }
    id = journal.profileId();
  } catch { return failLocal('LOCKED'); }
  if (!isHex32Lower(id) || id === UNKNOWN_ORIGIN) return failLocal('LOCKED');
  return id;
}

/** Reads, validates and binds every record of one trade; duplicates or foreign records fail closed. */
export async function loadIntents(
  journal: SolanaJournalPort, trade: BoundSolanaTrade, signal?: AbortSignal,
): Promise<LoadedIntents> {
  let res: unknown;
  try { res = await journal.read(trade.binding, signal); } catch { return failLocal('UNAVAILABLE'); }
  const raw = portValue(res);
  return loadedSnapshot(raw, trade);
}

function loadedSnapshot(raw: unknown, trade: BoundSolanaTrade): LoadedIntents {
  let verDesc: PropertyDescriptor | undefined;
  try {
    if (typeof raw !== 'object' || raw === null || arrayIsArray(raw) || isTypedArray(raw) || isBoxedString(raw)) {
      return failLocal('INTEGRITY_FAILURE');
    }
    const proto: unknown = objectGetPrototypeOf(raw);
    if (proto !== objectProto && proto !== null) return failLocal('INTEGRITY_FAILURE');
    if (objectHasOwn(raw, '0') || objectHasOwn(raw, 'length')) return failLocal('INTEGRITY_FAILURE');
    verDesc = objectGetOwnPropertyDescriptor(raw, 'version');
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (verDesc !== undefined) {
    if (!isOwnEnumData(verDesc)) return failLocal('INTEGRITY_FAILURE');
    if (verDesc.value !== 2) return failLocal('UNSUPPORTED_VERSION');
    let revDesc: PropertyDescriptor | undefined;
    let entDesc: PropertyDescriptor | undefined;
    let keys: (string | symbol)[];
    try {
      revDesc = objectGetOwnPropertyDescriptor(raw, 'revision');
      entDesc = objectGetOwnPropertyDescriptor(raw, 'entries');
      if (!isOwnEnumData(revDesc) || !isOwnEnumData(entDesc)) return failLocal('INTEGRITY_FAILURE');
      keys = reflectOwnKeys(raw);
    } catch { return failLocal('INTEGRITY_FAILURE'); }
    if (keys.length !== SNAPSHOT_V2_FIELDS.length) return failLocal('INTEGRITY_FAILURE');
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k !== 'version' && k !== 'revision' && k !== 'entries') return failLocal('INTEGRITY_FAILURE');
    }
    const revision = revisionOf(revDesc.value);
    const reservations = parseReservationEntries(entDesc.value, trade.binding, revision);
    const count = reservations.length;
    const records = new NativeArray<SolanaIntentRecord>(count);
    for (let i = 0; i < count; i++) {
      const rec = ownProp(reservations[i]!, 'intent') as SolanaIntentRecord;
      verifyIntentForTrade(rec, trade);
      def(records, i, rec);
    }
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'version', 2);
    def(out, 'revision', revision);
    def(out, 'records', objectFreeze(records));
    def(out, 'reservations', reservations);
    return objectFreeze(out) as unknown as LoadedIntents;
  }
  let revDesc: PropertyDescriptor | undefined;
  let recDesc: PropertyDescriptor | undefined;
  let keys: (string | symbol)[];
  try {
    revDesc = objectGetOwnPropertyDescriptor(raw, 'revision');
    recDesc = objectGetOwnPropertyDescriptor(raw, 'records');
    if (!isOwnEnumData(revDesc) || !isOwnEnumData(recDesc)) return failLocal('INTEGRITY_FAILURE');
    keys = reflectOwnKeys(raw);
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (keys.length !== SNAPSHOT_V1_FIELDS.length) return failLocal('INTEGRITY_FAILURE');
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k !== 'revision' && k !== 'records') return failLocal('INTEGRITY_FAILURE');
  }
  const revision = revisionOf(revDesc.value);
  const list = recDesc.value;
  const length = arrayLength(list, MAX_INTENTS_PER_TRADE);
  const records = new NativeArray<SolanaIntentRecord>(length);
  const ids = objectCreate(null) as Record<string, true>;
  for (let index = 0; index < length; index++) {
    let field: PropertyDescriptor | undefined;
    try { field = objectGetOwnPropertyDescriptor(list as object, index); } catch {
      return failLocal('INTEGRITY_FAILURE');
    }
    if (!isOwnEnumData(field)) return failLocal('INTEGRITY_FAILURE');
    const record = parseIntentClean(field.value, 'INTEGRITY_FAILURE');
    verifyIntentForTrade(record, trade);
    const id = ownProp(record, 'intentId') as string;
    if (ids[id] === true) return failLocal('INTEGRITY_FAILURE');
    ids[id] = true;
    def(records, index, record);
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'version', 1);
  def(out, 'revision', revision);
  def(out, 'records', objectFreeze(records));
  def(out, 'reservations', EMPTY_RESERVATIONS);
  return objectFreeze(out) as unknown as LoadedIntents;
}

/** Only a record from this validated snapshot can yield its identity; never upgrade a cached old handle. */
export function identityForRecord(loaded: LoadedIntents, record: SolanaIntentRecord): SolanaReservationIdentity | null {
  try {
    if (typeof loaded !== 'object' || loaded === null) return failLocal('INTEGRITY_FAILURE');
    const ver = ownProp(loaded, 'version');
    if (ver !== 1 && ver !== 2) return failLocal('INTEGRITY_FAILURE');
    const records = ownProp(loaded, 'records');
    const recLen = arrayLength(records, MAX_INTENTS_PER_TRADE);
    let found = false;
    for (let i = 0; i < recLen; i++) {
      const desc = objectGetOwnPropertyDescriptor(records as object, i);
      if (!isOwnEnumData(desc)) return failLocal('INTEGRITY_FAILURE');
      if (desc.value === record) { found = true; break; }
    }
    if (!found) return failLocal('INTEGRITY_FAILURE');
    if (ver === 1) return null;
    const reservations = ownProp(loaded, 'reservations');
    const resLen = arrayLength(reservations, MAX_INTENTS_PER_TRADE);
    for (let i = 0; i < resLen; i++) {
      const desc = objectGetOwnPropertyDescriptor(reservations as object, i);
      if (!isOwnEnumData(desc)) return failLocal('INTEGRITY_FAILURE');
      const candidate = desc.value;
      if (typeof candidate === 'object' && candidate !== null && ownProp(candidate, 'intent') === record) {
        return identityFromEntry(candidate as SolanaReservationEntry);
      }
    }
    return failLocal('INTEGRITY_FAILURE');
  } catch { return failLocal('INTEGRITY_FAILURE'); }
}

export function chooseRetirementCandidate(loaded: LoadedIntents, profileId: string): SolanaReservationRef | null {
  try {
    if (typeof loaded !== 'object' || loaded === null || ownProp(loaded, 'version') !== 2) return null;
    const reservations = ownProp(loaded, 'reservations');
    return arrayIsArray(reservations)
      ? selectRetirementCandidate(reservations as readonly SolanaReservationEntry[], profileId)
      : null;
  } catch { return null; }
}

/** One CAS write. CONFLICT means another writer won; an `UncertainWrite` means the outcome is unknown. */
export async function storeIntent(
  journal: SolanaJournalPort, trade: BoundSolanaTrade, expectedRevision: number, record: SolanaIntentRecord,
  signal?: AbortSignal,
): Promise<number> {
  const expected = revisionOf(expectedRevision);
  let raw: unknown;
  try { raw = await journal.write(trade.binding, expected, record, signal); } catch {
    throw makeUncertainWrite();
  }
  let next: number;
  try { next = revisionOf(portValue(raw)); } catch (error) {
    const code = ownFailureCode(error, 'UNAVAILABLE');
    if (hasCode(UNCERTAIN, code)) throw makeUncertainWrite();
    throw error;
  }
  if (next <= expected) return failLocal('INTEGRITY_FAILURE');
  return next;
}

async function v2Write(work: () => Promise<unknown>): Promise<unknown> {
  let raw: unknown;
  try { raw = await work(); } catch { throw makeUncertainWrite(); }
  try { return portValue(raw); } catch (error) {
    const code = ownFailureCode(error, 'UNAVAILABLE');
    if (hasCode(UNCERTAIN, code)) throw makeUncertainWrite();
    throw error;
  }
}

/** V2 reservation is the sole insertion path; identity comes from its successful durable allocation. */
export async function reserveIntentV2(
  journal: SolanaJournalPort, trade: BoundSolanaTrade, expectedRevision: number, prepared: SolanaIntentRecord,
  replaces: SolanaReservationRef | null, retire: SolanaReservationRef | null, signal?: AbortSignal,
): Promise<SolanaReservedIntent> {
  if (!supportsV2Writes(journal)) return failLocal('UNSUPPORTED_VERSION');
  const expected = revisionOf(expectedRevision);
  const record = parseIntentClean(prepared, 'INVALID_INPUT');
  const predecessor = replaces === null ? null : parseReservationRef(replaces);
  const candidate = retire === null ? null : parseReservationRef(retire);
  verifyIntentForTrade(record, trade);
  if (expected > MAX_RESERVATION_REVISION) return failLocal('LIMIT_EXCEEDED');
  const raw = exactDataLocal(
    await v2Write(() => journal.reserve!(trade.binding, expected, record, predecessor, candidate, signal)),
    RESERVE_RESULT_FIELDS,
    'INTEGRITY_FAILURE',
  );
  let identity: SolanaReservationIdentity;
  let stored: SolanaIntentRecord;
  try {
    identity = parseReservationIdentity(raw.identity);
    stored = parseIntentClean(raw.record, 'INTEGRITY_FAILURE');
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  const revision = revisionOf(raw.revision);
  verifyIntentForTrade(stored, trade);
  if (
    revision !== expected + 1 ||
    ownProp(identity, 'generation') !== revision ||
    !sameBindingLocal(ownProp(identity, 'binding'), trade.binding) ||
    ownProp(identity, 'intentId') !== ownProp(stored, 'intentId') ||
    ownProp(identity, 'originProfileId') !== ownProp(stored, 'originProfileId') ||
    !sameIntentRecord(stored, record)
  ) {
    return failLocal('INTEGRITY_FAILURE');
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'identity', identity);
  def(out, 'record', stored);
  def(out, 'revision', revision);
  return objectFreeze(out) as unknown as SolanaReservedIntent;
}

/** A freshly loaded write revision never replaces the caller's captured reservation identity. */
export async function storeIntentV2(
  journal: SolanaJournalPort, trade: BoundSolanaTrade, expectedRevision: number,
  identity: SolanaReservationIdentity, next: SolanaIntentRecord, signal?: AbortSignal,
): Promise<number> {
  try {
    if (typeof journal !== 'object' || journal === null || typeof journal.update !== 'function') {
      return failLocal('UNSUPPORTED_VERSION');
    }
  } catch { return failLocal('UNSUPPORTED_VERSION'); }
  const expected = revisionOf(expectedRevision);
  const captured = parseReservationIdentity(identity);
  const record = parseIntentClean(next, 'INVALID_INPUT');
  verifyIntentForTrade(record, trade);
  if (
    !sameBindingLocal(ownProp(captured, 'binding'), trade.binding) ||
    ownProp(captured, 'intentId') !== ownProp(record, 'intentId') ||
    ownProp(captured, 'originProfileId') !== ownProp(record, 'originProfileId') ||
    (ownProp(captured, 'generation') as number) > expected
  ) {
    return failLocal('CONFLICT');
  }
  if (expected === MAX_SAFE) return failLocal('LIMIT_EXCEEDED');
  const revision = revisionOf(await v2Write(() => journal.update!(trade.binding, expected, captured, record, signal)));
  if (revision !== expected + 1) return failLocal('INTEGRITY_FAILURE');
  return revision;
}

// Upgrading cannot exhaust the revisions needed for outstanding cancellations and observations.
export function checkMigrationCapacity(revision: number, records: readonly SolanaIntentRecord[]): void {
  const rev = revisionOf(revision);
  const len = arrayLength(records, MAX_INTENTS_PER_TRADE);
  let unresolved = 0;
  try {
    for (let i = 0; i < len; i++) {
      const desc = objectGetOwnPropertyDescriptor(records as object, i);
      if (!isOwnEnumData(desc) || typeof desc.value !== 'object' || desc.value === null) {
        return failLocal('INTEGRITY_FAILURE');
      }
      if (!isTerminalLocal(desc.value as SolanaIntentRecord)) unresolved++;
    }
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (rev > MAX_SAFE - (len + 1 + unresolved)) return failLocal('LIMIT_EXCEEDED');
}

/** Explicit migration only; never retry or invoke a wallet after an uncertain result. */
export async function migrateIntents(
  journal: SolanaJournalPort, trade: BoundSolanaTrade, expectedRevision: number, signal?: AbortSignal,
): Promise<LoadedIntents> {
  if (!supportsJournalMigration(journal)) return failLocal('UNSUPPORTED_VERSION');
  const expected = revisionOf(expectedRevision);
  // Full trade verification happens before mutation; the same embedded revision is required at the vault CAS.
  const previous = await loadIntents(journal, trade, signal);
  if (ownProp(previous, 'version') !== 1 || ownProp(previous, 'revision') !== expected) return failLocal('CONFLICT');
  const prevRecords = ownProp(previous, 'records') as readonly SolanaIntentRecord[];
  checkMigrationCapacity(expected, prevRecords);
  if (!supportsJournalMigration(journal)) return failLocal('UNSUPPORTED_VERSION');
  const loaded = loadedSnapshot(await v2Write(() => journal.migrate!(trade.binding, expected, signal)), trade);
  const loadedRecords = ownProp(loaded, 'records') as readonly SolanaIntentRecord[];
  const loadedReservations = ownProp(loaded, 'reservations') as readonly SolanaReservationEntry[];
  const count = loadedRecords.length;
  if (
    ownProp(loaded, 'version') !== 2 ||
    expected > MAX_SAFE - (count + 1) ||
    ownProp(loaded, 'revision') !== expected + count + 1 ||
    !sameIntentList(loadedRecords, prevRecords)
  ) {
    return failLocal('INTEGRITY_FAILURE');
  }
  for (let i = 0; i < loadedReservations.length; i++) {
    if (ownProp(loadedReservations[i]!, 'generation') !== expected + i + 1) return failLocal('INTEGRITY_FAILURE');
  }
  return loaded;
}

function snapshotIntentRecords(records: unknown): readonly SolanaIntentRecord[] {
  const len = arrayLength(records, MAX_INTENTS_PER_TRADE);
  const snap = new NativeArray<SolanaIntentRecord>(len);
  try {
    for (let i = 0; i < len; i++) {
      const desc = objectGetOwnPropertyDescriptor(records as object, i);
      if (!isOwnEnumData(desc) || typeof desc.value !== 'object' || desc.value === null) {
        return failLocal('INTEGRITY_FAILURE');
      }
      def(snap, i, desc.value);
    }
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  return snap;
}

function admitIntentSnapshot(snap: readonly SolanaIntentRecord[], next: SolanaIntentRecord): void {
  let nextId: unknown;
  let nextAction: unknown;
  let nextRepl: unknown;
  try {
    if (typeof next !== 'object' || next === null) return failLocal('INVALID_INPUT');
    nextId = ownProp(next, 'intentId');
    nextAction = ownProp(next, 'action');
    nextRepl = ownProp(next, 'replacementOf');
  } catch { return failLocal('INVALID_INPUT'); }
  const successors = objectCreate(null) as Record<string, true>;
  let latestState: unknown = null;
  let latestId: unknown = null;
  let latestCreatedAt = -1;
  let hasLatest = false;
  let originalState: unknown = null;
  let originalAction: unknown = null;
  let originalId: unknown = null;
  let hasOriginal = false;
  for (let i = 0; i < snap.length; i++) {
    let recId: unknown;
    let recState: unknown;
    let recSig: unknown;
    let recRepl: unknown;
    let recAction: unknown;
    let recCreatedAt: unknown;
    try {
      const rec = snap[i]!;
      recId = ownProp(rec, 'intentId');
      recState = ownProp(rec, 'state');
      recSig = ownProp(rec, 'signature');
      recRepl = ownProp(rec, 'replacementOf');
      recAction = ownProp(rec, 'action');
      recCreatedAt = ownProp(rec, 'createdAt');
    } catch { return failLocal('INTEGRITY_FAILURE'); }
    const recTerminal = hasTerminalState(recState) && !(recState === 'cancelled' && recSig !== null);
    if (!recTerminal || recId === nextId) return failLocal('CONFLICT');
    if (typeof recRepl === 'string') successors[recRepl] = true;
    if (nextRepl !== null && recId === nextRepl) {
      hasOriginal = true;
      originalState = recState;
      originalAction = recAction;
      originalId = recId;
    }
    if (recAction === nextAction) {
      if (!hasLatest || (recCreatedAt as number) >= latestCreatedAt) {
        hasLatest = true;
        latestCreatedAt = recCreatedAt as number;
        latestState = recState;
        latestId = recId;
      }
    }
  }
  if (nextRepl !== null) {
    if (
      !hasOriginal ||
      originalState !== 'dropped' ||
      originalAction !== nextAction ||
      successors[originalId as string] === true
    ) {
      return failLocal('CONFLICT');
    }
  } else if (hasLatest && latestState === 'dropped' && successors[latestId as string] !== true) {
    return failLocal('CONFLICT');
  }
}

/**
 * A new intent may join a trade only when every stored record is terminal. A rebuild after a definitive drop must
 * name the dropped intent of the same action (`replacementOf`), and each dropped intent has at most one successor.
 */
export function admitIntent(records: readonly SolanaIntentRecord[], next: SolanaIntentRecord): void {
  const snap = snapshotIntentRecords(records);
  if (snap.length >= MAX_INTENTS_PER_TRADE) return failLocal('LIMIT_EXCEEDED');
  admitIntentSnapshot(snap, next);
}

/** Check complete pre-retirement history, without changing the ordinary v1 capacity rule. */
export function admitIntentWithoutCapacity(records: readonly SolanaIntentRecord[], next: SolanaIntentRecord): void {
  admitIntentSnapshot(snapshotIntentRecords(records), next);
}
