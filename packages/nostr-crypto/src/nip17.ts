/**
 * G20 trade-bound NIP-17 direct messages. A kind-14 rumor carries exactly three tags, in this order:
 *   ["p", <counterparty>], ["trade", <G16 tradeId>], ["conversation", <conversationId>]
 * conversationId = SHA-256(JSON ["p2p-offramp/g20-trade-chat", 1, chain, networkId, deploymentId, tradeId, lowKey, highKey]).
 * Each send produces a recipient wrap and a self-copy wrap (NIP-17), each under its own one-time key. Receive accepts
 * only the trade's two counterparties, authenticates seal.pubkey == rumor.pubkey, checks binding tags and deduplicates
 * by rumor id. Message content is untrusted text: it is not delivery, payment or escrow evidence.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { createCoreError, createOperationId } from '../../domain/index.ts';
import type { CoreErrorCode, CoreResult, TradeBinding } from '../../schemas/index.ts';
import { bytesToHex, fail, isLowerHex, nostrCryptoErrorCode, utf8Encode, wipe } from './bytes.ts';
import { createUnsignedEvent, type EventLimits, type NostrEvent, type UnsignedEvent } from './event.ts';
import { createGiftWrap, createSeal, unwrapGiftWrap } from './nip59.ts';
import type { NostrMessagingProvider } from './provider.ts';

const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const mathFloor = Math.floor;
const dateNow = Date.now;
const NativeWeakMap = WeakMap;
const weakMapGet = NativeWeakMap.prototype.get;
const weakMapSet = NativeWeakMap.prototype.set;
const NativeSet = Set;
const setHas = NativeSet.prototype.has;
const setAdd = NativeSet.prototype.add;
const setClear = NativeSet.prototype.clear;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(objectGetPrototypeOf(Uint8Array.prototype), 'byteLength')!.get! as (this: Uint8Array) => number;

let abortSignalAbortedGet: ((this: AbortSignal) => boolean) | undefined;
if (typeof AbortSignal === 'function') {
  let proto: unknown = AbortSignal.prototype;
  while (typeof proto === 'object' && proto !== null) {
    const desc = objectGetOwnPropertyDescriptor(proto, 'aborted');
    if (desc && typeof desc.get === 'function') {
      abortSignalAbortedGet = desc.get as (this: AbortSignal) => boolean;
      break;
    }
    proto = objectGetPrototypeOf(proto);
  }
}

export const KIND_PRIVATE_DIRECT_MESSAGE = 14;
/** Application envelope limit (spec-application-message-envelope: whole payload <= 24576 bytes). */
export const MAX_CHAT_CONTENT_BYTES = 24_576;
/**
 * Rumor JSON cap. The seal's NIP-44 payload must fit inside the wrap's NIP-44 plaintext (<= 65535 bytes); a 40960-byte
 * rumor pads to 40962, encodes to 54704 base64 characters, and the seal JSON stays below 55200 bytes.
 */
export const MAX_RUMOR_JSON_BYTES = 40_960;
export const DEFAULT_MAX_SEEN_MESSAGES = 4096;
const RUMOR_LIMITS: EventLimits = objectFreeze({
  maxContentBytes: MAX_CHAT_CONTENT_BYTES,
  maxTags: 3,
  maxTagItems: 2,
  maxTagItemBytes: 64,
  maxJsonBytes: MAX_RUMOR_JSON_BYTES,
  allowedKinds: objectFreeze([KIND_PRIVATE_DIRECT_MESSAGE]),
});

const OPTION_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
OPTION_KEYS.binding = true;
OPTION_KEYS.participants = true;
OPTION_KEYS.selfPublicKey = true;
OPTION_KEYS.provider = true;
OPTION_KEYS.now = true;
OPTION_KEYS.maxSeenMessages = true;

const BINDING_KEYS: Record<string, true> = objectCreate(null) as Record<string, true>;
BINDING_KEYS.chain = true;
BINDING_KEYS.networkId = true;
BINDING_KEYS.deploymentId = true;
BINDING_KEYS.tradeId = true;

const HEX = '0123456789abcdef';

export interface TradeChatOptions {
  readonly binding: TradeBinding;
  /** The two counterparties' BIP340 messaging keys, taken from authenticated terms. Order is irrelevant. */
  readonly participants: readonly [string, string];
  readonly selfPublicKey: string;
  readonly provider: NostrMessagingProvider;
  /** Unix seconds. */
  readonly now?: () => number;
  readonly maxSeenMessages?: number;
}
export interface TradeChatMessage {
  readonly rumorId: string; readonly author: string; readonly direction: 'inbound' | 'outbound';
  /** Sender-claimed time, untrusted and not chronology authority. */
  readonly claimedCreatedAt: number; readonly content: string;
}
export interface SentTradeChatMessage { readonly message: TradeChatMessage; readonly rumor: UnsignedEvent; readonly recipientWrap: NostrEvent; readonly selfWrap: NostrEvent; }
export interface ReceivedTradeChatMessage { readonly duplicate: boolean; readonly message: TradeChatMessage; }
export interface TradeChat {
  readonly conversationId: string;
  send(content: string, senderSecret: Uint8Array, signal?: AbortSignal): Promise<CoreResult<SentTradeChatMessage>>;
  receive(wrap: unknown, recipientSecret: Uint8Array, signal?: AbortSignal): Promise<CoreResult<ReceivedTradeChatMessage>>;
  close(): void;
}

function dataDescriptor(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = writable;
  descriptor.enumerable = enumerable;
  descriptor.configurable = configurable;
  return descriptor;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && numberIsSafeInteger(value) && value >= 0 && !objectIs(value, -0);
}

function meta<T>(read: () => T): T {
  try { return read(); } catch { return fail(); }
}

function readOwnEnumerableData(target: object, key: string): unknown {
  const desc = meta(() => objectGetOwnPropertyDescriptor(target, key));
  if (!desc || !objectHasOwn(desc, 'value') || desc.enumerable !== true) return fail();
  return desc.value;
}

function isBindingToken(input: unknown): input is string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 256) return false;
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]);
    const valid =
      (c >= 0x30 && c <= 0x39) || // 0-9
      (c >= 0x41 && c <= 0x5a) || // A-Z
      (c >= 0x61 && c <= 0x7a) || // a-z
      c === 0x2e || c === 0x5f || c === 0x3a || c === 0x7e || c === 0x2d; // . _ : ~ -
    if (!valid) return false;
  }
  return true;
}

function parseLocalTradeBinding(input: unknown): TradeBinding {
  if (typeof input !== 'object' || input === null || meta(() => arrayIsArray(input))) return fail();
  const prototype: unknown = meta(() => objectGetPrototypeOf(input));
  if (prototype !== objectPrototype && prototype !== null) return fail();
  const own = meta(() => reflectOwnKeys(input));
  if (own.length !== 4) return fail();
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    if (typeof key !== 'string' || !objectHasOwn(BINDING_KEYS, key)) return fail();
  }
  const chain = readOwnEnumerableData(input, 'chain');
  if (chain !== 'evm' && chain !== 'solana') return fail();
  const networkId = readOwnEnumerableData(input, 'networkId');
  const deploymentId = readOwnEnumerableData(input, 'deploymentId');
  const tradeId = readOwnEnumerableData(input, 'tradeId');
  // G16 tradeId is the 32-byte terms hash as 64 lowercase hex characters.
  if (!isBindingToken(networkId) || !isBindingToken(deploymentId) || !isLowerHex(tradeId, 32)) return fail();
  return objectFreeze({ chain, networkId, deploymentId, tradeId });
}

function parseParticipants(input: unknown): readonly [string, string] {
  if (typeof input !== 'object' || input === null || !meta(() => arrayIsArray(input)) || meta(() => objectGetPrototypeOf(input)) !== arrayPrototype) return fail();
  const lengthDesc = meta(() => objectGetOwnPropertyDescriptor(input, 'length'));
  const length: unknown = lengthDesc && objectHasOwn(lengthDesc, 'value') ? lengthDesc.value : undefined;
  if (length !== 2 || meta(() => reflectOwnKeys(input)).length !== 3) return fail();
  const p0 = readOwnEnumerableData(input, '0');
  const p1 = readOwnEnumerableData(input, '1');
  if (!isLowerHex(p0, 32) || !isLowerHex(p1, 32) || p0 === p1) return fail();
  return objectFreeze([p0, p1] as const);
}

function quoteJsonString(input: string): string {
  const len = input.length;
  let out = '"';
  let chunkStart = 0;
  for (let i = 0; i < len; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= len) return fail();
      const next = reflectApply(stringCharCodeAt, input, [i + 1]);
      if (next < 0xdc00 || next > 0xdfff) return fail();
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return fail();
    let escaped: string | undefined;
    if (code === 0x22) escaped = '\\"';
    else if (code === 0x5c) escaped = '\\\\';
    else if (code === 0x08) escaped = '\\b';
    else if (code === 0x09) escaped = '\\t';
    else if (code === 0x0a) escaped = '\\n';
    else if (code === 0x0c) escaped = '\\f';
    else if (code === 0x0d) escaped = '\\r';
    else if (code < 0x20) escaped = '\\u00' + HEX[code >>> 4]! + HEX[code & 15]!;
    if (escaped !== undefined) {
      if (i > chunkStart) out += reflectApply(stringSlice, input, [chunkStart, i]);
      out += escaped;
      chunkStart = i + 1;
    }
  }
  if (chunkStart < len) out += reflectApply(stringSlice, input, [chunkStart, len]);
  return out + '"';
}

function serializeRumorJson(rumor: UnsignedEvent): string {
  let tagsJson = '[';
  for (let i = 0; i < rumor.tags.length; i++) {
    if (i > 0) tagsJson += ',';
    const tag = rumor.tags[i]!;
    tagsJson += '[';
    for (let j = 0; j < tag.length; j++) {
      if (j > 0) tagsJson += ',';
      tagsJson += quoteJsonString(tag[j]!);
    }
    tagsJson += ']';
  }
  tagsJson += ']';
  return '{"id":' + quoteJsonString(rumor.id) +
    ',"pubkey":' + quoteJsonString(rumor.pubkey) +
    ',"created_at":' + reflectApply(numberToString, rumor.created_at, [10]) +
    ',"kind":' + reflectApply(numberToString, rumor.kind, [10]) +
    ',"tags":' + tagsJson +
    ',"content":' + quoteJsonString(rumor.content) + '}';
}

const stopCodes = new NativeWeakMap<object, CoreErrorCode>();
class Stop extends Error {
  declare readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode) {
    super('Trade chat operation stopped.');
    objectDefineProperty(this, 'name', dataDescriptor('Stop', true, false, true));
    objectDefineProperty(this, 'code', dataDescriptor(code, false, true, false));
    reflectApply(weakMapSet, stopCodes, [this, code]);
  }
}
function failure(code: CoreErrorCode): CoreResult<never> { return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: false }) }; }
function codeOf(error: unknown): CoreErrorCode {
  // Anything else (an IdentityError for a malformed secret, a hostile provider throw) is reported as invalid input.
  const stopped = typeof error === 'object' && error !== null ? reflectApply(weakMapGet, stopCodes, [error]) : undefined;
  return stopped ?? nostrCryptoErrorCode(error) ?? 'INVALID_INPUT';
}

export function tradeConversationId(binding: TradeBinding, participants: readonly [string, string]): string {
  try {
    const parsed = parseLocalTradeBinding(binding);
    const pair = parseParticipants(participants);
    const p0 = pair[0], p1 = pair[1];
    const low = p0 < p1 ? p0 : p1;
    const high = p0 < p1 ? p1 : p0;
    const payload = '["p2p-offramp/g20-trade-chat",1,' +
      quoteJsonString(parsed.chain) + ',' +
      quoteJsonString(parsed.networkId) + ',' +
      quoteJsonString(parsed.deploymentId) + ',' +
      quoteJsonString(parsed.tradeId) + ',' +
      quoteJsonString(low) + ',' +
      quoteJsonString(high) + ']';
    return bytesToHex(sha256(utf8Encode(payload)));
  } catch (error) {
    return fail(nostrCryptoErrorCode(error) ?? 'INVALID_INPUT');
  }
}

export function createTradeChat(options: TradeChatOptions): CoreResult<TradeChat> {
  let binding: TradeBinding;
  let pair: readonly [string, string];
  let self: string;
  let provider: NostrMessagingProvider;
  let now: () => number;
  let maxSeen: number;
  let conversationId: string;
  try {
    if (typeof options !== 'object' || options === null || meta(() => arrayIsArray(options))) return failure('INVALID_INPUT');
    const prototype: unknown = meta(() => objectGetPrototypeOf(options));
    if (prototype !== objectPrototype && prototype !== null) return failure('INVALID_INPUT');
    const own = meta(() => reflectOwnKeys(options));
    for (let i = 0; i < own.length; i++) {
      const key = own[i];
      if (typeof key !== 'string' || !objectHasOwn(OPTION_KEYS, key)) return failure('INVALID_INPUT');
    }
    binding = parseLocalTradeBinding(readOwnEnumerableData(options, 'binding'));
    pair = parseParticipants(readOwnEnumerableData(options, 'participants'));
    const rawSelf = readOwnEnumerableData(options, 'selfPublicKey');
    if (typeof rawSelf !== 'string' || (rawSelf !== pair[0] && rawSelf !== pair[1])) return failure('UNAUTHORIZED');
    self = rawSelf;
    const rawProvider = readOwnEnumerableData(options, 'provider');
    if (
      typeof rawProvider !== 'object' || rawProvider === null ||
      typeof (rawProvider as NostrMessagingProvider).publicKey !== 'function' ||
      typeof (rawProvider as NostrMessagingProvider).signSchnorr !== 'function' ||
      typeof (rawProvider as NostrMessagingProvider).verifySchnorr !== 'function' ||
      typeof (rawProvider as NostrMessagingProvider).conversationKey !== 'function' ||
      typeof (rawProvider as NostrMessagingProvider).generate !== 'function'
    ) return failure('UNSUPPORTED_PROVIDER');
    provider = rawProvider as NostrMessagingProvider;
    const nowDesc = meta(() => objectGetOwnPropertyDescriptor(options, 'now'));
    if (nowDesc === undefined) {
      now = () => mathFloor(dateNow() / 1000);
    } else {
      if (!objectHasOwn(nowDesc, 'value') || nowDesc.enumerable !== true) return failure('INVALID_INPUT');
      if (nowDesc.value === undefined) now = () => mathFloor(dateNow() / 1000);
      else if (typeof nowDesc.value === 'function') now = nowDesc.value as () => number;
      else return failure('INVALID_INPUT');
    }
    const maxSeenDesc = meta(() => objectGetOwnPropertyDescriptor(options, 'maxSeenMessages'));
    if (maxSeenDesc === undefined) {
      maxSeen = DEFAULT_MAX_SEEN_MESSAGES;
    } else {
      if (!objectHasOwn(maxSeenDesc, 'value') || maxSeenDesc.enumerable !== true) return failure('INVALID_INPUT');
      if (maxSeenDesc.value === undefined) maxSeen = DEFAULT_MAX_SEEN_MESSAGES;
      else if (isNonNegativeSafeInteger(maxSeenDesc.value) && maxSeenDesc.value >= 1 && maxSeenDesc.value <= 1_000_000) maxSeen = maxSeenDesc.value;
      else return failure('INVALID_INPUT');
    }
    conversationId = tradeConversationId(binding, pair);
  } catch (error) {
    return failure(codeOf(error));
  }

  const p0 = pair[0];
  const p1 = pair[1];
  const counterparty = p0 === self ? p1 : p0;
  const seen = new NativeSet<string>();
  let closed = false;

  const guard = (signal: AbortSignal | undefined): void => {
    if (closed) throw new Stop('LOCKED');
    if (signal !== undefined) {
      if (!abortSignalAbortedGet || typeof signal !== 'object' || signal === null) throw new Stop('INVALID_INPUT');
      let aborted = false;
      try {
        aborted = reflectApply(abortSignalAbortedGet, signal, []) === true;
      } catch {
        throw new Stop('INVALID_INPUT');
      }
      if (aborted) throw new Stop('CANCELLED');
    }
  };
  const clock = (): number => {
    const value = now();
    if (!isNonNegativeSafeInteger(value)) throw new Stop('INVALID_INPUT');
    return value;
  };
  const expectedTags = (author: string): readonly (readonly string[])[] => [['p', author === self ? counterparty : self], ['trade', binding.tradeId], ['conversation', conversationId]];
  const message = (rumor: UnsignedEvent): TradeChatMessage => objectFreeze({ rumorId: rumor.id, author: rumor.pubkey, direction: rumor.pubkey === self ? 'outbound' : 'inbound', claimedCreatedAt: rumor.created_at, content: rumor.content });
  const remember = (id: string): boolean => {
    if (reflectApply(setHas, seen, [id])) return false;
    // No eviction: forgetting an id would let a relay replay it as new. Callers persist history and open a new session.
    if (reflectApply(setSizeGet, seen, []) >= maxSeen) throw new Stop('LIMIT_EXCEEDED');
    reflectApply(setAdd, seen, [id]);
    return true;
  };

  const chat: TradeChat = {
    conversationId,
    async send(content, senderSecret, signal) {
      try {
        guard(signal);
        if (typeof content !== 'string' || content.length === 0) throw new Stop('INVALID_INPUT');
        if (await provider.publicKey(senderSecret) !== self) throw new Stop('UNAUTHORIZED');
        guard(signal);
        const time = clock();
        const rumor = createUnsignedEvent(self, { kind: KIND_PRIVATE_DIRECT_MESSAGE, created_at: time, tags: expectedTags(self), content }, RUMOR_LIMITS);
        const encodedRumor = utf8Encode(serializeRumorJson(rumor));
        try {
          if (reflectApply(typedArrayByteLengthGet, encodedRumor, []) > MAX_RUMOR_JSON_BYTES) throw new Stop('LIMIT_EXCEEDED');
        } finally {
          wipe(encodedRumor);
        }
        const recipientSeal = await createSeal(rumor, senderSecret, counterparty, provider, time); guard(signal);
        const recipientWrap = await createGiftWrap(recipientSeal, counterparty, provider, time); guard(signal);
        const selfSeal = await createSeal(rumor, senderSecret, self, provider, time); guard(signal);
        const selfWrap = await createGiftWrap(selfSeal, self, provider, time); guard(signal);
        remember(rumor.id);
        return { ok: true, value: objectFreeze({ message: message(rumor), rumor, recipientWrap, selfWrap }) };
      } catch (error) { return failure(codeOf(error)); }
    },
    async receive(wrap, recipientSecret, signal) {
      try {
        guard(signal);
        if (await provider.publicKey(recipientSecret) !== self) throw new Stop('UNAUTHORIZED');
        guard(signal);
        const { seal, rumor } = await unwrapGiftWrap(wrap, recipientSecret, provider, { now: clock(), rumorLimits: RUMOR_LIMITS });
        guard(signal);
        if (rumor.pubkey !== seal.pubkey || (rumor.pubkey !== p0 && rumor.pubkey !== p1)) throw new Stop('UNAUTHORIZED');
        const expectedRecipient = rumor.pubkey === self ? counterparty : self;
        if (rumor.tags.length !== 3) throw new Stop('UNAUTHORIZED');
        const t0 = rumor.tags[0]!, t1 = rumor.tags[1]!, t2 = rumor.tags[2]!;
        if (
          t0.length !== 2 || t0[0] !== 'p' || t0[1] !== expectedRecipient ||
          t1.length !== 2 || t1[0] !== 'trade' || t1[1] !== binding.tradeId ||
          t2.length !== 2 || t2[0] !== 'conversation' || t2[1] !== conversationId
        ) throw new Stop('UNAUTHORIZED');
        const fresh = remember(rumor.id);
        return { ok: true, value: objectFreeze({ duplicate: !fresh, message: message(rumor) }) };
      } catch (error) { return failure(codeOf(error)); }
    },
    close() { closed = true; reflectApply(setClear, seen, []); },
  };
  return { ok: true, value: objectFreeze(chat) };
}
