/** CTX01/CTX02/G08/G13 structural contracts. Parsing is not adapter/deployment authentication. */
import { decodeBase64url } from './vault.ts';

// Canonical, locale-independent UTF-16 code-unit order: exactly what the default sort() does for strings.
const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

export const MAX_OBSERVATION_BYTES = 65_536;
export type ChainFamily = 'evm' | 'solana';
export interface TradeBinding { readonly chain: ChainFamily; readonly networkId: string; readonly deploymentId: string; readonly tradeId: string; }
export interface ChainObservation {
  readonly binding: TradeBinding;
  readonly generation: number;
  readonly requestSequence: number;
  readonly anchor: { readonly height: string; readonly hash: string };
  readonly state: 'absent' | 'funded' | 'released' | 'refunded';
  readonly finality: 'pending' | 'confirmed' | 'finalized';
  readonly observedAt: number;
}
export interface TradeView {
  readonly binding: TradeBinding;
  readonly chain: ChainObservation | null;
  readonly chainHealth: 'loading' | 'fresh' | 'stale' | 'unavailable' | 'reorged';
  readonly pendingIntentIds: readonly string[];
  readonly fiatClaim: 'none' | 'buyer-claims-paid' | 'seller-attests-received';
  readonly walletGeneration: number;
}
export type RecoveryAction = 'none' | 'edit-input' | 'unlock' | 'reconnect' | 'reload' | 'reconcile' | 'export' | 'change-provider';
export type CoreErrorCode = 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'UNSUPPORTED_PROVIDER' | 'WRONG_CHAIN' | 'UNAUTHORIZED' | 'USER_REJECTED' | 'LOCKED' | 'CONFLICT' | 'UNAVAILABLE' | 'TIMEOUT' | 'CANCELLED' | 'LIMIT_EXCEEDED' | 'INTEGRITY_FAILURE' | 'BROADCAST_UNKNOWN' | 'EXPIRED';
export interface CoreError { readonly code: CoreErrorCode; readonly retryable: boolean; readonly action: RecoveryAction; readonly correlationId: string; readonly messageKey: string; }
export type CoreResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CoreError };
interface EnvelopeBase {
  readonly version: 1; readonly eventId: string; readonly binding: TradeBinding;
  readonly generation: number; readonly sequence: number; readonly observedAt: number;
}
/** Relay/journal payloads stay unsupported here until their native schemas and authority adapters exist. */
export type ObservationEnvelope =
  | (EnvelopeBase & { readonly source: 'chain'; readonly kind: 'chain-snapshot'; readonly data: ChainObservation })
  | (EnvelopeBase & { readonly source: 'wallet'; readonly kind: 'wallet-invalidated'; readonly data: { readonly walletGeneration: number } });

const NativeError = Error;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const NativeTextEncoder = typeof TextEncoder === 'function' ? TextEncoder : undefined;

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const numberIsSafeInteger = Number.isSafeInteger;
const numberToString = Number.prototype.toString;
const stringCharCodeAt = String.prototype.charCodeAt;
const jsonParse = JSON.parse;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const utf8Encoder = NativeTextEncoder ? new NativeTextEncoder() : undefined;
const utf8EncoderEncode = NativeTextEncoder ? NativeTextEncoder.prototype.encode : undefined;

const BINDING_KEYS = objectFreeze(['chain', 'networkId', 'deploymentId', 'tradeId'] as const);
const CHAIN_OBS_KEYS = objectFreeze(['binding', 'generation', 'requestSequence', 'anchor', 'state', 'finality', 'observedAt'] as const);
const ANCHOR_KEYS = objectFreeze(['height', 'hash'] as const);
const ENVELOPE_KEYS = objectFreeze(['version', 'eventId', 'binding', 'source', 'kind', 'generation', 'sequence', 'observedAt', 'data'] as const);
const WALLET_DATA_KEYS = objectFreeze(['walletGeneration'] as const);
const RELAY_HINT_KEYS = objectFreeze(['orderId', 'maker', 'advertisement', 'reason'] as const);
const RELAY_AD_KEYS = objectFreeze(['eventId', 'revision', 'expiresAtSeconds'] as const);
const JOURNAL_HINT_KEYS = objectFreeze(['pendingIntentIds', 'revision'] as const);
const ALLOWED_CHAINS = objectFreeze(['evm', 'solana'] as const);
const ALLOWED_OBS_STATES = objectFreeze(['absent', 'funded', 'released', 'refunded'] as const);
const ALLOWED_FINALITIES = objectFreeze(['pending', 'confirmed', 'finalized'] as const);
const ALLOWED_HINT_REASONS = objectFreeze(['observed', 'expired', 'conflict', 'deleted', 'unknown', 'clock-unknown'] as const);

const TOKEN_VALID = (() => {
  const table = new NativeUint8Array(128);
  for (let c = 0x30; c <= 0x39; c++) table[c] = 1;
  for (let c = 0x41; c <= 0x5a; c++) table[c] = 1;
  for (let c = 0x61; c <= 0x7a; c++) table[c] = 1;
  table[0x2e] = 1; // .
  table[0x5f] = 1; // _
  table[0x3a] = 1; // :
  table[0x7e] = 1; // ~
  table[0x2d] = 1; // -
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

export class CoreSchemaError extends NativeError {
  readonly code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED';
  constructor(code: 'INVALID_INPUT' | 'UNSUPPORTED_VERSION' | 'LIMIT_EXCEEDED' = 'INVALID_INPUT') {
    super('Invalid core data.');
    defineErrorName(this, 'CoreSchemaError');
    this.code = code;
  }
}
function fail(code: CoreSchemaError['code'] = 'INVALID_INPUT'): never { throw new CoreSchemaError(code); }
function reflect<T>(read: () => T): T { try { return read(); } catch { return fail(); } }

function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}

function defineDataElement<T>(target: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || reflect(() => arrayIsArray(input))) fail();
  const prototype: unknown = reflect(() => objectGetPrototypeOf(input));
  if (prototype !== objectPrototype && prototype !== null) fail();
  const actual = reflect(() => reflectOwnKeys(input));
  if (actual.length !== keys.length) fail();
  for (let i = 0; i < actual.length; i++) {
    const key = actual[i];
    if (typeof key !== 'string' || !hasKey(keys, key)) fail();
  }
  const out: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const descriptor = reflect(() => objectGetOwnPropertyDescriptor(input, key));
    if (!descriptor || !objectHasOwn(descriptor, 'value')) fail();
    out[key] = descriptor.value;
  }
  return out;
}
function integer(input: unknown): number {
  if (typeof input !== 'number' || !numberIsSafeInteger(input) || objectIs(input, -0) || input < 0) fail();
  return input;
}
function text(input: unknown, max = 256): string {
  if (typeof input !== 'string') fail();
  if (input.length > max) fail('LIMIT_EXCEEDED');
  if (input.length === 0) fail();
  for (let i = 0; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c >= 128 || TOKEN_VALID[c] !== 1) fail();
  }
  return input;
}
function choice<T extends string>(input: unknown, values: readonly T[]): T {
  if (typeof input !== 'string') fail();
  for (let i = 0; i < values.length; i++) {
    if (values[i] === input) return input as T;
  }
  fail();
}
function isCanonicalDecimal(input: string): boolean {
  if (input.length === 0) return false;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (input.length === 1) return first >= 0x30 && first <= 0x39;
  if (first < 0x31 || first > 0x39) return false;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}
function isPositiveDecimalUpTo12(input: unknown): input is string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 12) return false;
  const first = reflectApply(stringCharCodeAt, input, [0]) as number;
  if (first < 0x31 || first > 0x39) return false;
  for (let i = 1; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}
function serializeBinding(b: TradeBinding): string {
  return '{"chain":"' + b.chain + '","networkId":"' + b.networkId +
    '","deploymentId":"' + b.deploymentId + '","tradeId":"' + b.tradeId + '"}';
}
function serializeObservationEnvelope(env: ObservationEnvelope): string {
  const genStr = reflectApply(numberToString, env.generation, []) as string;
  const seqStr = reflectApply(numberToString, env.sequence, []) as string;
  const obsStr = reflectApply(numberToString, env.observedAt, []) as string;
  const dataJson = env.kind === 'chain-snapshot'
    ? '{"binding":' + serializeBinding(env.data.binding) +
      ',"generation":' + (reflectApply(numberToString, env.data.generation, []) as string) +
      ',"requestSequence":' + (reflectApply(numberToString, env.data.requestSequence, []) as string) +
      ',"anchor":{"height":"' + env.data.anchor.height + '","hash":"' + env.data.anchor.hash +
      '"},"state":"' + env.data.state + '","finality":"' + env.data.finality +
      '","observedAt":' + (reflectApply(numberToString, env.data.observedAt, []) as string) + '}'
    : '{"walletGeneration":' + (reflectApply(numberToString, env.data.walletGeneration, []) as string) + '}';
  return '{"version":1,"eventId":"' + env.eventId + '","binding":' + serializeBinding(env.binding) +
    ',"generation":' + genStr + ',"sequence":' + seqStr + ',"observedAt":' + obsStr +
    ',"source":"' + env.source + '","kind":"' + env.kind + '","data":' + dataJson + '}';
}
export function parseTradeBinding(input: unknown): TradeBinding {
  const raw = exact(input, BINDING_KEYS);
  return objectFreeze({
    chain: choice(raw.chain, ALLOWED_CHAINS),
    networkId: text(raw.networkId),
    deploymentId: text(raw.deploymentId),
    tradeId: text(raw.tradeId),
  });
}
function readOwnBindingField(target: unknown, key: string): string | undefined {
  if (typeof target !== 'object' || target === null) return undefined;
  const d = objectGetOwnPropertyDescriptor(target, key);
  return d && objectHasOwn(d, 'value') && typeof d.value === 'string' ? d.value : undefined;
}
export function sameBinding(a: TradeBinding, b: TradeBinding): boolean {
  try {
    const aChain = readOwnBindingField(a, 'chain');
    const bChain = readOwnBindingField(b, 'chain');
    if (aChain === undefined || aChain !== bChain) return false;
    const aNet = readOwnBindingField(a, 'networkId');
    const bNet = readOwnBindingField(b, 'networkId');
    if (aNet === undefined || aNet !== bNet) return false;
    const aDep = readOwnBindingField(a, 'deploymentId');
    const bDep = readOwnBindingField(b, 'deploymentId');
    if (aDep === undefined || aDep !== bDep) return false;
    const aTrade = readOwnBindingField(a, 'tradeId');
    const bTrade = readOwnBindingField(b, 'tradeId');
    return aTrade !== undefined && aTrade === bTrade;
  } catch { return false; }
}
export function parseChainObservation(input: unknown): ChainObservation {
  const raw = exact(input, CHAIN_OBS_KEYS);
  const anchor = exact(raw.anchor, ANCHOR_KEYS);
  if (typeof anchor.height !== 'string') fail();
  if (anchor.height.length > 78) fail('LIMIT_EXCEEDED');
  if (!isCanonicalDecimal(anchor.height)) fail();
  return objectFreeze({
    binding: parseTradeBinding(raw.binding), generation: integer(raw.generation), requestSequence: integer(raw.requestSequence),
    anchor: objectFreeze({ height: anchor.height, hash: text(anchor.hash) }),
    state: choice(raw.state, ALLOWED_OBS_STATES), finality: choice(raw.finality, ALLOWED_FINALITIES), observedAt: integer(raw.observedAt),
  });
}
export function parseObservationEnvelope(input: unknown): ObservationEnvelope {
  const raw = exact(input, ENVELOPE_KEYS);
  if (raw.version !== 1) fail('UNSUPPORTED_VERSION');
  try { decodeBase64url(raw.eventId, 32, 32); } catch { fail(); }
  const eventId = raw.eventId as string;
  const binding = parseTradeBinding(raw.binding);
  const generation = integer(raw.generation);
  const sequence = integer(raw.sequence);
  const observedAt = integer(raw.observedAt);
  let result: ObservationEnvelope;
  if (raw.source === 'chain' && raw.kind === 'chain-snapshot') {
    const data = parseChainObservation(raw.data);
    if (!sameBinding(data.binding, binding) || data.generation !== generation || data.requestSequence !== sequence || data.observedAt !== observedAt) fail();
    result = objectFreeze({ version: 1, eventId, binding, generation, sequence, observedAt, source: 'chain', kind: 'chain-snapshot', data });
  } else if (raw.source === 'wallet' && raw.kind === 'wallet-invalidated') {
    const data = exact(raw.data, WALLET_DATA_KEYS);
    result = objectFreeze({
      version: 1, eventId, binding, generation, sequence, observedAt,
      source: 'wallet', kind: 'wallet-invalidated',
      data: objectFreeze({ walletGeneration: integer(data.walletGeneration) }),
    });
  } else return fail();
  if (!utf8Encoder || !utf8EncoderEncode) fail();
  const encoded = reflectApply(utf8EncoderEncode, utf8Encoder, [serializeObservationEnvelope(result)]) as Uint8Array;
  if ((reflectApply(typedArrayByteLengthGet, encoded, []) as number) > MAX_OBSERVATION_BYTES) fail('LIMIT_EXCEEDED');
  return result;
}
export function parseObservationJson(input: unknown): ObservationEnvelope {
  if (typeof input !== 'string') fail();
  if (input.length > MAX_OBSERVATION_BYTES) fail('LIMIT_EXCEEDED');
  if (!utf8Encoder || !utf8EncoderEncode) fail();
  const encoded = reflectApply(utf8EncoderEncode, utf8Encoder, [input]) as Uint8Array;
  if ((reflectApply(typedArrayByteLengthGet, encoded, []) as number) > MAX_OBSERVATION_BYTES) fail('LIMIT_EXCEEDED');
  let value: unknown;
  try { value = reflectApply(jsonParse, null, [input]) as unknown; } catch { return fail(); }
  return parseObservationEnvelope(value);
}

/** Readonly discovery/recovery hints. These are deliberately NOT ObservationEnvelope authority events. */
export interface RelayOrderHint {
  readonly orderId: string; readonly maker: string;
  readonly advertisement: { readonly eventId: string; readonly revision: number; readonly expiresAtSeconds: string } | null;
  readonly reason: 'observed' | 'expired' | 'conflict' | 'deleted' | 'unknown' | 'clock-unknown';
}
export interface JournalPendingHint { readonly pendingIntentIds: readonly string[] | null; readonly revision: number | null; }
function digestHint(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 64) fail();
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) fail();
  }
  return input;
}
export function parseRelayOrderHint(input: unknown): RelayOrderHint {
  const raw = exact(input, RELAY_HINT_KEYS);
  const reason = choice(raw.reason, ALLOWED_HINT_REASONS);
  let advertisement: RelayOrderHint['advertisement'] = null;
  if (raw.advertisement !== null) {
    const ad = exact(raw.advertisement, RELAY_AD_KEYS);
    const revision = integer(ad.revision);
    if (revision < 1 || !isPositiveDecimalUpTo12(ad.expiresAtSeconds)) fail();
    advertisement = objectFreeze({ eventId: digestHint(ad.eventId), revision, expiresAtSeconds: ad.expiresAtSeconds });
  }
  if ((reason === 'observed') !== (advertisement !== null)) fail();
  return objectFreeze({ orderId: digestHint(raw.orderId), maker: digestHint(raw.maker), advertisement, reason });
}
export function parseJournalPendingHint(input: unknown): JournalPendingHint {
  const raw = exact(input, JOURNAL_HINT_KEYS);
  if (raw.revision === null || raw.pendingIntentIds === null) {
    if (raw.revision !== null || raw.pendingIntentIds !== null) fail();
    return objectFreeze({ pendingIntentIds: null, revision: null });
  }
  if (!reflect(() => arrayIsArray(raw.pendingIntentIds)) || reflect(() => objectGetPrototypeOf(raw.pendingIntentIds)) !== arrayPrototype) fail();
  const inputArray = raw.pendingIntentIds as unknown[];
  const lenDesc = reflect(() => objectGetOwnPropertyDescriptor(inputArray, 'length'));
  if (!lenDesc || !objectHasOwn(lenDesc, 'value')) fail();
  const length: unknown = lenDesc.value;
  if (typeof length !== 'number' || !numberIsSafeInteger(length) || objectIs(length, -0) || length < 0) fail();
  if (length > 256) fail('LIMIT_EXCEEDED');
  const keys = reflect(() => reflectOwnKeys(inputArray));
  if (keys.length !== length + 1) fail();
  for (let i = 0; i < keys.length; i++) {
    if (typeof keys[i] !== 'string') fail();
  }
  const seen = new NativeSet<string>();
  const ids: string[] = [];
  for (let index = 0; index < length; index++) {
    const key = reflectApply(numberToString, index, []) as string;
    const descriptor = reflect(() => objectGetOwnPropertyDescriptor(inputArray, key));
    if (!descriptor || !objectHasOwn(descriptor, 'value')) fail();
    const id: unknown = descriptor.value;
    try { decodeBase64url(id, 32, 32); } catch { fail(); }
    const strId = id as string;
    if (reflectApply(setHas, seen, [strId])) fail();
    reflectApply(setAdd, seen, [strId]);
    let pos = index;
    while (pos > 0 && compareCodeUnits(ids[pos - 1]!, strId) > 0) {
      defineDataElement(ids, pos, ids[pos - 1]!);
      pos--;
    }
    defineDataElement(ids, pos, strId);
  }
  return objectFreeze({ pendingIntentIds: objectFreeze(ids), revision: integer(raw.revision) });
}
