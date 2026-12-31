/** Bounded, durable native reservation identities. No wallet, storage or random allocation. */
import type { CoreErrorCode, TradeBinding } from '../../schemas/index.ts';
import { SolanaFailure } from './codec.ts';
import {
  parseSolanaIntent, SOLANA_INTENT_FORMAT, UNKNOWN_ORIGIN, type SolanaIntentRecord,
} from './intent.ts';

export const MAX_INTENTS_PER_TRADE = 32;
/** A new intent needs room for preparation, signature, marker, send result and terminal observation. */
export const MAX_RESERVATION_REVISION = Number.MAX_SAFE_INTEGER - 5;
export interface SolanaReservationRef {
  readonly originProfileId: string; readonly intentId: string; readonly generation: number;
}
export interface SolanaReservationIdentity extends SolanaReservationRef { readonly binding: TradeBinding }
export interface SolanaReservationEntry {
  readonly generation: number; readonly intent: SolanaIntentRecord; readonly replaces: SolanaReservationRef | null;
}
export interface SolanaReservedIntent {
  readonly identity: SolanaReservationIdentity; readonly record: SolanaIntentRecord; readonly revision: number;
}

const NativeArray = Array;
const NativeUint8Array = Uint8Array;
const arrayIsArray = Array.isArray;
const arrayProto = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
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
const solanaFailureProto = SolanaFailure.prototype;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64URL.length; i++) table[B64URL.charCodeAt(i)] = i;
  return table;
})();

const REF_FIELDS = objectFreeze(['originProfileId', 'intentId', 'generation']);
const IDENTITY_FIELDS = objectFreeze(['binding', 'originProfileId', 'intentId', 'generation']);
const BINDING_FIELDS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId']);
const OUTCOME_FIELDS = objectFreeze(['slot', 'err']);
const ENTRY_FIELDS = objectFreeze(['generation', 'intent', 'replaces']);
const INTENT_KEYS = objectFreeze([
  'format', 'intentId', 'binding', 'genesisHash', 'programId', 'programDataSha256', 'escrow', 'action', 'role',
  'feePayer', 'expectedEscrowState', 'message', 'blockhash', 'blockhashSlot', 'lastValidBlockHeight', 'signature',
  'state', 'sendMarkedAt', 'outcome', 'replacementOf', 'originProfileId', 'createdAt', 'updatedAt',
]);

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
  throw err;
}

function isHexLower(input: unknown, length: number): input is string {
  if (typeof input !== 'string' || input.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

function isBindingText(input: unknown, allowColon: boolean): input is string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 256) return false;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) ||
      ch === 46 || ch === 95 || ch === 126 || ch === 45 || (allowColon && ch === 58);
    if (!ok) return false;
  }
  return true;
}

function assertIntentIdLocal(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): string {
  if (typeof input !== 'string' || input.length !== 43) return failLocal(code);
  let last = 0;
  for (let i = 0; i < 43; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return failLocal(code);
    const val = B64URL_MAP[ch]!;
    if (val < 0) return failLocal(code);
    if (i === 42) last = val;
  }
  if ((last & 3) !== 0) return failLocal(code);
  return input;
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

function parseSolanaBindingLocal(input: unknown): TradeBinding {
  const raw = exactDataLocal(input, BINDING_FIELDS, 'INVALID_INPUT');
  if (
    raw.chain !== 'solana' ||
    !isBindingText(raw.networkId, false) ||
    !isBindingText(raw.deploymentId, true) ||
    !isHexLower(raw.tradeId, 64)
  ) {
    return failLocal('INVALID_INPUT');
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'chain', 'solana');
  def(out, 'networkId', raw.networkId);
  def(out, 'deploymentId', raw.deploymentId);
  def(out, 'tradeId', raw.tradeId);
  return objectFreeze(out) as unknown as TradeBinding;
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

function hasTerminalState(state: unknown): boolean {
  return state === 'finalized' || state === 'failed' || state === 'dropped' || state === 'cancelled';
}

export function reservationGeneration(input: unknown): number {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || input < 1) return failLocal('INVALID_INPUT');
  return input;
}

function reference(raw: Record<string, unknown>): SolanaReservationRef {
  if (!isHexLower(raw.originProfileId, 32)) return failLocal('INVALID_INPUT');
  const intentId = assertIntentIdLocal(raw.intentId, 'INVALID_INPUT');
  const generation = reservationGeneration(raw.generation);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'originProfileId', raw.originProfileId);
  def(out, 'intentId', intentId);
  def(out, 'generation', generation);
  return objectFreeze(out) as unknown as SolanaReservationRef;
}

export function parseReservationRef(input: unknown): SolanaReservationRef {
  return reference(exactDataLocal(input, REF_FIELDS, 'INVALID_INPUT'));
}

export function parseReservationIdentity(input: unknown): SolanaReservationIdentity {
  const raw = exactDataLocal(input, IDENTITY_FIELDS, 'INVALID_INPUT');
  const binding = parseSolanaBindingLocal(raw.binding);
  const ref = reference(raw);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'binding', binding);
  def(out, 'originProfileId', ownProp(ref, 'originProfileId'));
  def(out, 'intentId', ownProp(ref, 'intentId'));
  def(out, 'generation', ownProp(ref, 'generation'));
  return objectFreeze(out) as unknown as SolanaReservationIdentity;
}

export function reservationRef(identity: SolanaReservationIdentity): SolanaReservationRef {
  const copy = parseReservationIdentity(identity);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'originProfileId', ownProp(copy, 'originProfileId'));
  def(out, 'intentId', ownProp(copy, 'intentId'));
  def(out, 'generation', ownProp(copy, 'generation'));
  return objectFreeze(out) as unknown as SolanaReservationRef;
}

export function identityFromEntry(entry: SolanaReservationEntry): SolanaReservationIdentity {
  try {
    if (typeof entry !== 'object' || entry === null) return failLocal('INVALID_INPUT');
    const intent = ownProp(entry, 'intent');
    if (typeof intent !== 'object' || intent === null) return failLocal('INVALID_INPUT');
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'binding', ownProp(intent, 'binding'));
    def(out, 'originProfileId', ownProp(intent, 'originProfileId'));
    def(out, 'intentId', ownProp(intent, 'intentId'));
    def(out, 'generation', ownProp(entry, 'generation'));
    return objectFreeze(out) as unknown as SolanaReservationIdentity;
  } catch { return failLocal('INVALID_INPUT'); }
}

export const sameReservationRef = (a: SolanaReservationRef, b: SolanaReservationRef): boolean => {
  try {
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
    const ag = ownProp(a, 'generation');
    const ai = ownProp(a, 'intentId');
    const ap = ownProp(a, 'originProfileId');
    return typeof ag === 'number' && ag === ownProp(b, 'generation') &&
      typeof ai === 'string' && ai === ownProp(b, 'intentId') &&
      typeof ap === 'string' && ap === ownProp(b, 'originProfileId');
  } catch { return false; }
};

export const sameReservationIdentity = (
  a: SolanaReservationIdentity | null | undefined, b: SolanaReservationIdentity | null | undefined,
): boolean => {
  try {
    if (a == null || b == null) return a == null && b == null;
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    return sameBindingLocal(ownProp(a, 'binding'), ownProp(b, 'binding')) && sameReservationRef(a, b);
  } catch { return false; }
};

export const intentOrder = (a: SolanaIntentRecord, b: SolanaIntentRecord): number => {
  const ai = ownProp(a, 'intentId') as string;
  const bi = ownProp(b, 'intentId') as string;
  return ai < bi ? -1 : ai > bi ? 1 : 0;
};

const actionOrder = (a: SolanaIntentRecord, b: SolanaIntentRecord): number =>
  (ownProp(a, 'createdAt') as number) - (ownProp(b, 'createdAt') as number) || intentOrder(a, b);

/** Inspect an array's exact dense length without triggering length getters or accepting subclasses/extra keys. */
export function arrayLength(input: unknown, max: number): number {
  if (typeof max !== 'number' || !numberIsSafeInteger(max) || max < 0) return failLocal('INTEGRITY_FAILURE');
  try {
    if (typeof input !== 'object' || input === null || !arrayIsArray(input) ||
        objectGetPrototypeOf(input) !== arrayProto) {
      return failLocal('INTEGRITY_FAILURE');
    }
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    if (
      !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
      !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > max
    ) {
      return failLocal('INTEGRITY_FAILURE');
    }
    const len = lenDesc.value;
    const keys = reflectOwnKeys(input);
    if (keys.length !== len + 1) return failLocal('INTEGRITY_FAILURE');
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || (k !== 'length' && !isCanonicalIndexBelow(k, len))) {
        return failLocal('INTEGRITY_FAILURE');
      }
    }
    return len;
  } catch {
    return failLocal('INTEGRITY_FAILURE');
  }
}

/** Parse wrappers and the complete predecessor graph; migration generations need not be chronological. */
export function parseReservationEntries(
  input: unknown, binding: TradeBinding, revision: number,
): readonly SolanaReservationEntry[] {
  const length = arrayLength(input, MAX_INTENTS_PER_TRADE);
  if (typeof revision !== 'number' || !numberIsSafeInteger(revision) || revision < 1 ||
      (length === 0 && revision !== 1)) {
    return failLocal('INTEGRITY_FAILURE');
  }
  const entries = new NativeArray<SolanaReservationEntry>(length);
  const generations = objectCreate(null) as Record<string, true>;
  let nonTerminalCount = 0;
  for (let index = 0; index < length; index++) {
    let field: PropertyDescriptor | undefined;
    try { field = objectGetOwnPropertyDescriptor(input as object, index); } catch {
      return failLocal('INTEGRITY_FAILURE');
    }
    if (!isOwnEnumData(field)) return failLocal('INTEGRITY_FAILURE');
    const raw = exactDataLocal(field.value, ENTRY_FIELDS, 'INTEGRITY_FAILURE');
    let generation: number;
    let replaces: SolanaReservationRef | null;
    try {
      generation = reservationGeneration(raw.generation);
      replaces = raw.replaces === null ? null : parseReservationRef(raw.replaces);
    } catch { return failLocal('INTEGRITY_FAILURE'); }
    const rawIntent = exactDataLocal(raw.intent, INTENT_KEYS, 'INTEGRITY_FAILURE');
    if (rawIntent.format !== SOLANA_INTENT_FORMAT) return failLocal('UNSUPPORTED_VERSION');
    const cleanBinding = exactDataLocal(rawIntent.binding, BINDING_FIELDS, 'INTEGRITY_FAILURE');
    const cleanOutcome = rawIntent.outcome === null
      ? null
      : exactDataLocal(rawIntent.outcome, OUTCOME_FIELDS, 'INTEGRITY_FAILURE');
    const cleanIntent = objectCreate(null) as Record<string, unknown>;
    for (let kIdx = 0; kIdx < INTENT_KEYS.length; kIdx++) {
      const k = INTENT_KEYS[kIdx]!;
      def(cleanIntent, k, k === 'binding' ? cleanBinding : k === 'outcome' ? cleanOutcome : rawIntent[k]);
    }
    let intent: SolanaIntentRecord;
    try { intent = parseSolanaIntent(cleanIntent); } catch { return failLocal('INTEGRITY_FAILURE'); }
    const genKey = '' + generation;
    const intentRepl = ownProp(intent, 'replacementOf');
    if (
      generation > revision || generations[genKey] === true || !sameBindingLocal(ownProp(intent, 'binding'), binding) ||
      (index > 0 && intentOrder(ownProp(entries[index - 1]!, 'intent') as SolanaIntentRecord, intent) >= 0) ||
      (intentRepl === null) !== (replaces === null) ||
      (replaces !== null && ownProp(replaces, 'intentId') !== intentRepl)
    ) {
      return failLocal('INTEGRITY_FAILURE');
    }
    if (!hasTerminalState(ownProp(intent, 'state'))) {
      nonTerminalCount++;
      if (nonTerminalCount > 1) return failLocal('INTEGRITY_FAILURE');
    }
    generations[genKey] = true;
    const entryObj = objectCreate(objectProto) as Record<string, unknown>;
    def(entryObj, 'generation', generation);
    def(entryObj, 'intent', intent);
    def(entryObj, 'replaces', replaces);
    def(entries, index, objectFreeze(entryObj) as unknown as SolanaReservationEntry);
  }
  const predecessors = objectCreate(null) as Record<string, number>;
  const successors = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < length; i++) {
    const entry = entries[i]!;
    const repl = ownProp(entry, 'replaces') as SolanaReservationRef | null;
    if (repl === null) continue;
    let original: SolanaReservationEntry | null = null;
    for (let j = 0; j < length; j++) {
      const candidate = entries[j]!;
      if (sameReservationRef(identityFromEntry(candidate), repl)) { original = candidate; break; }
    }
    if (original === null) return failLocal('INTEGRITY_FAILURE');
    const origIntent = ownProp(original, 'intent') as SolanaIntentRecord;
    const curIntent = ownProp(entry, 'intent') as SolanaIntentRecord;
    const origGen = ownProp(original, 'generation') as number;
    const origKey = '' + origGen;
    if (
      ownProp(origIntent, 'state') !== 'dropped' ||
      ownProp(origIntent, 'action') !== ownProp(curIntent, 'action') ||
      successors[origKey] === true
    ) {
      return failLocal('INTEGRITY_FAILURE');
    }
    predecessors['' + (ownProp(entry, 'generation') as number)] = origGen;
    successors[origKey] = true;
  }
  for (let i = 0; i < length; i++) {
    const visited = objectCreate(null) as Record<string, true>;
    let generation: number | undefined = ownProp(entries[i]!, 'generation') as number;
    while (generation !== undefined) {
      const gKey: string = '' + generation;
      if (visited[gKey] === true) return failLocal('INTEGRITY_FAILURE');
      visited[gKey] = true;
      generation = predecessors[gKey];
    }
  }
  return objectFreeze(entries);
}

function snapshotEntries(entries: unknown): readonly SolanaReservationEntry[] | null {
  try {
    const len = arrayLength(entries, MAX_INTENTS_PER_TRADE);
    const snap = new NativeArray<SolanaReservationEntry>(len);
    for (let i = 0; i < len; i++) {
      const desc = objectGetOwnPropertyDescriptor(entries as object, i);
      if (!isOwnEnumData(desc) || typeof desc.value !== 'object' || desc.value === null) return null;
      def(snap, i, desc.value);
    }
    return snap;
  } catch { return null; }
}

function isEligibleInSnapshot(
  snap: readonly SolanaReservationEntry[], entry: SolanaReservationEntry, profileId: string,
): boolean {
  try {
    if (typeof entry !== 'object' || entry === null) return false;
    if (!isHexLower(profileId, 32) || profileId === UNKNOWN_ORIGIN) return false;
    let member = false;
    for (let i = 0; i < snap.length; i++) {
      if (snap[i] === entry) { member = true; break; }
    }
    if (!member) return false;
    const record = ownProp(entry, 'intent');
    if (typeof record !== 'object' || record === null) return false;
    if (
      ownProp(record, 'originProfileId') !== profileId ||
      ownProp(record, 'state') !== 'cancelled' ||
      ownProp(record, 'signature') !== null ||
      ownProp(record, 'sendMarkedAt') !== null ||
      ownProp(record, 'outcome') !== null ||
      ownProp(record, 'replacementOf') !== null ||
      ownProp(entry, 'replaces') !== null
    ) {
      return false;
    }
    const targetId = ownProp(record, 'intentId');
    const targetAction = ownProp(record, 'action');
    let latest: SolanaIntentRecord | null = null;
    for (let i = 0; i < snap.length; i++) {
      const candidate = snap[i]!;
      const candIntent = ownProp(candidate, 'intent') as SolanaIntentRecord | undefined;
      if (typeof candIntent !== 'object' || candIntent === null) return false;
      const candReplaces = ownProp(candidate, 'replaces');
      if (
        ownProp(candIntent, 'replacementOf') === targetId ||
        (typeof candReplaces === 'object' && candReplaces !== null && ownProp(candReplaces, 'intentId') === targetId)
      ) {
        return false;
      }
      if (ownProp(candIntent, 'action') === targetAction) {
        if (latest === null || actionOrder(candIntent, latest) > 0) latest = candIntent;
      }
    }
    return latest !== record;
  } catch { return false; }
}

/** Preserve all four action heads as well as every signed, uncertain, foreign or linked record. */
export function eligibleForRetirement(
  entries: readonly SolanaReservationEntry[], entry: SolanaReservationEntry, profileId: string,
): boolean {
  const snap = snapshotEntries(entries);
  if (snap === null) return false;
  return isEligibleInSnapshot(snap, entry, profileId);
}

export function selectRetirementCandidate(
  entries: readonly SolanaReservationEntry[], profileId: string,
): SolanaReservationRef | null {
  const snap = snapshotEntries(entries);
  if (snap === null || snap.length !== MAX_INTENTS_PER_TRADE) return null;
  try {
    let chosen: SolanaReservationEntry | null = null;
    for (let i = 0; i < snap.length; i++) {
      const entry = snap[i]!;
      if (!isEligibleInSnapshot(snap, entry, profileId)) continue;
      if (
        chosen === null ||
        actionOrder(
          ownProp(entry, 'intent') as SolanaIntentRecord,
          ownProp(chosen, 'intent') as SolanaIntentRecord,
        ) < 0
      ) {
        chosen = entry;
      }
    }
    return chosen ? reservationRef(identityFromEntry(chosen)) : null;
  } catch { return null; }
}
