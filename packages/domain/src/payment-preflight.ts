/** Private fixture evaluator for the existing funded-trade payment-guidance contract.
 * Decoded values, finality, identity and clock provenance are fixture assertions, never authentication.
 * Expected hash/term consistency and acceptance signatures require separate verification.
 * No RPC/ABI decoder, registry approval, app export, wallet or submission capability exists here.
 */
import { CoreSchemaError, type TradeBinding, type CoreResult, type CoreErrorCode } from '../../schemas/index.ts';
import { DISPLAY_MAX_AGE_MS } from './authority.ts';
import { createCoreError, createOperationId, normalizeError } from './errors.ts';

export const PAYMENT_GUIDANCE_BUFFER_SECONDS = 900n;
const NativeBigInt = BigInt;
const bigIntToString = NativeBigInt.prototype.toString;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const numberMaxSafeInteger = Number.MAX_SAFE_INTEGER;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCharCode = String.fromCharCode;

const U64 = (1n << 64n) - 1n, U256 = (1n << 256n) - 1n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ROOT_FIELDS = objectFreeze(['expected', 'observation', 'timing'] as const);
const BINDING_FIELDS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId'] as const);
const CHAIN_CHOICES = objectFreeze(['evm', 'solana'] as const);
const TRADE_FIELDS = objectFreeze(['termsHash', 'seller', 'buyer', 'asset', 'amountBaseUnits', 'expiry'] as const);
const EXPECTED_FIELDS = objectFreeze(['binding', 'chainId', 'verifyingContract', 'termsHash', 'seller', 'buyer', 'asset', 'amountBaseUnits', 'expiry'] as const);
const TIMING_FIELDS = objectFreeze(['readStartedMonotonicMs', 'nowMonotonicMs', 'readGeneration', 'currentGeneration'] as const);
const OBSERVATION_FIELDS = objectFreeze(['binding', 'chainId', 'verifyingContract', 'anchor', 'chainTime', 'finality', 'chainHealth', 'state', 'trade'] as const);
const ANCHOR_FIELDS = objectFreeze(['hash', 'height'] as const);
const CHAIN_TIME_FIELDS = objectFreeze(['anchorHash', 'anchorHeight', 'seconds'] as const);
const FINALITY_CHOICES = objectFreeze(['pending', 'confirmed', 'finalized'] as const);
const HEALTH_CHOICES = objectFreeze(['loading', 'fresh', 'stale', 'unavailable', 'reorged'] as const);
const STATE_CHOICES = objectFreeze(['absent', 'funded', 'released', 'refunded'] as const);

interface TradeTerms { readonly termsHash: string; readonly seller: string; readonly buyer: string; readonly asset: string; readonly amountBaseUnits: string; readonly expiry: string; }
export interface FixturePaymentPreflight {
  readonly evidence: 'fixture-only'; readonly economicPreparationAllowed: false;
  readonly binding: TradeBinding; readonly termsHash: string; readonly finalizedAnchor: string;
  readonly checkedChainTime: string; readonly expiry: string; readonly remainingSeconds: string;
  readonly decision: 'allow-guidance' | 'block';
  readonly reason: 'ok' | 'unfunded' | 'stale' | 'mismatch' | 'near-expiry' | 'unknown';
}
const invalid = (): never => { throw new CoreSchemaError(); };

function hasField(fields: readonly string[], candidate: string): boolean {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] === candidate) return true;
  }
  return false;
}

function exactDataObject(input: unknown, fields: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return invalid();
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) return invalid();
    const ownKeys = reflectOwnKeys(input);
    if (ownKeys.length !== fields.length) return invalid();
    for (let i = 0; i < ownKeys.length; i++) {
      const key = ownKeys[i];
      if (typeof key !== 'string' || !hasField(fields, key)) return invalid();
    }
    const out = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, field);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return invalid();
      const desc = objectCreate(null) as PropertyDescriptor;
      desc.value = descriptor.value;
      desc.writable = true;
      desc.enumerable = true;
      desc.configurable = true;
      objectDefineProperty(out, field, desc);
    }
    return out;
  } catch { return invalid(); }
}

function bindingText(input: unknown): string {
  if (typeof input !== 'string') return invalid();
  if (input.length > 256) throw new CoreSchemaError('LIMIT_EXCEEDED');
  if (input.length === 0) return invalid();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
      c === 45 || c === 46 || c === 58 || c === 95 || c === 126; // . _ : ~ -
    if (!ok) return invalid();
  }
  return input;
}

function parseBinding(input: unknown): TradeBinding {
  const raw = exactDataObject(input, BINDING_FIELDS);
  return objectFreeze({
    chain: choice(raw.chain, CHAIN_CHOICES),
    networkId: bindingText(raw.networkId),
    deploymentId: bindingText(raw.deploymentId),
    tradeId: bindingText(raw.tradeId),
  });
}

function sameTradeBinding(a: TradeBinding, b: TradeBinding): boolean {
  return a.chain === b.chain && a.networkId === b.networkId && a.deploymentId === b.deploymentId && a.tradeId === b.tradeId;
}

function unsigned(input: unknown, maximum: bigint, positive = false): string {
  if (typeof input !== 'string') return invalid();
  if (input.length > 78) throw new CoreSchemaError('LIMIT_EXCEEDED');
  if (input.length === 0) return invalid();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (input.length === 1) {
    if (first < 48 || first > 57) return invalid();
  } else {
    if (first < 49 || first > 57) return invalid();
    for (let i = 1; i < input.length; i++) {
      const c = reflectApply(stringCharCodeAt, input, [i]) as number;
      if (c < 48 || c > 57) return invalid();
    }
  }
  const value = NativeBigInt(input);
  if (value > maximum || (positive && value === 0n)) return invalid();
  return input;
}

function hex(input: unknown, bytes: number, prefix = true): string {
  if (typeof input !== 'string') return invalid();
  const length = bytes * 2 + (prefix ? 2 : 0);
  if (input.length > length) throw new CoreSchemaError('LIMIT_EXCEEDED');
  if (input.length !== length) return invalid();
  let start = 0;
  if (prefix) {
    if ((reflectApply(stringCharCodeAt, input, [0]) as number) !== 48 ||
        (reflectApply(stringCharCodeAt, input, [1]) as number) !== 120) return invalid();
    start = 2;
  }
  let out = prefix ? '0x' : '';
  for (let i = start; i < length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) {
      out += stringFromCharCode(c);
    } else if (prefix && c >= 65 && c <= 70) {
      out += stringFromCharCode(c + 32);
    } else {
      return invalid();
    }
  }
  return out;
}

function clock(input: unknown, integer = false): number {
  if (typeof input !== 'number' || !numberIsFinite(input) || input < 0 || objectIs(input, -0) ||
      input > numberMaxSafeInteger || (integer && !numberIsSafeInteger(input))) return invalid();
  return input;
}

function choice<T extends string>(input: unknown, choices: readonly T[]): T {
  if (typeof input !== 'string') return invalid();
  for (let i = 0; i < choices.length; i++) {
    if (choices[i] === input) return input as T;
  }
  return invalid();
}

function terms(data: Record<string, unknown>): TradeTerms {
  return objectFreeze({ termsHash: hex(data.termsHash, 32, false), seller: hex(data.seller, 20), buyer: hex(data.buyer, 20),
    asset: hex(data.asset, 20), amountBaseUnits: unsigned(data.amountBaseUnits, U256), expiry: unsigned(data.expiry, U64) });
}

function termsMismatch(wanted: TradeTerms, stored: TradeTerms): boolean {
  for (let i = 0; i < TRADE_FIELDS.length; i++) {
    const field = TRADE_FIELDS[i]!;
    if (wanted[field] !== stored[field]) return true;
  }
  return false;
}

/** Missing/contradictory native evidence returns a fixed error, with no fabricated canonical preflight fields.
 * An ok result still grants only fixture guidance. Production evidence requires separately reviewed adapters.
 */
export function evaluatePaymentPreflightFixture(input: unknown): CoreResult<Readonly<FixturePaymentPreflight>> {
  const operationId = createOperationId();
  const failure = (code: CoreErrorCode): CoreResult<never> => ({ ok: false, error: createCoreError(code, { operationId, readOnly: true }) });
  try {
    const raw = exactDataObject(input, ROOT_FIELDS);
    const expected = exactDataObject(raw.expected, EXPECTED_FIELDS);
    const binding = parseBinding(expected.binding), chainId = unsigned(expected.chainId, U256, true);
    const contract = hex(expected.verifyingContract, 20), wanted = terms(expected);
    if (binding.chain !== 'evm') return failure('UNSUPPORTED_PROVIDER');
    if (contract === ZERO_ADDRESS || wanted.seller === ZERO_ADDRESS || wanted.buyer === ZERO_ADDRESS || wanted.seller === wanted.buyer || wanted.amountBaseUnits === '0' || wanted.expiry === '0') return invalid();
    const timing = exactDataObject(raw.timing, TIMING_FIELDS);
    const started = clock(timing.readStartedMonotonicMs), now = clock(timing.nowMonotonicMs);
    const readGeneration = clock(timing.readGeneration, true), currentGeneration = clock(timing.currentGeneration, true);
    if (raw.observation === null) return failure('UNAVAILABLE');
    const observed = exactDataObject(raw.observation, OBSERVATION_FIELDS);
    const observedBinding = parseBinding(observed.binding), observedChainId = unsigned(observed.chainId, U256, true);
    const observedContract = hex(observed.verifyingContract, 20);
    const anchor = exactDataObject(observed.anchor, ANCHOR_FIELDS);
    const anchorHash = hex(anchor.hash, 32), anchorHeight = unsigned(anchor.height, U256);
    const finality = choice(observed.finality, FINALITY_CHOICES);
    const health = choice(observed.chainHealth, HEALTH_CHOICES);
    const state = choice(observed.state, STATE_CHOICES);
    const stored = observed.trade === null ? null : terms(exactDataObject(observed.trade, TRADE_FIELDS));
    if (health === 'reorged') return failure('INTEGRITY_FAILURE');
    if (health === 'loading' || health === 'unavailable' || finality !== 'finalized' || observed.chainTime === null) return failure('UNAVAILABLE');
    const time = exactDataObject(observed.chainTime, CHAIN_TIME_FIELDS);
    const timeHash = hex(time.anchorHash, 32), timeHeight = unsigned(time.anchorHeight, U256), seconds = unsigned(time.seconds, U64);
    if (timeHash !== anchorHash || timeHeight !== anchorHeight) return failure('INTEGRITY_FAILURE');
    if (state === 'funded' && stored === null) return failure('UNAVAILABLE');
    const remaining = NativeBigInt(wanted.expiry) - NativeBigInt(seconds);
    const remainingSeconds = reflectApply(bigIntToString, remaining, [10]) as string;
    const finish = (reason: FixturePaymentPreflight['reason']): CoreResult<Readonly<FixturePaymentPreflight>> => ({ ok: true, value: objectFreeze({
      evidence: 'fixture-only', economicPreparationAllowed: false, binding, termsHash: wanted.termsHash,
      finalizedAnchor: anchorHash, checkedChainTime: seconds, expiry: wanted.expiry, remainingSeconds,
      decision: reason === 'ok' ? 'allow-guidance' : 'block', reason }) });
    if (!sameTradeBinding(binding, observedBinding) || chainId !== observedChainId || contract !== observedContract || (stored !== null && termsMismatch(wanted, stored))) return finish('mismatch');
    if (state !== 'funded') return finish('unfunded');
    if (health === 'stale' || readGeneration !== currentGeneration || now < started || now - started >= DISPLAY_MAX_AGE_MS) return finish('stale');
    return finish(remaining <= PAYMENT_GUIDANCE_BUFFER_SECONDS ? 'near-expiry' : 'ok');
  } catch (error) { return { ok: false, error: normalizeError(error, { operationId, phase: 'read' }) }; }
}
