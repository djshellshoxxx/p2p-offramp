/** Private strict SCHEMA for tiny EVM agreement host control frames (request, ack, closed). Structural parsing only:
 * an ack or closed frame is a structural CLAIM, never authentication, physical settlement or Worker-replacement
 * authority. Request IDs and generations are validated integers; the future adapter owns correlation and replay.
 * Synchronous, stateless, no timers/RNG/crypto/storage/network. Failures are always a fresh fixed CoreSchemaError;
 * foreign errors thrown by hostile meta traps are discarded uninspected. Not exported by any package facade.
 */
import { CoreSchemaError } from './core.ts';
import { MAX_RUNTIME_SEQUENCE } from './runtime.ts';

export type EvmAgreementControlOperation = 'invalidateEvmAgreement' | 'disposeEvmAgreementHost';
export interface EvmAgreementControlRequest {
  readonly version: 1; readonly requestId: number; readonly generation: number;
  readonly operation: EvmAgreementControlOperation; readonly kind: 'control';
}
export type EvmAgreementControlAckResult =
  | Readonly<{ ok: true; value: Readonly<{ held: boolean }> }>
  | Readonly<{ ok: false; error: Readonly<{ code: 'CONFLICT' | 'INVALID_INPUT' }> }>;
export interface EvmAgreementControlAck {
  readonly version: 1; readonly requestId: number; readonly generation: number;
  readonly operation: EvmAgreementControlOperation; readonly kind: 'ack';
  readonly result: EvmAgreementControlAckResult;
}
export interface EvmAgreementHostClosed {
  readonly version: 1; readonly generation: number; readonly kind: 'closed';
  readonly reason: 'TIMEOUT' | 'LIMIT_EXCEEDED' | 'INVALID_INPUT' | 'DISPOSED';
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
const NativeSet = Set;
const setHas = Set.prototype.has;

const OPERATIONS = new NativeSet<string>(['invalidateEvmAgreement', 'disposeEvmAgreementHost']);
const REASONS = new NativeSet<string>(['TIMEOUT', 'LIMIT_EXCEEDED', 'INVALID_INPUT', 'DISPOSED']);
const ACK_CODES = new NativeSet<string>(['CONFLICT', 'INVALID_INPUT']);
const REQ_KEYS = objectFreeze(['version', 'requestId', 'generation', 'operation', 'kind'] as const);
const ACK_KEYS = objectFreeze(['version', 'requestId', 'generation', 'operation', 'kind', 'result'] as const);
const CLOSED_KEYS = objectFreeze(['version', 'generation', 'kind', 'reason'] as const);
const OK_RESULT_KEYS = objectFreeze(['ok', 'value'] as const);
const ERR_RESULT_KEYS = objectFreeze(['ok', 'error'] as const);
const HELD_KEYS = objectFreeze(['held'] as const);
const CODE_KEYS = objectFreeze(['code'] as const);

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
/** Exact-field plain/null-prototype data record; reads own enumerable data values only, never getters. */
function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return fail();
  if (meta(() => isArr(input))) return fail();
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
function operation(v: unknown): EvmAgreementControlOperation {
  if (typeof v !== 'string' || !reflectApply(setHas, OPERATIONS, [v])) return fail();
  return v as EvmAgreementControlOperation;
}

export function parseEvmAgreementControlRequest(input: unknown): Readonly<EvmAgreementControlRequest> {
  const r = exact(input, REQ_KEYS);
  if (r.version !== 1 || r.kind !== 'control') return fail();
  const op = operation(r.operation);
  const requestId = counter(r.requestId, 1), generation = counter(r.generation, 0);
  return objectFreeze({ version: 1 as const, requestId, generation, operation: op, kind: 'control' as const });
}

function ackResult(input: unknown): EvmAgreementControlAckResult {
  if (typeof input !== 'object' || input === null || meta(() => isArr(input))) return fail();
  const ok = meta(() => {
    const d = getDesc(input, 'ok');
    return d && d.enumerable && objectHasOwn(d, 'value') ? d.value : undefined;
  });
  if (ok === true) {
    const r = exact(input, OK_RESULT_KEYS);
    if (r.ok !== true) return fail();
    const v = exact(r.value, HELD_KEYS);
    if (typeof v.held !== 'boolean') return fail();
    return objectFreeze({ ok: true as const, value: objectFreeze({ held: v.held }) });
  }
  if (ok === false) {
    const r = exact(input, ERR_RESULT_KEYS);
    if (r.ok !== false) return fail();
    const e = exact(r.error, CODE_KEYS);
    if (typeof e.code !== 'string' || !reflectApply(setHas, ACK_CODES, [e.code])) return fail();
    return objectFreeze({ ok: false as const, error: objectFreeze({ code: e.code as 'CONFLICT' | 'INVALID_INPUT' }) });
  }
  return fail();
}

export function parseEvmAgreementControlAck(input: unknown): Readonly<EvmAgreementControlAck> {
  const r = exact(input, ACK_KEYS);
  if (r.version !== 1 || r.kind !== 'ack') return fail();
  const op = operation(r.operation);
  const requestId = counter(r.requestId, 1), generation = counter(r.generation, 0);
  return objectFreeze({ version: 1 as const, requestId, generation, operation: op, kind: 'ack' as const, result: ackResult(r.result) });
}

export function parseEvmAgreementHostClosed(input: unknown): Readonly<EvmAgreementHostClosed> {
  const r = exact(input, CLOSED_KEYS);
  if (r.version !== 1 || r.kind !== 'closed') return fail();
  if (typeof r.reason !== 'string' || !reflectApply(setHas, REASONS, [r.reason])) return fail();
  const generation = counter(r.generation, 0);
  return objectFreeze({ version: 1 as const, generation, kind: 'closed' as const,
    reason: r.reason as EvmAgreementHostClosed['reason'] });
}

