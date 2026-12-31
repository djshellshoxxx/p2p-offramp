/** Partial G04 offline content boundary. No DOM/rendering, navigation, network or origin authorizer.
 * Text is validated, never HTML-sanitized: callers must use text rendering, never an HTML sink.
 * G04 deployed header/meta enforcement, UI/build sinks, G06/G11/G15 provenance and the browser
 * matrix remain release gates. A generated header is not deployed evidence of framing protection.
 * Primary semantics: https://www.w3.org/TR/2026/WD-CSP3-20260916/#meta-element
 * https://html.spec.whatwg.org/multipage/semantics.html#attr-meta-http-equiv-content-security-policy
 * https://w3c.github.io/webappsec-referrer-policy/
 */
const NativeError = Error;
const NativeNumber = Number;
const NativeUint8Array = Uint8Array;
const NativeTextDecoder = TextDecoder;
const NativeURL = URL;
const decodeUriComponent = decodeURIComponent;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayBufferIsView = ArrayBuffer.isView;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayByteLengthGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArraySet = (typedArrayPrototype as { set: (array: ArrayLike<number>, offset?: number) => void }).set;
const typedArrayFill = (typedArrayPrototype as { fill: (value: number, start?: number, end?: number) => unknown }).fill;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferDetachedGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const textDecoderDecode = NativeTextDecoder.prototype.decode;
const strictUtf8Decoder = (() => {
  const opts = objectCreate(null) as { fatal: boolean; ignoreBOM: boolean };
  opts.fatal = true;
  opts.ignoreBOM = true;
  return new NativeTextDecoder('utf-8', opts);
})();
const urlPrototype = (() => {
  let proto: object | null = NativeURL.prototype;
  while (proto !== null && !objectGetOwnPropertyDescriptor(proto, 'href')) {
    proto = objectGetPrototypeOf(proto) as object | null;
  }
  return proto ?? NativeURL.prototype;
})();
const urlProtocolGet = objectGetOwnPropertyDescriptor(urlPrototype, 'protocol')!.get!;
const urlHostnameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'hostname')!.get!;
const urlUsernameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'username')!.get!;
const urlPasswordGet = objectGetOwnPropertyDescriptor(urlPrototype, 'password')!.get!;
const urlSearchGet = objectGetOwnPropertyDescriptor(urlPrototype, 'search')!.get!;
const urlHashGet = objectGetOwnPropertyDescriptor(urlPrototype, 'hash')!.get!;
const urlHrefGet = objectGetOwnPropertyDescriptor(urlPrototype, 'href')!.get!;
const urlPathnameGet = objectGetOwnPropertyDescriptor(urlPrototype, 'pathname')!.get!;
const urlOriginGet = objectGetOwnPropertyDescriptor(urlPrototype, 'origin')!.get!;
const urlPortGet = objectGetOwnPropertyDescriptor(urlPrototype, 'port')!.get!;

const LINK_KEYS = objectFreeze(['href', 'label'] as const);
const OFFLINE_POLICY_KEYS = objectFreeze(['version', 'releaseId', 'delivery'] as const);
const LOCALNET_POLICY_KEYS = objectFreeze(['version', 'releaseId', 'delivery', 'relayOrigin'] as const);
const SOLANA_LOCALNET_POLICY_KEYS = objectFreeze(['version', 'releaseId', 'delivery', 'rpcOrigin'] as const);
const EMPTY_NOTICES = objectFreeze([] as const);
const LOCALNET_NOTICES = objectFreeze(['content.policy.localnet-test-funds-only'] as const);

function defineOwnData(target: object, key: PropertyKey, value: unknown, enumerable: boolean): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = enumerable;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  defineOwnData(target, index, value, true);
}

export const MAX_ORDER_TEXT_BYTES = 4096;
export const MAX_CHAT_TEXT_BYTES = 16384;
export const MAX_EXTERNAL_LINK_BYTES = 2048;
export const MAX_EXTERNAL_LINK_LABEL_BYTES = 256;
export type ContentErrorCode = 'INVALID_INPUT' | 'LIMIT_EXCEEDED';
export type PlainTextKind = 'order' | 'chat';
export class ContentBoundaryError extends NativeError {
  declare readonly code: ContentErrorCode;
  declare readonly messageKey: string;
  readonly #brand = true;
  constructor(code: ContentErrorCode = 'INVALID_INPUT') {
    super('Content boundary input unavailable.');
    defineOwnData(this, 'name', 'ContentBoundaryError', false);
    defineOwnData(this, 'code', code, true);
    defineOwnData(this, 'messageKey', code === 'LIMIT_EXCEEDED' ? 'content.error.limit_exceeded' : 'content.error.invalid_input', true);
  }
  static isContentBoundaryError(value: unknown): value is ContentBoundaryError {
    return typeof value === 'object' && value !== null && #brand in value;
  }
}
function fail(code: ContentErrorCode = 'INVALID_INPUT'): never { throw new ContentBoundaryError(code); }
function hasKey(keys: readonly string[], candidate: string): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === candidate) return true;
  }
  return false;
}
function exact(input: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || arrayIsArray(input)) return fail();
    const prototype: unknown = objectGetPrototypeOf(input);
    if (prototype !== objectPrototype && prototype !== null) return fail();
    const own = reflectOwnKeys(input);
    if (own.length !== keys.length) return fail();
    for (let i = 0; i < own.length; i++) {
      const key = own[i];
      if (typeof key !== 'string' || !hasKey(keys, key)) return fail();
    }
    const copy: Record<string, unknown> = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || descriptor.enumerable !== true || !objectHasOwn(descriptor, 'value')) return fail();
      defineOwnData(copy, key, descriptor.value, true);
    }
    return copy;
  } catch { return fail(); }
}
function limit(kind: PlainTextKind): number {
  if (kind === 'order') return MAX_ORDER_TEXT_BYTES;
  if (kind === 'chat') return MAX_CHAT_TEXT_BYTES;
  return fail();
}
function control(code: number, multiline: boolean): boolean {
  if (code < 0x20) return !multiline || (code !== 9 && code !== 10 && code !== 13);
  return (code >= 0x7f && code <= 0x9f) || code === 0x061c || code === 0x200b || code === 0x200e || code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) || code === 0x2060 || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff;
}
function isUnicodeWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d ||
    code === 0x20 || code === 0xa0 || code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 ||
    code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}
function hasNonWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (!isUnicodeWhitespace(reflectApply(stringCharCodeAt, value, [i]) as number)) return true;
  }
  return false;
}
function startsWithHttpsScheme(value: string): boolean {
  if (value.length < 8) return false;
  const c0 = reflectApply(stringCharCodeAt, value, [0]) as number;
  const c1 = reflectApply(stringCharCodeAt, value, [1]) as number;
  const c2 = reflectApply(stringCharCodeAt, value, [2]) as number;
  const c3 = reflectApply(stringCharCodeAt, value, [3]) as number;
  const c4 = reflectApply(stringCharCodeAt, value, [4]) as number;
  const c5 = reflectApply(stringCharCodeAt, value, [5]) as number;
  const c6 = reflectApply(stringCharCodeAt, value, [6]) as number;
  const c7 = reflectApply(stringCharCodeAt, value, [7]) as number;
  return (c0 === 104 || c0 === 72) && (c1 === 116 || c1 === 84) && (c2 === 116 || c2 === 84) &&
    (c3 === 112 || c3 === 80) && (c4 === 115 || c4 === 83) && c5 === 58 && c6 === 47 && c7 === 47;
}
function isValidReleaseId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false;
  const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!isAlnum(reflectApply(stringCharCodeAt, value, [0]) as number)) return false;
  for (let i = 1; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (!(isAlnum(c) || c === 46 || c === 95 || c === 45)) return false;
  }
  return true;
}
function parsePortDigits(value: string, start: number): number {
  const len = value.length - start;
  if (len < 1 || len > 5) return -1;
  const first = reflectApply(stringCharCodeAt, value, [start]) as number;
  if (first < 49 || first > 57) return -1;
  let port = first - 48;
  for (let i = start + 1; i < value.length; i++) {
    const c = reflectApply(stringCharCodeAt, value, [i]) as number;
    if (c < 48 || c > 57) return -1;
    port = port * 10 + (c - 48);
  }
  return port <= 65535 ? port : -1;
}
function hasExactPrefix(value: string, prefix: string): boolean {
  if (value.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if ((reflectApply(stringCharCodeAt, value, [i]) as number) !== (reflectApply(stringCharCodeAt, prefix, [i]) as number)) return false;
  }
  return true;
}
/** Count UTF8 bytes while validating UTF16, without allocating an unbounded encoded copy. */
function text(input: unknown, maximum: number, multiline: boolean): string {
  if (typeof input !== 'string') return fail();
  if (input.length > maximum) return fail('LIMIT_EXCEEDED');
  let bytes = 0;
  for (let index = 0; index < input.length; index++) {
    const code = reflectApply(stringCharCodeAt, input, [index]) as number;
    if (control(code, multiline)) return fail();
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= input.length) return fail();
      const next = reflectApply(stringCharCodeAt, input, [++index]) as number;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return fail();
      bytes += 4;
    } else if (code >= 0xdc00 && code <= 0xdfff) return fail();
    else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes > maximum) return fail('LIMIT_EXCEEDED');
  }
  return input;
}
/** Preserves exact characters; TAB/LF/CR and language/emoji joiners are allowed. */
export function validatePlainText(input: unknown, kind: PlainTextKind): string { return text(input, limit(kind), true); }
export function decodePlainText(input: unknown, kind: PlainTextKind): string {
  const maximum = limit(kind);
  let length: number;
  try {
    if (typeof input !== 'object' || input === null || !arrayBufferIsView(input) ||
        objectGetPrototypeOf(input) !== NativeUint8Array.prototype ||
        reflectApply(typedArrayTagGet, input, []) !== 'Uint8Array') return fail();
    const backing = reflectApply(typedArrayBufferGet, input, []) as ArrayBufferLike;
    reflectApply(arrayBufferByteLengthGet, backing, []);
    if (arrayBufferDetachedGet && reflectApply(arrayBufferDetachedGet, backing, []) === true) return fail();
    const size = reflectApply(typedArrayByteLengthGet, input, []) as number;
    if (typeof size !== 'number') return fail();
    length = size;
  } catch { return fail(); }
  if (length > maximum) return fail('LIMIT_EXCEEDED');
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new NativeUint8Array(length);
    reflectApply(typedArraySet, bytes, [input]);
  } catch { return fail(); }
  let decoded: string;
  // Including rather than stripping a BOM lets the common validator reject its invisible control.
  try { decoded = reflectApply(textDecoderDecode, strictUtf8Decoder, [bytes]) as string; } catch { return fail(); }
  finally { reflectApply(typedArrayFill, bytes, [0]); }
  return validatePlainText(decoded, kind);
}

export interface SafeExternalLink {
  readonly href: string; readonly label: string;
  readonly rel: 'noopener noreferrer'; readonly referrerPolicy: 'no-referrer';
}
/** Structural link validation only: no destination trust, request authorization or automatic navigation.
 * Queries/fragments have no reviewed nonsecret schema here and are therefore all rejected.
 * Callers must also avoid putting private data in a URL path or a displayed link label.
 */
export function parseSafeExternalLink(input: unknown): SafeExternalLink {
  const raw = exact(input, LINK_KEYS);
  const href = text(raw.href, MAX_EXTERNAL_LINK_BYTES, false), label = text(raw.label, MAX_EXTERNAL_LINK_LABEL_BYTES, false);
  if (!href || !hasNonWhitespace(label) || !startsWithHttpsScheme(href)) return fail();
  let inAuthority = true;
  for (let i = 8; i < href.length; i++) {
    const c = reflectApply(stringCharCodeAt, href, [i]) as number;
    if (isUnicodeWhitespace(c) || c === 92 || c === 63 || c === 35) return fail(); // ws, '\\', '?', '#'
    if (inAuthority) {
      if (c === 47) inAuthority = false; // '/'
      else if (c === 64) return fail(); // '@'
    }
  }
  let parsed: URL;
  try { parsed = new NativeURL(href); } catch { return fail(); }
  const protocol = reflectApply(urlProtocolGet, parsed, []) as string;
  const hostname = reflectApply(urlHostnameGet, parsed, []) as string;
  const username = reflectApply(urlUsernameGet, parsed, []) as string;
  const password = reflectApply(urlPasswordGet, parsed, []) as string;
  const search = reflectApply(urlSearchGet, parsed, []) as string;
  const hash = reflectApply(urlHashGet, parsed, []) as string;
  const canonicalHref = reflectApply(urlHrefGet, parsed, []) as string;
  const pathname = reflectApply(urlPathnameGet, parsed, []) as string;
  if (protocol !== 'https:' || !hostname || username || password || search || hash) return fail();
  text(canonicalHref, MAX_EXTERNAL_LINK_BYTES, false);
  let decodedPath: string;
  try { decodedPath = decodeUriComponent(pathname); } catch { return fail(); }
  text(decodedPath, MAX_EXTERNAL_LINK_BYTES, false);
  return objectFreeze({ href: canonicalHref, label, rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' });
}

export interface ContentPolicyManifest {
  readonly version: 1; readonly releaseId: string; readonly connectOrigins: readonly [];
  readonly delivery: 'header' | 'meta'; readonly framingProtected: false;
}
export type ContentMetaRecord = { readonly httpEquiv: 'Content-Security-Policy'; readonly content: string } |
  { readonly name: 'referrer'; readonly content: 'no-referrer' };
export interface OfflineContentPolicy {
  readonly manifest: ContentPolicyManifest;
  readonly csp: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Attribute data only. Composition must put these in head before every resource tag. */
  readonly meta: readonly ContentMetaRecord[];
  readonly notices: readonly string[];
}
/** Offline-only build data. Registry-derived external origins require a separate authenticated issuer. */
export function buildOfflineContentPolicy(input: unknown): OfflineContentPolicy {
  const raw = exact(input, OFFLINE_POLICY_KEYS);
  const delivery = policyInput(raw);
  const csp = offlineCsp(delivery, "'none'");
  const manifest: ContentPolicyManifest = objectFreeze({ version: 1, releaseId: raw.releaseId as string, connectOrigins: objectFreeze([]) as readonly [], delivery, framingProtected: false });
  return assemble(manifest, csp, delivery, EMPTY_NOTICES);
}
function policyInput(raw: Record<string, unknown>): 'header' | 'meta' {
  if (raw.version !== 1 || !isValidReleaseId(raw.releaseId) ||
      (raw.delivery !== 'header' && raw.delivery !== 'meta')) return fail();
  return raw.delivery;
}
function offlineCsp(delivery: 'header' | 'meta', connectSource: string): string {
  // Exact lexicographical directive order (sorted by ASCII directive name).
  const framePart = delivery === 'header' ? "frame-ancestors 'none'; frame-src 'none'" : "frame-src 'none'";
  return `base-uri 'none'; connect-src ${connectSource}; default-src 'none'; font-src 'self'; form-action 'none'; ${framePart}; img-src 'self'; manifest-src 'self'; object-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'`;
}
function assemble<M>(manifest: M, csp: string, delivery: 'header' | 'meta', extraNotices: readonly string[]): { readonly manifest: M; readonly csp: string; readonly headers: Readonly<Record<string, string>>; readonly meta: readonly ContentMetaRecord[]; readonly notices: readonly string[] } {
  const headers = delivery === 'header' ? objectFreeze({ 'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }) : objectFreeze({});
  const meta: readonly ContentMetaRecord[] = delivery === 'header' ? objectFreeze([]) : objectFreeze([
    objectFreeze({ httpEquiv: 'Content-Security-Policy' as const, content: csp }), objectFreeze({ name: 'referrer' as const, content: 'no-referrer' as const }),
  ]);
  const notices: string[] = [];
  let idx = 0;
  defineDataElement(notices, idx++, 'content.policy.deployment-unverified');
  defineDataElement(notices, idx++, 'content.policy.framing-unverified');
  if (delivery === 'meta') defineDataElement(notices, idx++, 'content.policy.meta-before-resources-required');
  for (let i = 0; i < extraNotices.length; i++) defineDataElement(notices, idx++, extraNotices[i]!);
  return objectFreeze({ manifest, csp, headers, meta, notices: objectFreeze(notices) });
}

/**
 * Localnet build profile only (apps/web/scripts/build.mjs `delivery: 'localnet'`, a library-only test seam). Identical to
 * the offline policy except that connect-src names exactly one plain-WebSocket loopback relay origin
 * (`ws://127.0.0.1:PORT` or `ws://[::1]:PORT`, explicit canonical port, no path/credentials/query/fragment). No other
 * origin, scheme, wildcard or 'self' is ever added. A browser whose CSP parser refuses an IPv6 literal drops the source,
 * which leaves connect-src empty: the relay is then blocked (fail closed), never widened.
 */
export const LOCALNET_RELAY_ORIGIN_PATTERN = /^ws:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/;
export interface LocalnetContentPolicyManifest {
  readonly version: 1; readonly releaseId: string; readonly connectOrigins: readonly [string];
  readonly delivery: 'header' | 'meta'; readonly framingProtected: false; readonly profile: 'localnet'; readonly testFundsOnly: true;
}
export interface LocalnetContentPolicy extends Omit<OfflineContentPolicy, 'manifest'> { readonly manifest: LocalnetContentPolicyManifest }
export function isLocalnetRelayOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (hasExactPrefix(value, 'ws://127.0.0.1:')) return parsePortDigits(value, 15) > 0;
  if (hasExactPrefix(value, 'ws://[::1]:')) return parsePortDigits(value, 11) > 0;
  return false;
}
export function buildLocalnetContentPolicy(input: unknown): LocalnetContentPolicy {
  const raw = exact(input, LOCALNET_POLICY_KEYS);
  const delivery = policyInput(raw);
  if (!isLocalnetRelayOrigin(raw.relayOrigin)) return fail();
  const relayOrigin = raw.relayOrigin;
  const csp = offlineCsp(delivery, relayOrigin);
  const manifest: LocalnetContentPolicyManifest = objectFreeze({ version: 1, releaseId: raw.releaseId as string,
    connectOrigins: objectFreeze([relayOrigin]) as readonly [string], delivery, framingProtected: false, profile: 'localnet', testFundsOnly: true });
  return assemble(manifest, csp, delivery, LOCALNET_NOTICES);
}

/** Separate library-only Solana recovery fixture. One exact loopback HTTP origin; ordinary profiles stay offline. */
export interface SolanaLocalnetContentPolicyManifest extends Omit<LocalnetContentPolicyManifest, 'profile'> {
  readonly profile: 'solana-localnet';
}
export interface SolanaLocalnetContentPolicy extends Omit<OfflineContentPolicy, 'manifest'> {
  readonly manifest: SolanaLocalnetContentPolicyManifest;
}
export function buildSolanaLocalnetContentPolicy(input: unknown): SolanaLocalnetContentPolicy {
  const raw = exact(input, SOLANA_LOCALNET_POLICY_KEYS);
  const delivery = policyInput(raw), origin = raw.rpcOrigin;
  if (typeof origin !== 'string' || !hasExactPrefix(origin, 'http://127.0.0.1:') || parsePortDigits(origin, 17) <= 0) return fail();
  let parsed: URL;
  try { parsed = new NativeURL(origin); } catch { return fail(); }
  const parsedOrigin = reflectApply(urlOriginGet, parsed, []) as string;
  const parsedPort = reflectApply(urlPortGet, parsed, []) as string;
  if (parsedOrigin !== origin || !parsedPort || NativeNumber(parsedPort) > 65535) return fail();
  const manifest: SolanaLocalnetContentPolicyManifest = objectFreeze({ version: 1, releaseId: raw.releaseId as string,
    connectOrigins: objectFreeze([origin]) as readonly [string], delivery, framingProtected: false,
    profile: 'solana-localnet', testFundsOnly: true });
  return assemble(manifest, offlineCsp(delivery, origin), delivery, LOCALNET_NOTICES);
}
