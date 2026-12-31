/**
 * Funding and settlement windows against a finalized chain time (`live.timestampSeconds`). The finalized
 * Clock lags the tip, so an open window is necessary but not sufficient. Neither helper reads a wall clock.
 */
import type { CoreError, CoreResult } from '../../schemas/index.ts';
import { U64_MAX } from './codec.ts';

const MAX_SUBMIT_MARGIN = 3600n;
const MAX_RELEASE_MARGIN = 604_800n;
const MIN_ESCROW_DURATION = 1800n;
const MAX_ESCROW_DURATION = 604_800n;
type FundingWindow = 'open' | 'acceptance-expired' | 'deadline-out-of-range';

const NativeUint8Array = Uint8Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const objectProto = Object.prototype;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const nativeCrypto = globalThis.crypto;
const cryptoGetRandomValues = nativeCrypto ? nativeCrypto.getRandomValues : undefined;
const HEX = '0123456789abcdef';
let diagnosticSequence = 0n;

function def(target: object, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function createOperationIdLocal(): string {
  const bytes = new NativeUint8Array(16);
  try {
    if (cryptoGetRandomValues === undefined) throw 0;
    reflectApply(cryptoGetRandomValues, nativeCrypto, [bytes]);
    let out = '';
    for (let i = 0; i < 16; i++) {
      const b = bytes[i]!;
      out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
    }
    return out;
  } catch {
    diagnosticSequence = (diagnosticSequence + 1n) & U64_MAX;
    let tail = '';
    for (let shift = 60n; shift >= 0n; shift -= 4n) {
      tail += HEX[NativeNumber((diagnosticSequence >> shift) & 0x0fn)]!;
    }
    return '0000000000000000' + tail;
  } finally {
    for (let i = 0; i < 16; i++) bytes[i] = 0;
  }
}

function okResult<T>(value: T): CoreResult<T> {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', value);
  return out as unknown as CoreResult<T>;
}

function invalid(): CoreResult<never> {
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', 'INVALID_INPUT');
  def(err, 'retryable', false);
  def(err, 'action', 'edit-input');
  def(err, 'correlationId', createOperationIdLocal());
  def(err, 'messageKey', 'core.error.invalid_input');
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', objectFreeze(err) as unknown as CoreError);
  return out as unknown as CoreResult<never>;
}

/** Canonical u64 decimal string: 1..20 ASCII digits, no sign, no leading zero, <= 2^64 - 1. */
function parseU64(input: unknown): bigint | null {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return null;
  if (input.length > 1 && (reflectApply(stringCharCodeAt, input, [0]) as number) === 48) return null;
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return null;
    value = value * 10n + NativeBigInt(ch - 48);
  }
  return value <= U64_MAX ? value : null;
}

function parseMargin(input: unknown, maximum: bigint): bigint | null {
  const value = parseU64(input);
  return value !== null && value <= maximum ? value : null;
}

/** Program error 6004 (AcceptanceExpired) or 6005 (DeadlineOutOfRange) at one chain time, else open. */
function fundingAt(acceptBefore: bigint, expiry: bigint, chainTime: bigint): FundingWindow {
  if (chainTime > U64_MAX || chainTime >= acceptBefore) return 'acceptance-expired';
  if (expiry < chainTime + MIN_ESCROW_DURATION || expiry - chainTime > MAX_ESCROW_DURATION) {
    return 'deadline-out-of-range';
  }
  return 'open';
}

/**
 * Open only if funding would pass at both `chainTime` and `chainTime + submitMargin`. The feasible chain times
 * form one interval (t < acceptBefore, expiry - 604800 <= t <= expiry - 1800), so the two endpoints suffice.
 */
export function fundingWindow(
  acceptBefore: string, expiry: string, chainTime: string, submitMargin: string,
): CoreResult<FundingWindow> {
  const accept = parseU64(acceptBefore);
  const end = parseU64(expiry);
  const now = parseU64(chainTime);
  const slack = parseMargin(submitMargin, MAX_SUBMIT_MARGIN);
  if (accept === null || end === null || now === null || slack === null) return invalid();
  const first = fundingAt(accept, end, now);
  return okResult(first !== 'open' ? first : fundingAt(accept, end, now + slack));
}

/** Program rules: release needs now < deadline (kept `releaseMargin` clear); refund needs now >= deadline. */
export function settlementWindow(
  deadline: string, chainTime: string, releaseMargin: string,
): CoreResult<{ readonly releaseOpen: boolean; readonly refundOpen: boolean }> {
  const end = parseU64(deadline);
  const now = parseU64(chainTime);
  const slack = parseMargin(releaseMargin, MAX_RELEASE_MARGIN);
  if (end === null || now === null || slack === null) return invalid();
  const body = objectCreate(objectProto) as Record<string, unknown>;
  def(body, 'releaseOpen', now + slack < end);
  def(body, 'refundOpen', now >= end);
  return okResult(objectFreeze(body) as unknown as { readonly releaseOpen: boolean; readonly refundOpen: boolean });
}
