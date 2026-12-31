/** Private strict request/reply SCHEMA for the in-memory EVM agreement consistency check. Structural parsing only:
 * it proves no signature, payment, chain state, trust or funding, and carries no authority. Header IDs are data;
 * the future host owns current request/generation, cancellation and job state. Synchronous, stateless, no timers.
 * Fixed outer arity (5 request / 6 reply fields); the body is delegated unchanged to parseEvmAgreementInput after the
 * whole header is accepted. Failures carry only a fixed core code, never foreign error objects or messages.
 * Caller must wipe the returned owned signature bytes. Not exported by any package facade.
 */
import { CoreSchemaError, type CoreErrorCode } from './core.ts';
import { MAX_RUNTIME_SEQUENCE } from './runtime.ts';
import { parseEvmAgreementInput, type EvmAgreementInputSnapshot } from './evm-agreement-input.ts';

export type EvmAgreementFailureCode = CoreErrorCode | 'BUSY';
export interface EvmAgreementCheckRequest {
  readonly version: 1; readonly requestId: number; readonly generation: number;
  readonly operation: 'checkEvmAgreement'; readonly input: Readonly<EvmAgreementInputSnapshot>;
}
export interface EvmAgreementCheckValue {
  readonly testOnly: true; readonly economicPreparationAllowed: false; readonly termsHash: string;
  readonly accounts: Readonly<{ readonly seller: string; readonly buyer: string }>;
}
export type EvmAgreementCheckResult =
  | Readonly<{ ok: true; value: Readonly<EvmAgreementCheckValue> }>
  | Readonly<{ ok: false; error: Readonly<{ code: EvmAgreementFailureCode }> }>;
export interface EvmAgreementCheckReply {
  readonly version: 1; readonly requestId: number; readonly generation: number;
  readonly operation: 'checkEvmAgreement'; readonly kind: 'response'; readonly result: EvmAgreementCheckResult;
}

const ownKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const getDesc = Object.getOwnPropertyDescriptor;
const getProto = Object.getPrototypeOf;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectProto = Object.prototype;
const isArr = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const strCharCodeAt = String.prototype.charCodeAt;
const NativeSet = Set;
const setHas = Set.prototype.has;

const FAILURE_CODES = new NativeSet<string>(['INVALID_INPUT', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_PROVIDER', 'WRONG_CHAIN', 'UNAUTHORIZED',
  'USER_REJECTED', 'LOCKED', 'CONFLICT', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'LIMIT_EXCEEDED', 'INTEGRITY_FAILURE',
  'BROADCAST_UNKNOWN', 'EXPIRED', 'BUSY']);
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const REQ_KEYS = objectFreeze(['version', 'requestId', 'generation', 'operation', 'input'] as const);
const REP_KEYS = objectFreeze(['version', 'requestId', 'generation', 'operation', 'kind', 'result'] as const);
const OK_RESULT_KEYS = objectFreeze(['ok', 'value'] as const);
const ERR_RESULT_KEYS = objectFreeze(['ok', 'error'] as const);
const VALUE_KEYS = objectFreeze(['testOnly', 'economicPreparationAllowed', 'termsHash', 'accounts'] as const);
const ACCOUNTS_KEYS = objectFreeze(['seller', 'buyer'] as const);
const ERROR_KEYS = objectFreeze(['code'] as const);

const fail = (): never => { throw new CoreSchemaError('INVALID_INPUT'); };
/** Untrusted meta-operation boundary: whatever a hostile trap throws is discarded uninspected. */
function meta<T>(read: () => T): T {
  try { return read(); } catch { return fail(); }
}
function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}
function isLowerHexChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}
function isHex64(v: unknown): v is string {
  if (typeof v !== 'string' || v.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    if (!isLowerHexChar(reflectApply(strCharCodeAt, v, [i]))) return false;
  }
  return true;
}
function isNonZeroAddr(v: unknown): v is string {
  if (typeof v !== 'string' || v.length !== 42 || v === ZERO_ADDR) return false;
  if (reflectApply(strCharCodeAt, v, [0]) !== 0x30 || reflectApply(strCharCodeAt, v, [1]) !== 0x78) return false;
  for (let i = 2; i < 42; i++) {
    if (!isLowerHexChar(reflectApply(strCharCodeAt, v, [i]))) return false;
  }
  return true;
}
/** Exact-field plain/null-prototype data record. Returns the own data values only (no copy of nested graphs). */
function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return fail();
  const arr = meta(() => isArr(input));
  if (arr) return fail();
  const proto = meta(() => getProto(input));
  if (proto !== objectProto && proto !== null) return fail();
  const actual = meta(() => ownKeys(input));
  if (actual.length !== keys.length) return fail();
  for (let i = 0; i < actual.length; i++) {
    const k = actual[i];
    if (typeof k !== 'string' || !hasKey(keys, k)) return fail();
  }
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const d = meta(() => getDesc(input, key));
    if (!d || !d.enumerable || !objectHasOwn(d, 'value')) return fail();
    out[key] = d.value;
  }
  return out;
}
function counter(v: unknown, min: number): number {
  if (typeof v !== 'number' || !numberIsSafeInteger(v) || v < min || v > MAX_RUNTIME_SEQUENCE || objectIs(v, -0)) return fail();
  return v;
}

/** Header (version/ids/operation) is fully validated BEFORE the body is read, copied or parsed. */
export function parseEvmAgreementCheckRequest(input: unknown): Readonly<EvmAgreementCheckRequest> {
  const r = exact(input, REQ_KEYS);
  if (r.version !== 1 || r.operation !== 'checkEvmAgreement') return fail();
  const requestId = counter(r.requestId, 1), generation = counter(r.generation, 0);
  const snapshot = parseEvmAgreementInput(r.input);
  return objectFreeze({ version: 1 as const, requestId, generation, operation: 'checkEvmAgreement' as const, input: snapshot });
}

function failureCode(v: unknown): EvmAgreementFailureCode {
  if (typeof v !== 'string' || !reflectApply(setHas, FAILURE_CODES, [v])) return fail();
  return v as EvmAgreementFailureCode;
}
function result(input: unknown): EvmAgreementCheckResult {
  if (typeof input !== 'object' || input === null || meta(() => isArr(input))) return fail();
  const ok = meta(() => {
    const d = getDesc(input, 'ok');
    return d && d.enumerable && objectHasOwn(d, 'value') ? d.value : undefined;
  });
  if (ok === true) {
    const r = exact(input, OK_RESULT_KEYS);
    if (r.ok !== true) return fail();
    const v = exact(r.value, VALUE_KEYS);
    if (v.testOnly !== true || v.economicPreparationAllowed !== false) return fail();
    if (!isHex64(v.termsHash)) return fail();
    const a = exact(v.accounts, ACCOUNTS_KEYS);
    const seller = a.seller, buyer = a.buyer;
    if (!isNonZeroAddr(seller) || !isNonZeroAddr(buyer) || seller === buyer) return fail();
    return objectFreeze({ ok: true as const, value: objectFreeze({ testOnly: true as const, economicPreparationAllowed: false as const,
      termsHash: v.termsHash, accounts: objectFreeze({ seller, buyer }) }) });
  }
  if (ok === false) {
    const r = exact(input, ERR_RESULT_KEYS);
    if (r.ok !== false) return fail();
    const e = exact(r.error, ERROR_KEYS);
    return objectFreeze({ ok: false as const, error: objectFreeze({ code: failureCode(e.code) }) });
  }
  return fail();
}

export function parseEvmAgreementCheckReply(input: unknown): Readonly<EvmAgreementCheckReply> {
  const r = exact(input, REP_KEYS);
  if (r.version !== 1 || r.operation !== 'checkEvmAgreement' || r.kind !== 'response') return fail();
  const requestId = counter(r.requestId, 1), generation = counter(r.generation, 0);
  return objectFreeze({ version: 1 as const, requestId, generation, operation: 'checkEvmAgreement' as const,
    kind: 'response' as const, result: result(r.result) });
}

