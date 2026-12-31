/** G12 encrypted private journal format. Structural validity is never chain or wallet authority. */
import { parseTradeBinding, type TradeBinding } from './core.ts';
import { isBrandedValidationError } from './internal-errors.ts';
import { decodeBase64url, encodeBase64url, MAX_PAYLOAD_BYTES } from './vault.ts';
export const MAX_PREPARED_REQUEST_BYTES = 65_536;
export type IntentState = 'prepared' | 'broadcast-unknown' | 'pending' | 'confirmed' | 'finalized' | 'failed' | 'reorged' | 'expired' | 'replaced';
export interface IntentV1 {
  readonly version: 1; readonly intentId: string; readonly binding: TradeBinding; readonly account: string;
  readonly action: 'approve' | 'fund' | 'release' | 'refund'; readonly state: IntentState;
  readonly walletGeneration: number; readonly expectedEscrowState: 'absent' | 'funded'; readonly preparedRequest: string;
  readonly submission: { readonly chain: 'evm'; readonly hash: string | null; readonly nonce: string | null } |
    { readonly chain: 'solana'; readonly signature: string | null; readonly blockhash: string; readonly lastValidBlockHeight: string };
  readonly replacementOf: string | null; readonly createdAt: number; readonly updatedAt: number;
}
/** V2 adds write-once send provenance. Legacy V1 absence means unknown, never null. */
export interface IntentV2 extends Omit<IntentV1, 'version'> {
  readonly version: 2;
  readonly sendMarkedAt: number | null;
  readonly originProfileId: string;
}
export type Intent = IntentV1 | IntentV2;

const NativeError = Error;
const NativeUint8Array = Uint8Array;
const NativeWeakMap = WeakMap;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;
const NativeTextDecoder = typeof TextDecoder === 'function' ? TextDecoder : undefined;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const jsonParse = JSON.parse;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number, start?: number, end?: number) => Uint8Array }).fill;

const UTF8_DECODER_OPTIONS: TextDecoderOptions = (() => {
  const opts = objectCreate(null) as { fatal: boolean; ignoreBOM: boolean };
  opts.fatal = true;
  opts.ignoreBOM = true;
  return objectFreeze(opts) as TextDecoderOptions;
})();
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8EncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;
const utf8Decoder = NativeTextDecoder ? new NativeTextDecoder('utf-8', UTF8_DECODER_OPTIONS) : undefined;
const utf8DecoderDecode = NativeTextDecoder ? NativeTextDecoder.prototype.decode : undefined;

const INTENT_V1_KEYS = objectFreeze([
  'version', 'intentId', 'binding', 'account', 'action', 'state', 'walletGeneration',
  'expectedEscrowState', 'preparedRequest', 'submission', 'replacementOf', 'createdAt', 'updatedAt',
] as const);
const INTENT_V2_KEYS = objectFreeze([
  'version', 'intentId', 'binding', 'account', 'action', 'state', 'walletGeneration',
  'expectedEscrowState', 'preparedRequest', 'submission', 'replacementOf', 'createdAt', 'updatedAt',
  'sendMarkedAt', 'originProfileId',
] as const);
const EVM_SUBMISSION_KEYS = objectFreeze(['chain', 'hash', 'nonce'] as const);
const SOLANA_SUBMISSION_KEYS = objectFreeze(['chain', 'signature', 'blockhash', 'lastValidBlockHeight'] as const);
const ALLOWED_ACTIONS = objectFreeze(['approve', 'fund', 'release', 'refund'] as const);
const ALLOWED_STATES = objectFreeze(['prepared', 'broadcast-unknown', 'pending', 'confirmed', 'finalized', 'failed', 'reorged', 'expired', 'replaced'] as const);
const ALLOWED_ESCROW_STATES = objectFreeze(['absent', 'funded'] as const);
const HEX_DIGITS = '0123456789abcdef';

const BASE58_VALID = (() => {
  const table = new NativeUint8Array(128);
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  for (let i = 0; i < alphabet.length; i++) {
    table[reflectApply(stringCharCodeAt, alphabet, [i]) as number] = 1;
  }
  return table;
})();

function defineErrorName(target: object, name: string): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = name;
  desc.writable = true;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(target, 'name', desc);
}

const intentErrorCodes = new NativeWeakMap<object, IntentSchemaError['code']>();
export class IntentSchemaError extends NativeError {
  readonly code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';
  constructor(code: IntentSchemaError['code'] = 'INVALID_INPUT') {
    super('Invalid private intent data.');
    defineErrorName(this, 'IntentSchemaError');
    this.code = code;
    reflectApply(weakMapSet, intentErrorCodes, [this, code]);
  }
}
function fail(code?: IntentSchemaError['code']): never { throw new IntentSchemaError(code); }

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function isLowerHex(input: unknown, expectedLen: number): input is string {
  if (typeof input !== 'string' || input.length !== expectedLen) return false;
  for (let i = 0; i < expectedLen; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

function isEvmAddress(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 42) return false;
  if ((reflectApply(stringCharCodeAt, input, [0]) as number) !== 0x30 ||
      (reflectApply(stringCharCodeAt, input, [1]) as number) !== 0x78) return false;
  for (let i = 2; i < 42; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46))) return false;
  }
  return true;
}

function isEvmHash(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 66) return false;
  if ((reflectApply(stringCharCodeAt, input, [0]) as number) !== 0x30 ||
      (reflectApply(stringCharCodeAt, input, [1]) as number) !== 0x78) return false;
  for (let i = 2; i < 66; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

function serializeJsonString(value: string): string {
  let out = '"';
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x0c) out += '\\f';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c < 0x20) {
      out += '\\u00' + HEX_DIGITS[(c >>> 4) & 0xf]! + HEX_DIGITS[c & 0xf]!;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < len ? (reflectApply(stringCharCodeAt, value, [i + 1]) as number) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[++i]!;
      } else {
        out += '\\u' + HEX_DIGITS[(c >>> 12) & 0xf]! + HEX_DIGITS[(c >>> 8) & 0xf]! +
          HEX_DIGITS[(c >>> 4) & 0xf]! + HEX_DIGITS[c & 0xf]!;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += '\\u' + HEX_DIGITS[(c >>> 12) & 0xf]! + HEX_DIGITS[(c >>> 8) & 0xf]! +
        HEX_DIGITS[(c >>> 4) & 0xf]! + HEX_DIGITS[c & 0xf]!;
    } else {
      out += value[i]!;
    }
  }
  return out + '"';
}

function serializeNullableString(value: string | null): string {
  return value === null ? 'null' : serializeJsonString(value);
}

function serializeIntent(intent: Intent): string {
  const b = intent.binding;
  const sub = intent.submission;
  const subJson = sub.chain === 'evm'
    ? '{"chain":"evm","hash":' + serializeNullableString(sub.hash) + ',"nonce":' + serializeNullableString(sub.nonce) + '}'
    : '{"chain":"solana","signature":' + serializeNullableString(sub.signature) +
      ',"blockhash":' + serializeJsonString(sub.blockhash) +
      ',"lastValidBlockHeight":' + serializeJsonString(sub.lastValidBlockHeight) + '}';
  const walletGen = reflectApply(numberToString, intent.walletGeneration, []) as string;
  const createdAt = reflectApply(numberToString, intent.createdAt, []) as string;
  const updatedAt = reflectApply(numberToString, intent.updatedAt, []) as string;
  const base = '{"version":' + (intent.version === 1 ? '1' : '2') +
    ',"intentId":' + serializeJsonString(intent.intentId) +
    ',"binding":{"chain":' + serializeJsonString(b.chain) +
    ',"networkId":' + serializeJsonString(b.networkId) +
    ',"deploymentId":' + serializeJsonString(b.deploymentId) +
    ',"tradeId":' + serializeJsonString(b.tradeId) + '}' +
    ',"account":' + serializeJsonString(intent.account) +
    ',"action":' + serializeJsonString(intent.action) +
    ',"state":' + serializeJsonString(intent.state) +
    ',"walletGeneration":' + walletGen +
    ',"expectedEscrowState":' + serializeJsonString(intent.expectedEscrowState) +
    ',"preparedRequest":' + serializeJsonString(intent.preparedRequest) +
    ',"submission":' + subJson +
    ',"replacementOf":' + serializeNullableString(intent.replacementOf) +
    ',"createdAt":' + createdAt +
    ',"updatedAt":' + updatedAt;
  if (intent.version === 1) return base + '}';
  const sendMarked = intent.sendMarkedAt === null
    ? 'null'
    : (reflectApply(numberToString, intent.sendMarkedAt, []) as string);
  return base + ',"sendMarkedAt":' + sendMarked +
    ',"originProfileId":' + serializeJsonString(intent.originProfileId) + '}';
}

export function intentData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const actual = reflectOwnKeys(input);
    if (actual.length !== keys.length) return fail();
    for (let i = 0; i < actual.length; i++) {
      const key = actual[i];
      if (typeof key !== 'string' || !hasKey(keys, key)) return fail();
    }
    const result: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value')) return fail();
      result[key] = descriptor.value;
    }
    return result;
  } catch { return fail(); }
}
function counter(value: unknown): number {
  if (typeof value !== 'number' || !numberIsSafeInteger(value) || objectIs(value, -0) || value < 0) return fail();
  return value;
}
function choice<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string') return fail();
  for (let i = 0; i < allowed.length; i++) {
    if (allowed[i] === value) return value as T;
  }
  return fail();
}
function decimal(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 78) return fail();
  const first = reflectApply(stringCharCodeAt, value, [0]) as number;
  if (value.length === 1) {
    if (first < 0x30 || first > 0x39) return fail();
    return value;
  }
  if (first < 0x31 || first > 0x39) return fail();
  for (let i = 1; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c < 0x30 || c > 0x39) return fail();
  }
  return value;
}
function base58(value: unknown, minimum: number, maximum: number): string {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) return fail();
  for (let i = 0; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c >= 128 || BASE58_VALID[c] !== 1) return fail();
  }
  return value;
}
export function parseIntentId(value: unknown): string {
  let bytes: Uint8Array | undefined;
  try { bytes = decodeBase64url(value, 32, 32); return value as string; }
  catch { return fail(); }
  finally { if (bytes) reflectApply(typedArrayFill, bytes, [0]); }
}
export function parseIntentAccount(value: unknown, chain: TradeBinding['chain']): string {
  if (chain === 'solana') return base58(value, 32, 44);
  if (chain !== 'evm' || !isEvmAddress(value)) return fail();
  return value;
}
function preparedRequest(value: unknown): string {
  if (typeof value !== 'string') return fail();
  if (value.length > MAX_PREPARED_REQUEST_BYTES) return fail('LIMIT_EXCEEDED');
  if (!value.length) return fail();
  for (let index = 0; index < value.length; index++) {
    const code = reflectApply(stringCharCodeAt, value, [index]) as number;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = reflectApply(stringCharCodeAt, value, [++index]) as number;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return fail();
    } else if (code >= 0xdc00 && code <= 0xdfff) return fail();
  }
  if (!utf8Encoder || !utf8EncoderEncode) return fail();
  const bytes = reflectApply(utf8EncoderEncode, utf8Encoder, [value]) as Uint8Array;
  try {
    const byteLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (byteLen > MAX_PREPARED_REQUEST_BYTES) return fail('LIMIT_EXCEEDED');
  } finally { reflectApply(typedArrayFill, bytes, [0]); }
  return value;
}
export function parseIntent(input: unknown): Intent {
  let version: unknown;
  try {
    if (typeof input !== 'object' || input === null) return fail();
    const descriptor = objectGetOwnPropertyDescriptor(input, 'version');
    if (!descriptor || !objectHasOwn(descriptor, 'value')) return fail();
    version = descriptor.value;
  } catch { return fail(); }
  if (version !== 1 && version !== 2) return fail('UNSUPPORTED_VERSION');
  const raw = intentData(input, version === 1 ? INTENT_V1_KEYS : INTENT_V2_KEYS);
  let binding: TradeBinding;
  try { binding = parseTradeBinding(raw.binding); } catch { return fail(); }
  let chain: unknown;
  try {
    if (typeof raw.submission !== 'object' || raw.submission === null) return fail();
    const descriptor = objectGetOwnPropertyDescriptor(raw.submission, 'chain');
    if (!descriptor || !objectHasOwn(descriptor, 'value')) return fail();
    chain = descriptor.value;
  } catch { return fail(); }
  let submission: IntentV1['submission'];
  if (chain === 'evm' && binding.chain === 'evm') {
    const value = intentData(raw.submission, EVM_SUBMISSION_KEYS);
    if (value.hash !== null && !isEvmHash(value.hash)) return fail();
    submission = objectFreeze({ chain, hash: value.hash as string | null, nonce: value.nonce === null ? null : decimal(value.nonce) });
  } else if (chain === 'solana' && binding.chain === 'solana') {
    const value = intentData(raw.submission, SOLANA_SUBMISSION_KEYS);
    submission = objectFreeze({
      chain,
      signature: value.signature === null ? null : base58(value.signature, 64, 88),
      blockhash: base58(value.blockhash, 32, 44),
      lastValidBlockHeight: decimal(value.lastValidBlockHeight),
    });
  } else return fail();
  const intentId = parseIntentId(raw.intentId);
  const account = parseIntentAccount(raw.account, binding.chain);
  const action = choice(raw.action, ALLOWED_ACTIONS);
  const state = choice(raw.state, ALLOWED_STATES);
  const walletGeneration = counter(raw.walletGeneration);
  const expectedEscrowState = choice(raw.expectedEscrowState, ALLOWED_ESCROW_STATES);
  const request = preparedRequest(raw.preparedRequest);
  const replacementOf = raw.replacementOf === null ? null : parseIntentId(raw.replacementOf);
  const createdAt = counter(raw.createdAt);
  const updatedAt = counter(raw.updatedAt);
  if (version === 1) {
    return objectFreeze({
      version: 1, intentId, binding, account, action, state, walletGeneration,
      expectedEscrowState, preparedRequest: request, submission, replacementOf, createdAt, updatedAt,
    });
  }
  const sendMarkedAt = raw.sendMarkedAt === null ? null : counter(raw.sendMarkedAt);
  if (!isLowerHex(raw.originProfileId, 32) || updatedAt < createdAt) return fail();
  if (sendMarkedAt !== null && (sendMarkedAt < createdAt || sendMarkedAt > updatedAt || state === 'prepared')) return fail();
  // Reconciliation may discover a transaction from a restored pre-send snapshot.
  // Observation must retain the original marker, never manufacture send history.
  if (sendMarkedAt === null && state === 'broadcast-unknown') return fail();
  if (state === 'prepared' && (submission.chain === 'evm' ? submission.hash !== null : submission.signature !== null)) return fail();
  return objectFreeze({
    version: 2, intentId, binding, account, action, state, walletGeneration,
    expectedEscrowState, preparedRequest: request, submission, replacementOf, createdAt, updatedAt,
    sendMarkedAt, originProfileId: raw.originProfileId,
  });
}
export function encodeIntentPayload(input: Intent): string {
  const parsed = parseIntent(input);
  if (!utf8Encoder || !utf8EncoderEncode) return fail();
  const bytes = reflectApply(utf8EncoderEncode, utf8Encoder, [serializeIntent(parsed)]) as Uint8Array;
  try {
    const byteLen = reflectApply(typedArrayByteLengthGet, bytes, []) as number;
    if (byteLen > MAX_PAYLOAD_BYTES) return fail('LIMIT_EXCEEDED');
    return encodeBase64url(bytes);
  } finally { reflectApply(typedArrayFill, bytes, [0]); }
}
export function decodeIntentPayload(input: unknown): Intent {
  let bytes: Uint8Array | undefined;
  try {
    bytes = decodeBase64url(input, 1, MAX_PAYLOAD_BYTES);
    if (!utf8Decoder || !utf8DecoderDecode) return fail();
    const text = reflectApply(utf8DecoderDecode, utf8Decoder, [bytes]) as string;
    const parsed = parseIntent(reflectApply(jsonParse, null, [text]) as unknown);
    if (serializeIntent(parsed) !== text) return fail();
    return parsed;
  } catch (error) {
    // Foreign throws can themselves trap during instanceof or code access.
    // Recreate a fixed local error rather than rethrowing an inspected object.
    let code: IntentSchemaError['code'] = 'INVALID_INPUT';
    try {
      if (typeof error === 'object' && error !== null) {
        const ownIntentCode = reflectApply(weakMapGet, intentErrorCodes, [error]) as IntentSchemaError['code'] | undefined;
        if (ownIntentCode !== undefined || isBrandedValidationError(error)) {
          const descriptor = objectGetOwnPropertyDescriptor(error, 'code');
          if (descriptor && objectHasOwn(descriptor, 'value') &&
              (descriptor.value === 'INVALID_INPUT' || descriptor.value === 'UNSUPPORTED_VERSION' || descriptor.value === 'LIMIT_EXCEEDED')) {
            code = descriptor.value;
          }
        }
      }
    } catch { /* Classification failure remains invalid input, without foreign diagnostics. */ }
    return fail(code);
  } finally { if (bytes) reflectApply(typedArrayFill, bytes, [0]); }
}
