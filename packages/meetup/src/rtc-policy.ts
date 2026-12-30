/** Local inspection only. No connection, gathering, TURN client or route authority. */
import { codeOf, stop } from "./shared.ts";

const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectFreeze = Object.freeze;
const ObjectCreate = Object.create;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberCtor = Number;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const NumberIsSafeInteger = Number.isSafeInteger;
const NativeSet = Set;

const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  (self: T, ...args: A): R => ReflectApply(fn, self, args);

const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setSizeGet = ObjectGetOwnPropertyDescriptor(Set.prototype, "size")!.get!;
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, value: string): boolean => regexpExec(re, value) !== null;
const stringCharCodeAt = uncurry(String.prototype.charCodeAt);
const stringSlice = uncurry(String.prototype.slice);
const stringStartsWith = uncurry(String.prototype.startsWith);
const stringEndsWith = uncurry(String.prototype.endsWith);
const stringIncludes = uncurry(String.prototype.includes);
const stringIndexOf = uncurry(String.prototype.indexOf);
const stringLastIndexOf = uncurry(String.prototype.lastIndexOf);
const stringToLowerCase = uncurry(String.prototype.toLowerCase);
const utf8Encoder = new TextEncoder();
const utf8Encode = uncurry(TextEncoder.prototype.encode);
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(TypedArrayProto, "byteLength")!.get!;
const typedArrayFill = uncurry((TypedArrayProto as Uint8Array).fill as (this: Uint8Array, value: number) => Uint8Array);

const ASCII_PRINTABLE_RE = /^[\x20-\x7e]+$/;
const UNSIGNED_DEC_RE = /^(0|[1-9][0-9]*)$/;
const IPV4_CHARS_RE = /^[0-9.]+$/;
const IPV4_OCTET_RE = /^(0|[1-9][0-9]{0,2})$/;
const IPV6_CHARS_RE = /^[0-9a-fA-F:.]+$/;
const IPV6_HEX_RE = /^[0-9a-fA-F]{1,4}$/;
const CANDIDATE_FOUNDATION_RE = /^candidate:[A-Za-z0-9+/]{1,32}$/;
const UFRAG_RE = /^[A-Za-z0-9+/]{1,256}$/;
const SDP_ILLEGAL_RE = /[^\x20-\x7e\r\n]/;
const SDP_LINE_BREAK_RE = /[\r\n]/;
const SDP_ORIGIN_RE = /^o=- [0-9]{1,30} [0-9]{1,30} IN (IP4 0\.0\.0\.0|IP6 ::)$/;
const SDP_MEDIA_RE = /^m=application (9|0) (UDP\/DTLS\/SCTP|TCP\/DTLS\/SCTP) webrtc-datachannel$/;
const SDP_CONN_RE = /^c=IN (IP4 0\.0\.0\.0|IP6 ::)$/;
const SDP_ATTR_RE =
  /^a=(mid:[A-Za-z0-9_-]{1,32}|group:BUNDLE [A-Za-z0-9_-]{1,32}|ice-ufrag:[A-Za-z0-9+/]{1,256}|ice-pwd:[A-Za-z0-9+/]{22,256}|fingerprint:sha-256 ([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}|setup:(actpass|active|passive)|ice-options:trickle|end-of-candidates)$/;
const SDP_NUM_ATTR_RE = /^a=(sctp-port|max-message-size):([0-9]{1,10})$/;
const TURN_URL_RE = /^turns?:[A-Za-z0-9.-]{1,253}:([0-9]{1,5})\?transport=(udp|tcp)$/;

const TURN_KEYS = ObjectFreeze(["urls", "username", "credential", "expiresAtMs"]);
const AVAILABILITY_KEYS = ObjectFreeze(["policy", "strictPrivate"]);
const PAIR_KEYS = ObjectFreeze(["local", "remote"]);

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function defineElement<T>(arr: T[], index: number, value: T): void {
  ObjectDefineProperty(arr, index, dataDescriptor(value));
}

function strictData(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return stop();
  let proto: unknown;
  let own: (string | symbol)[];
  try {
    if (ArrayIsArray(input)) return stop();
    proto = ObjectGetPrototypeOf(input);
    if (proto !== ObjectPrototype && proto !== null) return stop();
    own = ReflectOwnKeys(input);
  } catch {
    return stop();
  }
  if (own.length !== keys.length) return stop();
  const allowed = new NativeSet<string>();
  for (let i = 0; i < keys.length; i++) setAdd(allowed, keys[i]!);
  for (let i = 0; i < own.length; i++) {
    const kd = ObjectGetOwnPropertyDescriptor(own, i);
    if (!kd || !ObjectHasOwn(kd, "value") || typeof kd.value !== "string" || !setHas(allowed, kd.value)) {
      return stop();
    }
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input, k);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) return stop();
    ObjectDefineProperty(out, k, dataDescriptor(d.value));
  }
  return out;
}

function strictList(input: unknown, max: number): readonly unknown[] {
  let len: number;
  try {
    if (!ArrayIsArray(input) || ObjectGetPrototypeOf(input) !== ArrayPrototype) return stop();
    const lenDesc = ObjectGetOwnPropertyDescriptor(input, "length");
    if (
      !lenDesc ||
      !ObjectHasOwn(lenDesc, "value") ||
      typeof lenDesc.value !== "number" ||
      !NumberIsSafeInteger(lenDesc.value) ||
      ObjectIs(lenDesc.value, -0)
    ) {
      return stop();
    }
    len = lenDesc.value;
    if (len < 0 || len > max) return stop();
    if (ReflectOwnKeys(input).length !== len + 1) return stop();
  } catch {
    return stop();
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    let d: PropertyDescriptor | undefined;
    try {
      d = ObjectGetOwnPropertyDescriptor(input, i);
    } catch {
      return stop();
    }
    if (!d || d.enumerable !== true || !ObjectHasOwn(d, "value")) return stop();
    defineElement(out, i, d.value);
  }
  return out;
}

function strictInt(input: unknown, min = 0, max = MAX_SAFE_INTEGER): number {
  if (
    typeof input !== "number" ||
    !NumberIsSafeInteger(input) ||
    ObjectIs(input, -0) ||
    input < min ||
    input > max
  ) {
    return stop();
  }
  return input;
}

interface StringList {
  readonly items: Record<number, string>;
  readonly length: number;
}

function splitByChar(value: string, sepCode: number): StringList {
  const items = ObjectCreate(null) as Record<number, string>;
  let length = 0;
  let start = 0;
  const len = value.length;
  for (let i = 0; i < len; i++) {
    if (stringCharCodeAt(value, i) === sepCode) {
      items[length++] = stringSlice(value, start, i);
      start = i + 1;
    }
  }
  items[length++] = stringSlice(value, start, len);
  return { items, length };
}

function splitByCrlf(value: string): StringList {
  const items = ObjectCreate(null) as Record<number, string>;
  let length = 0;
  let start = 0;
  for (;;) {
    const pos = stringIndexOf(value, "\r\n", start);
    if (pos < 0) {
      items[length++] = stringSlice(value, start);
      break;
    }
    items[length++] = stringSlice(value, start, pos);
    start = pos + 2;
  }
  return { items, length };
}

type Code =
  | "CANDIDATE_REJECTED"
  | "TURN_UNCONFIGURED"
  | "TURN_EXPIRED"
  | "ROUTING_UNSUPPORTED";
export type RtcResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: Code }> }>;
const wrap = <T>(work: () => T, fallback: Code): RtcResult<T> => {
  try {
    return ObjectFreeze({ ok: true, value: work() });
  } catch (error) {
    return ObjectFreeze({
      ok: false,
      error: ObjectFreeze({
        code: codeOf(error, "INVALID_INPUT") === "EXPIRED" ? "TURN_EXPIRED" : fallback,
      }),
    });
  }
};
const ascii = (v: unknown, max: number): string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  regexpTest(ASCII_PRINTABLE_RE, v)
    ? v
    : stop();
const num = (v: string, max: number, min = 0): number =>
  regexpTest(UNSIGNED_DEC_RE, v) ? strictInt(NumberCtor(v), min, max) : stop();
function ipv4(v: string): boolean {
  if (!regexpTest(IPV4_CHARS_RE, v)) return false;
  const p = splitByChar(v, 0x2e);
  if (p.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const o = p.items[i]!;
    if (!regexpTest(IPV4_OCTET_RE, o) || NumberCtor(o) > 255) return false;
  }
  return true;
}
function ip(v: string): boolean {
  if (regexpTest(IPV4_CHARS_RE, v)) return ipv4(v);
  if (!regexpTest(IPV6_CHARS_RE, v) || stringIncludes(v, ":::")) return false;
  const firstDbl = stringIndexOf(v, "::");
  if (firstDbl >= 0 && stringIndexOf(v, "::", firstDbl + 2) >= 0) return false;
  let s = v;
  if (stringIncludes(v, ".")) {
    const at = stringLastIndexOf(v, ":");
    if (at < 0 || stringIncludes(stringSlice(v, 0, at), ".") || !ipv4(stringSlice(v, at + 1))) {
      return false;
    }
    s = stringSlice(v, 0, at) + ":0:0";
  }
  if (
    (stringStartsWith(s, ":") && !stringStartsWith(s, "::")) ||
    (stringEndsWith(s, ":") && !stringEndsWith(s, "::"))
  ) {
    return false;
  }
  const rawParts = splitByChar(s, 0x3a);
  let nonEmptyCount = 0;
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts.items[i]!;
    if (part.length === 0) continue;
    if (!regexpTest(IPV6_HEX_RE, part)) return false;
    nonEmptyCount++;
  }
  return stringIncludes(s, "::") ? nonEmptyCount < 8 : nonEmptyCount === 8;
}
export interface RelayCandidate {
  readonly type: "relay";
  readonly transport: "udp" | "tcp";
  readonly component: number;
  readonly routeVerified: false;
}
function candidate(input: unknown): RelayCandidate {
  const s = ascii(input, 2048);
  const f = splitByChar(s, 0x20);
  if (f.length < 8 || ((f.length - 8) & 1) !== 0) return stop();
  for (let i = 0; i < f.length; i++) {
    if (f.items[i]!.length === 0) return stop();
  }
  if (!regexpTest(CANDIDATE_FOUNDATION_RE, f.items[0]!)) return stop();
  const component = num(f.items[1]!, 256, 1);
  const transport = stringToLowerCase(f.items[2]!);
  if (transport !== "udp" && transport !== "tcp") return stop();
  num(f.items[3]!, 0xffffffff, 1);
  if (!ip(f.items[4]!)) return stop();
  num(f.items[5]!, 65535, 1);
  if (f.items[6] !== "typ" || f.items[7] !== "relay") return stop();
  const seen = new NativeSet<string>();
  for (let n = 8; n < f.length; n += 2) {
    const k = f.items[n]!;
    const v = f.items[n + 1]!;
    if (setHas(seen, k)) return stop();
    setAdd(seen, k);
    if (k === "raddr") {
      if (v !== "0.0.0.0" && v !== "::") return stop();
    } else if (k === "rport") {
      if (v !== "0") return stop();
    } else if (k === "tcptype") {
      if (transport !== "tcp" || (v !== "active" && v !== "passive" && v !== "so")) {
        return stop();
      }
    } else if (k === "generation" || k === "network-id" || k === "network-cost") {
      num(v, MAX_SAFE_INTEGER);
    } else if (k === "ufrag") {
      if (!regexpTest(UFRAG_RE, v)) return stop();
    } else {
      return stop();
    }
  }
  if (
    setHas(seen, "raddr") !== setHas(seen, "rport") ||
    (transport === "tcp" && !setHas(seen, "tcptype"))
  ) {
    return stop();
  }
  return ObjectFreeze({
    type: "relay",
    transport,
    component,
    routeVerified: false,
  });
}
export const inspectRelayCandidate = (
  input: unknown,
): RtcResult<RelayCandidate> =>
  wrap(() => candidate(input), "CANDIDATE_REJECTED");
export function inspectRelaySdp(
  input: unknown,
): RtcResult<Readonly<{ candidateCount: number; routeVerified: false }>> {
  return wrap(() => {
    if (
      typeof input !== "string" ||
      input.length > 65536 ||
      regexpTest(SDP_ILLEGAL_RE, input)
    ) {
      return stop();
    }
    const encoded = utf8Encode(utf8Encoder, input);
    try {
      if ((ReflectApply(typedArrayByteLengthGet, encoded, []) as number) > 65536) {
        return stop();
      }
    } finally {
      try {
        typedArrayFill(encoded, 0);
      } catch {
        /* Best-effort wipe. */
      }
    }
    const trimmed = stringEndsWith(input, "\r\n") ? stringSlice(input, 0, -2) : input;
    const lines = splitByCrlf(trimmed);
    if (lines.length > 512 || lines.length < 5) return stop();
    for (let i = 0; i < lines.length; i++) {
      const l = lines.items[i]!;
      if (l.length === 0 || l.length > 2048 || regexpTest(SDP_LINE_BREAK_RE, l)) {
        return stop();
      }
    }
    let count = 0;
    let media = 0;
    const required = new NativeSet<string>();
    const singular = new NativeSet<string>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines.items[i]!;
      let label: string;
      if (stringStartsWith(line, "a=")) {
        const colon = stringIndexOf(line, ":");
        label = colon >= 0 ? stringSlice(line, 0, colon) : line;
      } else {
        label = stringSlice(line, 0, 2);
      }
      if (!stringStartsWith(line, "a=candidate:")) {
        if (setHas(singular, label)) return stop();
        setAdd(singular, label);
      }
      if (line === "v=0") {
        if (setHas(required, "v")) return stop();
        setAdd(required, "v");
      } else if (regexpTest(SDP_ORIGIN_RE, line)) {
        setAdd(required, "o");
      } else if (line === "s=-") {
        setAdd(required, "s");
      } else if (line === "t=0 0") {
        setAdd(required, "t");
      } else if (regexpTest(SDP_MEDIA_RE, line)) {
        if (++media > 1) return stop();
      } else if (regexpTest(SDP_CONN_RE, line)) {
        continue;
      } else if (stringStartsWith(line, "a=candidate:")) {
        candidate(stringSlice(line, 2));
        if (++count > 32) return stop();
      } else if (regexpTest(SDP_ATTR_RE, line)) {
        continue;
      } else {
        const numAttr = regexpExec(SDP_NUM_ATTR_RE, line);
        if (numAttr !== null) {
          num(
            numAttr[2]!,
            numAttr[1] === "sctp-port" ? 65535 : 0xffffffff,
          );
        } else {
          return stop();
        }
      }
    }
    if ((ReflectApply(setSizeGet, required, []) as number) !== 4 || media !== 1) return stop();
    return ObjectFreeze({ candidateCount: count, routeVerified: false });
  }, "CANDIDATE_REJECTED");
}
/** Caller-owned diagnostic template; it derives no allowlist, coverage or construction approval. */
export function relayConfigurationTemplate(
  input: unknown,
  nowMs: number,
): RtcResult<
  Readonly<{
    configuration: Readonly<RTCConfiguration>;
    constructionAllowed: false;
    routeVerified: false;
  }>
> {
  return wrap(() => {
    const r = strictData(input, TURN_KEYS);
    if (strictInt(r.expiresAtMs) <= strictInt(nowMs)) return stop("EXPIRED");
    const rawUrls = strictList(r.urls, 4);
    const urls: string[] = [];
    const seenUrls = new NativeSet<string>();
    for (let i = 0; i < rawUrls.length; i++) {
      const url = ascii(rawUrls[i], 512);
      const match = regexpExec(TURN_URL_RE, url);
      if (match === null) return stop();
      num(match[1]!, 65535, 1);
      if (setHas(seenUrls, url)) return stop();
      setAdd(seenUrls, url);
      defineElement(urls, i, url);
    }
    if (urls.length === 0 || (ReflectApply(setSizeGet, seenUrls, []) as number) !== urls.length) {
      return stop();
    }
    ObjectFreeze(urls);
    const server = ObjectFreeze({
      urls,
      username: ascii(r.username, 128),
      credential: ascii(r.credential, 256),
    });
    const iceServers: RTCIceServer[] = [];
    defineElement(iceServers, 0, server);
    ObjectFreeze(iceServers);
    const configuration = ObjectFreeze({
      iceTransportPolicy: "relay" as const,
      iceServers,
    });
    return ObjectFreeze({
      configuration,
      constructionAllowed: false,
      routeVerified: false,
    });
  }, "TURN_UNCONFIGURED");
}
export function rtcAvailability(
  input: unknown,
): RtcResult<
  Readonly<{
    constructionAllowed: false;
    coreManualAvailable: true;
    reason: "disabled" | "TURN_UNCONFIGURED" | "ROUTING_UNSUPPORTED";
  }>
> {
  return wrap(() => {
    const r = strictData(input, AVAILABILITY_KEYS);
    if (
      (r.policy !== "disabled" &&
        r.policy !== "relay-only" &&
        r.policy !== "direct-consented") ||
      typeof r.strictPrivate !== "boolean"
    ) {
      return stop();
    }
    return ObjectFreeze({
      constructionAllowed: false,
      coreManualAvailable: true,
      reason:
        r.policy === "disabled"
          ? "disabled"
          : r.strictPrivate || r.policy === "direct-consented"
            ? "ROUTING_UNSUPPORTED"
            : "TURN_UNCONFIGURED",
    });
  }, "ROUTING_UNSUPPORTED");
}
function isCandidateKind(value: unknown): boolean {
  return value === "relay" || value === "host" || value === "srflx" || value === "prflx";
}
export function assessSelectedPair(
  input: unknown,
): RtcResult<
  Readonly<{
    visibility: "unknown" | "relay-observed";
    mustClose: boolean;
    routeVerified: false;
  }>
> {
  return wrap(() => {
    if (input === null) {
      return ObjectFreeze({
        visibility: "unknown",
        mustClose: false,
        routeVerified: false,
      });
    }
    const r = strictData(input, PAIR_KEYS);
    if (!isCandidateKind(r.local) || !isCandidateKind(r.remote)) return stop();
    const relay = r.local === "relay" && r.remote === "relay";
    return ObjectFreeze({
      visibility: relay ? "relay-observed" : "unknown",
      mustClose: !relay,
      routeVerified: false,
    });
  }, "CANDIDATE_REJECTED");
}
