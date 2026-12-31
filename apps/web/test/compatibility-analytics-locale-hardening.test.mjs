import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { CompatibilityError } from '../src/compatibility/model.ts';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { createScreenCounts } from '../src/analytics/screen-counts.ts';
import { LocaleError } from '../src/ui/locale/catalog.ts';
import { sourceCatalog } from '../src/ui/locale/en.ts';
import {
  createBundledLocaleStore,
  message,
  messageGroup,
  messageText,
  mergeMessageViews,
} from '../src/ui/locale/runtime.ts';

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

const REQUIRED = ['secure-context', 'webcrypto', 'bounded-worker', 'indexeddb', 'file-import', 'file-export'];
const OPTIONAL = ['camera', 'share', 'clipboard'];
const makePorts = (val = true) => Object.fromEntries([...REQUIRED, ...OPTIONAL].map(k => [k, () => val]));
const allSourceTexts = () => Object.fromEntries(Object.entries(sourceCatalog).map(([k, e]) => [k, `[DRAFT ${e.source}]`]));

test('probe.ts defeats Object.prototype.value smuggling and Array/Object intrinsic tampering', () => {
  // 1. Object.prototype.value smuggling must NOT admit accessor port properties
  let getterHits = 0;
  const smuggledPorts = makePorts(true);
  Object.defineProperty(smuggledPorts, 'share', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return () => true; },
  });
  withPatches([
    [Object.prototype, 'value', { value: () => true, configurable: true, writable: true }],
  ], () => {
    assert.throws(
      () => probeStartupCapabilities(smuggledPorts),
      err => err instanceof CompatibilityError && err.code === 'INVALID_INPUT',
    );
  });
  assert.equal(getterHits, 0);

  // 2. Array.prototype.{includes,some,every,push,[Symbol.iterator]} tampering cannot forge runtime-candidate or invalid storageAccess
  const validPorts = makePorts(true);
  const protoPorts = Object.create(validPorts);
  const extraPorts = { ...validPorts, extra: () => true };
  const missingWebcryptoPorts = { ...validPorts, webcrypto: () => false };
  let badStorageErr = null;
  let badProtoErr = null;
  let extraKeyErr = null;
  let missingReq = null;
  withPatches([
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
    [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
    [Array.prototype, Symbol.iterator, { value() { throw new Error('tampered iterator'); }, configurable: true, writable: true }],
    [Object.prototype, '0', { get() { return 'spoof'; }, set() { throw new Error('proto index setter'); }, configurable: true }],
  ], () => {
    try { probeStartupCapabilities(validPorts, 'private'); } catch (e) { badStorageErr = e; }
    try { probeStartupCapabilities(protoPorts); } catch (e) { badProtoErr = e; }
    try { probeStartupCapabilities(extraPorts); } catch (e) { extraKeyErr = e; }
    missingReq = probeStartupCapabilities(missingWebcryptoPorts);
  });
  assert.ok(badStorageErr instanceof CompatibilityError && badStorageErr.code === 'INVALID_INPUT');
  assert.ok(badProtoErr instanceof CompatibilityError && badProtoErr.code === 'INVALID_INPUT');
  assert.ok(extraKeyErr instanceof CompatibilityError && extraKeyErr.code === 'INVALID_INPUT');
  assert.equal(missingReq.mode, 'read-only');
  assert.equal(missingReq.required.webcrypto, 'missing');
  assert.equal(missingReq.limitations.length, 7);
  assert.equal(missingReq.limitations[0], 'api-presence-is-not-device-qualification');

  // 3. Default browser webcrypto probe must NOT report present for empty crypto.subtle under Array.prototype.every = () => true
  const savedCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues() {}, subtle: {} },
    });
    withPatches([
      [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
    ], () => {
      const snap = probeStartupCapabilities();
      assert.equal(snap.required.webcrypto, 'missing');
      assert.equal(snap.mode, 'read-only');
    });
  } finally {
    if (savedCrypto) Object.defineProperty(globalThis, 'crypto', savedCrypto);
    else delete globalThis.crypto;
  }
});

test('screen-counts.ts defeats JSON/toJSON tampering, Array.includes category smuggling, and Set/Array iterator tampering', () => {
  // 1. JSON.stringify, Object.prototype.toJSON, Number.prototype.toJSON, Number.prototype.toString,
  //    and Array.prototype.includes tampering cannot corrupt export JSON or inject fake categories
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true);
  controller.optIn();

  withPatches([
    [JSON, 'stringify', { value: () => '{"forged":true}', configurable: true, writable: true }],
    [Object.prototype, 'toJSON', { value: () => 'FORGED_OBJECT', configurable: true, writable: true }],
    [Number.prototype, 'toJSON', { value: () => 'FORGED_NUMBER', configurable: true, writable: true }],
    [Number.prototype, 'toString', { value: () => '999999', configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
    [Object.prototype, 'evil', { value: 0, configurable: true, writable: true }],
  ], () => {
    // Fake category must NOT be counted or injected even with Array.prototype.includes === () => true
    observer.commit('evil', true);
    observer.commit('__proto__', true);
    observer.commit('home', true);
    const snap = controller.getSnapshot();
    assert.equal(Object.hasOwn(snap.counts, 'evil'), false);
    assert.deepEqual(snap.counts, { home: 1, offers: 0, trade: 0, recovery: 0, settings: 1 });

    // reviewExport() must produce exact canonical JSON unaffected by JSON.stringify / toJSON / Number.toString
    const preview = controller.reviewExport();
    assert.ok(preview !== null);
    const expected = '{\n  "format": "p2p-offramp/local-screen-counts/v1",\n  "counts": {\n    "home": 1,\n    "offers": 0,\n    "trade": 0,\n    "recovery": 0,\n    "settings": 1\n  }\n}\n';
    assert.equal(preview.text, expected);
    assert.equal(controller.confirmExport(preview), expected);
  });

  // 2. Isolated subprocess: Set.prototype.* and Array.prototype[Symbol.iterator] tampering cannot break publish/subscribe/retire
  const modUrl = JSON.stringify(new URL('../src/analytics/screen-counts.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const script = `
    const { createScreenCounts } = await import(${modUrl});
    let tampered = 0;
    const boom = () => { tampered++; throw new Error('tampered'); };
    Object.defineProperty(Set.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'delete', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'clear', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'forEach', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });

    const { controller, observer } = createScreenCounts();
    let notices = 0;
    const off = controller.subscribe(() => { notices++; });
    observer.commit('home', true);
    controller.optIn();
    if (notices !== 1) throw new Error('expected 1 notice, got ' + notices);
    if (controller.getSnapshot().counts.home !== 1) throw new Error('expected home=1');
    const preview = controller.reviewExport();
    if (!preview || controller.confirmExport(preview) !== preview.text) throw new Error('export failed');
    off();
    observer.retire();
    if (controller.getSnapshot().retired !== true) throw new Error('retire failed');
    if (tampered !== 0) throw new Error('tampered intrinsic hit: ' + tampered);
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });
});

test('runtime.ts defeats null config crash, -0 integer formatting, Symbol/accessor fixture smuggling, Intl option pollution, and prototype keys', () => {
  // 1. null / undefined / non-plain / accessor configuration throws LocaleError('LOCALE_INCOMPLETE'), NOT raw TypeError
  for (const badConfig of [null, undefined, 'en', [], Object.create({ developmentFixtures: false, fixtures: [] })]) {
    assert.throws(
      () => createBundledLocaleStore(badConfig),
      err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
    );
  }
  let prefGetterHits = 0;
  const accConfig = { developmentFixtures: false, fixtures: [] };
  Object.defineProperty(accConfig, 'preferences', {
    enumerable: true,
    configurable: true,
    get() { prefGetterHits++; return { read: () => null, write() {} }; },
  });
  assert.throws(
    () => createBundledLocaleStore(accConfig),
    err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
  );
  assert.equal(prefGetterHits, 0);

  // 2. integer(-0) MUST be rejected with LocaleError('LOCALE_INCOMPLETE') (never format "-0")
  const store = createBundledLocaleStore({ developmentFixtures: false, fixtures: [] });
  assert.throws(
    () => store.integer(-0),
    err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
  );
  assert.equal(store.integer(0), '0');

  // 3. Object.prototype Intl option pollution cannot hijack or crash store.integer()
  withPatches([
    [Object.prototype, 'style', { value: 'currency', configurable: true, writable: true }],
    [Object.prototype, 'currency', { value: 'USD', configurable: true, writable: true }],
    [Object.prototype, 'minimumFractionDigits', { value: 4, configurable: true, writable: true }],
  ], () => {
    assert.equal(store.integer(42), '42');
  });

  // 4. Fixtures with extra Symbol keys, non-enumerable keys, inherited prototype, or accessor fields (even under Object.prototype.value smuggling) are rejected atomically
  const sym = Symbol('forged');
  const symFixture = { id: 'fixture-sym', locale: 'ar', messages: allSourceTexts(), [sym]: 'x' };
  const nonEnumFixture = { id: 'fixture-nonenum', locale: 'ar', messages: allSourceTexts() };
  Object.defineProperty(nonEnumFixture, 'status', { value: 'published', enumerable: false });
  const protoFixture = Object.assign(Object.create({ status: 'published' }), { id: 'fixture-proto', locale: 'ar', messages: allSourceTexts() });
  let fixtureGetterHits = 0;
  const getterFixture = { locale: 'ar', messages: allSourceTexts() };
  Object.defineProperty(getterFixture, 'id', {
    enumerable: true,
    configurable: true,
    get() { fixtureGetterHits++; return 'fixture-getter'; },
  });

  withPatches([
    [Object.prototype, 'value', { value: 'fixture-getter', configurable: true, writable: true }],
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'every', { value: () => true, configurable: true, writable: true }],
  ], () => {
    const forgedIdFixture = { id: 'NOT_A_VALID_FIXTURE_ID!!', locale: 'ar', messages: allSourceTexts() };
    const s = createBundledLocaleStore({
      developmentFixtures: true,
      fixtures: [symFixture, nonEnumFixture, protoFixture, getterFixture, forgedIdFixture],
    });
    assert.equal(s.available().length, 1);
    assert.equal(s.available()[0].id, 'en');
  });
  assert.equal(fixtureGetterHits, 0);

  // 5. Prototype keys ('toString', 'constructor', '__proto__') and hostile source objects fail closed with LocaleError
  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    assert.throws(() => messageText(protoKey), err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE');
  }
  let sourceKeyHits = 0;
  const hostileSource = {};
  Object.defineProperty(hostileSource, 'key', {
    enumerable: true,
    get() { sourceKeyHits++; return 'shell.homeTitle'; },
  });
  assert.throws(() => store.format(hostileSource, {}), err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE');
  assert.equal(sourceKeyHits, 0);
  assert.throws(() => store.format(null, {}), err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE');
  assert.throws(() => message(Symbol('g'), 'homeTitle', {}), err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE');

  // 6. messageGroup and mergeMessageViews survive Object.prototype.{value,writable,get,set} descriptor pollution
  withPatches([
    [Object.prototype, 'value', { value: 'POLLUTED', configurable: true, writable: true }],
    [Object.prototype, 'writable', { value: true, configurable: true, writable: true }],
    [Object.prototype, 'get', { value: () => 'POLLUTED_GET', configurable: true, writable: true }],
  ], () => {
    const grp = messageGroup('shell');
    assert.equal(grp.homeTitle, sourceCatalog['shell.homeTitle'].source);
    const merged = mergeMessageViews(grp, { extra: () => 'ok' });
    assert.equal(merged.homeTitle, sourceCatalog['shell.homeTitle'].source);
    assert.equal(merged.extra(), 'ok');
    assert.equal(Object.isFrozen(merged), true);
  });

  // 7. Isolated subprocess: Map.prototype.*, Set.prototype.*, Array[Symbol.iterator], Object.freeze, and Intl.NumberFormat.prototype.format tampering cannot break locale store
  const runtimeUrl = JSON.stringify(new URL('../src/ui/locale/runtime.ts', import.meta.url).href);
  const enUrl = JSON.stringify(new URL('../src/ui/locale/en.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const script = `
    const { createBundledLocaleStore } = await import(${runtimeUrl});
    const { sourceCatalog } = await import(${enUrl});
    const msgs = Object.fromEntries(Object.entries(sourceCatalog).map(([k, e]) => [k, '[DRAFT ' + e.source + ']']));
    const expectedAr7 = new Intl.NumberFormat('ar-EG', { useGrouping: false }).format(7);
    const s = createBundledLocaleStore({ developmentFixtures: true, fixtures: [{ id: 'fixture-ar', locale: 'ar', messages: msgs }] });

    let tampered = 0;
    const boom = () => { tampered++; throw new Error('tampered'); };
    Object.defineProperty(Map.prototype, 'get', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Map.prototype, 'set', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Map.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Map.prototype, 'values', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'delete', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'has', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'clear', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'forEach', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Array.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Intl.NumberFormat.prototype, 'format', { get: boom, configurable: true });

    let notices = 0;
    const off = s.subscribe(() => { notices++; });
    const snap = s.select('fixture-ar');
    if (snap.id !== 'fixture-ar' || snap.direction !== 'rtl' || notices !== 1) throw new Error('select failed');
    if (s.integer(7) !== expectedAr7) throw new Error('integer failed');
    off();
    // Creating a new store with no fixtures also succeeds cleanly under all poisoned intrinsics
    const s2 = createBundledLocaleStore({ developmentFixtures: false, fixtures: [] });
    if (s2.available().length !== 1 || s2.available()[0].id !== 'en') throw new Error('zero-fixture store failed');
    if (tampered !== 0) throw new Error('tampered intrinsic hit: ' + tampered);
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });
});

test('runtime.ts Round 1 F1-F6: fixtures Proxy TOCTOU, non-enumerable ownData, Object.prototype prefPort, precomputed formattingTag, listener liveness/bounded toggle, and empty accessor descriptors', () => {
  const validFixture = { id: 'fixture-rtl', locale: 'ar', messages: allSourceTexts() };

  // F1a: Proxy fixtures returning changing length cannot bypass developmentFixtures: false
  let lenReadsFalse = 0;
  const sneakProxy = new Proxy([validFixture], {
    get(target, prop, receiver) {
      if (prop === 'length') { lenReadsFalse++; return lenReadsFalse <= 2 ? 0 : 1; }
      return Reflect.get(target, prop, receiver);
    },
    getOwnPropertyDescriptor(target, prop) {
      const d = Reflect.getOwnPropertyDescriptor(target, prop);
      if (prop === 'length') { lenReadsFalse++; return { ...d, value: 0 }; }
      return d;
    },
  });
  const sFalse = createBundledLocaleStore({ developmentFixtures: false, fixtures: sneakProxy });
  assert.deepEqual(sFalse.available().map(o => o.id), ['en']);

  // F1b: Proxy fixtures returning changing length cannot bypass 19-fixture cap or hang
  const twentyFive = Array.from({ length: 25 }, (_, i) => ({
    id: `fixture-n-${i}`,
    locale: 'ar',
    messages: allSourceTexts(),
  }));
  let capReads = 0;
  const capProxy = new Proxy(twentyFive, {
    get(target, prop, receiver) {
      if (prop === 'length') { capReads++; return capReads === 1 ? 0 : 25; }
      return Reflect.get(target, prop, receiver);
    },
    getOwnPropertyDescriptor(target, prop) {
      const d = Reflect.getOwnPropertyDescriptor(target, prop);
      if (prop === 'length') { capReads++; return { ...d, value: capReads === 1 ? 0 : 25 }; }
      return d;
    },
  });
  const sCap = createBundledLocaleStore({ developmentFixtures: true, fixtures: capProxy });
  assert.ok(sCap.available().length <= 20);

  // F1c: Revoked Proxy and throwing-length Proxy throw LocaleError('LOCALE_INCOMPLETE'), not raw TypeError/Error
  const rev = Proxy.revocable([], {});
  rev.revoke();
  assert.throws(
    () => createBundledLocaleStore({ developmentFixtures: false, fixtures: rev.proxy }),
    err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
  );
  const throwingLenProxy = new Proxy([], {
    getOwnPropertyDescriptor() { throw new Error('LEAKED_PROXY_LENGTH_ERROR'); },
  });
  assert.throws(
    () => createBundledLocaleStore({ developmentFixtures: false, fixtures: throwingLenProxy }),
    err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
  );

  // F2: Non-enumerable configuration, fixtures element, and fixture fields are rejected
  const nonEnumConfig = {};
  Object.defineProperty(nonEnumConfig, 'developmentFixtures', { value: false, enumerable: false });
  Object.defineProperty(nonEnumConfig, 'fixtures', { value: [], enumerable: false });
  assert.throws(
    () => createBundledLocaleStore(nonEnumConfig),
    err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
  );
  const nonEnumFixture = {};
  Object.defineProperty(nonEnumFixture, 'id', { value: 'fixture-hidden', enumerable: false });
  Object.defineProperty(nonEnumFixture, 'locale', { value: 'ar', enumerable: false });
  Object.defineProperty(nonEnumFixture, 'messages', { value: allSourceTexts(), enumerable: false });
  const nonEnumElemArr = [];
  Object.defineProperty(nonEnumElemArr, '0', { value: validFixture, enumerable: false, configurable: true });
  nonEnumElemArr.length = 1;
  const sHidden = createBundledLocaleStore({ developmentFixtures: true, fixtures: [nonEnumFixture] });
  assert.deepEqual(sHidden.available().map(o => o.id), ['en']);
  const sHiddenElem = createBundledLocaleStore({ developmentFixtures: true, fixtures: nonEnumElemArr });
  assert.deepEqual(sHiddenElem.available().map(o => o.id), ['en']);

  // F3: Object.prototype.{read,write} pollution cannot bypass prefPort validation, while class-based ports remain accepted
  let pollutedReadHits = 0;
  let pollutedWriteHits = 0;
  withPatches([
    [Object.prototype, 'read', { value: () => { pollutedReadHits++; return 'fixture-rtl'; }, configurable: true, writable: true }],
    [Object.prototype, 'write', { value: () => { pollutedWriteHits++; }, configurable: true, writable: true }],
  ], () => {
    assert.throws(
      () => createBundledLocaleStore({ developmentFixtures: true, fixtures: [validFixture] }, {}),
      err => err instanceof LocaleError && err.code === 'LOCALE_INCOMPLETE',
    );
  });
  assert.equal(pollutedReadHits, 0);
  assert.equal(pollutedWriteHits, 0);

  class ClassPrefs {
    constructor() { this.saved = 'fixture-rtl'; this.writes = []; }
    read() { return this.saved; }
    write(id) { this.writes.push(id); this.saved = id; }
  }
  const classPrefs = new ClassPrefs();
  const sClass = createBundledLocaleStore({ developmentFixtures: true, fixtures: [validFixture] }, classPrefs);
  assert.equal(sClass.getSnapshot().id, 'fixture-rtl');
  sClass.select('en');
  assert.deepEqual(classPrefs.writes, ['en']);

  // F4: store.integer() uses precomputed formattingTag and is immune to Array.prototype.includes tampering
  const expectedAr7 = new Intl.NumberFormat('ar-EG', { useGrouping: false }).format(7);
  sClass.select('fixture-rtl');
  let formattedAr7 = null;
  withPatches([
    [Array.prototype, 'includes', { value: () => { throw new Error('RAW_INCLUDES_ERROR'); }, configurable: true, writable: true }],
  ], () => {
    formattedAr7 = sClass.integer(7);
  });
  assert.equal(formattedAr7, expectedAr7);

  // F5: Unsubscribed sibling listener is skipped during select() and reentrant toggling is bounded without stack overflow
  const writes = [];
  const sReent = createBundledLocaleStore(
    { developmentFixtures: true, fixtures: [validFixture] },
    { read: () => null, write: id => writes.push(id) },
  );
  let l2Calls = 0;
  let unsubL2 = null;
  sReent.subscribe(() => { if (unsubL2) unsubL2(); });
  unsubL2 = sReent.subscribe(() => { l2Calls++; });
  let toggleCalls = 0;
  sReent.subscribe(() => {
    toggleCalls++;
    sReent.select(sReent.getSnapshot().id === 'fixture-rtl' ? 'en' : 'fixture-rtl');
  });
  const stableSnapshots = [];
  sReent.subscribe(() => { stableSnapshots.push(sReent.getSnapshot().id); });

  sReent.select('fixture-rtl');
  assert.equal(l2Calls, 0);
  assert.equal(toggleCalls, 1);
  assert.equal(sReent.getSnapshot().id, 'en');
  assert.equal(writes.at(-1), 'en');
  assert.equal(stableSnapshots.at(-1), 'en');

  // F6: mergeMessageViews preserves empty accessor descriptors ({ get: undefined, set: undefined }) as accessor descriptors
  const srcWithEmptyAccessor = {};
  Object.defineProperty(srcWithEmptyAccessor, 'emptyAcc', {
    get: undefined,
    set: undefined,
    enumerable: true,
    configurable: true,
  });
  const merged = mergeMessageViews(srcWithEmptyAccessor, { other: 1 });
  const accDesc = Object.getOwnPropertyDescriptor(merged, 'emptyAcc');
  assert.ok(accDesc);
  assert.equal(Object.hasOwn(accDesc, 'get'), true);
  assert.equal(Object.hasOwn(accDesc, 'set'), true);
  assert.equal(Object.hasOwn(accDesc, 'value'), false);
});

