import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBackupVerificationReceipt } from '../src/backup-verification.ts';
import {
  parseRuntimeTransportSelection,
  parseRuntimeSelectTransportMode,
  TransportSelectionValidationError,
} from '../src/transport-selection.ts';
import {
  transportId,
  transportChannel,
  parseTransportRequest,
  parseTransportEvidence,
  parseTransportGrant,
  TransportValidationError,
} from '../src/transport.ts';
import {
  TRADE_DRAFT_LIBRARY_FORMAT,
  parseTradeDraftDefaults,
  parseTradeDraftInput,
  parseTradeDraftLibrary,
  parseTradeDraftChange,
  encodeTradeDraftLibraryPayload,
  decodeTradeDraftLibraryPayload,
} from '../src/trade-drafts.ts';
import { ValidationError } from '../src/vault.ts';

const nativeDefineProperty = Object.defineProperty;
const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const nativeObjectCreate = Object.create;
const nativeObjectKeys = Object.keys;
const nativeTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const nativeSetProto = Set.prototype;
const nativeMap = Map;
const nativeMapHas = Map.prototype.has;
const nativeMapSet = Map.prototype.set;
const nativeMapGet = Map.prototype.get;
const nativeReflectApply = Reflect.apply;

function nullDesc(fields) {
  const d = nativeObjectCreate(null);
  const keys = nativeObjectKeys(fields);
  for (let i = 0; i < keys.length; i++) d[keys[i]] = fields[keys[i]];
  return d;
}

function setSavedSlot(arr, index, value) {
  const d = nativeObjectCreate(null);
  d.value = value;
  d.writable = true;
  d.enumerable = true;
  d.configurable = true;
  nativeDefineProperty(arr, index, d);
}

function withPatches(patches, fn) {
  const saved = [];
  let savedLen = 0;
  const seen = new nativeMap();
  try {
    for (let i = 0; i < patches.length; i++) {
      const entry = patches[i];
      const target = entry[0];
      const prop = entry[1];
      const desc = entry[2];
      let propMap = nativeReflectApply(nativeMapGet, seen, [target]);
      if (!propMap) {
        propMap = new nativeMap();
        nativeReflectApply(nativeMapSet, seen, [target, propMap]);
      }
      if (!nativeReflectApply(nativeMapHas, propMap, [prop])) {
        const orig = nativeGetOwnPropertyDescriptor(target, prop);
        nativeReflectApply(nativeMapSet, propMap, [prop, true]);
        const rec = nativeObjectCreate(null);
        rec.target = target;
        rec.prop = prop;
        rec.orig = orig;
        setSavedSlot(saved, savedLen++, rec);
      }
      nativeDefineProperty(target, prop, nullDesc(desc));
    }
    return fn();
  } finally {
    for (let i = savedLen - 1; i >= 0; i--) {
      const rec = saved[i];
      if (rec.orig === undefined) delete rec.target[rec.prop];
      else nativeDefineProperty(rec.target, rec.prop, rec.orig);
    }
  }
}

test('backup-verification.ts rejects -0 revision, Object.prototype.{value,enumerable} smuggling, Proxy inputs, and resists intrinsic tampering', () => {
  const valid = () => ({
    profileId: 'a'.repeat(32),
    revision: 3,
    scope: 'complete-profile-v1',
    envelopeSha256: 'b'.repeat(64),
    backupSha256: 'c'.repeat(64),
  });

  // 1. -0 revision rejected
  assert.throws(() => parseBackupVerificationReceipt({ ...valid(), revision: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');

  // 2. Getter + type-valid Object.prototype.value smuggling and non-enumerable fields under Object.prototype.enumerable = true rejected
  let getterHits = 0;
  const getterReceipt = valid();
  delete getterReceipt.revision;
  Object.defineProperty(getterReceipt, 'revision', { enumerable: true, configurable: true, get() { getterHits++; return 3; } });

  const nonEnumReceipt = {};
  for (const [k, v] of Object.entries(valid())) {
    Object.defineProperty(nonEnumReceipt, k, { enumerable: false, configurable: true, value: v });
  }

  withPatches(
    [
      [Object.prototype, 'value', { configurable: true, writable: true, value: 3 }],
      [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
    ],
    () => {
      assert.throws(() => parseBackupVerificationReceipt(getterReceipt), (e) => e instanceof ValidationError);
      assert.throws(() => parseBackupVerificationReceipt(nonEnumReceipt), (e) => e instanceof ValidationError);
    },
  );
  assert.equal(getterHits, 0);

  // 3. Proxy receipt rejected with 0 traps
  let proxyTraps = 0;
  const proxyReceipt = new Proxy(valid(), new Proxy({}, { get(_, t) { return (...a) => { proxyTraps++; return Reflect[t](...a); }; } }));
  assert.throws(() => parseBackupVerificationReceipt(proxyReceipt), (e) => e instanceof ValidationError);
  assert.equal(proxyTraps, 0);

  // 4. Full throwing + non-throwing intrinsic tampering
  const boom = () => { throw new Error('tampered intrinsic'); };
  const parsed = withPatches(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
      [Array, 'isArray', { configurable: true, writable: true, value: () => true }],
      [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
    ],
    () => parseBackupVerificationReceipt(valid()),
  );
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(parsed, valid());
});

test('transport-selection.ts rejects Object.prototype.{value,enumerable} smuggling, Proxy containers, and resists intrinsic tampering', () => {
  const validSel = () => ({ version: 1, mode: 'ordinary', brokerGeneration: 0, brokeredChannels: ['update', 'rpc'] });
  const validMode = () => ({ mode: 'strict', expectedBrokerGeneration: 0, ordinaryConsent: false });

  // 1. Getter field & getter array element under type-valid Object.prototype.value + non-enumerable fields under Object.prototype.enumerable = true
  let getterHits = 0;
  const getterMode = validMode();
  delete getterMode.mode;
  Object.defineProperty(getterMode, 'mode', { enumerable: true, configurable: true, get() { getterHits++; return 'strict'; } });

  const getterChannels = [];
  Object.defineProperty(getterChannels, '0', { enumerable: true, configurable: true, get() { getterHits++; return 'relay'; } });

  const nonEnumSel = {};
  for (const [k, v] of Object.entries(validSel())) {
    Object.defineProperty(nonEnumSel, k, { enumerable: false, configurable: true, value: v });
  }

  withPatches(
    [
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'strict' }],
      [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
    ],
    () => {
      assert.throws(() => parseRuntimeSelectTransportMode(getterMode), (e) => e instanceof TransportSelectionValidationError);
      assert.throws(() => parseRuntimeTransportSelection(nonEnumSel), (e) => e instanceof TransportSelectionValidationError);
    },
  );
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: 'relay' }]],
    () => {
      assert.throws(
        () => parseRuntimeTransportSelection({ ...validSel(), brokeredChannels: getterChannels }),
        (e) => e instanceof TransportSelectionValidationError,
      );
    },
  );
  assert.equal(getterHits, 0);

  // 2. Hostile throwing Proxy traps normalize without leaking secrets, and get traps are never invoked on Proxy containers
  let getTraps = 0;
  const throwingProxy = (target, trap) => new Proxy(target, { [trap]() { throw new Error('SECRET proxy failure'); } });
  for (const trap of ['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor']) {
    assert.throws(
      () => parseRuntimeTransportSelection(throwingProxy(validSel(), trap)),
      (e) => e instanceof TransportSelectionValidationError && !/SECRET/.test(e.message),
    );
    assert.throws(
      () => parseRuntimeTransportSelection({ ...validSel(), brokeredChannels: throwingProxy(['relay'], trap) }),
      (e) => e instanceof TransportSelectionValidationError && !/SECRET/.test(e.message),
    );
  }
  const getTrapSel = new Proxy(validSel(), { get() { getTraps++; throw new Error('SECRET get trap'); } });
  const getTrapCh = new Proxy(['relay'], { get() { getTraps++; throw new Error('SECRET get trap'); } });
  const detachedFromProxy = parseRuntimeTransportSelection({ ...parseRuntimeTransportSelection(getTrapSel), brokeredChannels: getTrapCh });
  assert.equal(getTraps, 0);
  assert.deepEqual(detachedFromProxy.brokeredChannels, ['relay']);

  // 3. Full intrinsic tampering (canonical channel ordering preserved, frozen output, Array['0'] setter defeated, Object.is captured)
  const boom = () => { throw new Error('tampered intrinsic'); };
  const out = withPatches(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Object, 'is', { configurable: true, writable: true, value: boom }],
      [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
      [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
      [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'filter', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
      [Array.prototype, '0', { configurable: true, set: boom, get: () => 'polluted' }],
      [nativeSetProto, 'has', { configurable: true, writable: true, value: boom }],
      [nativeSetProto, 'add', { configurable: true, writable: true, value: boom }],
      [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
    ],
    () => ({
      sel: parseRuntimeTransportSelection(validSel()),
      cmd: parseRuntimeSelectTransportMode(validMode()),
    }),
  );
  // Discriminating: -0 must STILL be rejected even when Object.is is tampered to always return false
  withPatches(
    [[Object, 'is', { configurable: true, writable: true, value: () => false }]],
    () => {
      assert.throws(() => parseRuntimeTransportSelection({ ...validSel(), brokerGeneration: -0 }), (e) => e instanceof TransportSelectionValidationError);
      assert.throws(() => parseRuntimeSelectTransportMode({ ...validMode(), expectedBrokerGeneration: -0 }), (e) => e instanceof TransportSelectionValidationError);
    },
  );
  assert.equal(Object.isFrozen(out.sel), true);
  assert.equal(Object.isFrozen(out.sel.brokeredChannels), true);
  assert.deepEqual(out.sel.brokeredChannels, ['rpc', 'update']);
  assert.equal(Object.isFrozen(out.cmd), true);
  assert.deepEqual(out.cmd, validMode());
});

test('transport.ts rejects Object.prototype.{value,enumerable} smuggling, Proxy containers, and resists URL/RegExp/Array intrinsic tampering', () => {
  const validReq = () => ({ channel: 'rpc', endpointId: 'rpc-main', method: 'read' });
  const validEp = () => ({ id: 'rpc-main', channel: 'rpc', url: 'https://rpc.example/api', adapterId: 'direct-v1', methods: ['read', 'publish'] });
  const validEv = () => ({ channel: 'rpc', coverage: 'direct', adapterId: 'direct-v1', expiresAt: 1000 });
  const validGrant = () => ({ version: 1, request: validReq(), endpoint: validEp(), evidence: validEv(), directConsent: true });

  // 1. Getter field & getter array element under type-valid Object.prototype.value + non-enumerable fields under Object.prototype.enumerable = true
  let getterHits = 0;
  const getterMethods = [];
  Object.defineProperty(getterMethods, '0', { enumerable: true, configurable: true, get() { getterHits++; return 'read'; } });

  const getterReq = validReq();
  delete getterReq.method;
  Object.defineProperty(getterReq, 'method', { enumerable: true, configurable: true, get() { getterHits++; return 'read'; } });

  const nonEnumReq = {};
  for (const [k, v] of Object.entries(validReq())) {
    Object.defineProperty(nonEnumReq, k, { enumerable: false, configurable: true, value: v });
  }

  withPatches(
    [
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'read' }],
      [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
    ],
    () => {
      assert.throws(() => parseTransportRequest(getterReq), (e) => e instanceof TransportValidationError);
      assert.throws(() => parseTransportRequest(nonEnumReq), (e) => e instanceof TransportValidationError);
      assert.throws(
        () => parseTransportGrant({ ...validGrant(), endpoint: { ...validEp(), methods: getterMethods } }),
        (e) => e instanceof TransportValidationError,
      );
    },
  );
  assert.equal(getterHits, 0);

  // 2. Proxy containers fail closed with 0 traps
  let proxyTraps = 0;
  const makeProxy = (target) => new Proxy(target, new Proxy({}, { get(_, t) { return (...a) => { proxyTraps++; return Reflect[t](...a); }; } }));
  assert.throws(() => parseTransportGrant(makeProxy(validGrant())), (e) => e instanceof TransportValidationError);
  assert.throws(() => parseTransportGrant({ ...validGrant(), endpoint: { ...validEp(), methods: makeProxy(['read']) } }), (e) => e instanceof TransportValidationError);
  assert.equal(proxyTraps, 0);

  // 3. Full intrinsic tampering including URL/URL.prototype/RegExp/Array/Object.freeze
  const boom = () => { throw new Error('tampered intrinsic'); };
  const out = withPatches(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
      [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
      [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
      [Array.prototype, '0', { configurable: true, set: boom, get: () => 'polluted' }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
      [globalThis, 'URL', { configurable: true, writable: true, value: boom }],
      [URL.prototype, 'protocol', { configurable: true, get: boom }],
      [URL.prototype, 'username', { configurable: true, get: boom }],
      [URL.prototype, 'password', { configurable: true, get: boom }],
      [URL.prototype, 'hash', { configurable: true, get: boom }],
      [URL.prototype, 'href', { configurable: true, get: boom }],
    ],
    () => ({
      id: transportId('rpc-main_1.0'),
      ch: transportChannel('wallet'),
      ev: parseTransportEvidence(validEv()),
      grant: parseTransportGrant(validGrant()),
    }),
  );
  assert.equal(out.id, 'rpc-main_1.0');
  assert.equal(out.ch, 'wallet');
  assert.equal(Object.isFrozen(out.ev), true);
  assert.equal(Object.isFrozen(out.grant), true);
  assert.equal(Object.isFrozen(out.grant.endpoint.methods), true);
  assert.deepEqual(out.grant, validGrant());
});

test('trade-drafts.ts rejects -0 fiatScale/slot, Object.prototype.{value,enumerable} smuggling, Proxy inputs, and resists toJSON/JSON/base64url/TypedArray.fill intrinsic tampering', () => {
  const validDefaults = () => ({
    networkId: 'local-evm',
    deploymentId: 'escrow-local-v1',
    assetId: 'native',
    amountBaseUnits: '1000000000000000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '100',
    fiatScale: 2,
  });
  const validInput = () => ({
    ...validDefaults(),
    seller: `0x${'12'.repeat(20)}`,
    buyer: `0x${'34'.repeat(20)}`,
    paymentInstructions: 'Private draft note 🔒',
    acceptBeforeSeconds: '1700000600',
    escrowExpirySeconds: '1700007200',
  });
  const validLib = () => ({
    format: TRADE_DRAFT_LIBRARY_FORMAT,
    version: 1,
    templates: [{ slot: 0, defaults: validDefaults() }, { slot: 3, defaults: validDefaults() }],
    repeatDefaultSlot: 3,
  });

  // 1. -0 rejected in fiatScale, template slot, repeatDefaultSlot, and change slot
  assert.throws(() => parseTradeDraftDefaults({ ...validDefaults(), fiatScale: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => parseTradeDraftInput({ ...validInput(), fiatScale: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => parseTradeDraftLibrary({ ...validLib(), templates: [{ slot: -0, defaults: validDefaults() }], repeatDefaultSlot: null }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => parseTradeDraftLibrary({ ...validLib(), repeatDefaultSlot: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => parseTradeDraftChange({ kind: 'remove-template', slot: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => parseTradeDraftChange({ kind: 'set-repeat-default', slot: -0 }), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');

  // 2. Getter smuggling under type-valid Object.prototype.value + non-enumerable fields under Object.prototype.enumerable = true
  let getterHits = 0;
  const getterChange = { slot: 0 };
  Object.defineProperty(getterChange, 'kind', { enumerable: true, configurable: true, get() { getterHits++; return 'remove-template'; } });

  const getterTemplates = [];
  Object.defineProperty(getterTemplates, '0', { enumerable: true, configurable: true, get() { getterHits++; return { slot: 0, defaults: validDefaults() }; } });

  const nonEnumDefaults = {};
  for (const [k, v] of Object.entries(validDefaults())) {
    Object.defineProperty(nonEnumDefaults, k, { enumerable: false, configurable: true, value: v });
  }

  withPatches(
    [
      [Object.prototype, 'value', { configurable: true, writable: true, value: 'remove-template' }],
      [Object.prototype, 'enumerable', { configurable: true, writable: true, value: true }],
    ],
    () => {
      assert.throws(() => parseTradeDraftChange(getterChange), (e) => e instanceof ValidationError);
      assert.throws(() => parseTradeDraftDefaults(nonEnumDefaults), (e) => e instanceof ValidationError);
    },
  );
  withPatches(
    [[Object.prototype, 'value', { configurable: true, writable: true, value: { slot: 0, defaults: validDefaults() } }]],
    () => {
      assert.throws(() => parseTradeDraftLibrary({ ...validLib(), templates: getterTemplates }), (e) => e instanceof ValidationError);
    },
  );
  assert.equal(getterHits, 0);

  // 3. Proxy inputs fail closed with 0 traps
  let proxyTraps = 0;
  const makeProxy = (target) => new Proxy(target, new Proxy({}, { get(_, t) { return (...a) => { proxyTraps++; return Reflect[t](...a); }; } }));
  assert.throws(() => parseTradeDraftDefaults(makeProxy(validDefaults())), (e) => e instanceof ValidationError);
  assert.throws(() => parseTradeDraftLibrary({ ...validLib(), templates: makeProxy([]) }), (e) => e instanceof ValidationError);
  assert.throws(() => parseTradeDraftChange(makeProxy({ kind: 'remove-template', slot: 0 })), (e) => e instanceof ValidationError);
  assert.equal(proxyTraps, 0);

  // 4. Full intrinsic tampering including Object.prototype.toJSON, Array.prototype.toJSON, JSON.stringify/parse, atob/btoa, TextEncoder/TextDecoder, TypedArray.fill, RegExp, ValidationError[Symbol.hasInstance]
  const boom = () => { throw new Error('tampered intrinsic'); };
  const baselinePayload = encodeTradeDraftLibraryPayload(validLib());
  const out = withPatches(
    [
      [Object, 'freeze', { configurable: true, writable: true, value: () => ({ forged: true }) }],
      [Object, 'hasOwn', { configurable: true, writable: true, value: () => false }],
      [Object, 'getOwnPropertyDescriptor', { configurable: true, writable: true, value: boom }],
      [Object, 'getPrototypeOf', { configurable: true, writable: true, value: boom }],
      [Object.prototype, 'toJSON', { configurable: true, writable: true, value: () => 'HIJACKED_OBJ' }],
      [Array.prototype, 'toJSON', { configurable: true, writable: true, value: () => 'HIJACKED_ARR' }],
      [Reflect, 'ownKeys', { configurable: true, writable: true, value: boom }],
      [Array, 'isArray', { configurable: true, writable: true, value: () => false }],
      [Array.prototype, 'some', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [Array.prototype, 'push', { configurable: true, writable: true, value: boom }],
      [Array.prototype, '0', { configurable: true, set: boom, get: () => 'polluted' }],
      [JSON, 'stringify', { configurable: true, writable: true, value: () => '"HIJACKED"' }],
      [JSON, 'parse', { configurable: true, writable: true, value: boom }],
      [globalThis, 'atob', { configurable: true, writable: true, value: boom }],
      [globalThis, 'btoa', { configurable: true, writable: true, value: boom }],
      [globalThis, 'TextEncoder', { configurable: true, writable: true, value: boom }],
      [TextEncoder.prototype, 'encode', { configurable: true, writable: true, value: boom }],
      [globalThis, 'TextDecoder', { configurable: true, writable: true, value: boom }],
      [TextDecoder.prototype, 'decode', { configurable: true, writable: true, value: boom }],
      [RegExp.prototype, 'test', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'includes', { configurable: true, writable: true, value: boom }],
      [String.prototype, 'replaceAll', { configurable: true, writable: true, value: boom }],
      [Number, 'isInteger', { configurable: true, writable: true, value: () => false }],
      [Number, 'isSafeInteger', { configurable: true, writable: true, value: () => false }],
      [globalThis, 'BigInt', { configurable: true, writable: true, value: boom }],
      [nativeTypedArrayProto, 'fill', { configurable: true, writable: true, value: boom }],
      [ValidationError, Symbol.hasInstance, { configurable: true, writable: true, value: boom }],
    ],
    () => {
      const parsedInput = parseTradeDraftInput(validInput());
      const encoded = encodeTradeDraftLibraryPayload(validLib());
      const decoded = decodeTradeDraftLibraryPayload(encoded, 1);
      const change = parseTradeDraftChange({ kind: 'put-template', slot: 1, defaults: validDefaults() });

      // Discriminating: parseTradeDraftLibrary catch path preserves LIMIT_EXCEEDED via WeakMap even while ValidationError[Symbol.hasInstance] throws
      let limitErr;
      try {
        parseTradeDraftLibrary({
          format: TRADE_DRAFT_LIBRARY_FORMAT,
          version: 1,
          templates: Array.from({ length: 9 }, (_, s) => ({ slot: s, defaults: validDefaults() })),
          repeatDefaultSlot: null,
        });
      } catch (e) { limitErr = e; }

      // Discriminating: hostile thrown Proxy inside parseTradeDraftLibrary normalizes to INVALID_INPUT with 0 Proxy traps under Symbol.hasInstance tampering
      let thrownProxyTraps = 0;
      const hostileThrown = new Proxy({}, new Proxy({}, { get(_, t) { return (...a) => { thrownProxyTraps++; return Reflect[t](...a); }; } }));
      const throwingTemplates = new Proxy([], { getPrototypeOf() { throw hostileThrown; } });
      let proxyErr;
      try {
        parseTradeDraftLibrary({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 1, templates: throwingTemplates, repeatDefaultSlot: null });
      } catch (e) { proxyErr = e; }

      return { parsedInput, encoded, decoded, change, limitErr, proxyErr, thrownProxyTraps };
    },
  );
  assert.equal(out.encoded, baselinePayload, 'encoded library payload must be byte-for-byte identical under toJSON/JSON/btoa tampering');
  assert.equal(Object.isFrozen(out.parsedInput), true);
  assert.equal(Object.isFrozen(out.decoded), true);
  assert.equal(Object.isFrozen(out.decoded.templates), true);
  assert.deepEqual(out.decoded, validLib());
  assert.equal(Object.isFrozen(out.change), true);
  assert.equal(out.change.slot, 1);
  assert.equal(Object.getPrototypeOf(out.limitErr), ValidationError.prototype);
  assert.equal(out.limitErr.code, 'LIMIT_EXCEEDED');
  assert.equal(Object.getPrototypeOf(out.proxyErr), ValidationError.prototype);
  assert.equal(out.proxyErr.code, 'INVALID_INPUT');
  assert.equal(out.thrownProxyTraps, 0);

  // 5. UTF-8 BOM rejection (must fail INVALID_INPUT, never UNSUPPORTED_VERSION or LIMIT_EXCEEDED), discriminating base64url trailing-bit flips, and fatal UTF-8 inside v2 JSON
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const v2Json = Buffer.from(JSON.stringify({ format: TRADE_DRAFT_LIBRARY_FORMAT, version: 2, templates: [], repeatDefaultSlot: null }));
  const nineTplJson = Buffer.from(JSON.stringify({
    format: TRADE_DRAFT_LIBRARY_FORMAT,
    version: 1,
    templates: Array.from({ length: 9 }, (_, s) => ({ slot: s, defaults: validDefaults() })),
    repeatDefaultSlot: null,
  }));
  assert.throws(() => decodeTradeDraftLibraryPayload(Buffer.concat([bom, v2Json]).toString('base64url'), 1), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
  assert.throws(() => decodeTradeDraftLibraryPayload(Buffer.concat([bom, nineTplJson]).toString('base64url'), 1), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');

  // Discriminating fatal UTF-8 check: invalid UTF-8 inside an exact-4-key version:2 payload would misclassify as UNSUPPORTED_VERSION if TextDecoder were non-fatal
  const badUtf8InV2 = Buffer.concat([
    Buffer.from('{"format":"p2p-offramp/local-trade-drafts/v1'),
    Buffer.from([0xff]),
    Buffer.from('","version":2,"templates":[],"repeatDefaultSlot":null}'),
  ]).toString('base64url');
  assert.throws(() => decodeTradeDraftLibraryPayload(badUtf8InV2, 1), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');

  // Discriminating trailing-bit flips on real encoded payloads for both rem === 2 and rem === 3
  const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (const padNet of ['local-evm', 'local-evm1', 'local-evm12']) {
    const lib = {
      format: TRADE_DRAFT_LIBRARY_FORMAT,
      version: 1,
      templates: [{ slot: 0, defaults: { ...validDefaults(), networkId: padNet } }],
      repeatDefaultSlot: null,
    };
    const enc = encodeTradeDraftLibraryPayload(lib);
    const rem = enc.length % 4;
    if (rem === 2 || rem === 3) {
      const lastIdx = b64Alphabet.indexOf(enc[enc.length - 1]);
      const flipped = enc.slice(0, -1) + b64Alphabet[lastIdx ^ 1];
      assert.throws(() => decodeTradeDraftLibraryPayload(flipped, 1), (e) => e instanceof ValidationError && e.code === 'INVALID_INPUT');
    }
  }
});
