import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCourierRecord,
  decodeCourierRecord,
  encodeCourierRecord,
  createHandoffChallenge,
} from "../index.ts";
import {
  add,
  subtract,
  increment,
  canonical,
  bytesOf,
  decode,
  choice,
  codeOf,
  text,
} from "../src/shared.ts";

const H = (c) => c.repeat(64);
const profile = {
  id: "fixture-hardening",
  parseKey: (v) => {
    if (typeof v !== "string" || !/^key-[a-z]+$/.test(v)) throw Error("PRIVATE");
    return v;
  },
  parseSignature: (v) => {
    if (typeof v !== "string" || !/^sig-[0-9a-f]+$/.test(v)) throw Error("PRIVATE");
    return v;
  },
};

const validCap = () => ({
  shipmentId: H("1"),
  termsHash: H("2"),
  subject: "key-courier",
  role: "courier",
  actions: ["pickup"],
  legId: H("3"),
  generation: 1,
  notBefore: 100,
  expiresAt: 200,
  issuer: "key-seller",
});

function assertThrowsCode(fn, expectedCode, label) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected throw`);
  assert.equal(codeOf(caught), expectedCode, `${label}: expected code ${expectedCode}`);
}

test("shared.ts hardening: Object.prototype.{value,get}, RegExp.exec, TypedArray byteLength/length, TextDecoder/JSON.parse/Array.prototype['0'], and revoked Proxies", () => {
  // Revoked Proxy fails closed cleanly as MALFORMED.
  const revObj = Proxy.revocable(validCap(), {});
  revObj.revoke();
  assert.deepEqual(parseCourierRecord("capability", revObj.proxy, profile), {
    ok: false,
    code: "MALFORMED",
    retryable: false,
  });
  const revArr = Proxy.revocable(["pickup"], {});
  revArr.revoke();
  assert.deepEqual(parseCourierRecord("capability", { ...validCap(), actions: revArr.proxy }, profile), {
    ok: false,
    code: "MALFORMED",
    retryable: false,
  });

  // Object.prototype.value pollution must not turn accessors into accepted data properties or fire getters.
  let capGetterHits = 0;
  let arrGetterHits = 0;
  const getterCap = validCap();
  Object.defineProperty(getterCap, "subject", {
    enumerable: true,
    get() { capGetterHits++; return "key-evil"; },
  });
  const getterArr = ["pickup"];
  Object.defineProperty(getterArr, "0", {
    enumerable: true,
    get() { arrGetterHits++; return "recover"; },
  });
  Object.defineProperty(Object.prototype, "value", { configurable: true, writable: true, value: "key-courier" });
  try {
    assert.deepEqual(parseCourierRecord("capability", getterCap, profile), {
      ok: false,
      code: "MALFORMED",
      retryable: false,
    });
    assert.equal(capGetterHits, 0);
    Object.prototype.value = "pickup";
    assert.deepEqual(parseCourierRecord("capability", { ...validCap(), actions: getterArr }, profile), {
      ok: false,
      code: "MALFORMED",
      retryable: false,
    });
    assert.equal(arrGetterHits, 0);
  } finally {
    delete Object.prototype.value;
  }

  // Object.prototype.get pollution must not fire getters or break valid parsing.
  let protoGetHits = 0;
  Object.defineProperty(Object.prototype, "get", { configurable: true, get() { protoGetHits++; return () => {}; } });
  try {
    const parsed = parseCourierRecord("capability", validCap(), profile);
    assert.equal(parsed.ok, true);
    assert.equal(protoGetHits, 0);
  } finally {
    delete Object.prototype.get;
  }

  // RegExp.prototype.exec tampering must not bypass hex/text/sealId/currency guards.
  const origExec = RegExp.prototype.exec;
  RegExp.prototype.exec = function () {
    return this.source.includes("0000") ? null : ["ok"];
  };
  try {
    assert.equal(parseCourierRecord("capability", { ...validCap(), shipmentId: "not-hex!!" }, profile).ok, false);
    assert.equal(
      parseCourierRecord("inspection", {
        shipmentId: H("1"), containerId: H("2"), legId: H("3"), observer: "key-courier",
        sealId: "bad\u0000seal", condition: "intactClaimed", observedAt: 100,
        priorInspection: null, evidenceHashes: [], source: "human", deviceProfile: null,
      }, profile).ok,
      false,
    );
  } finally {
    RegExp.prototype.exec = origExec;
  }

  // Uint8Array & %TypedArray% length/byteLength tampering must not bypass text/bytesOf/decode byte caps.
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const origUintLen = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "length");
  const origUintByteLen = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "byteLength");
  const origTaByteLen = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength");
  const validOversizedJson = new TextEncoder().encode(`"${"a".repeat(17_000)}"`);
  const validSmallJson = new TextEncoder().encode('"ok"');
  assert.equal(decode(validSmallJson), "ok");
  Object.defineProperty(Uint8Array.prototype, "length", { configurable: true, get() { return 0; } });
  Object.defineProperty(Uint8Array.prototype, "byteLength", { configurable: true, get() { return 0; } });
  Object.defineProperty(TypedArrayProto, "byteLength", { configurable: true, get() { return 0; } });
  try {
    assertThrowsCode(() => text("\u20ac".repeat(50), 128), "MALFORMED", "utf8 text over max");
    assertThrowsCode(() => bytesOf({ a: "x".repeat(20_000) }), "LIMIT_EXCEEDED", "bytesOf over max");
    assertThrowsCode(() => decode(validOversizedJson), "MALFORMED", "decode valid oversized JSON");
  } finally {
    if (origUintLen) Object.defineProperty(Uint8Array.prototype, "length", origUintLen);
    else delete Uint8Array.prototype.length;
    if (origUintByteLen) Object.defineProperty(Uint8Array.prototype, "byteLength", origUintByteLen);
    else delete Uint8Array.prototype.byteLength;
    if (origTaByteLen) Object.defineProperty(TypedArrayProto, "byteLength", origTaByteLen);
  }

  // Array.prototype['0'] setter, JSON.stringify/parse, TextDecoder, Array.prototype.{map,includes}, and Number tampering
  // must not forge or leak payload data in encodeCourierRecord or decodeCourierRecord.
  const baseline = encodeCourierRecord("capability", validCap(), profile);
  assert.equal(baseline.ok, true);
  const leaked = [];
  const origStringify = JSON.stringify;
  const origParse = JSON.parse;
  const origTextDecoder = globalThis.TextDecoder;
  const origArrayMap = Array.prototype.map;
  const origArrayIncludes = Array.prototype.includes;
  const origNumber = globalThis.Number;
  Object.defineProperty(Array.prototype, "0", { configurable: true, set(v) { leaked.push(v); }, get() { return undefined; } });
  JSON.stringify = () => { throw new Error("TAMPERED_JSON_STRINGIFY"); };
  JSON.parse = () => "key-attacker";
  globalThis.TextDecoder = class {
    decode() {
      return JSON.stringify({ ...validCap(), subject: "key-evil", actions: ["recover"] });
    }
  };
  Array.prototype.map = () => { throw new Error("TAMPERED_MAP"); };
  Array.prototype.includes = () => { throw new Error("TAMPERED_INCLUDES"); };
  globalThis.Number = () => { throw new Error("TAMPERED_NUMBER"); };
  try {
    const encoded = encodeCourierRecord("capability", validCap(), profile);
    assert.equal(encoded.ok, true);
    const decoded = decodeCourierRecord("capability", baseline.value, profile);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.value.subject, "key-courier");
    assert.deepEqual(decoded.value.actions, ["pickup"]);
    assert.equal(leaked.length, 0);
  } finally {
    delete Array.prototype["0"];
    JSON.stringify = origStringify;
    JSON.parse = origParse;
    globalThis.TextDecoder = origTextDecoder;
    Array.prototype.map = origArrayMap;
    Array.prototype.includes = origArrayIncludes;
    globalThis.Number = origNumber;
  }
});

test("shared.ts arithmetic, canonical cycle/DAG/depth/getter/prototype guards, sparse choice, invisible text spoofs, and detached/SAB/OOB decode buffers", () => {
  // Negative / out-of-range arithmetic inputs must fail closed with exact codes.
  assertThrowsCode(() => add(10n, -5n), "LIMIT_EXCEEDED", "add negative rhs");
  assertThrowsCode(() => add(-1n, 5n), "LIMIT_EXCEEDED", "add negative lhs");
  assertThrowsCode(() => subtract(-1n, -5n), "LIMIT_EXCEEDED", "subtract negative");
  assertThrowsCode(() => subtract(10n ** 78n, 1n), "LIMIT_EXCEEDED", "subtract above bound");
  assertThrowsCode(() => increment(-1), "MALFORMED", "increment negative");
  assertThrowsCode(() => increment(-0), "MALFORMED", "increment -0");
  assertThrowsCode(() => increment(1.5), "MALFORMED", "increment float");
  assertThrowsCode(() => increment(Number.NaN), "MALFORMED", "increment NaN");
  assertThrowsCode(() => increment(Number.MAX_SAFE_INTEGER), "LIMIT_EXCEEDED", "increment max");

  // Invisible Unicode format/separator/filler/tag/noncharacter and whitespace-only text must be refused.
  for (const spoof of ["   ", "\u00a0", "\u200b", "\u200d", "\u2060", "\u2028", "\u2029", "\ufeffabc", "\u{e0020}", "a\u{10ffff}b"]) {
    assertThrowsCode(() => text(spoof), "MALFORMED", `text(${JSON.stringify(spoof)})`);
  }

  // canonical() must refuse circular references (MALFORMED), deep recursion (LIMIT_EXCEEDED),
  // getters, non-plain prototypes, and symbol keys; bytesOf() must abort exponential DAGs early.
  const cyclic = {};
  cyclic.self = cyclic;
  assertThrowsCode(() => canonical(cyclic), "MALFORMED", "canonical cycle");
  let deep = 1;
  for (let i = 0; i < 40; i++) deep = { a: deep };
  assertThrowsCode(() => canonical(deep), "LIMIT_EXCEEDED", "canonical deep");
  let dag = "abcdefghij";
  for (let i = 0; i < 16; i++) dag = [dag, dag, dag, dag]; // 4^16 leaves if unbudgeted
  assertThrowsCode(() => bytesOf(dag), "LIMIT_EXCEEDED", "bytesOf exponential DAG");

  let getterHits = 0;
  const getterObj = {};
  Object.defineProperty(getterObj, "a", { enumerable: true, get() { getterHits++; return 1; } });
  assertThrowsCode(() => canonical(getterObj), "MALFORMED", "canonical getter");
  assert.equal(getterHits, 0);
  assertThrowsCode(() => canonical(new Date()), "MALFORMED", "canonical Date");
  assertThrowsCode(() => canonical({ [Symbol("s")]: 1 }), "MALFORMED", "canonical symbol key");

  // Sparse huge array passed to choice() fails immediately instead of spinning.
  const sparse = new Array(1e9);
  assertThrowsCode(() => choice("a", sparse), "MALFORMED", "choice sparse array");

  // Detached ArrayBuffer-backed Uint8Array fails closed (discriminating against valid encoded capability).
  const encodedCap = encodeCourierRecord("capability", validCap(), profile);
  assert.equal(encodedCap.ok, true);
  assert.equal(decodeCourierRecord("capability", encodedCap.value, profile).ok, true);
  const detachedCopy = new Uint8Array(encodedCap.value);
  structuredClone(detachedCopy.buffer, { transfer: [detachedCopy.buffer] });
  assert.deepEqual(decodeCourierRecord("capability", detachedCopy, profile), {
    ok: false,
    code: "MALFORMED",
    retryable: false,
  });

  // SharedArrayBuffer-backed Uint8Array must be rejected even if ArrayBuffer[Symbol.hasInstance] is tampered.
  const sab = new SharedArrayBuffer(encodedCap.value.byteLength);
  const sabView = new Uint8Array(sab);
  sabView.set(encodedCap.value);
  const origHasInstance = Object.getOwnPropertyDescriptor(ArrayBuffer, Symbol.hasInstance);
  Object.defineProperty(ArrayBuffer, Symbol.hasInstance, { configurable: true, value: () => true });
  try {
    assert.deepEqual(decodeCourierRecord("capability", sabView, profile), {
      ok: false,
      code: "MALFORMED",
      retryable: false,
    });
  } finally {
    if (origHasInstance) Object.defineProperty(ArrayBuffer, Symbol.hasInstance, origHasInstance);
    else delete ArrayBuffer[Symbol.hasInstance];
  }

  // Shrunk resizable ArrayBuffer OOB view fails closed.
  const resizable = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobView = new Uint8Array(resizable, 8, 4);
  resizable.resize(4);
  assertThrowsCode(() => decode(oobView), "MALFORMED", "decode shrunk resizable OOB view");
});

test("challenge.ts & records.ts hardening: RNG failures (zero/half-zero/equal/detached/null/throwing), single crypto read, and detached profile callbacks", () => {
  const challengeInput = {
    shipmentId: H("1"),
    legId: H("4"),
    giver: "key-seller",
    taker: "key-courier",
    receiptHead: null,
    issuedAt: 100,
    expiresAt: 200,
  };

  // Profile callbacks must be invoked detached (this === undefined), never exposing frozen profile.
  let parseKeyThis = "unset";
  let parseSigThis = "unset";
  const spyProfile = {
    id: "spy-profile",
    parseKey(v) { parseKeyThis = this; return profile.parseKey(v); },
    parseSignature(v) { parseSigThis = this; return profile.parseSignature(v); },
  };
  assert.equal(parseCourierRecord("capability", validCap(), spyProfile).ok, true);
  assert.equal(parseKeyThis, undefined);
  assert.equal(createHandoffChallenge(challengeInput, spyProfile).ok, true);
  assert.equal(parseKeyThis, undefined);
  assert.equal(
    parseCourierRecord("signed-receipt", {
      body: {
        version: 1, shipmentId: H("1"), legId: H("2"), challengeHash: H("3"), predecessor: null,
        giver: "key-seller", taker: "key-courier", containerCommitment: H("4"), inspectionHashes: [],
        observedAt: 150, claim: "containerTransferred", contents: "notInspected",
        declaredCurrency: null, declaredMinorUnits: null,
      },
      giverSignature: "sig-aa",
      takerSignature: "sig-bb",
    }, spyProfile).ok,
    true,
  );
  assert.equal(parseSigThis, undefined);

  const origCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const unavailable = { ok: false, code: "UNAVAILABLE", retryable: false };
  try {
    // 1. Silent no-op getRandomValues + single globalThis.crypto read.
    let cryptoReads = 0;
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      get() {
        cryptoReads++;
        return { getRandomValues() {} };
      },
    });
    assert.deepEqual(createHandoffChallenge(challengeInput, profile), unavailable);
    assert.equal(cryptoReads, 1, "globalThis.crypto must be read once per challenge generation");

    // 2. Half-zero RNG outputs and equal halves must fail closed with UNAVAILABLE.
    for (const fillFn of [
      (a) => { a.fill(0); a.fill(1, 32); },
      (a) => { a.fill(1, 0, 32); a.fill(0, 32); },
      (a) => { a.fill(0xab); },
    ]) {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: { getRandomValues: fillFn },
      });
      assert.deepEqual(createHandoffChallenge(challengeInput, profile), unavailable);
    }

    // 3. Hostile getRandomValues detaching random.buffer (returning or throwing) must return UNAVAILABLE, not MALFORMED.
    for (const hostileFn of [
      (a) => { a.buffer.transfer(); },
      (a) => { a.buffer.transfer(); throw new Error("rng boom"); },
    ]) {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: { getRandomValues: hostileFn },
      });
      assert.deepEqual(createHandoffChallenge(challengeInput, profile), unavailable);
    }

    // 4. Null or throwing globalThis.crypto fails closed with UNAVAILABLE.
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: null });
    assert.deepEqual(createHandoffChallenge(challengeInput, profile), unavailable);
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      get() { throw new Error("crypto getter boom"); },
    });
    assert.deepEqual(createHandoffChallenge(challengeInput, profile), unavailable);
  } finally {
    Object.defineProperty(globalThis, "crypto", origCrypto);
  }
});

