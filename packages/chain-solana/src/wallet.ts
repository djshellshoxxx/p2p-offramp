/**
 * Wallet permission port, modelled on the Wallet Standard (`standard:connect` from wallet-standard/wallet-standard
 * @c49b56d6 packages/core/features/src/connect.ts; `solana:signTransaction` from anza-xyz/wallet-standard@c4d06f9f
 * packages/core/features/src/signTransaction.ts). The port is injected; this module never looks for a wallet.
 *
 * - `connectWalletRole` is an explicit, user-triggered `connect()` (no `silent`). The account used must equal the
 *   stored key of the role (seller or buyer), its `publicKey` bytes must match its address, and it must list the
 *   configured chain and `solana:signTransaction`.
 * - Sign-only: `signTransaction` returns signed bytes, so the signature (the transaction id) is known and durably
 *   journaled before this client broadcasts. `solana:signAndSendTransaction` is deliberately not used.
 * - The returned wire transaction must carry exactly one signature over exactly the message we built (so no fee
 *   payer, instruction, account or blockhash substitution), and that signature must verify with Ed25519 (strict
 *   RFC 8032 verification, `zip215: false`) for the session's key.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { createCoreError, createOperationId, normalizeError } from '../../domain/index.ts';
import type { CoreErrorCode, CoreResult } from '../../schemas/index.ts';
import { isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import { decodeKey, encodeBase58, equalBytes, fail, failureCode } from './codec.ts';
import { decodeTransaction, unsignedTransaction, SIGNATURE_BYTES } from './message.ts';
import { roleKey, type SolanaRole } from './plan.ts';

export const STANDARD_CONNECT = 'standard:connect';
export const SOLANA_SIGN_TRANSACTION = 'solana:signTransaction';
export interface SolanaWalletAccount {
  readonly address: string; readonly publicKey: Uint8Array; readonly chains: readonly string[];
  readonly features: readonly string[];
}
export interface SolanaSignTransactionInput {
  readonly account: SolanaWalletAccount; readonly transaction: Uint8Array; readonly chain?: string;
}
/** The two Wallet Standard features this client uses; other wallet features are never touched. */
export interface SolanaWalletPort {
  readonly features: {
    readonly [STANDARD_CONNECT]: {
      readonly version: string;
      connect(input?: { readonly silent?: boolean }): Promise<{ readonly accounts: readonly SolanaWalletAccount[] }>;
    };
    readonly [SOLANA_SIGN_TRANSACTION]: {
      readonly version: string; readonly supportedTransactionVersions: readonly ('legacy' | 0 | 1)[];
      signTransaction(...inputs: readonly SolanaSignTransactionInput[]):
        Promise<readonly { readonly signedTransaction: Uint8Array }[]>;
    };
  };
}
export interface SolanaWalletSession {
  readonly role: SolanaRole; readonly address: string; readonly chain: string; readonly tradeId: string;
}
export interface SignedSolanaTransaction { readonly signature: string; readonly wire: Uint8Array }

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const NativeArray = Array;
const NativeBigInt = BigInt;
const NativeNumber = Number;
const numberIsSafeInteger = Number.isSafeInteger;
const NativePromise = Promise;
const promiseResolve = Promise.resolve;
const NativeUint8Array = Uint8Array;
const uint8Proto = NativeUint8Array.prototype;
const typedArrayProto = objectGetPrototypeOf(uint8Proto) as object;
const typedArrayBackingGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength')!.get!;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get!;
const sampleBacking = reflectApply(typedArrayBackingGet, new NativeUint8Array(0), []) as object;
const arrayBackingProto = objectGetPrototypeOf(sampleBacking) as object;
const backingByteLengthGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'byteLength')!.get!;
const backingDetachedGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'detached')?.get;
const backingResizableGet = objectGetOwnPropertyDescriptor(arrayBackingProto, 'resizable')?.get;
const stringCharCodeAt = String.prototype.charCodeAt;
const weakMapGet = WeakMap.prototype.get;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;

interface SessionState { readonly wallet: SolanaWalletPort; readonly account: SolanaWalletAccount }
const SESSIONS = new WeakMap<object, SessionState>();
const MAX_WALLET_TX_BYTES = 1232;

function charCode(text: string, index: number): number {
  return reflectApply(stringCharCodeAt, text, [index]);
}
function setIndex<T>(arr: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(arr, index, desc);
}
function defineOwnData(target: Record<string, unknown>, key: string, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}
function base58Digit(code: number): number {
  if (code >= 0x31 && code <= 0x39) return code - 0x31;
  if (code >= 0x41 && code <= 0x48) return code - 0x41 + 9;
  if (code >= 0x4a && code <= 0x4e) return code - 0x4a + 17;
  if (code >= 0x50 && code <= 0x5a) return code - 0x50 + 22;
  if (code >= 0x61 && code <= 0x6b) return code - 0x61 + 33;
  if (code >= 0x6d && code <= 0x7a) return code - 0x6d + 44;
  return -1;
}
function isSolanaChain(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 39) return false;
  if (charCode(value, 0) !== 0x73 || charCode(value, 1) !== 0x6f || charCode(value, 2) !== 0x6c ||
      charCode(value, 3) !== 0x61 || charCode(value, 4) !== 0x6e || charCode(value, 5) !== 0x61 ||
      charCode(value, 6) !== 0x3a) {
    return false;
  }
  for (let i = 7; i < value.length; i++) {
    const c = charCode(value, i);
    const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d;
    if (!ok) return false;
  }
  return true;
}
function own(input: unknown, key: string): unknown {
  try {
    if (typeof input !== 'object' || input === null) return fail();
    const field = objectGetOwnPropertyDescriptor(input, key);
    if (!field || field.enumerable !== true || !objectHasOwn(field, 'value')) return fail();
    return field.value;
  } catch { return fail(); }
}
function strictArray(
  input: unknown, maximum: number,
): { readonly len: number; readonly items: Record<number, unknown> } {
  let len: number;
  try {
    if (!arrayIsArray(input) || objectGetPrototypeOf(input) !== arrayPrototype) return fail();
    const lenDesc = objectGetOwnPropertyDescriptor(input, 'length');
    const raw = lenDesc && objectHasOwn(lenDesc, 'value') ? lenDesc.value : -1;
    if (typeof raw !== 'number' || !numberIsSafeInteger(raw) || raw < 0 || raw > maximum) return fail();
    if (reflectOwnKeys(input).length !== raw + 1) return fail();
    len = raw;
  } catch {
    return fail();
  }
  const items = objectCreate(null) as Record<number, unknown>;
  for (let i = 0; i < len; i++) items[i] = own(input, `${i}`);
  return { len, items };
}
function strings(input: unknown, maximum: number): readonly string[] {
  const snap = strictArray(input, maximum);
  const out: string[] = new NativeArray(snap.len);
  for (let index = 0; index < snap.len; index++) {
    const entry = snap.items[index];
    if (typeof entry !== 'string' || entry.length > 128) return fail();
    setIndex(out, index, entry);
  }
  return out;
}
function includesString(list: readonly string[], needle: string): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i] === needle) return true;
  }
  return false;
}
function bytesOf(input: unknown, maximum?: number): Uint8Array {
  if (typeof input !== 'object' || input === null) return fail();
  let len: number;
  try {
    if (objectGetPrototypeOf(input) !== uint8Proto) return fail();
    if (reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return fail();
    const backing = reflectApply(typedArrayBackingGet, input, []) as unknown;
    if (typeof backing !== 'object' || backing === null) return fail();
    reflectApply(backingByteLengthGet, backing, []);
    if (backingDetachedGet && reflectApply(backingDetachedGet, backing, []) === true) return fail();
    if (backingResizableGet && reflectApply(backingResizableGet, backing, []) === true) return fail();
    len = reflectApply(typedArrayByteLengthGet, input, []) as number;
  } catch {
    return fail();
  }
  if (maximum !== undefined && len > maximum) return fail();
  const src = input as Uint8Array;
  const copy = new NativeUint8Array(len);
  for (let i = 0; i < len; i++) copy[i] = src[i]!;
  return copy;
}

/** Strict canonical base58 of exactly 64 bytes (a transaction signature). */
export function decodeSignature(input: unknown): Uint8Array {
  if (typeof input !== 'string' || input.length < 64 || input.length > 88) return fail('INVALID_INPUT');
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const digit = base58Digit(charCode(input, i));
    if (digit < 0) return fail('INVALID_INPUT');
    value = value * 58n + NativeBigInt(digit);
  }
  const out = new NativeUint8Array(SIGNATURE_BYTES);
  for (let index = SIGNATURE_BYTES - 1; index >= 0; index--, value >>= 8n) out[index] = NativeNumber(value & 0xffn);
  if (value !== 0n || encodeBase58(out) !== input) return fail('INVALID_INPUT');
  return out;
}
/** Strict Ed25519 verification of a base58 signature over `message` for a base58 key. Never throws. */
export function verifySignature(signature: string, message: Uint8Array, key: string): boolean {
  try {
    const bytes = decodeSignature(signature);
    const msgCopy = bytesOf(message);
    let nonZero = 0;
    for (let i = 0; i < SIGNATURE_BYTES; i++) nonZero |= bytes[i]!;
    if (nonZero === 0) return false;
    return ed25519.verify(bytes, msgCopy, decodeKey(key), { zip215: false }) === true;
  } catch { return false; }
}

function account(entry: unknown, address: string, chain: string): SolanaWalletAccount | null {
  if (own(entry, 'address') !== address) return null;
  const publicKey = bytesOf(own(entry, 'publicKey'), 32);
  const pkLen = reflectApply(typedArrayByteLengthGet, publicKey, []) as number;
  if (pkLen !== 32 || !equalBytes(publicKey, decodeKey(address))) return fail('INTEGRITY_FAILURE');
  const chains = strings(own(entry, 'chains'), 16), features = strings(own(entry, 'features'), 64);
  if (!includesString(chains, chain) || !includesString(features, SOLANA_SIGN_TRANSACTION)) {
    return fail('UNSUPPORTED_PROVIDER');
  }
  // The original account object is what the wallet expects back; our checks used own data properties only.
  return entry as SolanaWalletAccount;
}
/** A Wallet Standard feature method; a wallet without it (or with accessors there) is unsupported. */
function feature(wallet: SolanaWalletPort, name: string, method: string): (arg?: unknown) => Promise<unknown> {
  let entry: unknown, call: unknown;
  try { entry = own(own(wallet, 'features'), name); call = own(entry, method); } catch {
    return fail('UNSUPPORTED_PROVIDER');
  }
  if (typeof call !== 'function') return fail('UNSUPPORTED_PROVIDER');
  return (arg?: unknown) => {
    const args: unknown[] = arg === undefined ? new NativeArray(0) : new NativeArray(1);
    if (arg !== undefined) setIndex(args, 0, arg);
    return reflectApply(promiseResolve, NativePromise, [reflectApply(call, entry, args)]) as Promise<unknown>;
  };
}

const failure = (code: CoreErrorCode): CoreResult<never> => {
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'ok', false);
  defineOwnData(out, 'error', createCoreError(code, { operationId: createOperationId(), readOnly: true }));
  return out as unknown as CoreResult<never>;
};
/** Wallet errors are the wallet's claim; only their numeric/string code is read (4001 => USER_REJECTED). */
function walletError(error: unknown): CoreResult<never> {
  const code = failureCode(error, normalizeError(error, { operationId: createOperationId(), phase: 'prepare' }).code);
  return failure(code);
}

/** Explicit connect for one role of one trade; refuses any account but the role's stored key. */
export async function connectWalletRole(
  wallet: SolanaWalletPort, trade: BoundSolanaTrade, role: SolanaRole, chain: string,
): Promise<CoreResult<SolanaWalletSession>> {
  try {
    if (!isBoundSolanaTrade(trade) || !isSolanaChain(chain)) return failure('INVALID_INPUT');
    const address = roleKey(trade, role), connect = feature(wallet, STANDARD_CONNECT, 'connect');
    feature(wallet, SOLANA_SIGN_TRANSACTION, 'signTransaction');
    let output: unknown;
    try { output = await connect(); } catch (error) { return walletError(error); }
    const snap = strictArray(own(output, 'accounts'), 16);
    let chosen: SolanaWalletAccount | null = null;
    for (let index = 0; index < snap.len && chosen === null; index++) {
      chosen = account(snap.items[index], address, chain);
    }
    if (chosen === null) return failure('UNAUTHORIZED');
    const sessionObj: Record<string, unknown> = {};
    defineOwnData(sessionObj, 'role', role);
    defineOwnData(sessionObj, 'address', address);
    defineOwnData(sessionObj, 'chain', chain);
    defineOwnData(sessionObj, 'tradeId', trade.binding.tradeId);
    const session = objectFreeze(sessionObj) as unknown as SolanaWalletSession;
    const state = objectCreate(null) as { wallet: SolanaWalletPort; account: SolanaWalletAccount };
    state.wallet = wallet;
    state.account = chosen;
    reflectApply(weakMapSet, SESSIONS, [session, objectFreeze(state)]);
    const res: Record<string, unknown> = {};
    defineOwnData(res, 'ok', true);
    defineOwnData(res, 'value', session);
    return res as unknown as CoreResult<SolanaWalletSession>;
  } catch (error) { return failure(failureCode(error, 'INTEGRITY_FAILURE')); }
}
export const isWalletSession = (value: unknown): value is SolanaWalletSession => {
  if (typeof value !== 'object' || value === null) return false;
  try { return reflectApply(weakMapHas, SESSIONS, [value]) === true; } catch { return false; }
};

/** Validates wallet output: one signature, our exact message bytes, a valid signature by the session key. */
export function checkSignedTransaction(
  output: unknown, message: Uint8Array, signer: string,
): SignedSolanaTransaction {
  const snap = strictArray(output, 1);
  if (snap.len !== 1) return fail('INTEGRITY_FAILURE');
  const msgCopy = bytesOf(message, MAX_WALLET_TX_BYTES);
  decodeKey(signer, 'INTEGRITY_FAILURE');
  const wire = bytesOf(own(snap.items[0], 'signedTransaction'), MAX_WALLET_TX_BYTES);
  let decoded: ReturnType<typeof decodeTransaction>;
  try { decoded = decodeTransaction(wire); } catch { return fail('INTEGRITY_FAILURE'); }
  if (decoded.signatures.length !== 1 || !equalBytes(decoded.message, msgCopy)) return fail('INTEGRITY_FAILURE');
  const signature = encodeBase58(decoded.signatures[0]!);
  if (!verifySignature(signature, msgCopy, signer)) return fail('INTEGRITY_FAILURE');
  const out: Record<string, unknown> = {};
  defineOwnData(out, 'signature', signature);
  defineOwnData(out, 'wire', wire);
  return objectFreeze(out) as unknown as SignedSolanaTransaction;
}

/** One `signTransaction` call for our unsigned wire transaction; the wallet must not change a byte of the message. */
export async function signWithWallet(
  session: SolanaWalletSession, message: Uint8Array, assertActive?: () => void,
): Promise<CoreResult<SignedSolanaTransaction>> {
  try {
    if (assertActive !== undefined && typeof assertActive !== 'function') return failure('INVALID_INPUT');
    if (typeof session !== 'object' || session === null) return failure('UNAUTHORIZED');
    const state = reflectApply(weakMapGet, SESSIONS, [session]) as SessionState | undefined;
    if (!state) return failure('UNAUTHORIZED');
    const msgCopy = bytesOf(message, MAX_WALLET_TX_BYTES);
    if (assertActive) assertActive();
    const sign = feature(state.wallet, SOLANA_SIGN_TRANSACTION, 'signTransaction');
    const inputObj: Record<string, unknown> = {};
    defineOwnData(inputObj, 'account', state.account);
    defineOwnData(inputObj, 'transaction', unsignedTransaction(msgCopy));
    defineOwnData(inputObj, 'chain', session.chain);
    // Descriptor traps in an injected feature can revoke the session during lookup; check before invoking it.
    if (assertActive) assertActive();
    let output: unknown;
    try { output = await sign(inputObj); } catch (error) {
      if (assertActive) assertActive();
      return walletError(error);
    }
    // Cancellation or vault lock can win while the wallet prompt is open; never accept a late signature.
    if (assertActive) assertActive();
    const res: Record<string, unknown> = {};
    defineOwnData(res, 'ok', true);
    defineOwnData(res, 'value', checkSignedTransaction(output, msgCopy, session.address));
    return res as unknown as CoreResult<SignedSolanaTransaction>;
  } catch (error) { return failure(failureCode(error, 'INTEGRITY_FAILURE')); }
}
