import { failed } from './data.ts';
import type { CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';

const NativeNumber = Number;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const HEX_DIGITS = '0123456789abcdef';
const FALLBACK_ACTIONS: Readonly<Record<CoreErrorCode, RecoveryAction>> = objectFreeze({
  INVALID_INPUT: 'edit-input',
  UNSUPPORTED_VERSION: 'export',
  UNSUPPORTED_PROVIDER: 'change-provider',
  WRONG_CHAIN: 'reconnect',
  UNAUTHORIZED: 'reconnect',
  USER_REJECTED: 'none',
  LOCKED: 'unlock',
  CONFLICT: 'reload',
  UNAVAILABLE: 'change-provider',
  TIMEOUT: 'change-provider',
  CANCELLED: 'none',
  LIMIT_EXCEEDED: 'none',
  INTEGRITY_FAILURE: 'change-provider',
  BROADCAST_UNKNOWN: 'reconcile',
  EXPIRED: 'edit-input',
});
const FALLBACK_MESSAGE_KEYS: Readonly<Record<CoreErrorCode, string>> = objectFreeze({
  INVALID_INPUT: 'core.error.invalid_input',
  UNSUPPORTED_VERSION: 'core.error.unsupported_version',
  UNSUPPORTED_PROVIDER: 'core.error.unsupported_provider',
  WRONG_CHAIN: 'core.error.wrong_chain',
  UNAUTHORIZED: 'core.error.unauthorized',
  USER_REJECTED: 'core.error.user_rejected',
  LOCKED: 'core.error.locked',
  CONFLICT: 'core.error.conflict',
  UNAVAILABLE: 'core.error.unavailable',
  TIMEOUT: 'core.error.timeout',
  CANCELLED: 'core.error.cancelled',
  LIMIT_EXCEEDED: 'core.error.limit_exceeded',
  INTEGRITY_FAILURE: 'core.error.integrity_failure',
  BROADCAST_UNKNOWN: 'core.error.broadcast_unknown',
  EXPIRED: 'core.error.expired',
});

let fallbackSeq = 0n;
function fallbackCorrelationId(): string {
  fallbackSeq = (fallbackSeq + 1n) & 0xffffffffffffffffn;
  let hex = '0000000000000000';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    const nibble = NativeNumber((fallbackSeq >> shift) & 0xfn);
    hex += reflectApply(stringSlice, HEX_DIGITS, [nibble, nibble + 1]) as string;
  }
  return hex;
}

function isHex32(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function extractCorrelationId(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  try {
    const errDesc = objectGetOwnPropertyDescriptor(result, 'error');
    if (!errDesc || !objectHasOwn(errDesc, 'value')) return null;
    const err = errDesc.value;
    if (typeof err !== 'object' || err === null) return null;
    const idDesc = objectGetOwnPropertyDescriptor(err, 'correlationId');
    if (!idDesc || !objectHasOwn(idDesc, 'value')) return null;
    return isHex32(idDesc.value) ? idDesc.value : null;
  } catch {
    return null;
  }
}

function safeFailed(code: CoreErrorCode): CoreResult<never> {
  let correlationId: string | null = null;
  try {
    correlationId = extractCorrelationId(failed(code));
  } catch { /* Fall back to monotonic correlation id. */ }
  return objectFreeze({
    ok: false as const,
    error: objectFreeze({
      code,
      retryable: code === 'TIMEOUT' || code === 'UNAVAILABLE',
      action: FALLBACK_ACTIONS[code],
      correlationId: correlationId ?? fallbackCorrelationId(),
      messageKey: FALLBACK_MESSAGE_KEYS[code],
    }),
  });
}

export const G29_BUDGET = objectFreeze({
  maxWitnessBytes: 1_048_576,
  maxProofBytes: 2_097_152,
  maxWorkerLinearMemoryBytes: 268_435_456,
  wallTimeMs: 120_000,
  heartbeatMs: 15_000,
  maxActiveJobsPerTab: 1,
  maxQueuedJobs: 0,
  maxNetworkBytes: 8_388_608,
  maxMessages: 256,
} as const);

export interface ResourceBudget {
  readonly maxWitnessBytes: number;
  readonly maxProofBytes: number;
  readonly wallTimeMs: number;
  readonly heartbeatMs: number;
  readonly maxMessages: number;
}

const BUDGET_KEYS = objectFreeze(['maxWitnessBytes', 'maxProofBytes', 'wallTimeMs', 'heartbeatMs', 'maxMessages'] as const);
type BudgetKey = typeof BUDGET_KEYS[number];

function isBudgetKey(key: string | symbol): key is BudgetKey {
  if (typeof key !== 'string') return false;
  for (let i = 0; i < BUDGET_KEYS.length; i++) {
    if (BUDGET_KEYS[i] === key) return true;
  }
  return false;
}

function strictBudgetRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== 'object' || input === null) return null;
  try {
    const proto = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return null;
    const keys = reflectOwnKeys(input);
    if (keys.length > BUDGET_KEYS.length) return null;
    for (let i = 0; i < keys.length; i++) {
      if (!isBudgetKey(keys[i]!)) return null;
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < BUDGET_KEYS.length; i++) {
      const key = BUDGET_KEYS[i]!;
      const d = objectGetOwnPropertyDescriptor(input, key);
      if (!d) continue;
      if (!objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return null;
      out[key] = d.value;
    }
    return out;
  } catch {
    return null;
  }
}

function strictCounter(input: unknown, maximum: number): number | null {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || objectIs(input, -0) || input < 0 || input > maximum) {
    return null;
  }
  return input;
}

export function parseBudget(input: unknown = undefined): CoreResult<Readonly<ResourceBudget>> {
  const raw = input === undefined ? (objectCreate(null) as Record<string, unknown>) : strictBudgetRecord(input);
  if (raw === null) return safeFailed('INVALID_INPUT');

  const take = (key: BudgetKey, fallback: number, maximum: number): number | null =>
    objectHasOwn(raw, key) ? strictCounter(raw[key], maximum) : fallback;

  const wallTimeMs = take('wallTimeMs', G29_BUDGET.wallTimeMs, G29_BUDGET.wallTimeMs);
  if (wallTimeMs === null || wallTimeMs === 0) return safeFailed('INVALID_INPUT');

  const defaultHeartbeat = wallTimeMs < G29_BUDGET.heartbeatMs ? wallTimeMs : G29_BUDGET.heartbeatMs;
  const heartbeatMs = take('heartbeatMs', defaultHeartbeat, G29_BUDGET.heartbeatMs);
  if (heartbeatMs === null || heartbeatMs === 0 || heartbeatMs > wallTimeMs) return safeFailed('INVALID_INPUT');

  const maxMessages = take('maxMessages', G29_BUDGET.maxMessages, G29_BUDGET.maxMessages);
  if (maxMessages === null || maxMessages === 0) return safeFailed('INVALID_INPUT');

  const maxWitnessBytes = take('maxWitnessBytes', G29_BUDGET.maxWitnessBytes, G29_BUDGET.maxWitnessBytes);
  if (maxWitnessBytes === null) return safeFailed('INVALID_INPUT');

  const maxProofBytes = take('maxProofBytes', G29_BUDGET.maxProofBytes, G29_BUDGET.maxProofBytes);
  if (maxProofBytes === null) return safeFailed('INVALID_INPUT');

  return objectFreeze({
    ok: true as const,
    value: objectFreeze({ maxWitnessBytes, maxProofBytes, wallTimeMs, heartbeatMs, maxMessages }),
  });
}
