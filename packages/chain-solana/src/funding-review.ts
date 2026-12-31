/** Pure native-SOL display data for explicit app funding review. This module grants no authority. */
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { SolanaFailure } from './codec.ts';
import type { PreparedSolanaFunding } from './compose.ts';
import { MAX_TRANSACTION_BYTES, parseLegacyMessage } from './message.ts';
import { verifyPlanMessage } from './plan.ts';

/** Detached display data, including explicit limits on what its supplied metadata proves. */
export interface NativeSolanaFundingReview {
  readonly action: 'fund'; readonly role: 'seller'; readonly expectedEscrowState: 'absent';
  readonly effect: 'fund-fixed-escrow-terms'; readonly validation: 'data-consistency-only';
  readonly confirmationAuthority: false; readonly counterpartyAcceptance: 'not-established';
  readonly fundingOutcome: 'not-established';
  readonly network: { readonly id: string; readonly chain: 'solana'; readonly genesisHash: string };
  readonly deployment: {
    readonly id: string; readonly programId: string; readonly programDataAddress: string;
    readonly programDataSha256: string; readonly artifactSha256: string; readonly upgradeAuthority: null;
    readonly evidence: 'supplied-bound-trade';
  };
  readonly terms: {
    readonly hash: string; readonly orderId: string; readonly revision: string; readonly sellerNonce: string;
    readonly seller: string; readonly buyer: string; readonly capabilitiesHash: string;
    readonly privateAgreementHash: string; readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
  };
  readonly principal: {
    readonly amountBaseUnits: string; readonly assetId: string; readonly assetKind: 'native';
    readonly assetAddress: null; readonly decimals: 9;
  };
  readonly escrow: string;
  readonly fundingSource: { readonly kind: 'native-seller'; readonly address: string };
  readonly transaction: {
    readonly feePayer: string; readonly message: string; readonly blockhash: string;
    readonly lastValidBlockHeight: string;
    readonly lastValidBlockHeightEvidence: 'supplied-metadata';
  };
  /** No estimate has been requested. Principal alone is not a total-debit estimate. */
  readonly costs: { readonly feeLamports: null; readonly escrowRentLamports: null; readonly totalDebitLamports: null };
}

const NativeBigInt = BigInt;
const NativeUint8Array = Uint8Array;
const arrayIsArray = Array.isArray;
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

const U64_MAX = (1n << 64n) - 1n;
const B64_STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_STD_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64_STD.length; i++) table[B64_STD.charCodeAt(i)] = i;
  return table;
})();
const B64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_URL_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64_URL.length; i++) table[B64_URL.charCodeAt(i)] = i;
  return table;
})();

const VIEW_KEYS = objectFreeze([
  'intentId', 'action', 'role', 'feePayer', 'binding', 'programId', 'escrow',
  'expectedEscrowState', 'message', 'blockhash', 'lastValidBlockHeight', 'shape',
]);
const BINDING_KEYS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId']);
const SHAPE_KEYS = objectFreeze(['action', 'sellerTokenAccount']);
const MAX_MESSAGE_BASE64 = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4;

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function ownProp(target: object, key: string): unknown {
  if (!objectHasOwn(target, key)) return undefined;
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

function failInvalid(): never {
  const err = objectCreate(solanaFailureProto) as Record<string, unknown>;
  def(err, 'name', 'SolanaFailure');
  def(err, 'message', 'Solana read failed.');
  def(err, 'code', 'INVALID_INPUT');
  throw err;
}

function exactDataLocal(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failInvalid();
  if (isTypedArray(input) || isBoxedString(input)) return failInvalid();
  const proto: unknown = objectGetPrototypeOf(input);
  if (proto !== objectProto && proto !== null) return failInvalid();
  const expected = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
  if (expected['0'] !== true && objectHasOwn(input, '0')) return failInvalid();
  if (expected['length'] !== true && objectHasOwn(input, 'length')) return failInvalid();
  const keys = reflectOwnKeys(input);
  if (keys.length !== fields.length) return failInvalid();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (typeof k !== 'string' || expected[k] !== true) return failInvalid();
  }
  const copy = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const desc = objectGetOwnPropertyDescriptor(input, f);
    if (!isOwnEnumData(desc)) return failInvalid();
    def(copy, f, desc.value);
  }
  return copy;
}

function assertHex32Local(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) return failInvalid();
  for (let i = 0; i < 64; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return failInvalid();
  }
  return input;
}

function assertDecimalU64Local(input: unknown): string {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return failInvalid();
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 48 || first > 57) return failInvalid();
  if (input.length > 1 && first === 48) return failInvalid();
  let value = NativeBigInt(first - 48);
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return failInvalid();
    value = value * 10n + NativeBigInt(ch - 48);
  }
  if (value > U64_MAX) return failInvalid();
  return input;
}

/** Canonical 32-byte unpadded base64url intentId: exactly 43 chars with zero low 2 trailing bits. */
function assertIntentIdLocal(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 43) return failInvalid();
  for (let i = 0; i < 43; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return failInvalid();
    const v = B64_URL_MAP[ch]!;
    if (v < 0) return failInvalid();
    if (i === 42 && (v & 3) !== 0) return failInvalid();
  }
  return input;
}

/** Strict RFC 4648 padded base64 decoder with zero trailing pad bits and O(1) length cap. */
function decodeBase64Local(input: unknown, maxChars: number): Uint8Array {
  if (typeof input !== 'string' || input.length === 0 || input.length > maxChars || input.length % 4 !== 0) {
    return failInvalid();
  }
  const len = input.length;
  const last1 = reflectApply(stringCharCodeAt, input, [len - 1]) as number;
  const last2 = reflectApply(stringCharCodeAt, input, [len - 2]) as number;
  const padding = last1 === 61 ? (last2 === 61 ? 2 : 1) : 0;
  const outLen = (len / 4) * 3 - padding;
  if (outLen > MAX_TRANSACTION_BYTES) return failInvalid();
  const out = new NativeUint8Array(outLen);
  const fullGroups = (len / 4) - (padding > 0 ? 1 : 0);
  let oi = 0;
  let pos = 0;
  for (let g = 0; g < fullGroups; g++) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c3 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return failInvalid();
    const v0 = B64_STD_MAP[c0]!;
    const v1 = B64_STD_MAP[c1]!;
    const v2 = B64_STD_MAP[c2]!;
    const v3 = B64_STD_MAP[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return failInvalid();
    out[oi++] = (v0 << 2) | (v1 >> 4);
    out[oi++] = ((v1 & 15) << 4) | (v2 >> 2);
    out[oi++] = ((v2 & 3) << 6) | v3;
  }
  if (padding === 2) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128) return failInvalid();
    const v0 = B64_STD_MAP[c0]!;
    const v1 = B64_STD_MAP[c1]!;
    if (v0 < 0 || v1 < 0 || (v1 & 15) !== 0) return failInvalid();
    out[oi++] = (v0 << 2) | (v1 >> 4);
  } else if (padding === 1) {
    const c0 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c1 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    const c2 = reflectApply(stringCharCodeAt, input, [pos++]) as number;
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return failInvalid();
    const v0 = B64_STD_MAP[c0]!;
    const v1 = B64_STD_MAP[c1]!;
    const v2 = B64_STD_MAP[c2]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || (v2 & 3) !== 0) return failInvalid();
    out[oi++] = (v0 << 2) | (v1 >> 4);
    out[oi++] = ((v1 & 15) << 4) | (v2 >> 2);
  }
  return out;
}

/**
 * Validates supplied data consistency, not the private per-client prepared capability. Consistent copies may
 * display; only the original client's confirm method can authenticate its retained handle and recheck freshness.
 * ProgramData/artifact pins come from the supplied bound trade, not from the prepared view or a fresh chain read.
 * Last-valid height is format-checked metadata; it is not encoded in the message. No time or fee estimate is made.
 * Own accessor fields are refused without evaluating them. Arbitrary Proxy traps are not claimed to be inert.
 * Throws only fixed INVALID_INPUT failures. Existing message machinery performs the sole funding-byte check.
 */
export function projectNativeFundingReview(
  trade: BoundSolanaTrade, prepared: PreparedSolanaFunding,
): NativeSolanaFundingReview {
  try {
    if (!isBoundSolanaTrade(trade)) return failInvalid();
    const terms = ownProp(trade, 'terms');
    const asset = ownProp(trade, 'asset');
    const deployment = ownProp(trade, 'deployment');
    const tradeBinding = ownProp(trade, 'binding');
    const tradeEscrow = ownProp(trade, 'escrow');
    const termsHash = ownProp(trade, 'termsHash');
    const programDataAddress = ownProp(trade, 'programDataAddress');
    if (
      typeof terms !== 'object' || terms === null ||
      typeof asset !== 'object' || asset === null ||
      typeof deployment !== 'object' || deployment === null ||
      typeof tradeBinding !== 'object' || tradeBinding === null ||
      typeof tradeEscrow !== 'object' || tradeEscrow === null ||
      typeof termsHash !== 'string' || typeof programDataAddress !== 'string'
    ) {
      return failInvalid();
    }
    const runtime = ownProp(deployment, 'runtime');
    const assetId = ownProp(asset, 'id');
    if (
      ownProp(terms, 'assetKind') !== 'native' || ownProp(asset, 'kind') !== 'native' ||
      ownProp(asset, 'address') !== null || ownProp(asset, 'decimals') !== 9 ||
      typeof assetId !== 'string' || typeof runtime !== 'object' || runtime === null ||
      ownProp(runtime, 'kind') !== 'solana-program' || ownProp(runtime, 'upgradeAuthority') !== null
    ) {
      return failInvalid();
    }
    const artifactSha256 = assertHex32Local(ownProp(deployment, 'artifactSha256'));
    const programDataSha256 = assertHex32Local(ownProp(runtime, 'programDataSha256'));
    const view = exactDataLocal(prepared, VIEW_KEYS);
    const binding = exactDataLocal(view.binding, BINDING_KEYS);
    const shape = exactDataLocal(view.shape, SHAPE_KEYS);
    for (let i = 0; i < BINDING_KEYS.length; i++) {
      const k = BINDING_KEYS[i]!;
      if (binding[k] !== ownProp(tradeBinding, k)) return failInvalid();
    }
    const seller = ownProp(terms, 'seller');
    const programId = ownProp(terms, 'programId');
    const escrowAddress = ownProp(tradeEscrow, 'address');
    if (
      typeof seller !== 'string' || typeof programId !== 'string' || typeof escrowAddress !== 'string' ||
      view.action !== 'fund' || view.role !== 'seller' || view.expectedEscrowState !== 'absent' ||
      view.feePayer !== seller || view.programId !== programId || view.escrow !== escrowAddress ||
      shape.action !== 'fund' || shape.sellerTokenAccount !== null
    ) {
      return failInvalid();
    }
    assertIntentIdLocal(view.intentId);
    const lastValidBlockHeight = assertDecimalU64Local(view.lastValidBlockHeight);
    const message = decodeBase64Local(view.message, MAX_MESSAGE_BASE64);
    const parsed = parseLegacyMessage(message);
    const checked = verifyPlanMessage(trade, 'fund', 'absent', seller, message);
    const recentBlockhash = ownProp(parsed, 'recentBlockhash');
    if (
      ownProp(checked, 'action') !== 'fund' || ownProp(checked, 'sellerTokenAccount') !== null ||
      typeof recentBlockhash !== 'string' || recentBlockhash !== view.blockhash
    ) {
      return failInvalid();
    }

    const netObj = objectCreate(objectProto) as Record<string, unknown>;
    def(netObj, 'id', ownProp(tradeBinding, 'networkId'));
    def(netObj, 'chain', 'solana');
    def(netObj, 'genesisHash', ownProp(terms, 'genesisHash'));

    const depObj = objectCreate(objectProto) as Record<string, unknown>;
    def(depObj, 'id', ownProp(tradeBinding, 'deploymentId'));
    def(depObj, 'programId', programId);
    def(depObj, 'programDataAddress', programDataAddress);
    def(depObj, 'programDataSha256', programDataSha256);
    def(depObj, 'artifactSha256', artifactSha256);
    def(depObj, 'upgradeAuthority', null);
    def(depObj, 'evidence', 'supplied-bound-trade');

    const termsObj = objectCreate(objectProto) as Record<string, unknown>;
    def(termsObj, 'hash', termsHash);
    def(termsObj, 'orderId', ownProp(terms, 'orderId'));
    def(termsObj, 'revision', ownProp(terms, 'revision'));
    def(termsObj, 'sellerNonce', ownProp(terms, 'sellerNonce'));
    def(termsObj, 'seller', seller);
    def(termsObj, 'buyer', ownProp(terms, 'buyer'));
    def(termsObj, 'capabilitiesHash', ownProp(terms, 'capabilitiesHash'));
    def(termsObj, 'privateAgreementHash', ownProp(terms, 'privateAgreementHash'));
    def(termsObj, 'acceptBeforeSeconds', ownProp(terms, 'acceptBeforeSeconds'));
    def(termsObj, 'escrowExpirySeconds', ownProp(terms, 'escrowExpirySeconds'));

    const principalObj = objectCreate(objectProto) as Record<string, unknown>;
    def(principalObj, 'amountBaseUnits', ownProp(terms, 'amountBaseUnits'));
    def(principalObj, 'assetId', assetId);
    def(principalObj, 'assetKind', 'native');
    def(principalObj, 'assetAddress', null);
    def(principalObj, 'decimals', 9);

    const sourceObj = objectCreate(objectProto) as Record<string, unknown>;
    def(sourceObj, 'kind', 'native-seller');
    def(sourceObj, 'address', seller);

    const txObj = objectCreate(objectProto) as Record<string, unknown>;
    def(txObj, 'feePayer', seller);
    def(txObj, 'message', view.message as string);
    def(txObj, 'blockhash', recentBlockhash);
    def(txObj, 'lastValidBlockHeight', lastValidBlockHeight);
    def(txObj, 'lastValidBlockHeightEvidence', 'supplied-metadata');

    const costsObj = objectCreate(objectProto) as Record<string, unknown>;
    def(costsObj, 'feeLamports', null);
    def(costsObj, 'escrowRentLamports', null);
    def(costsObj, 'totalDebitLamports', null);

    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'action', 'fund');
    def(out, 'role', 'seller');
    def(out, 'expectedEscrowState', 'absent');
    def(out, 'effect', 'fund-fixed-escrow-terms');
    def(out, 'validation', 'data-consistency-only');
    def(out, 'confirmationAuthority', false);
    def(out, 'counterpartyAcceptance', 'not-established');
    def(out, 'fundingOutcome', 'not-established');
    def(out, 'network', objectFreeze(netObj));
    def(out, 'deployment', objectFreeze(depObj));
    def(out, 'terms', objectFreeze(termsObj));
    def(out, 'principal', objectFreeze(principalObj));
    def(out, 'escrow', escrowAddress);
    def(out, 'fundingSource', objectFreeze(sourceObj));
    def(out, 'transaction', objectFreeze(txObj));
    def(out, 'costs', objectFreeze(costsObj));
    return objectFreeze(out) as unknown as NativeSolanaFundingReview;
  } catch { return failInvalid(); }
}
