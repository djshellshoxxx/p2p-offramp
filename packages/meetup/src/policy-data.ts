/** Internal local policy discipline. No sensor, route, proof or economic authority. */
import { parseTradeBinding, type TradeBinding } from "../../schemas/index.ts";
import {
  data,
  eventTargetAddListener,
  eventTargetRemoveListener,
  hex,
  integer,
  codeOf as sharedCode,
  type MeetupErrorCode,
} from "./shared.ts";
export type PolicyCode =
  | MeetupErrorCode
  | "BAD_SIGNATURE"
  | "UNTRUSTED_PUBLISHER"
  | "UNSUPPORTED_LICENSE"
  | "REVISION_CONFLICT"
  | "MAP_UNCONFIGURED"
  | "HASH_MISMATCH"
  | "BUDGET_EXCEEDED"
  | "ROUTING_UNSUPPORTED"
  | "OUTSIDE_BUNDLE";
export type PolicyResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: PolicyCode }> }>;
const errors = new WeakMap<object, PolicyCode>();
export const policyStop = (code: PolicyCode = "INVALID_INPUT"): never => {
  const e = new Error("Optional meetup operation refused.");
  errors.set(e, code);
  throw e;
};
const code = (e: unknown): PolicyCode =>
  typeof e === "object" && e !== null
    ? (errors.get(e) ?? sharedCode(e))
    : "INVALID_INPUT";
const policyFailure = (c: PolicyCode): PolicyResult<never> =>
  Object.freeze({ ok: false, error: Object.freeze({ code: c }) });
export function policyResult<T>(work: () => T): PolicyResult<T> {
  try {
    return Object.freeze({ ok: true, value: work() });
  } catch (e) {
    return policyFailure(code(e));
  }
}
export interface PolicyScope {
  readonly binding: TradeBinding;
  readonly tradeHash: string;
  readonly termsHash: string;
  readonly accountKey: string;
  readonly peerKey: string;
}
function parsePolicyScope(input: unknown): PolicyScope {
  const s = data(input, [
      "binding",
      "tradeHash",
      "termsHash",
      "accountKey",
      "peerKey",
    ]),
    out = Object.freeze({
      binding: parseTradeBinding(s.binding),
      tradeHash: hex(s.tradeHash, 64),
      termsHash: hex(s.termsHash, 64),
      accountKey: hex(s.accountKey, 64),
      peerKey: hex(s.peerKey, 64),
    });
  if (out.accountKey === out.peerKey) return policyStop();
  return out;
}
export function policyText(v: unknown, max: number, empty = false): string {
  if (
    typeof v !== "string" ||
    v.length > max ||
    (!empty && !v.length) ||
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(
      v,
    ) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      v,
    )
  )
    return policyStop();
  return v;
}
const policyReflect = <T>(read: () => T): T => {
  try {
    return read();
  } catch {
    return policyStop();
  }
};
/** RFC8785 subset for detached fixed schemas; safe integers include negative public coordinates. */
export function policyCanonical(v: unknown, depth = 0): string {
  if (depth > 16) return policyStop();
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || Object.is(v, -0)) return policyStop();
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    policyText(v, 2 * 1024 * 1024, true);
    return JSON.stringify(v);
  }
  if (policyReflect(() => Array.isArray(v))) {
    if (policyReflect(() => Object.getPrototypeOf(v)) !== Array.prototype)
      return policyStop();
    const lenDesc = policyReflect(() => Object.getOwnPropertyDescriptor(v, "length"));
    const length = lenDesc && "value" in lenDesc ? lenDesc.value : -1;
    if (
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      policyReflect(() => Reflect.ownKeys(v as object)).length !== length + 1
    )
      return policyStop();
    const items: string[] = [];
    for (let i = 0; i < length; i++) {
      const desc = policyReflect(() =>
        Object.getOwnPropertyDescriptor(v, String(i)),
      );
      if (!desc || !desc.enumerable || !("value" in desc)) return policyStop();
      items.push(policyCanonical(desc.value, depth + 1));
    }
    return "[" + items.join(",") + "]";
  }
  if (v && typeof v === "object") {
    const proto: unknown = policyReflect(() => Object.getPrototypeOf(v));
    if (proto !== Object.prototype && proto !== null) return policyStop();
    const rawKeys = policyReflect(() => Reflect.ownKeys(v));
    const keys: string[] = [];
    for (const key of rawKeys) {
      if (
        typeof key !== "string" ||
        key === "__proto__" ||
        key === "constructor" ||
        key === "prototype"
      )
        return policyStop();
      const desc = policyReflect(() => Object.getOwnPropertyDescriptor(v, key));
      if (!desc || !desc.enumerable || !("value" in desc)) return policyStop();
      policyText(key, 256, true);
      keys.push(key);
    }
    keys.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return (
      "{" +
      keys
        .map(
          (k) =>
            JSON.stringify(k) +
            ":" +
            policyCanonical(
              policyReflect(() => Object.getOwnPropertyDescriptor(v, k))!.value,
              depth + 1,
            ),
        )
        .join(",") +
      "}"
    );
  }
  return policyStop();
}
export const policyBytes = (v: unknown): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(policyCanonical(v));
const base = Object.getPrototypeOf(Uint8Array.prototype),
  tagGetter = Object.getOwnPropertyDescriptor(base, Symbol.toStringTag)!.get!,
  lengthGetter = Object.getOwnPropertyDescriptor(base, "byteLength")!.get!,
  offsetGetter = Object.getOwnPropertyDescriptor(base, "byteOffset")!.get!,
  bufferGetter = Object.getOwnPropertyDescriptor(base, "buffer")!.get!;
function readGenuineUint8View(
  input: unknown,
  max: number,
): Uint8Array<ArrayBuffer> {
  let tag: unknown, n: number, offset: number, b: unknown;
  try {
    tag = Reflect.apply(tagGetter, input, []);
    n = Reflect.apply(lengthGetter, input, []) as number;
    offset = Reflect.apply(offsetGetter, input, []) as number;
    b = Reflect.apply(bufferGetter, input, []) as unknown;
  } catch {
    return policyStop();
  }
  if (tag !== "Uint8Array") return policyStop();
  if (!Number.isSafeInteger(n) || n < 0 || n > max)
    return policyStop("CAPACITY_EXCEEDED");
  if (!Number.isSafeInteger(offset) || offset < 0) return policyStop();
  if (!(b instanceof ArrayBuffer)) return policyStop();
  return new Uint8Array(b, offset, n);
}
export function policyCopy(
  input: unknown,
  max: number,
): Uint8Array<ArrayBuffer> {
  const view = readGenuineUint8View(input, max);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}
class PolicyJsonParser {
  #index = 0;
  #nodes = 0;
  readonly #source: string;
  constructor(source: string) {
    this.#source = source;
  }
  #ws(): void {
    while (/[\t\n\r ]/.test(this.#source[this.#index] ?? "x")) this.#index++;
  }
  #string(): string {
    const start = this.#index++;
    for (;;) {
      const character = this.#source[this.#index++];
      if (character === undefined) return policyStop();
      if (character === "\\") {
        if (this.#source[this.#index++] === undefined) return policyStop();
      } else if (character === '"') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(this.#source.slice(start, this.#index));
        } catch {
          return policyStop();
        }
        if (
          typeof parsed !== "string" ||
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
            parsed,
          )
        )
          return policyStop();
        return parsed;
      }
    }
  }
  #literal(word: string, value: unknown): unknown {
    if (this.#source.startsWith(word, this.#index)) {
      this.#index += word.length;
      return value;
    }
    return policyStop();
  }
  #value(depth: number): unknown {
    if (depth > 8 || ++this.#nodes > 500_000) return policyStop();
    this.#ws();
    const character = this.#source[this.#index];
    if (character === '"') return this.#string();
    if (character === "t") return this.#literal("true", true);
    if (character === "f") return this.#literal("false", false);
    if (character === "n") return this.#literal("null", null);
    if (character === "[") {
      this.#index++;
      this.#ws();
      const items: unknown[] = [];
      if (this.#source[this.#index] === "]") {
        this.#index++;
        return items;
      }
      for (;;) {
        if (items.length >= 65_536) return policyStop("CAPACITY_EXCEEDED");
        items.push(this.#value(depth + 1));
        this.#ws();
        const separator = this.#source[this.#index++];
        if (separator === "]") return items;
        if (separator !== ",") return policyStop();
      }
    }
    if (character === "{") {
      this.#index++;
      this.#ws();
      const value: Record<string, unknown> = Object.create(
        null,
      ) as Record<string, unknown>;
      if (this.#source[this.#index] === "}") {
        this.#index++;
        return value;
      }
      for (let count = 0; ; count++) {
        this.#ws();
        if (this.#source[this.#index] !== '"' || count >= 32)
          return policyStop();
        const key = this.#string();
        if (
          Object.hasOwn(value, key) ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        )
          return policyStop();
        this.#ws();
        if (this.#source[this.#index++] !== ":") return policyStop();
        value[key] = this.#value(depth + 1);
        this.#ws();
        const separator = this.#source[this.#index++];
        if (separator === "}") return value;
        if (separator !== ",") return policyStop();
      }
    }
    const start = this.#index;
    if (this.#source[this.#index] === "-") this.#index++;
    while (/[0-9]/.test(this.#source[this.#index] ?? "x")) this.#index++;
    const encoded = this.#source.slice(start, this.#index);
    if (encoded === "-0" || !/^-?(0|[1-9][0-9]{0,15})$/.test(encoded))
      return policyStop();
    const parsed = Number(encoded);
    if (!Number.isSafeInteger(parsed) || Object.is(parsed, -0))
      return policyStop();
    return parsed;
  }
  parse(): unknown {
    const value = this.#value(0);
    this.#ws();
    if (this.#index !== this.#source.length) return policyStop();
    return value;
  }
}
export function policyJson(b: Uint8Array, max: number): unknown {
  const view = readGenuineUint8View(b, max);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      view,
    );
  } catch {
    return policyStop();
  }
  if (text.charCodeAt(0) === 0xfeff) return policyStop();
  return new PolicyJsonParser(text).parse();
}
export function assertPolicyCanonical(b: Uint8Array, v: unknown): void {
  const e = policyBytes(v);
  try {
    if (e.length !== b.length || e.some((x, i) => x !== b[i]))
      return policyStop();
  } finally {
    e.fill(0);
  }
}
export function createPolicyOwner(
  scopeInput: unknown,
  isCurrent: (scope: PolicyScope) => boolean,
  operationMs = 5000,
) {
  integer(operationMs, 1, 30000);
  const scope = parsePolicyScope(scopeInput);
  if (typeof isCurrent !== "function") return policyStop();
  let closed = false,
    busy = false,
    active: AbortController | undefined;
  const buffers = new Set<Uint8Array>(),
    listeners = new Set<() => void>();
  const close = () => {
    if (closed) return;
    closed = true;
    active?.abort();
    for (const b of buffers) b.fill(0);
    buffers.clear();
    for (const f of listeners) {
      try {
        f();
      } catch {}
    }
    listeners.clear();
  };
  const guard = () => {
    if (closed) return policyStop("LOCKED");
    let good = false;
    try {
      good = isCurrent(scope) === true;
    } catch {}
    if (closed || !good) {
      close();
      return policyStop("LOCKED");
    }
  };
  const own = (b: Uint8Array<ArrayBuffer>) => {
      buffers.add(b);
      try {
        guard();
      } catch (error) {
        b.fill(0);
        buffers.delete(b);
        throw error;
      }
      return b;
    },
    release = (b: Uint8Array) => {
      b.fill(0);
      buffers.delete(b);
    };
  const run = async <T>(
    work: (signal: AbortSignal) => Promise<T>,
    assertPublication: () => void = () => undefined,
  ): Promise<PolicyResult<T>> => {
    if (busy) return policyFailure("CONFLICT");
    busy = true;
    const control = new AbortController();
    active = control;
    let timer: ReturnType<typeof setTimeout> | undefined,
      abort: (() => void) | undefined;
    try {
      guard();
      const cancellation = new Promise<never>((_, reject) => {
          abort = () => {
            try {
              policyStop("LOCKED");
            } catch (e) {
              reject(e);
            }
          };
          Reflect.apply(eventTargetAddListener, control.signal, [
            "abort",
            abort,
            { once: true },
          ]);
        }),
        deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            try {
              policyStop("TIMEOUT");
            } catch (e) {
              reject(e);
            }
            close();
          }, operationMs);
        });
      const value = await Promise.race([
        Promise.resolve().then(() => {
          guard();
          return work(control.signal);
        }),
        cancellation,
        deadline,
      ]);
      guard();
      assertPublication();
      if (closed) return policyStop("LOCKED");
      return Object.freeze({ ok: true, value });
    } catch (e) {
      return policyFailure(code(e));
    } finally {
      for (const b of buffers) b.fill(0);
      buffers.clear();
      if (timer !== undefined) {
        try {
          clearTimeout(timer);
        } catch {}
      }
      if (abort) {
        try {
          Reflect.apply(eventTargetRemoveListener, control.signal, [
            "abort",
            abort,
          ]);
        } catch {}
      }
      active = undefined;
      busy = false;
    }
  };
  guard();
  return Object.freeze({
    scope,
    guard,
    own,
    release,
    run,
    close,
    onClose: (f: () => void) => {
      guard();
      listeners.add(f);
      return () => {
        listeners.delete(f);
      };
    },
  });
}
export type PolicyOwner = ReturnType<typeof createPolicyOwner>;
export { createPolicyVault, type PolicyVaultOptions } from "./policy-vault.ts";
