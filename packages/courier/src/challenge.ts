/** Public coordination nonces only. No profile/signature/identity or proximity assertion is created. */
import {
  parseCourierRecord,
  profileOf,
  type CourierProfile,
  type CourierRecord,
} from "./records.ts";
import {
  data,
  hex,
  integer,
  text,
  optional,
  result,
  stop,
  type CourierResult,
} from "./shared.ts";

const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectFreeze = Object.freeze;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ReflectApply = Reflect.apply;
const NativeUint8Array = Uint8Array;
const NativeDataView = DataView;
const dataViewGetUint8Fn = DataView.prototype.getUint8;
const dataViewGetUint8 = (view: DataView, offset: number): number =>
  ReflectApply(dataViewGetUint8Fn, view, [offset]);
const TypedArrayProto = ObjectGetPrototypeOf(Uint8Array.prototype) as object;
const typedArrayByteLengthGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  "byteLength",
)!.get!;
const typedArrayBufferGet = ObjectGetOwnPropertyDescriptor(
  TypedArrayProto,
  "buffer",
)!.get!;
const typedArrayFillFn = (TypedArrayProto as Uint8Array).fill as (
  this: Uint8Array,
  v: number,
) => Uint8Array;
const typedArrayFill = (target: Uint8Array, value: number): Uint8Array =>
  ReflectApply(typedArrayFillFn, target, [value]);
const HEX_CHARS = "0123456789abcdef";
const CHALLENGE_INPUT_FIELDS = ObjectFreeze([
  "shipmentId",
  "legId",
  "giver",
  "taker",
  "receiptHead",
  "issuedAt",
  "expiresAt",
]);
const optionalHex = optional(hex);

function dataDescriptor(value: unknown): PropertyDescriptor {
  const desc = ObjectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc;
}

function encodeHexSlice(
  view: DataView,
  start: number,
  end: number,
): { hex: string; nonZero: boolean } {
  let out = "";
  let nonZero = false;
  for (let i = start; i < end; i++) {
    const b = dataViewGetUint8(view, i);
    if (b !== 0) nonZero = true;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return { hex: out, nonZero };
}

export function createHandoffChallenge(
  input: unknown,
  profile: CourierProfile,
): CourierResult<CourierRecord> {
  return result(() => {
    const r = data(input, CHALLENGE_INPUT_FIELDS);
    const p = profileOf(profile);
    const shipmentId = hex(r.shipmentId);
    const legId = hex(r.legId);
    const giver = text(ReflectApply(p.parseKey, undefined, [r.giver]), 512);
    const taker = text(ReflectApply(p.parseKey, undefined, [r.taker]), 512);
    const receiptHead = optionalHex(r.receiptHead);
    const issuedAt = integer(r.issuedAt);
    const expiresAt = integer(r.expiresAt);
    if (
      giver === taker ||
      expiresAt <= issuedAt ||
      expiresAt - issuedAt > 120
    ) {
      return stop();
    }
    let cryptoObj: unknown;
    let getRandomValues: unknown;
    try {
      cryptoObj = globalThis.crypto;
      getRandomValues =
        cryptoObj !== null &&
        (typeof cryptoObj === "object" || typeof cryptoObj === "function")
          ? (cryptoObj as { getRandomValues?: unknown }).getRandomValues
          : undefined;
    } catch {
      return stop("UNAVAILABLE");
    }
    if (typeof getRandomValues !== "function") return stop("UNAVAILABLE");
    const random = new NativeUint8Array(64);
    try {
      let view: DataView;
      try {
        ReflectApply(
          getRandomValues as (buf: Uint8Array) => unknown,
          cryptoObj,
          [random],
        );
        const byteLength = ReflectApply(
          typedArrayByteLengthGet,
          random,
          [],
        ) as number;
        if (byteLength !== 64) return stop("UNAVAILABLE");
        const buf = ReflectApply(typedArrayBufferGet, random, []) as ArrayBuffer;
        view = new NativeDataView(buf, 0, 64);
      } catch {
        return stop("UNAVAILABLE");
      }
      const id = encodeHexSlice(view, 0, 32);
      const nonce = encodeHexSlice(view, 32, 64);
      if (!id.nonZero || !nonce.nonZero || id.hex === nonce.hex) {
        return stop("UNAVAILABLE");
      }
      const candidate = ObjectCreate(null) as Record<string, unknown>;
      ObjectDefineProperty(candidate, "challengeId", dataDescriptor(id.hex));
      ObjectDefineProperty(candidate, "shipmentId", dataDescriptor(shipmentId));
      ObjectDefineProperty(candidate, "legId", dataDescriptor(legId));
      ObjectDefineProperty(candidate, "giver", dataDescriptor(giver));
      ObjectDefineProperty(candidate, "taker", dataDescriptor(taker));
      ObjectDefineProperty(candidate, "receiptHead", dataDescriptor(receiptHead));
      ObjectDefineProperty(candidate, "nonce", dataDescriptor(nonce.hex));
      ObjectDefineProperty(candidate, "issuedAt", dataDescriptor(issuedAt));
      ObjectDefineProperty(candidate, "expiresAt", dataDescriptor(expiresAt));
      const parsed = parseCourierRecord("challenge", candidate, p);
      if (!parsed.ok) return stop(parsed.code);
      return parsed.value;
    } finally {
      try {
        typedArrayFill(random, 0);
      } catch {
        // Hostile getRandomValues may detach random.buffer; preserve the UNAVAILABLE error.
      }
    }
  });
}

