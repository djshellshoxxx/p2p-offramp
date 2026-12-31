/**
 * Pure settlement planner over one finalized snapshot that `SolanaChainReader.read()` returned. It names at most
 * one D5 instruction to submit next and never a bundle: a transaction holding `release` (or `refund`) and
 * `payout_*` rolls back entirely when the payout fails (program README, Rules), so each goes alone.
 *
 * The planner has no memory and no clock, and does not track transactions. A step is a statement about the
 * snapshot it was given, never a claim that sending is safe after an earlier send: after any uncertain outcome,
 * G12 (the journal) must reconcile the transaction and re-observe finalized state before planning a retry.
 *
 * `release` is the seller's irreversible decision, taken only after the seller explicitly confirms fiat receipt
 * (G18/G22): the planner plans it only from `sellerDecision: 'release'`, and a step is never auto-submitted.
 */
import type { CoreError, CoreResult } from '../../schemas/index.ts';
import { isSolanaEscrowSnapshot, type SolanaEscrowSnapshot } from './reader.ts';

export type SettlementRole = 'seller' | 'buyer' | 'third-party';
/** The seller's own choice: `release` only after confirmed fiat receipt, otherwise `hold`. */
export type SellerDecision = 'release' | 'hold';
export interface SettlementContext {
  /** Who would sign: release needs the seller; refund and payout are permissionless. */
  readonly role: SettlementRole;
  /**
   * This snapshot's own finalized chain time (`snapshot.live.timestampSeconds`), u64 decimal. Escrow state and time
   * must come from one slot: a later time needs a fresh `read()` (the same 5 calls as `validateLive`).
   */
  readonly chainTime: string;
  /** Seconds kept clear before the deadline for a release, u64 decimal in 0..604800 (see `settlementWindow`). */
  readonly releaseMargin: string;
  /**
   * Required when `role` is `seller`, absent otherwise. Release is irreversible: pass `release` only once the
   * seller has explicitly confirmed fiat receipt; with `hold` the seller waits like everyone else until refund opens.
   */
  readonly sellerDecision?: SellerDecision;
}
export const SETTLEMENT_REASONS = Object.freeze([
  'escrow-absent', 'payout-complete', 'release-open', 'refund-open', 'payout-pending', 'awaiting-seller-release',
  'release-margin', 'rent-shortfall', 'rent-unknown', 'vault-frozen',
] as const);
export type SettlementReason = (typeof SETTLEMENT_REASONS)[number];
type PayoutBlocker = 'rent-shortfall' | 'rent-unknown' | 'vault-frozen';
export type SettlementStep =
  | { readonly action: 'release'; readonly reason: 'release-open' }
  | { readonly action: 'refund'; readonly reason: 'refund-open' }
  | { readonly action: 'payout'; readonly reason: 'payout-pending'; readonly outcome: 'released' | 'refunded' }
  | { readonly action: 'wait'; readonly reason: 'awaiting-seller-release' | 'release-margin' | PayoutBlocker }
  | { readonly action: 'none'; readonly reason: 'escrow-absent' | 'payout-complete' };

const NativeBigInt = BigInt;
const NativeNumber = Number;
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
const stringCharCodeAt = String.prototype.charCodeAt;
const cryptoGlobal = globalThis.crypto;
const getRandomValuesFn = cryptoGlobal && typeof cryptoGlobal.getRandomValues === 'function'
  ? cryptoGlobal.getRandomValues.bind(cryptoGlobal)
  : null;

const U64_MAX = (1n << 64n) - 1n;
const MAX_RELEASE_MARGIN = 604_800n;
const HEX = '0123456789abcdef';
let diagnosticSequence = 0n;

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

/** Reads an own property at most once; never inherits from Object.prototype (blocks forged sellerDecision). */
function readOwnOnce(target: object, key: string): unknown {
  return objectHasOwn(target, key) ? (target as Record<string, unknown>)[key] : undefined;
}

function parseU64(input: unknown): bigint | null {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return null;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 48 || first > 57) return null;
  if (input.length > 1 && first === 48) return null;
  let value = NativeBigInt(first - 48);
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return null;
    value = value * 10n + NativeBigInt(ch - 48);
  }
  return value <= U64_MAX ? value : null;
}

function createOperationIdLocal(): string {
  const bytes = new NativeUint8Array(16);
  try {
    if (getRandomValuesFn) {
      getRandomValuesFn(bytes);
      let out = '';
      for (let i = 0; i < 16; i++) {
        const b = bytes[i]!;
        out += HEX[(b >> 4) & 0x0f]! + HEX[b & 0x0f]!;
      }
      return out;
    }
  } catch {
    // Fall through to monotonic sequence fallback.
  } finally {
    for (let i = 0; i < 16; i++) bytes[i] = 0;
  }
  diagnosticSequence = (diagnosticSequence + 1n) & U64_MAX;
  let tail = '';
  for (let shift = 60n; shift >= 0n; shift -= 4n) {
    tail += HEX[NativeNumber((diagnosticSequence >> shift) & 0x0fn)]!;
  }
  return '0000000000000000' + tail;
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

function stepResult(
  action: SettlementStep['action'], reason: SettlementStep['reason'], outcome?: 'released' | 'refunded',
): CoreResult<SettlementStep> {
  const val = objectCreate(objectProto) as Record<string, unknown>;
  def(val, 'action', action);
  def(val, 'reason', reason);
  if (outcome !== undefined) def(val, 'outcome', outcome);
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', true);
  def(out, 'value', objectFreeze(val));
  return out as unknown as CoreResult<SettlementStep>;
}

/**
 * Rules, in order: absent or paid -> none; released/refunded and unpaid -> payout of that outcome unless custody
 * reports a payout blocker (then wait with it); funded -> refund once refund is open (any role), release while
 * release is open (only a seller whose `sellerDecision` is `release`; a holding seller and others wait), else wait
 * in the margin gap. Payout blockers never hold back a release or refund, which change escrow state only. Every
 * input is checked in every state, and each context field is read once.
 *
 * Waiting alone never clears a payout blocker. `rent-shortfall` clears once anyone sends the escrow PDA at least
 * `rentExemptMinimum - (lamports - principalHeld)` lamports. `rent-unknown` depends only on the cluster's Rent
 * sysvar threshold (not 1.0 or 2.0), so no transfer or authority action clears it: it lasts until the cluster
 * threshold changes or this adapter learns it (a code or owner decision); `payout_native` stays permissionless.
 * `vault-frozen` needs the mint freeze authority to thaw the vault; when `custody.mintFreezeAuthority` is null,
 * nothing can thaw it, so the payout is permanently blocked and needs an owner decision, not a wait. Only a fresh
 * finalized `read()` after that plans the payout.
 */
export function nextSettlementStep(
  snapshot: SolanaEscrowSnapshot, context: SettlementContext,
): CoreResult<SettlementStep> {
  let role: unknown;
  let chainTime: unknown;
  let releaseMargin: unknown;
  let sellerDecision: unknown;
  let now: bigint | null;
  let slack: bigint | null;
  let end: bigint | null;
  let escrow: object | null;
  let payout: unknown;
  let custody: object | null;
  try {
    if (!isSolanaEscrowSnapshot(snapshot)) return invalid();
    const obs = ownProp(snapshot, 'observation');
    const live = ownProp(snapshot, 'live');
    if (
      typeof obs !== 'object' || obs === null || ownProp(obs, 'finality') !== 'finalized' ||
      typeof live !== 'object' || live === null
    ) {
      return invalid();
    }
    if (typeof context !== 'object' || context === null || arrayIsArray(context)) return invalid();
    const proto: unknown = objectGetPrototypeOf(context);
    if (proto !== objectProto && proto !== null) return invalid();
    role = readOwnOnce(context, 'role');
    chainTime = readOwnOnce(context, 'chainTime');
    releaseMargin = readOwnOnce(context, 'releaseMargin');
    sellerDecision = readOwnOnce(context, 'sellerDecision');
    if (role !== 'seller' && role !== 'buyer' && role !== 'third-party') return invalid();
    // Only the seller decides, and must say so: a missing decision is never read as consent to release.
    if (role === 'seller') {
      if (sellerDecision !== 'release' && sellerDecision !== 'hold') return invalid();
    } else if (sellerDecision !== undefined) {
      return invalid();
    }
    // An older time would reopen a closed window; a later one pairs old state with a newer Clock (a refund planned
    // for an escrow the seller released in between). Only the snapshot's own finalized Clock describes it.
    now = parseU64(chainTime);
    const snapTime = parseU64(ownProp(live, 'timestampSeconds'));
    if (now === null || snapTime === null || now !== snapTime) return invalid();
    slack = parseU64(releaseMargin);
    if (slack === null || slack > MAX_RELEASE_MARGIN) return invalid();
    const rawEscrow = ownProp(snapshot, 'escrow');
    escrow = typeof rawEscrow === 'object' && rawEscrow !== null ? rawEscrow : null;
    // The deadline is needed only while funded; '0' still validates chainTime and releaseMargin in other states.
    end = escrow !== null ? parseU64(ownProp(escrow, 'deadlineSeconds')) : 0n;
    if (end === null) return invalid();
    payout = ownProp(snapshot, 'payout');
    const rawCustody = ownProp(snapshot, 'custody');
    custody = typeof rawCustody === 'object' && rawCustody !== null ? rawCustody : null;
  } catch { return invalid(); }
  if (escrow === null) return stepResult('none', 'escrow-absent');
  if (payout === 'complete') return stepResult('none', 'payout-complete');
  const escrowState = ownProp(escrow, 'state');
  if (escrowState !== 'funded') {
    if (escrowState !== 'released' && escrowState !== 'refunded') return invalid();
    if (custody !== null) {
      const blockedBy = ownProp(custody, 'payoutBlockedBy');
      if (arrayIsArray(blockedBy) && blockedBy.length > 0 && objectHasOwn(blockedBy, '0')) {
        const blocker = ownProp(blockedBy, '0');
        if (blocker === 'rent-shortfall' || blocker === 'rent-unknown' || blocker === 'vault-frozen') {
          return stepResult('wait', blocker);
        }
      }
    }
    return stepResult('payout', 'payout-pending', escrowState);
  }
  if (now >= end) return stepResult('refund', 'refund-open');
  if (now + slack >= end) return stepResult('wait', 'release-margin');
  return role === 'seller' && sellerDecision === 'release'
    ? stepResult('release', 'release-open')
    : stepResult('wait', 'awaiting-seller-release');
}
