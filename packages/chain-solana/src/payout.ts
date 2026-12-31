/**
 * Payout preparation, read side and pure. Review C-L2: the client sends `release` or `refund` alone and prepares
 * the payout only after that terminal state is finalized, so a failing payout can never roll back a release. These
 * helpers decide what the permissionless payout needs (an idempotent ATA creation, a rent top-up, or nothing) or
 * why it would fail on chain. They build no instruction and read no RPC.
 */
import type { CoreError, CoreErrorCode, CoreResult, RecoveryAction } from '../../schemas/index.ts';
import { SPL_PROGRAM_ID, SYSTEM_PROGRAM_ID } from './address.ts';
import { SolanaFailure } from './codec.ts';
import { TOKEN_ACCOUNT_BYTES } from './layout.ts';

/** An account as the reader saw it at slot S. `data` is decoded only for a 165-byte SPL Token account. */
export interface ShallowAccount {
  readonly owner: string; readonly executable: boolean; readonly lamports: number; readonly dataLength: number;
  readonly data: Uint8Array | null;
}
/** The reader's view of a recipient's canonical ATA. Classification refuses nothing; the plan decides. */
export type RecipientTokenAccountView =
  | { readonly kind: 'absent' }
  /** A data-less System account: lamports donated to the ATA address before creation (CreateIdempotent works). */
  | { readonly kind: 'system-prefunded' }
  /** Owned by a program other than SPL Token (Token-2022 included), executable, or not 165 bytes. */
  | { readonly kind: 'foreign'; readonly programOwner: string }
  | {
    readonly kind: 'token'; readonly mint: string; readonly owner: string; readonly amount: string;
    readonly state: 'uninitialized' | 'initialized' | 'frozen'; readonly delegated: boolean;
    readonly native: boolean; readonly closeAuthority: boolean;
  };
/** The reader's view of a native recipient. An absent account is 0 lamports and 0 bytes. */
export interface RecipientWalletView {
  /** Lamports, capped at 2^53-1 (any larger balance is far above every rent-exempt minimum). */
  readonly lamports: string; readonly dataLength: number; readonly executable: boolean;
  /** Rent-exempt minimum for `dataLength`, or null when the Rent sysvar threshold is not understood. */
  readonly rentExemptMinimum: string | null;
}

/** Escrow-side blockers come from the snapshot custody; destination blockers from the recipient view. */
export type SplPayoutBlocker =
  | 'vault-frozen' | 'destination-not-spl-token' | 'destination-uninitialized' | 'destination-wrong-mint'
  | 'destination-wrong-owner' | 'destination-frozen' | 'destination-native' | 'destination-delegated';
export type SplPayoutPlan =
  | { readonly kind: 'ready'; readonly destination: string }
  | {
    readonly kind: 'create-ata-idempotent'; readonly destination: string; readonly owner: string;
    readonly mint: string; readonly rentLamports: string | null;
  }
  | { readonly kind: 'blocked'; readonly destination: string; readonly reason: SplPayoutBlocker };
export type NativePayoutBlocker = 'rent-shortfall' | 'rent-unknown' | 'recipient-executable';
export type NativePayoutPlan =
  | { readonly kind: 'ready'; readonly recipient: string }
  | {
    readonly kind: 'rent-top-up'; readonly recipient: string; readonly lamports: string;
    readonly rentExemptMinimum: string;
  }
  | { readonly kind: 'blocked'; readonly recipient: string; readonly reason: NativePayoutBlocker };
export interface SplPayoutPlanInput {
  readonly recipient: string; readonly mint: string; readonly destination: string;
  readonly view: RecipientTokenAccountView; readonly custodyBlockedBy: readonly 'vault-frozen'[];
  /** Rent-exempt minimum of a 165-byte token account, shown separately when the ATA must be created. */
  readonly rentLamports: string | null;
}
export interface NativePayoutPlanInput {
  readonly recipient: string; readonly principal: string; readonly wallet: RecipientWalletView;
  readonly custodyBlockedBy: readonly ('rent-shortfall' | 'rent-unknown')[];
}

const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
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
const stringFromCharCode = String.fromCharCode;
const stringValueOf = String.prototype.valueOf;
const weakMapGet = WeakMap.prototype.get;
const weakMapSet = WeakMap.prototype.set;
const solanaFailureProto = SolanaFailure.prototype;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArraySet = objectGetOwnPropertyDescriptor(typedArrayProto, 'set')!.value as (
  src: ArrayLike<number>, offset?: number,
) => void;
const cryptoGlobal = globalThis.crypto;
const getRandomValuesFn = cryptoGlobal && typeof cryptoGlobal.getRandomValues === 'function'
  ? cryptoGlobal.getRandomValues.bind(cryptoGlobal)
  : null;

const U64_MAX = (1n << 64n) - 1n;
const HEX = '0123456789abcdef';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE58.length; i++) table[BASE58.charCodeAt(i)] = i;
  return table;
})();
const OWNED_FAILURES = new NativeWeakMap<object, CoreErrorCode>();
const MAX_BLOCKER_ENTRIES = 16;
let diagnosticSequence = 0n;

const SHALLOW_FIELDS = objectFreeze(['owner', 'executable', 'lamports', 'dataLength', 'data']);
const SPL_INPUT_FIELDS = objectFreeze([
  'recipient', 'mint', 'destination', 'view', 'custodyBlockedBy', 'rentLamports',
]);
const NATIVE_INPUT_FIELDS = objectFreeze(['recipient', 'principal', 'wallet', 'custodyBlockedBy']);
const WALLET_FIELDS = objectFreeze(['lamports', 'dataLength', 'executable', 'rentExemptMinimum']);
const KIND_ONLY_FIELDS = objectFreeze(['kind']);
const FOREIGN_VIEW_FIELDS = objectFreeze(['kind', 'programOwner']);
const TOKEN_VIEW_FIELDS = objectFreeze([
  'kind', 'mint', 'owner', 'amount', 'state', 'delegated', 'native', 'closeAuthority',
]);
const SPL_BLOCKERS = objectFreeze(['vault-frozen']);
const NATIVE_BLOCKERS = objectFreeze(['rent-shortfall', 'rent-unknown']);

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

function errorMeta(code: CoreErrorCode): { readonly action: RecoveryAction; readonly key: string } {
  const m = (action: RecoveryAction, key: string) => {
    const out = objectCreate(null) as Record<string, unknown>;
    out.action = action;
    out.key = key;
    return out as unknown as { readonly action: RecoveryAction; readonly key: string };
  };
  switch (code) {
    case 'INVALID_INPUT': return m('edit-input', 'core.error.invalid_input');
    case 'INTEGRITY_FAILURE': return m('change-provider', 'core.error.integrity_failure');
    default: return m('edit-input', 'core.error.invalid_input');
  }
}

function createReadOnlyError(code: CoreErrorCode): CoreError {
  const info = errorMeta(code);
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', code);
  def(err, 'retryable', false);
  def(err, 'action', info.action);
  def(err, 'correlationId', createOperationIdLocal());
  def(err, 'messageKey', info.key);
  return objectFreeze(err) as unknown as CoreError;
}

function encodeBase58At(bytes: Uint8Array, offset: number, length: number): string {
  let value = 0n;
  const end = offset + length;
  for (let i = offset; i < end; i++) value = (value << 8n) | NativeBigInt(bytes[i]!);
  let out = '';
  while (value > 0n) {
    out = BASE58[NativeNumber(value % 58n)]! + out;
    value /= 58n;
  }
  let prefix = '';
  for (let i = offset; i < end && bytes[i] === 0; i++) prefix += '1';
  return prefix + out;
}

function canonicalKeyLocal(input: unknown, code: CoreErrorCode): string {
  if (typeof input !== 'string' || input.length < 32 || input.length > 44) return failLocal(code);
  let value = 0n;
  let leading = 0;
  let inPrefix = true;
  for (let i = 0; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch >= 128) return failLocal(code);
    const digit = BASE58_MAP[ch]!;
    if (digit < 0) return failLocal(code);
    if (inPrefix && digit === 0) leading++;
    else inPrefix = false;
    value = value * 58n + NativeBigInt(digit);
  }
  const body = new NativeUint8Array(32);
  let bodyLen = 0;
  for (let rest = value; rest > 0n; rest >>= 8n) {
    if (bodyLen >= 32) return failLocal(code);
    body[bodyLen++] = NativeNumber(rest & 0xffn);
  }
  if (leading + bodyLen !== 32) return failLocal(code);
  const out = new NativeUint8Array(32);
  for (let i = 0; i < bodyLen; i++) out[leading + i] = body[bodyLen - 1 - i]!;
  if (encodeBase58At(out, 0, 32) !== input) return failLocal(code);
  return input;
}

function decimalU64Local(input: unknown, code: CoreErrorCode = 'INVALID_INPUT'): bigint {
  if (typeof input !== 'string' || input.length < 1 || input.length > 20) return failLocal(code);
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 48 || first > 57) return failLocal(code);
  if (input.length > 1 && first === 48) return failLocal(code);
  let value = NativeBigInt(first - 48);
  for (let i = 1; i < input.length; i++) {
    const ch = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (ch < 48 || ch > 57) return failLocal(code);
    value = value * 10n + NativeBigInt(ch - 48);
  }
  if (value > U64_MAX) return failLocal(code);
  return value;
}

function u64ToDecimal(value: bigint): string {
  if (value === 0n) return '0';
  let rest = value;
  let out = '';
  while (rest > 0n) {
    out = stringFromCharCode(48 + NativeNumber(rest % 10n)) + out;
    rest /= 10n;
  }
  return out;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  let value = 0n;
  for (let i = 3; i >= 0; i--) value = (value << 8n) | NativeBigInt(bytes[offset + i]!);
  return NativeNumber(value);
}

function readU64LE(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i--) value = (value << 8n) | NativeBigInt(bytes[offset + i]!);
  return value;
}

function exactObject(input: unknown, fields: readonly string[], code: CoreErrorCode): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal(code);
    if (isTypedArray(input) || isBoxedString(input)) return failLocal(code);
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return failLocal(code);
    const expected = objectCreate(null) as Record<string, true>;
    for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
    if (expected['0'] !== true && objectHasOwn(input, '0')) return failLocal(code);
    if (expected['length'] !== true && objectHasOwn(input, 'length')) return failLocal(code);
    const keys = reflectOwnKeys(input);
    if (keys.length !== fields.length) return failLocal(code);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || expected[k] !== true) return failLocal(code);
    }
    const copy = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const desc = objectGetOwnPropertyDescriptor(input, f);
      if (!isOwnEnumData(desc)) return failLocal(code);
      def(copy, f, desc.value);
    }
    return copy;
  } catch { return failLocal(code); }
}

function hasString(list: readonly string[], needle: string): boolean {
  for (let i = 0; i < list.length; i++) {
    if (objectHasOwn(list, i) && list[i] === needle) return true;
  }
  return false;
}

const ABSENT: RecipientTokenAccountView = (() => {
  const o = objectCreate(objectProto) as Record<string, unknown>;
  def(o, 'kind', 'absent');
  return objectFreeze(o) as unknown as RecipientTokenAccountView;
})();
const PREFUNDED: RecipientTokenAccountView = (() => {
  const o = objectCreate(objectProto) as Record<string, unknown>;
  def(o, 'kind', 'system-prefunded');
  return objectFreeze(o) as unknown as RecipientTokenAccountView;
})();

function optionTag(bytes: Uint8Array, offset: number): boolean {
  const tag = readU32LE(bytes, offset);
  if (tag > 1) return failLocal('INTEGRITY_FAILURE');
  return tag === 1;
}

function decodeStateByte(value: number): 'uninitialized' | 'initialized' | 'frozen' {
  if (value === 0) return 'uninitialized';
  if (value === 1) return 'initialized';
  if (value === 2) return 'frozen';
  return failLocal('INTEGRITY_FAILURE');
}

function validateNonNullData(input: unknown, expected165: boolean): Uint8Array | null {
  if (typeof input !== 'object' || input === null) return failLocal('INTEGRITY_FAILURE');
  let length: number;
  try {
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return failLocal('INTEGRITY_FAILURE');
    length = reflectApply(typedArrayByteLengthGet, input, []) as number;
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  if (length === 0) {
    try { reflectApply(typedArraySet, new NativeUint8Array(0), [input]); } catch {
      return failLocal('INTEGRITY_FAILURE');
    }
    return null;
  }
  if (!expected165 || length !== TOKEN_ACCOUNT_BYTES) return null;
  const out = new NativeUint8Array(TOKEN_ACCOUNT_BYTES);
  try {
    reflectApply(typedArraySet, out, [input]);
  } catch { return failLocal('INTEGRITY_FAILURE'); }
  return out;
}

/** Lenient SPL Token account decode for a destination: delegates, freezes and close authorities are reported. */
export function classifyTokenAccount(account: ShallowAccount | null): RecipientTokenAccountView {
  if (account === null) return ABSENT;
  const raw = exactObject(account, SHALLOW_FIELDS, 'INTEGRITY_FAILURE');
  if (
    typeof raw.executable !== 'boolean' ||
    typeof raw.lamports !== 'number' || !numberIsSafeInteger(raw.lamports) || raw.lamports < 0 ||
    typeof raw.dataLength !== 'number' || !numberIsSafeInteger(raw.dataLength) || raw.dataLength < 0
  ) {
    return failLocal('INTEGRITY_FAILURE');
  }
  const owner = canonicalKeyLocal(raw.owner, 'INTEGRITY_FAILURE');
  const expect165 = owner === SPL_PROGRAM_ID && !raw.executable && raw.dataLength === TOKEN_ACCOUNT_BYTES;
  const bytes = raw.data === null ? null : validateNonNullData(raw.data, expect165);
  if (owner === SYSTEM_PROGRAM_ID && raw.dataLength === 0 && !raw.executable) return PREFUNDED;
  if (!expect165 || bytes === null) {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'kind', 'foreign');
    def(out, 'programOwner', owner);
    return objectFreeze(out) as unknown as RecipientTokenAccountView;
  }
  const state = decodeStateByte(bytes[108]!);
  // delegate @72 (with delegated_amount @121), is_native @109, close_authority @129.
  const delegated = optionTag(bytes, 72) || readU64LE(bytes, 121) !== 0n;
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'token');
  def(out, 'mint', encodeBase58At(bytes, 0, 32));
  def(out, 'owner', encodeBase58At(bytes, 32, 32));
  def(out, 'amount', u64ToDecimal(readU64LE(bytes, 64)));
  def(out, 'state', state);
  def(out, 'delegated', delegated);
  def(out, 'native', optionTag(bytes, 109));
  def(out, 'closeAuthority', optionTag(bytes, 129));
  return objectFreeze(out) as unknown as RecipientTokenAccountView;
}

function makeSplBlocked(destination: string, reason: SplPayoutBlocker): SplPayoutPlan {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'blocked');
  def(out, 'destination', destination);
  def(out, 'reason', reason);
  return objectFreeze(out) as unknown as SplPayoutPlan;
}

/** Precedence follows what fails first on chain or matters most to the user; the first match wins. */
function splPlan(
  recipient: string, mint: string, destination: string, view: RecipientTokenAccountView,
  custodyBlockedBy: readonly string[], rentLamports: string | null,
): SplPayoutPlan {
  // A frozen vault makes transfer_checked fail (AccountFrozen) whatever the destination; only a thaw fixes it.
  if (hasString(custodyBlockedBy, 'vault-frozen')) return makeSplBlocked(destination, 'vault-frozen');
  const kind = ownProp(view, 'kind');
  if (kind === 'absent' || kind === 'system-prefunded') {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'kind', 'create-ata-idempotent');
    def(out, 'destination', destination);
    def(out, 'owner', recipient);
    def(out, 'mint', mint);
    def(out, 'rentLamports', rentLamports);
    return objectFreeze(out) as unknown as SplPayoutPlan;
  }
  if (kind === 'foreign') return makeSplBlocked(destination, 'destination-not-spl-token');
  const state = ownProp(view, 'state');
  if (state === 'uninitialized') return makeSplBlocked(destination, 'destination-uninitialized');
  if (ownProp(view, 'mint') !== mint) return makeSplBlocked(destination, 'destination-wrong-mint');
  // SetAuthority can reassign the canonical ATA; the program then refuses it (WrongRecipient, 6015).
  if (ownProp(view, 'owner') !== recipient) return makeSplBlocked(destination, 'destination-wrong-owner');
  if (state === 'frozen') return makeSplBlocked(destination, 'destination-frozen');
  if (ownProp(view, 'native') === true) return makeSplBlocked(destination, 'destination-native');
  // Client policy, stricter than the program: a delegate could move the payout as soon as it lands.
  if (ownProp(view, 'delegated') === true) return makeSplBlocked(destination, 'destination-delegated');
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'ready');
  def(out, 'destination', destination);
  return objectFreeze(out) as unknown as SplPayoutPlan;
}

function makeNativeBlocked(recipient: string, reason: NativePayoutBlocker): NativePayoutPlan {
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'blocked');
  def(out, 'recipient', recipient);
  def(out, 'reason', reason);
  return objectFreeze(out) as unknown as NativePayoutPlan;
}

/**
 * Native payout credits exactly the principal. A recipient left between 0 and its rent-exempt minimum fails the
 * transaction (InsufficientFundsForRent), so the plan asks for a top-up in the same payout transaction.
 */
function nativePlan(
  recipient: string, principal: bigint, wallet: RecipientWalletView, custodyBlockedBy: readonly string[],
): NativePayoutPlan {
  if (hasString(custodyBlockedBy, 'rent-unknown')) return makeNativeBlocked(recipient, 'rent-unknown');
  // The escrow itself is below its reserve (rent rose): anyone may top the escrow up, then the payout works.
  if (hasString(custodyBlockedBy, 'rent-shortfall')) return makeNativeBlocked(recipient, 'rent-shortfall');
  if (ownProp(wallet, 'executable') === true) return makeNativeBlocked(recipient, 'recipient-executable');
  const rentMinRaw = ownProp(wallet, 'rentExemptMinimum');
  if (rentMinRaw === null) return makeNativeBlocked(recipient, 'rent-unknown');
  const minimum = decimalU64Local(rentMinRaw, 'INVALID_INPUT');
  const after = decimalU64Local(ownProp(wallet, 'lamports'), 'INVALID_INPUT') + principal;
  if (after >= minimum) {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'kind', 'ready');
    def(out, 'recipient', recipient);
    return objectFreeze(out) as unknown as NativePayoutPlan;
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'rent-top-up');
  def(out, 'recipient', recipient);
  def(out, 'lamports', u64ToDecimal(minimum - after));
  def(out, 'rentExemptMinimum', u64ToDecimal(minimum));
  return objectFreeze(out) as unknown as NativePayoutPlan;
}

/** Internal entry points for the reader, whose inputs are already validated. */
export const payoutPlanners = (() => {
  const o = objectCreate(objectProto) as Record<string, unknown>;
  def(o, 'spl', splPlan);
  def(o, 'native', nativePlan);
  return objectFreeze(o) as unknown as { readonly spl: typeof splPlan; readonly native: typeof nativePlan };
})();

// ---- exported, validating wrappers (fixed INVALID_INPUT on any malformed input) ----
function result<T>(build: () => T): CoreResult<T> {
  try {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', true);
    def(out, 'value', build());
    return out as unknown as CoreResult<T>;
  } catch (error) {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'ok', false);
    def(out, 'error', createReadOnlyError(ownFailureCode(error, 'INVALID_INPUT')));
    return out as unknown as CoreResult<T>;
  }
}

function blockers(input: unknown, allowed: readonly string[]): readonly string[] {
  if (typeof input !== 'object' || input === null) return failLocal('INVALID_INPUT');
  let isArr: boolean;
  let proto: unknown;
  try {
    isArr = arrayIsArray(input);
    proto = objectGetPrototypeOf(input);
  } catch { return failLocal('INVALID_INPUT'); }
  if (!isArr || proto !== arrayProto) return failLocal('INVALID_INPUT');
  let lenDesc: PropertyDescriptor | undefined;
  try { lenDesc = objectGetOwnPropertyDescriptor(input, 'length'); } catch { return failLocal('INVALID_INPUT'); }
  if (
    !lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
    !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || lenDesc.value > MAX_BLOCKER_ENTRIES
  ) {
    return failLocal('INVALID_INPUT');
  }
  const len = lenDesc.value;
  let keys: (string | symbol)[];
  try { keys = reflectOwnKeys(input); } catch { return failLocal('INVALID_INPUT'); }
  if (keys.length !== len + 1) return failLocal('INVALID_INPUT');
  const out = new NativeArray<string>(len);
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try { desc = objectGetOwnPropertyDescriptor(input, i); } catch { return failLocal('INVALID_INPUT'); }
    if (!isOwnEnumData(desc) || typeof desc.value !== 'string' || !hasString(allowed, desc.value)) {
      return failLocal('INVALID_INPUT');
    }
    def(out, i, desc.value);
  }
  return out;
}

function decimalOrNull(input: unknown): string | null {
  return input === null ? null : u64ToDecimal(decimalU64Local(input, 'INVALID_INPUT'));
}

function tokenView(input: unknown): RecipientTokenAccountView {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return failLocal('INVALID_INPUT');
  if (isTypedArray(input) || isBoxedString(input)) return failLocal('INVALID_INPUT');
  let kindDesc: PropertyDescriptor | undefined;
  try {
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectProto && proto !== null) return failLocal('INVALID_INPUT');
    if (objectHasOwn(input, '0') || objectHasOwn(input, 'length')) return failLocal('INVALID_INPUT');
    kindDesc = objectGetOwnPropertyDescriptor(input, 'kind');
  } catch { return failLocal('INVALID_INPUT'); }
  if (!isOwnEnumData(kindDesc) || typeof kindDesc.value !== 'string') return failLocal('INVALID_INPUT');
  const kind = kindDesc.value;
  const fields = kind === 'absent' || kind === 'system-prefunded'
    ? KIND_ONLY_FIELDS
    : kind === 'foreign'
      ? FOREIGN_VIEW_FIELDS
      : kind === 'token'
        ? TOKEN_VIEW_FIELDS
        : null;
  if (fields === null) return failLocal('INVALID_INPUT');
  const expected = objectCreate(null) as Record<string, true>;
  for (let i = 0; i < fields.length; i++) expected[fields[i]!] = true;
  const raw = objectCreate(null) as Record<string, unknown>;
  try {
    const keys = reflectOwnKeys(input);
    if (keys.length !== fields.length) return failLocal('INVALID_INPUT');
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (typeof k !== 'string' || expected[k] !== true) return failLocal('INVALID_INPUT');
    }
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (f === 'kind') continue;
      const desc = objectGetOwnPropertyDescriptor(input, f);
      if (!isOwnEnumData(desc)) return failLocal('INVALID_INPUT');
      def(raw, f, desc.value);
    }
  } catch { return failLocal('INVALID_INPUT'); }
  if (kind === 'absent') return ABSENT;
  if (kind === 'system-prefunded') return PREFUNDED;
  if (kind === 'foreign') {
    const out = objectCreate(objectProto) as Record<string, unknown>;
    def(out, 'kind', 'foreign');
    def(out, 'programOwner', canonicalKeyLocal(raw.programOwner, 'INVALID_INPUT'));
    return objectFreeze(out) as unknown as RecipientTokenAccountView;
  }
  if (
    (raw.state !== 'uninitialized' && raw.state !== 'initialized' && raw.state !== 'frozen') ||
    typeof raw.delegated !== 'boolean' || typeof raw.native !== 'boolean' || typeof raw.closeAuthority !== 'boolean'
  ) {
    return failLocal('INVALID_INPUT');
  }
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'kind', 'token');
  def(out, 'mint', canonicalKeyLocal(raw.mint, 'INVALID_INPUT'));
  def(out, 'owner', canonicalKeyLocal(raw.owner, 'INVALID_INPUT'));
  def(out, 'amount', u64ToDecimal(decimalU64Local(raw.amount, 'INVALID_INPUT')));
  def(out, 'state', raw.state);
  def(out, 'delegated', raw.delegated);
  def(out, 'native', raw.native);
  def(out, 'closeAuthority', raw.closeAuthority);
  return objectFreeze(out) as unknown as RecipientTokenAccountView;
}

/** `destination` is the recipient's canonical ATA (`associatedTokenAddress(recipient, mint)`). */
export function planSplPayout(input: SplPayoutPlanInput): CoreResult<SplPayoutPlan> {
  return result(() => {
    const raw = exactObject(input, SPL_INPUT_FIELDS, 'INVALID_INPUT');
    return splPlan(
      canonicalKeyLocal(raw.recipient, 'INVALID_INPUT'),
      canonicalKeyLocal(raw.mint, 'INVALID_INPUT'),
      canonicalKeyLocal(raw.destination, 'INVALID_INPUT'),
      tokenView(raw.view),
      blockers(raw.custodyBlockedBy, SPL_BLOCKERS),
      decimalOrNull(raw.rentLamports),
    );
  });
}

export function planNativePayout(input: NativePayoutPlanInput): CoreResult<NativePayoutPlan> {
  return result(() => {
    const raw = exactObject(input, NATIVE_INPUT_FIELDS, 'INVALID_INPUT');
    const w = exactObject(raw.wallet, WALLET_FIELDS, 'INVALID_INPUT');
    if (typeof w.executable !== 'boolean' || typeof w.dataLength !== 'number' ||
        !numberIsSafeInteger(w.dataLength) || w.dataLength < 0) {
      return failLocal('INVALID_INPUT');
    }
    const view = objectCreate(objectProto) as Record<string, unknown>;
    def(view, 'lamports', u64ToDecimal(decimalU64Local(w.lamports, 'INVALID_INPUT')));
    def(view, 'dataLength', w.dataLength);
    def(view, 'executable', w.executable);
    def(view, 'rentExemptMinimum', decimalOrNull(w.rentExemptMinimum));
    return nativePlan(
      canonicalKeyLocal(raw.recipient, 'INVALID_INPUT'),
      decimalU64Local(raw.principal, 'INVALID_INPUT'),
      view as unknown as RecipientWalletView,
      blockers(raw.custodyBlockedBy, NATIVE_BLOCKERS),
    );
  });
}
