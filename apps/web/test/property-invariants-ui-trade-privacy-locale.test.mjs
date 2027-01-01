import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOCALE_TARGETS,
  LocaleError,
  createMessage,
  formatMessage,
  localeDirection,
  localeFormattingTag,
  validateLocale,
} from '../src/ui/locale/catalog.ts';
import { sourceCatalog, SOURCE_LOCALE } from '../src/ui/locale/en.ts';
import {
  createBundledLocaleStore,
  localeStore,
  mergeMessageViews,
  message,
  messageGroup,
  messageText,
} from '../src/ui/locale/runtime.ts';
import { messages } from '../src/ui/messages.ts';
import { MAX_DISPLAY_TEXT_UNITS, checkDisplayText } from '../src/ui/trade/display-text.ts';
import {
  MAX_DISPLAY_DECIMALS,
  MAX_FIAT_SCALE,
  describeDeadline,
  formatFiatMinor,
  formatUnits,
  fullAddress,
} from '../src/ui/trade/trade-terms-display.ts';
import {
  evidenceCopy,
  nextActionCopy,
  paymentCopy,
  reasonCopy,
  requirementCopy,
  requirementStateCopy,
  statusCopy,
  stepCopy,
} from '../src/ui/trade/trade-status-copy.ts';
import { errorMessage, isProfileId, parseRoute } from '../src/ui/routes.ts';
import { TooltipRegistry, createTooltipRegistry } from '../src/ui/help-registry.ts';
import { createPrivacyPolicyController } from '../src/privacy/policy-controller.ts';
import { createLocalDiagnostics } from '../src/diagnostics.ts';
import { MAX_TRANSPORT_SELECTION_GENERATION } from '../../../packages/schemas/index.ts';
import { verifyRelease } from '../../../packages/security/index.ts';
import { fixture as releaseFixture } from '../../../packages/security/test/lib/release-fixture.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomHex(rng, length, mixedCase = false) {
  const alphabet = mixedCase ? '0123456789abcdefABCDEF' : '0123456789abcdef';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function randomDecimal(rng, minDigits, maxDigits) {
  const digits = randInt(rng, minDigits, maxDigits);
  if (digits === 1) return String(randInt(rng, 0, 9));
  let out = String(randInt(rng, 1, 9));
  for (let i = 1; i < digits; i++) out += String(randInt(rng, 0, 9));
  return out;
}

function randomBase58(rng, length) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function assertLocaleThrows(fn, expectedCode, tag) {
  assert.throws(
    fn,
    (err) => {
      assert.ok(err instanceof LocaleError, `${tag}: expected LocaleError`);
      assert.equal(err.code, expectedCode, `${tag}: unexpected LocaleError.code`);
      return true;
    },
    `${tag}: expected LocaleError(${expectedCode})`,
  );
}

test('PBT: locale catalog visibility (REDTEAM-P2-LOC1), RTL bidi isolation, formatting, and validation invariants', () => {
  const SEED = 0x51a7c001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  // 1. LOCALE_TARGETS, direction, and formatting tag partition
  assert.ok(Object.isFrozen(LOCALE_TARGETS), `${tag}: LOCALE_TARGETS frozen`);
  assert.equal(LOCALE_TARGETS.length, 19, `${tag}: expected 19 locales`);
  for (const locale of LOCALE_TARGETS) {
    assert.equal(localeDirection(locale), locale === 'ar' ? 'rtl' : 'ltr', `${tag}: direction ${locale}`);
    assert.equal(
      localeFormattingTag(locale),
      locale === 'ar' ? 'ar-u-nu-arab' : locale,
      `${tag}: formatting tag ${locale}`,
    );
  }
  for (const badLocale of ['', 'en-US', 'AR', 'xx', 'ar-u-nu-arab', null, undefined, 42]) {
    assertLocaleThrows(() => localeDirection(badLocale), 'LOCALE_INCOMPLETE', `${tag}: dir ${String(badLocale)}`);
    assertLocaleThrows(() => localeFormattingTag(badLocale), 'LOCALE_INCOMPLETE', `${tag}: fmt ${String(badLocale)}`);
  }

  // 2. REDTEAM-P2-LOC1: visible vs invisible & critical lettered-own-text rules
  const baseMeta = {
    key: 'testGroup.itemOne',
    context: 'Property test message',
    variables: {},
    reviewRequired: true,
    docsAnchor: 'docs/spec.md#loc1',
  };
  const invisibleSamples = [
    '',
    '   \t\n ',
    '\u200b',
    '\u2060',
    '\u2800',
    '\u00ad',
    '\u034f',
    '\u0301\u0302',
    '\ufff9\ufffa\ufffb',
    '\u200b\u2800\u0301',
  ];
  for (const src of invisibleSamples) {
    for (const severity of ['information', 'warning', 'critical']) {
      assertLocaleThrows(
        () => createMessage({ ...baseMeta, severity, source: src }),
        'MESSAGE_VARIABLE_MISMATCH',
        `${tag}: invisible severity=${severity}`,
      );
    }
  }
  assertLocaleThrows(
    () => createMessage({ ...baseMeta, severity: 'information', source: '{x}', variables: { x: 'text' } }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: placeholder-only`,
  );
  assertLocaleThrows(
    () => createMessage({ ...baseMeta, severity: 'information', source: '{n|one=\u200b|other=items}', variables: { n: 'count' } }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: invisible one branch`,
  );
  assertLocaleThrows(
    () => createMessage({ ...baseMeta, severity: 'information', source: '{n|one=item|other=\u2800}', variables: { n: 'count' } }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: invisible other branch`,
  );
  // Positive non-shadowed baseline: punctuation-only passes information/warning, fails critical
  for (const punctOnly of ['!!!', '---', '???', '===']) {
    const infoEntry = createMessage({ ...baseMeta, severity: 'information', source: punctOnly });
    const warnEntry = createMessage({ ...baseMeta, severity: 'warning', source: punctOnly });
    assert.equal(infoEntry.source, punctOnly, `${tag}: info punct baseline`);
    assert.equal(warnEntry.source, punctOnly, `${tag}: warn punct baseline`);
    assertLocaleThrows(
      () => createMessage({ ...baseMeta, severity: 'critical', source: punctOnly }),
      'MESSAGE_VARIABLE_MISMATCH',
      `${tag}: critical punct rejected`,
    );
  }
  assertLocaleThrows(
    () => createMessage({ ...baseMeta, severity: 'critical', source: '{n|one=!!!|other=2 items}', variables: { n: 'count' } }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: critical partial lettered plural`,
  );
  const criticalPluralOk = createMessage({
    ...baseMeta,
    severity: 'critical',
    source: '{n|one=1 item|other=2 items}',
    variables: { n: 'count' },
  });
  assert.ok(Object.isFrozen(criticalPluralOk), `${tag}: critical plural frozen`);
  assert.ok(Object.isFrozen(criticalPluralOk.variables), `${tag}: variables frozen`);

  // 3. Hostile getters, non-plain prototypes, malformed syntax fail closed without executing getters
  let getterHits = 0;
  const hostileEntry = { ...baseMeta, severity: 'information', source: 'Valid text' };
  Object.defineProperty(hostileEntry, 'source', {
    enumerable: true,
    get() {
      getterHits++;
      return 'Valid text';
    },
  });
  assertLocaleThrows(() => createMessage(hostileEntry), 'MESSAGE_VARIABLE_MISMATCH', `${tag}: hostile getter`);
  assert.equal(getterHits, 0, `${tag}: hostile getter must never execute`);

  const protoEntry = Object.assign(Object.create({ inherited: 1 }), { ...baseMeta, severity: 'information', source: 'Valid' });
  assertLocaleThrows(() => createMessage(protoEntry), 'MESSAGE_VARIABLE_MISMATCH', `${tag}: non-plain prototype`);
  assertLocaleThrows(
    () => createMessage({ ...baseMeta, severity: 'information', source: 'Valid', extra: true }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: extra key`,
  );
  const symEntry = { ...baseMeta, severity: 'information', source: 'Valid', [Symbol('x')]: 1 };
  assertLocaleThrows(() => createMessage(symEntry), 'MESSAGE_VARIABLE_MISMATCH', `${tag}: symbol key`);

  for (const [label, badSource, vars] of [
    ['html-tag', 'Hello <b>world</b>', {}],
    ['open-brace', 'Unbalanced {brace', {}],
    ['close-brace', 'Unbalanced }brace', {}],
    ['undeclared-var', 'Hello {undeclared}', {}],
    ['unused-var', 'Hello world', { unused: 'text' }],
    ['non-count-plural', 'Hello {n|one=a|other=b}', { n: 'text' }],
    ['dup-plural-branch', 'Hello {n|one=a|one=b|other=c}', { n: 'count' }],
    ['missing-other-branch', 'Hello {n|one=a|few=b}', { n: 'count' }],
    ['nul-char', 'Bad\u0000nul', {}],
    ['bidi-override', 'Bad\u202ebidi', {}],
    ['bidi-isolate', 'Bad\u2066isolate', {}],
    ['lone-surrogate', 'Bad\ud800surrogate', {}],
  ]) {
    assertLocaleThrows(
      () => createMessage({ ...baseMeta, severity: 'information', source: badSource, variables: vars }),
      'MESSAGE_VARIABLE_MISMATCH',
      `${tag}: bad source ${label}`,
    );
  }
  const eightVars = { a: 'text', b: 'text', c: 'text', d: 'text', e: 'text', f: 'text', g: 'text', h: 'text' };
  const eightOk = createMessage({
    ...baseMeta,
    severity: 'information',
    source: 'v {a} {b} {c} {d} {e} {f} {g} {h}',
    variables: eightVars,
  });
  assert.equal(Object.keys(eightOk.variables).length, 8, `${tag}: 8 vars ok`);
  assertLocaleThrows(
    () => createMessage({
      ...baseMeta,
      severity: 'information',
      source: 'v {a} {b} {c} {d} {e} {f} {g} {h} {i}',
      variables: { ...eightVars, i: 'text' },
    }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: 9 vars rejected`,
  );

  // 4. Forged uncompiled entry rejected by formatMessage
  const countEntry = createMessage({
    ...baseMeta,
    severity: 'information',
    source: 'Count {n} ({n|one item|many items})',
    variables: { n: 'count' },
  });
  const forgedEntry = { ...countEntry, variables: { ...countEntry.variables } };
  assertLocaleThrows(() => formatMessage(forgedEntry, { n: 1 }), 'MESSAGE_VARIABLE_MISMATCH', `${tag}: forged entry`);

  // 5. Seeded cross-locale formatting & RTL LRI/PDI isolation across all 9 variable purposes
  const machineEntry = createMessage({
    key: 'pbt.machineFields',
    context: 'Machine fields with text',
    severity: 'warning',
    reviewRequired: true,
    docsAnchor: 'docs/spec.md',
    source: 'T={txt}|I={id}|A={amt}|U={cur}|N={chn}|L={dur}|W={addr}',
    variables: {
      txt: 'text',
      id: 'identifier',
      amt: 'base-unit amount',
      cur: 'currency',
      chn: 'chain',
      dur: 'duration',
      addr: 'address',
    },
  });
  const countDateEntry = createMessage({
    key: 'pbt.countDate',
    context: 'Count and date',
    severity: 'information',
    reviewRequired: true,
    docsAnchor: 'docs/spec.md',
    source: 'C={cnt} {cnt|zero=none|one=single|two=pair|few=few|many=many|other=other} D={dt}',
    variables: { cnt: 'count', dt: 'date' },
  });
  const currencies = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'CHF'];
  for (let i = 0; i < 60; i++) {
    const locale = LOCALE_TARGETS[i % LOCALE_TARGETS.length];
    const txt = `note-${i}`;
    const id = `trade_${randomHex(rng, 8)}`;
    const amt = i === 0 ? '0' : randomDecimal(rng, 1, 78);
    const cur = pick(rng, currencies);
    const chn = i % 2 === 0 ? 'evm:31337' : 'solana:localnet';
    const dur = i === 1 ? '0' : randomDecimal(rng, 1, 12);
    const addr = i % 2 === 0 ? `0x${randomHex(rng, 40, true)}` : randomBase58(rng, randInt(rng, 32, 44));
    const rendered = formatMessage(machineEntry, { txt, id, amt, cur, chn, dur, addr }, { locale });
    const wrap = (v) => (locale === 'ar' ? `\u2066${v}\u2069` : v);
    const expected = `T=${txt}|I=${wrap(id)}|A=${wrap(amt)}|U=${wrap(cur)}|N=${wrap(chn)}|L=${wrap(dur)}|W=${wrap(addr)}`;
    assert.equal(rendered, expected, `${tag}: iter=${i} locale=${locale} machine format`);

    const cnt = i < 6 ? i : randInt(rng, 0, 100_000);
    const dt = randInt(rng, 0, 2_000_000_000) * 1000;
    const fmtTag = locale === 'ar' ? 'ar-u-nu-arab' : locale;
    const expectedCnt = new Intl.NumberFormat(fmtTag, { useGrouping: false, maximumFractionDigits: 0 }).format(cnt);
    const pluralCat = new Intl.PluralRules(fmtTag).select(cnt);
    const pluralMap = { zero: 'none', one: 'single', two: 'pair', few: 'few', many: 'many', other: 'other' };
    const expectedDate = locale === 'en'
      ? new Date(dt).toISOString()
      : new Intl.DateTimeFormat(fmtTag, {
          year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
          timeZone: 'UTC', timeZoneName: 'short', hourCycle: 'h23',
        }).format(dt);
    assert.equal(
      formatMessage(countDateEntry, { cnt, dt }, { locale }),
      `C=${expectedCnt} ${pluralMap[pluralCat] ?? 'other'} D=${expectedDate}`,
      `${tag}: iter=${i} locale=${locale} count/date`,
    );
  }

  // 6. Output size cap (16384 passes, 16385 refused) and per-purpose bounds
  const wideEntry = createMessage({
    ...baseMeta,
    key: 'pbt.wideOutput',
    severity: 'information',
    source: 'X{a}{b}{c}{d}{e}',
    variables: { a: 'text', b: 'text', c: 'text', d: 'text', e: 'text' },
  });
  const exact16384 = formatMessage(wideEntry, {
    a: 'a'.repeat(4096),
    b: 'b'.repeat(4096),
    c: 'c'.repeat(4096),
    d: 'd'.repeat(4095),
    e: '',
  });
  assert.equal(exact16384.length, 16384, `${tag}: exact 16384 accepted`);
  assertLocaleThrows(
    () => formatMessage(wideEntry, {
      a: 'a'.repeat(4096),
      b: 'b'.repeat(4096),
      c: 'c'.repeat(4096),
      d: 'd'.repeat(4096),
      e: '',
    }),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: 16385 rejected`,
  );

  // Per-purpose boundary rejections (non-shadowed)
  const validMachine = {
    txt: 'ok',
    id: 'id-1',
    amt: '100',
    cur: 'USD',
    chn: 'evm:1',
    dur: '60',
    addr: `0x${'a'.repeat(40)}`,
  };
  assert.ok(formatMessage(machineEntry, validMachine).length > 0, `${tag}: validMachine baseline`);
  for (const [label, override] of [
    ['amt-leading-zero', { amt: '01' }],
    ['amt-79-digits', { amt: `1${'0'.repeat(78)}` }],
    ['dur-negative', { dur: '-1' }],
    ['cur-lowercase', { cur: 'usd' }],
    ['cur-2-letters', { cur: 'US' }],
    ['addr-short-evm', { addr: `0x${'a'.repeat(39)}` }],
    ['addr-ambiguous-b58', { addr: '0'.repeat(32) }],
    ['id-space', { id: 'bad id' }],
    ['txt-bidi', { txt: 'ok\u202e' }],
  ]) {
    assertLocaleThrows(
      () => formatMessage(machineEntry, { ...validMachine, ...override }),
      'MESSAGE_VARIABLE_MISMATCH',
      `${tag}: bad value ${label}`,
    );
  }
  for (const [label, override] of [
    ['count-neg', { cnt: -1, dt: 0 }],
    ['count-float', { cnt: 1.5, dt: 0 }],
    ['count-unsafe', { cnt: Number.MAX_SAFE_INTEGER + 1, dt: 0 }],
    ['date-neg', { cnt: 0, dt: -1 }],
    ['date-max-plus-1', { cnt: 0, dt: 8_640_000_000_000_001 }],
  ]) {
    assertLocaleThrows(
      () => formatMessage(countDateEntry, override),
      'MESSAGE_VARIABLE_MISMATCH',
      `${tag}: bad count/date ${label}`,
    );
  }
  assert.equal(formatMessage(countDateEntry, { cnt: 0, dt: 8_640_000_000_000_000 }).includes('+275760'), true, `${tag}: max valid date`);

  // 7. validateLocale invariants: translator !== reviewer (case-insensitive) for reviewed/published, error propagation
  const miniSource = Object.freeze({
    'mini.info': createMessage({ ...baseMeta, key: 'mini.info', severity: 'information', source: 'Info {n}', variables: { n: 'count' } }),
    'mini.crit': createMessage({ ...baseMeta, key: 'mini.crit', severity: 'critical', source: 'Critical warning', variables: {} }),
  });
  const baseCatalog = {
    locale: 'ar',
    translator: 'translator-a',
    reviewer: 'reviewer-b',
    revision: 1,
    status: 'reviewed',
    messages: { 'mini.info': 'معلومة {n}', 'mini.crit': 'تحذير حرج' },
  };
  const validated = validateLocale(baseCatalog, miniSource);
  assert.ok(Object.isFrozen(validated) && Object.isFrozen(validated.messages), `${tag}: validated locale frozen`);
  assert.equal(validated.direction, 'rtl', `${tag}: validated ar rtl`);

  // Draft allows null translator/reviewer; reviewed/published forbid null or case-insensitive same actor
  const draftOk = validateLocale({ ...baseCatalog, status: 'draft', translator: null, reviewer: null }, miniSource);
  assert.equal(draftOk.status, 'draft', `${tag}: draft null actors ok`);
  for (const status of ['reviewed', 'published']) {
    assertLocaleThrows(
      () => validateLocale({ ...baseCatalog, status, translator: null }, miniSource),
      'LOCALE_INCOMPLETE',
      `${tag}: ${status} null translator`,
    );
    assertLocaleThrows(
      () => validateLocale({ ...baseCatalog, status, reviewer: null }, miniSource),
      'LOCALE_INCOMPLETE',
      `${tag}: ${status} null reviewer`,
    );
    assertLocaleThrows(
      () => validateLocale({ ...baseCatalog, status, translator: 'Alice_1', reviewer: 'alice_1' }, miniSource),
      'LOCALE_INCOMPLETE',
      `${tag}: ${status} self-review case-insensitive`,
    );
  }
  assertLocaleThrows(
    () => validateLocale({ ...baseCatalog, revision: 0 }, miniSource),
    'LOCALE_INCOMPLETE',
    `${tag}: revision 0`,
  );
  assertLocaleThrows(
    () => validateLocale({ ...baseCatalog, messages: { 'mini.info': 'معلومة {n}' } }, miniSource),
    'LOCALE_INCOMPLETE',
    `${tag}: missing message key`,
  );
  // Message-level violation propagates MESSAGE_VARIABLE_MISMATCH rather than LOCALE_INCOMPLETE
  assertLocaleThrows(
    () => validateLocale({ ...baseCatalog, messages: { 'mini.info': 'معلومة {n}', 'mini.crit': '!!!' } }, miniSource),
    'MESSAGE_VARIABLE_MISMATCH',
    `${tag}: critical translation punctuation-only propagates MESSAGE_VARIABLE_MISMATCH`,
  );
});

test('PBT: bundled locale runtime atomic fixtures, reentrant persistence, integer formatting, and live views', () => {
  const SEED = 0x51a7c002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  const allKeys = Object.keys(sourceCatalog);
  const validArabicMessages = Object.fromEntries(allKeys.map((k) => [k, sourceCatalog[k].source]));
  const brokenMissingKey = Object.fromEntries(allKeys.slice(1).map((k) => [k, sourceCatalog[k].source]));
  const brokenCritical = { ...validArabicMessages, 'shell.createConsent': '!!!' };

  // 1. Top-level construction guards
  assertLocaleThrows(
    () => createBundledLocaleStore({ developmentFixtures: false, fixtures: [{ id: 'fixture-ar', locale: 'ar', messages: validArabicMessages }] }),
    'LOCALE_INCOMPLETE',
    `${tag}: fixtures forbidden when developmentFixtures=false`,
  );
  const twentyFixtures = Array.from({ length: 20 }, (_, i) => ({
    id: `fixture-k${i}`,
    locale: 'fr',
    messages: validArabicMessages,
  }));
  assertLocaleThrows(
    () => createBundledLocaleStore({ developmentFixtures: true, fixtures: twentyFixtures }),
    'LOCALE_INCOMPLETE',
    `${tag}: >19 fixtures rejected`,
  );

  // 2. Atomic invalid-fixture exclusion: invalid fixtures dropped wholesale, valid fixture retained
  const writes = [];
  const store = createBundledLocaleStore({
    developmentFixtures: true,
    fixtures: [
      { id: 'fixture-ar', locale: 'ar', messages: validArabicMessages },
      { id: 'fixture-missing', locale: 'fr', messages: brokenMissingKey },
      { id: 'fixture-badcrit', locale: 'de', messages: brokenCritical },
      { id: 'bad-prefix', locale: 'es', messages: validArabicMessages },
      { id: 'fixture-ar', locale: 'fr', messages: validArabicMessages },
    ],
    preferences: {
      read: () => 'fixture-missing',
      write: (id) => { writes.push(id); },
    },
  });
  assert.deepEqual(
    store.available().map((o) => [o.id, o.locale, o.direction, o.display]),
    [
      ['en', 'en', 'ltr', 'source-draft'],
      ['fixture-ar', 'ar', 'rtl', 'development-fixture'],
    ],
    `${tag}: only en and valid fixture-ar available`,
  );
  // Startup read of dropped fixture falls back to en with fallback=true, without calling preferences.write
  const initSnap = store.getSnapshot();
  assert.equal(initSnap.id, 'en', `${tag}: startup fallback id`);
  assert.equal(initSnap.fallback, true, `${tag}: startup fallback true`);
  assert.equal(initSnap.reason, 'LOCALE_INCOMPLETE', `${tag}: startup fallback reason`);
  assert.equal(initSnap.fundsLocaleEligible, false, `${tag}: fundsLocaleEligible false`);
  assert.equal(writes.length, 0, `${tag}: startup read never writes preferences`);

  // 3. Reentrant observer order + throwing observer isolation + persistence ordering
  const observedIds = [];
  let reentered = false;
  const off1 = store.subscribe(() => {
    const snap = store.getSnapshot();
    observedIds.push(`obs1:${snap.id}`);
    if (!reentered && snap.id === 'fixture-ar') {
      reentered = true;
      store.select('en');
    }
  });
  const off2 = store.subscribe(() => {
    observedIds.push(`obs2-throw:${store.getSnapshot().id}`);
    throw new Error('observer failure');
  });
  const off3 = store.subscribe(() => {
    observedIds.push(`obs3:${store.getSnapshot().id}`);
  });
  try {
    store.select('fixture-ar');
    assert.deepEqual(writes, ['fixture-ar', 'en'], `${tag}: reentrant choice persisted last`);
    assert.equal(store.getSnapshot().id, 'en', `${tag}: final snapshot after reentrant select`);
    assert.ok(observedIds.includes('obs3:en'), `${tag}: throwing observer did not suppress obs3`);
  } finally {
    off1();
    off2();
    off3();
  }

  // 4. Stateful randomized selection sequence & integer formatting invariants
  const choices = ['en', 'fixture-ar', 'fixture-unknown', null, 123, 'en'];
  let prevSnap = store.getSnapshot();
  for (let step = 0; step < 40; step++) {
    const req = pick(rng, choices);
    const snap = store.select(req);
    assert.ok(Object.isFrozen(snap), `${tag}: step=${step} frozen snapshot`);
    assert.equal(snap.fundsLocaleEligible, false, `${tag}: step=${step} never fundsLocaleEligible`);
    const isValid = req === 'en' || req === 'fixture-ar';
    assert.equal(snap.id, isValid ? req : 'en', `${tag}: step=${step} id`);
    assert.equal(snap.fallback, !isValid, `${tag}: step=${step} fallback`);
    assert.equal(snap.reason, isValid ? null : 'LOCALE_INCOMPLETE', `${tag}: step=${step} reason`);
    const expectedChanged = prevSnap.id !== snap.id || prevSnap.fallback !== snap.fallback;
    assert.equal(snap.revision, prevSnap.revision + (expectedChanged ? 1 : 0), `${tag}: step=${step} revision monotonicity`);
    prevSnap = snap;

    const n = randInt(rng, 0, 999_999);
    const expectedInt = new Intl.NumberFormat(snap.locale === 'ar' ? 'ar-u-nu-arab' : 'en', {
      useGrouping: false,
      maximumFractionDigits: 0,
    }).format(n);
    assert.equal(store.integer(n), expectedInt, `${tag}: step=${step} integer(${n})`);
  }

  // BigInt boundaries on store.integer
  store.select('en');
  const maxBig = 10n ** 78n - 1n;
  assert.equal(store.integer(0n), '0', `${tag}: integer(0n)`);
  assert.equal(store.integer(maxBig), '9'.repeat(78), `${tag}: integer(10^78-1)`);
  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, -1n, 10n ** 78n, '123']) {
    assertLocaleThrows(() => store.integer(bad), 'LOCALE_INCOMPLETE', `${tag}: bad integer ${String(bad)}`);
  }

  // 5. Forged MessageEntry refused by store.format, plus live messageGroup / mergeMessageViews / messageText
  const realEntry = sourceCatalog['shell.created'];
  assert.equal(store.format(realEntry, { id: 'abc123' }).includes('abc123'), true, `${tag}: real entry ok`);
  const clonedEntry = { ...realEntry, variables: { ...realEntry.variables } };
  assertLocaleThrows(() => store.format(clonedEntry, { id: 'abc123' }), 'LOCALE_INCOMPLETE', `${tag}: forged catalog entry`);
  assertLocaleThrows(() => store.subscribe('not-fn'), 'LOCALE_INCOMPLETE', `${tag}: subscribe non-fn`);

  const groupView = messageGroup('shell');
  assert.ok(Object.isFrozen(groupView), `${tag}: messageGroup frozen`);
  const merged = mergeMessageViews(groupView, { extraFn: () => 'ok' });
  assert.ok(Object.isFrozen(merged), `${tag}: mergeMessageViews frozen`);
  const firstStaticKey = Object.keys(groupView)[0];
  const desc = Object.getOwnPropertyDescriptor(merged, firstStaticKey);
  assert.equal(typeof desc?.get, 'function', `${tag}: mergeMessageViews preserves live getter`);
  assert.equal(messageText(`shell.${firstStaticKey}`), groupView[firstStaticKey], `${tag}: messageText matches group`);
  assertLocaleThrows(() => messageText('shell.created'), 'LOCALE_INCOMPLETE', `${tag}: messageText rejects dynamic key`);
  assertLocaleThrows(() => messageText('nonexistent.key'), 'LOCALE_INCOMPLETE', `${tag}: messageText rejects unknown key`);
  assert.equal(message('shell', 'created', { id: 'p1' }).includes('p1'), true, `${tag}: module message()`);
  assert.equal(localeStore.getSnapshot().locale, SOURCE_LOCALE.locale, `${tag}: default localeStore en`);
});

test('PBT: untrusted display-text checks (all 8 rejection classes, zero normalization, mixed-script detection)', () => {
  const SEED = 0x51a7c003;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  assert.equal(MAX_DISPLAY_TEXT_UNITS, 4096, `${tag}: MAX_DISPLAY_TEXT_UNITS`);

  // 1. All 8 rejection classes with non-shadowed single-defect inputs
  for (const nonStr of [null, undefined, 0, 123, {}, [], true, Symbol('s')]) {
    const res = checkDisplayText(nonStr);
    assert.ok(Object.isFrozen(res), `${tag}: frozen non-string result`);
    assert.deepEqual(res, { ok: false, reason: 'not_a_string' }, `${tag}: not_a_string`);
  }
  assert.deepEqual(checkDisplayText('a'.repeat(4096)), { ok: true, text: 'a'.repeat(4096), mixedScript: false }, `${tag}: exact 4096 ok`);
  assert.deepEqual(checkDisplayText('a'.repeat(4097)), { ok: false, reason: 'too_long' }, `${tag}: 4097 too_long`);
  // Astral valid surrogate pair counts as 2 UTF-16 code units
  const astralPair = '\u{1F600}';
  assert.equal(astralPair.length, 2, `${tag}: astral length 2`);
  assert.equal(checkDisplayText(astralPair.repeat(2048)).ok, true, `${tag}: 2048 astral pairs = 4096 units ok`);
  assert.deepEqual(checkDisplayText(astralPair.repeat(2049)), { ok: false, reason: 'too_long' }, `${tag}: 2049 astral pairs = 4098 units too_long`);

  const singleClassCases = [
    ['unpaired_surrogate', ['abc\ud800def', 'abc\udfffdef', '\udc00\ud800']],
    ['bidi_control', ['pay \u202e100', 'pay \u2066100', 'pay \u200e100', 'pay \u061c100']],
    ['tag_character', ['pay \u{e0001}ok', 'pay \u{e007f}ok']],
    ['private_use', ['pay \ue000ok', 'pay \uf8ffok', 'pay \u{f0000}ok']],
    ['control_character', ['a\rb', 'a\tb', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b']],
    ['default_ignorable', ['a\u200bb', 'a\u200db', 'a\u2060b', 'a\u00adb', 'a\u034fb', 'a\ufe0fb']],
  ];
  for (const [expectedReason, samples] of singleClassCases) {
    for (const sample of samples) {
      const res = checkDisplayText(sample);
      assert.ok(Object.isFrozen(res), `${tag}: frozen rejection ${expectedReason}`);
      assert.deepEqual(res, { ok: false, reason: expectedReason }, `${tag}: ${expectedReason} on ${JSON.stringify(sample)}`);
    }
  }
  // LF is the sole allowed control character
  const multiline = 'Line 1: IBAN DE89\nLine 2: Reference 12345\n';
  assert.deepEqual(checkDisplayText(multiline), { ok: true, text: multiline, mixedScript: false }, `${tag}: LF preserved`);

  // 2. Zero Unicode normalization (NFD vs NFC returned verbatim)
  const nfd = 'Cafe\u0301';
  const nfc = 'Caf\u00e9';
  assert.notEqual(nfd, nfc, `${tag}: nfd !== nfc`);
  const nfdRes = checkDisplayText(nfd);
  const nfcRes = checkDisplayText(nfc);
  assert.equal(nfdRes.ok && nfdRes.text, nfd, `${tag}: NFD not normalized`);
  assert.equal(nfcRes.ok && nfcRes.text, nfc, `${tag}: NFC not normalized`);

  // 3. Seeded mixed-script token invariant
  const latinWords = ['Alice', 'bank', 'SEPA', 'USD', 'WireTransfer', 'pay123'];
  const cyrillicWords = ['Алиса', 'банк', 'перевод', 'рубль'];
  const greekWords = ['Αλφα', 'τραπεζα', 'Ευρω'];
  const otherWords = ['12345', '東京', 'تحويل', '서울'];
  for (let i = 0; i < 80; i++) {
    const separate = `${pick(rng, latinWords)} ${pick(rng, cyrillicWords)}\n${pick(rng, greekWords)} ${pick(rng, otherWords)}`;
    const sepRes = checkDisplayText(separate);
    assert.equal(sepRes.ok, true, `${tag}: iter=${i} separate scripts ok`);
    assert.equal(sepRes.text, separate, `${tag}: iter=${i} verbatim`);
    assert.equal(sepRes.mixedScript, false, `${tag}: iter=${i} separate tokens not mixedScript`);

    const lookalike = i % 2 === 0 ? pick(rng, cyrillicWords) : pick(rng, greekWords);
    const mixed = `${pick(rng, otherWords)} ${pick(rng, latinWords)}${lookalike} ${pick(rng, latinWords)}`;
    const mixRes = checkDisplayText(mixed);
    assert.equal(mixRes.ok, true, `${tag}: iter=${i} mixed script still ok`);
    assert.equal(mixRes.text, mixed, `${tag}: iter=${i} mixed verbatim`);
    assert.equal(mixRes.mixedScript, true, `${tag}: iter=${i} mixed token flagged`);
  }
});

test('PBT: trade-terms-display exact BigInt formatters, deadline decomposition, and fullAddress invariants', () => {
  const SEED = 0x51a7c004;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  const U256_MAX = (1n << 256n) - 1n;
  const U64_MAX = (1n << 64n) - 1n;
  assert.equal(MAX_DISPLAY_DECIMALS, 38, `${tag}: MAX_DISPLAY_DECIMALS`);
  assert.equal(MAX_FIAT_SCALE, 6, `${tag}: MAX_FIAT_SCALE`);

  // 1. formatUnits exact BigInt round-trip across decimals 0..38 and wide uint256 values
  const unitEdgeValues = ['0', '1', '10', '1000000', U256_MAX.toString()];
  for (let i = 0; i < 120; i++) {
    let raw;
    if (i < unitEdgeValues.length) {
      raw = unitEdgeValues[i];
    } else {
      let candidate = randomDecimal(rng, 1, 78);
      if (BigInt(candidate) > U256_MAX) candidate = (BigInt(candidate) % (U256_MAX + 1n)).toString();
      raw = candidate;
    }
    const decimals = i < 39 ? i : randInt(rng, 0, MAX_DISPLAY_DECIMALS);
    const res = formatUnits(raw, decimals);
    assert.equal(res.ok, true, `${tag}: formatUnits(${raw}, ${decimals}) ok`);
    const formatted = res.value;
    if (formatted.includes('.')) {
      assert.equal(formatted.endsWith('0'), false, `${tag}: no trailing fractional zero in ${formatted}`);
    }
    const [whole, frac = ''] = formatted.split('.');
    assert.ok(frac.length <= decimals, `${tag}: frac len <= decimals`);
    assert.ok(whole === '0' || !whole.startsWith('0'), `${tag}: no redundant leading zeros in ${formatted}`);
    const reconstructed = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
    assert.equal(reconstructed, BigInt(raw), `${tag}: exact BigInt round-trip`);
  }
  for (const [badAmt, dec, expectedCode] of [
    [(U256_MAX + 1n).toString(), 18, 'INVALID_AMOUNT'],
    ['01', 6, 'INVALID_AMOUNT'],
    ['-1', 6, 'INVALID_AMOUNT'],
    ['1.5', 6, 'INVALID_AMOUNT'],
    [' 10', 6, 'INVALID_AMOUNT'],
    [100, 6, 'INVALID_AMOUNT'],
    ['100', -1, 'INVALID_DECIMALS'],
    ['100', 39, 'INVALID_DECIMALS'],
    ['100', 1.5, 'INVALID_DECIMALS'],
    ['100', NaN, 'INVALID_DECIMALS'],
  ]) {
    assert.deepEqual(formatUnits(badAmt, dec), { ok: false, code: expectedCode }, `${tag}: bad formatUnits ${String(badAmt)}/${dec}`);
  }

  // 2. formatFiatMinor exact fixed-scale preservation & validation
  const currencies = ['USD', 'EUR', 'JPY', 'GBP', 'CAD', 'MXN'];
  for (let i = 0; i < 80; i++) {
    const minor = i === 0 ? '0' : randomDecimal(rng, 1, 40);
    const scale = i <= 6 ? i : randInt(rng, 0, MAX_FIAT_SCALE);
    const currency = pick(rng, currencies);
    const res = formatFiatMinor(minor, scale, currency);
    assert.equal(res.ok, true, `${tag}: formatFiatMinor(${minor}, ${scale}, ${currency})`);
    const [numStr, curStr] = res.value.split(' ');
    assert.equal(curStr, currency, `${tag}: exact currency suffix`);
    if (scale === 0) {
      assert.equal(numStr, minor, `${tag}: scale 0 exact`);
    } else {
      const [w, f] = numStr.split('.');
      assert.equal(f.length, scale, `${tag}: fixed fractional width preserved (including trailing zeros)`);
      assert.equal(BigInt(w) * 10n ** BigInt(scale) + BigInt(f), BigInt(minor), `${tag}: fiat BigInt round-trip`);
    }
  }
  for (const [m, s, c, expectedCode] of [
    ['1'.repeat(41), 2, 'USD', 'INVALID_AMOUNT'],
    ['00', 2, 'USD', 'INVALID_AMOUNT'],
    ['100', 7, 'USD', 'INVALID_DECIMALS'],
    ['100', -1, 'USD', 'INVALID_DECIMALS'],
    ['100', 2, 'usd', 'INVALID_CURRENCY'],
    ['100', 2, 'US', 'INVALID_CURRENCY'],
    ['100', 2, 'USD1', 'INVALID_CURRENCY'],
  ]) {
    assert.deepEqual(formatFiatMinor(m, s, c), { ok: false, code: expectedCode }, `${tag}: bad fiat ${m}/${s}/${c}`);
  }

  // 3. describeDeadline inclusive expiry and exact u64 remaining duration
  assert.deepEqual(describeDeadline('1000', '1000'), { ok: true, value: { state: { kind: 'expired' }, text: describeDeadline('1', '2').value.text } }, `${tag}: now===target expired`);
  for (let i = 0; i < 80; i++) {
    const base = i === 0 ? 0n : BigInt(randomDecimal(rng, 1, 18));
    const delta = i === 1 ? 1n : i === 2 ? 90061n : BigInt(randInt(rng, 0, 10_000_000));
    const target = base + delta <= U64_MAX ? base + delta : U64_MAX;
    const now = i % 3 === 0 ? target + BigInt(randInt(rng, 0, 5000)) : base;
    const clampedNow = now <= U64_MAX ? now : U64_MAX;
    const res = describeDeadline(target.toString(), clampedNow.toString());
    assert.equal(res.ok, true, `${tag}: describeDeadline ok`);
    if (clampedNow >= target) {
      assert.equal(res.value.state.kind, 'expired', `${tag}: expired when now>=target`);
    } else {
      const rem = target - clampedNow;
      assert.deepEqual(res.value.state, { kind: 'remaining', seconds: rem.toString() }, `${tag}: exact remaining seconds`);
      assert.equal(res.value.text.length > 0, true, `${tag}: non-empty duration text`);
    }
  }
  for (const [t, n] of [
    [(U64_MAX + 1n).toString(), '0'],
    ['0', (U64_MAX + 1n).toString()],
    ['01', '0'],
    ['-5', '0'],
    ['abc', '0'],
  ]) {
    assert.deepEqual(describeDeadline(t, n), { ok: false, code: 'INVALID_TIME' }, `${tag}: bad deadline ${t}/${n}`);
  }

  // 4. fullAddress exact preservation & lowercase 4-char grouping
  for (let i = 0; i < 50; i++) {
    const addr = `0x${randomHex(rng, 40, true)}`;
    const res = fullAddress(addr);
    assert.equal(res.ok, true, `${tag}: fullAddress valid`);
    assert.equal(res.value.full, addr, `${tag}: exact case preserved`);
    assert.equal(res.value.groups.length, 10, `${tag}: 10 groups`);
    assert.ok(res.value.groups.every((g) => /^[0-9a-f]{4}$/.test(g)), `${tag}: 4 lowercase hex chars per group`);
    assert.equal(`0x${res.value.groups.join('')}`, addr.toLowerCase(), `${tag}: groups reconstruct lowercase addr`);
    assert.equal(res.value.grouped, `0x ${res.value.groups.join(' ')}`, `${tag}: grouped format`);
  }
  for (const badAddr of ['', '0x', `0x${'a'.repeat(39)}`, `0x${'a'.repeat(41)}`, 'a'.repeat(40), `0X${'a'.repeat(40)}`, `0x${'g'.repeat(40)}`, null]) {
    assert.deepEqual(fullAddress(badAddr), { ok: false, code: 'INVALID_ADDRESS' }, `${tag}: bad address ${String(badAddr)}`);
  }
});

test('PBT: trade-status-copy exhaustive domain enum coverage, routes, and tooltip help-registry invariants', () => {
  const SEED = 0x51a7c005;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  // 1. trade-status-copy exhaustive coverage
  const tones = new Set(['info', 'neutral', 'warning', 'success']);
  const statuses = ['proposed', 'accepted', 'awaiting-confirmation', 'in-escrow', 'refund-available', 'completed', 'refunded', 'expired', 'cancelled', 'indeterminate'];
  for (const st of statuses) {
    const c = statusCopy(st);
    assert.equal(typeof c.text === 'string' && c.text.length > 0, true, `${tag}: statusCopy(${st}) text`);
    assert.ok(tones.has(c.tone), `${tag}: statusCopy(${st}) tone=${c.tone}`);
  }
  const reasons = ['invalid-input', 'chain-loading', 'chain-stale', 'chain-unavailable', 'chain-reorged', 'acceptance-unverified', 'acceptance-invalid', 'conflicting-records'];
  for (const r of reasons) assert.ok(reasonCopy(r).length > 0, `${tag}: reasonCopy(${r})`);

  const actions = [
    'send-offer', 'wait-for-offer', 'review-offer', 'wait-for-acceptance', 'fund-escrow', 'wait-for-funding',
    'wait-for-confirmation', 'reconcile-pending', 'check-bank-then-release', 'pay-with-agreed-instructions',
    'refund-escrow', 'do-not-pay-contact-seller', 'keep-receipt', 'check-wallet-keep-receipt', 'if-paid-contact-seller',
    'start-new-negotiation', 'refresh', 'too-late-to-pay', 'check-refund-return-payment', 'wait-to-fund', 'too-late-to-fund',
  ];
  for (const a of actions) assert.ok(nextActionCopy(a).length > 0, `${tag}: nextActionCopy(${a})`);

  for (const ev of ['none', 'local', 'peer-signed', 'chain-provisional', 'chain-finalized']) {
    assert.ok(evidenceCopy(ev).length > 0, `${tag}: evidenceCopy(${ev})`);
  }
  assert.equal(paymentCopy('not-applicable'), null, `${tag}: not-applicable null`);
  assert.ok(paymentCopy('do-not-pay').length > 0, `${tag}: do-not-pay text`);
  assert.ok(paymentCopy('follow-agreed-instructions').length > 0, `${tag}: follow-agreed-instructions text`);

  for (const step of ['agree', 'fund', 'pay', 'release', 'done']) {
    const rel = stepCopy(step, 'release');
    const ref = stepCopy(step, 'refund');
    assert.ok(rel.length > 0 && ref.length > 0, `${tag}: stepCopy(${step}) non-empty`);
    if (step === 'release') assert.notEqual(rel, ref, `${tag}: refund path relabels release step`);
    else assert.equal(rel, ref, `${tag}: step ${step} identical across paths`);
  }
  for (const id of ['escrow-funded', 'no-pending-transactions', 'before-refund-deadline', 'seller-confirmed-bank-receipt']) {
    assert.ok(requirementCopy(id).length > 0, `${tag}: requirementCopy(${id})`);
  }
  for (const st of ['met', 'unmet', 'unknown', 'manual']) {
    const c = requirementStateCopy(st);
    assert.ok(c.text.length > 0 && tones.has(c.tone), `${tag}: requirementStateCopy(${st})`);
  }

  // 2. routes.ts: parseRoute, isProfileId, errorMessage
  for (const homeHash of ['', '#', '#/', '#/home']) {
    assert.deepEqual(parseRoute(homeHash), { page: 'home' }, `${tag}: home route ${homeHash}`);
  }
  for (const page of ['offers', 'recovery', 'settings']) {
    assert.deepEqual(parseRoute(`#/${page}`), { page }, `${tag}: static route ${page}`);
  }
  const idChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  for (let i = 0; i < 60; i++) {
    const len = i === 0 ? 16 : i === 1 ? 64 : randInt(rng, 16, 64);
    let localId = '';
    for (let j = 0; j < len; j++) localId += idChars[Math.floor(rng() * idChars.length)];
    assert.deepEqual(parseRoute(`#/trade/${localId}`), { page: 'trade', localId }, `${tag}: valid trade route len=${len}`);
  }
  for (const badHash of [
    '#/trade/',
    `#/trade/${'a'.repeat(15)}`,
    `#/trade/${'a'.repeat(65)}`,
    `#/trade/${'a'.repeat(16)}?x=1`,
    `#/trade/${'a'.repeat(16)}/extra`,
    `#/trade/${'a'.repeat(14)}%61%62`,
    '#/home/',
    '#/OFFERS',
    '#/../settings',
    '/offers',
  ]) {
    assert.deepEqual(parseRoute(badHash), { page: 'unknown' }, `${tag}: unknown route ${badHash}`);
  }
  for (let i = 0; i < 40; i++) {
    const validPid = randomHex(rng, 32, false);
    assert.equal(isProfileId(validPid), true, `${tag}: valid profileId`);
  }
  for (const badPid of ['', randomHex(rng, 31), randomHex(rng, 33), `0x${randomHex(rng, 32)}`, 'A'.repeat(32), 'g'.repeat(32)]) {
    assert.equal(isProfileId(badPid), false, `${tag}: invalid profileId ${badPid}`);
  }
  for (const code of Object.keys(messages.errors)) {
    assert.equal(errorMessage(code), messages.errors[code], `${tag}: own errorMessage(${code})`);
  }
  for (const fallbackCode of ['toString', 'constructor', '__proto__', 'valueOf', 'UNKNOWN_XYZ', '', null, undefined, 404]) {
    assert.equal(errorMessage(fallbackCode), messages.errors.PROTOCOL_ERROR, `${tag}: fallback errorMessage(${String(fallbackCode)})`);
  }

  // 3. help-registry.ts: default TooltipRegistry & createTooltipRegistry validation
  assert.equal(TooltipRegistry.size, 10, `${tag}: default TooltipRegistry size`);
  assert.ok(Object.isFrozen(TooltipRegistry), `${tag}: TooltipRegistry frozen`);
  const validInteractions = ['hover', 'focus', 'tap', 'escape', 'blur'];
  const staticKey = 'help.profile';
  const validEntry = (controlId) => ({
    controlId,
    messageKey: staticKey,
    severity: 'warning',
    helpLink: `#${controlId}-help`,
    interactionTests: [...validInteractions],
  });
  const built = createTooltipRegistry([validEntry('ctrl-a'), validEntry('ctrl-b')]);
  assert.equal(built.size, 2, `${tag}: custom registry size 2`);
  assert.ok(Object.isFrozen(built.get('ctrl-a')), `${tag}: entry frozen`);
  assert.equal(built.get('missing'), undefined, `${tag}: unknown control undefined`);

  // Boundary: 64 entries accepted, 65 refused
  const sixtyFour = Array.from({ length: 64 }, (_, i) => validEntry(`ctrl-${i}`));
  assert.equal(createTooltipRegistry(sixtyFour).size, 64, `${tag}: 64 entries accepted`);
  assert.throws(
    () => createTooltipRegistry([...sixtyFour, validEntry('ctrl-64')]),
    { message: 'Invalid local help registry.' },
    `${tag}: 65 entries rejected`,
  );

  // Hostile getter must not execute
  let helpGetterHits = 0;
  const getterEntry = validEntry('ctrl-getter');
  Object.defineProperty(getterEntry, 'helpLink', {
    enumerable: true,
    get() {
      helpGetterHits++;
      return '#ctrl-getter-help';
    },
  });
  assert.throws(() => createTooltipRegistry([getterEntry]), { message: 'Invalid local help registry.' }, `${tag}: getter entry`);
  assert.equal(helpGetterHits, 0, `${tag}: help getter never executed`);

  for (const [label, badList] of [
    ['dup-id', [validEntry('ctrl-1'), validEntry('ctrl-1')]],
    ['uppercase-id', [validEntry('Ctrl-1')]],
    ['dynamic-message-key', [{ ...validEntry('ctrl-1'), messageKey: 'shell.created' }]],
    ['unknown-message-key', [{ ...validEntry('ctrl-1'), messageKey: 'help.doesNotExist' }]],
    ['wrong-help-link', [{ ...validEntry('ctrl-1'), helpLink: '#other-help' }]],
    ['reordered-interactions', [{ ...validEntry('ctrl-1'), interactionTests: ['focus', 'hover', 'tap', 'escape', 'blur'] }]],
    ['missing-interaction', [{ ...validEntry('ctrl-1'), interactionTests: ['hover', 'focus', 'tap', 'escape'] }]],
    ['extra-key', [{ ...validEntry('ctrl-1'), extra: 1 }]],
    ['proto-entry', [Object.assign(Object.create({ x: 1 }), validEntry('ctrl-1'))]],
  ]) {
    assert.throws(() => createTooltipRegistry(badList), { message: 'Invalid local help registry.' }, `${tag}: bad registry ${label}`);
  }
});

test('PBT: privacy policy-controller state machine, generation/channel monotonicity, and reentrant batching', async () => {
  const SEED = 0x51a7c006;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;
  const flushMicrotasks = async (n = 6) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };

  // 1. Null port stays unavailable
  const nullCtrl = createPrivacyPolicyController(null);
  const stopNull = nullCtrl.activate();
  assert.equal(nullCtrl.getSnapshot().phase, 'unavailable', `${tag}: null port unavailable`);
  assert.equal((await nullCtrl.refresh()).error.code, 'LOCKED', `${tag}: null port refresh LOCKED`);
  assert.equal((await nullCtrl.apply()).error.code, 'LOCKED', `${tag}: null port apply LOCKED`);
  stopNull();

  // 2. Subscribe validation and 64-observer cap (re-subscribing an existing listener is idempotent)
  assert.throws(() => nullCtrl.subscribe('not-fn'), { name: 'TypeError', message: 'INVALID_INPUT' }, `${tag}: non-fn subscribe`);
  const listeners64 = Array.from({ length: 64 }, () => () => {});
  const unsubs = listeners64.map((fn) => nullCtrl.subscribe(fn));
  assert.doesNotThrow(() => nullCtrl.subscribe(listeners64[0]), `${tag}: re-subscribing existing listener at cap is idempotent`);
  assert.throws(() => nullCtrl.subscribe(() => {}), { name: 'RangeError', message: 'LIMIT_EXCEEDED' }, `${tag}: 65th observer`);
  for (const off of unsubs) off();

  // 3. Stateful controller model with randomized mode switches, consent enforcement, and generation monotonicity
  let currentScope = 7;
  let brokerGen = 1;
  let currentMode = 'strict';
  const brokeredChannels = Object.freeze(['rpc', 'relay']);
  const portListeners = new Set();
  const makeSelection = (mode = currentMode, gen = brokerGen, channels = brokeredChannels) => ({
    version: 1,
    mode,
    brokerGeneration: gen,
    brokeredChannels: [...channels],
  });
  let nextGetOverride = null;
  let nextSelectOverride = null;
  const port = {
    selectionScope: () => currentScope,
    subscribe(fn) {
      portListeners.add(fn);
      return () => { portListeners.delete(fn); };
    },
    async getTransportSelection() {
      if (nextGetOverride) {
        const fn = nextGetOverride;
        nextGetOverride = null;
        return fn();
      }
      return { ok: true, value: makeSelection() };
    },
    async selectTransportMode(input) {
      if (nextSelectOverride) {
        const fn = nextSelectOverride;
        nextSelectOverride = null;
        return fn(input);
      }
      if (input.expectedBrokerGeneration !== brokerGen) return { ok: false, error: { code: 'CONFLICT' } };
      if (input.mode !== currentMode) {
        currentMode = input.mode;
        brokerGen += 1;
      }
      return { ok: true, value: makeSelection() };
    },
  };

  const ctrl = createPrivacyPolicyController(port, 7);
  const stop = ctrl.activate();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().phase, 'ready', `${tag}: initial ready`);
  assert.equal(ctrl.getSnapshot().selection.mode, 'strict', `${tag}: initial strict`);

  // Strict -> ordinary downgrade without explicit consent must return INVALID_INPUT
  ctrl.choose('ordinary');
  assert.equal(ctrl.getSnapshot().ordinaryConsent, false, `${tag}: consent default false`);
  const noConsent = await ctrl.apply();
  assert.equal(noConsent.ok, false, `${tag}: strict->ordinary requires consent`);
  assert.equal(noConsent.error.code, 'INVALID_INPUT', `${tag}: strict->ordinary INVALID_INPUT`);

  // Randomized valid mode transitions & consent checks
  for (let i = 0; i < 25; i++) {
    const target = pick(rng, ['strict', 'ordinary']);
    ctrl.choose(target);
    if (currentMode === 'strict' && target === 'ordinary') {
      ctrl.acknowledgeOrdinary(true);
      assert.equal(ctrl.getSnapshot().ordinaryConsent, true, `${tag}: iter=${i} consent accepted`);
    } else {
      ctrl.acknowledgeOrdinary(true);
      assert.equal(ctrl.getSnapshot().ordinaryConsent, false, `${tag}: iter=${i} consent ignored unless strict->ordinary`);
    }
    const prevGen = brokerGen;
    const expectedNextGen = prevGen + (target === currentMode ? 0 : 1);
    const applied = await ctrl.apply();
    assert.equal(applied.ok, true, `${tag}: iter=${i} apply ok`);
    assert.equal(applied.value.mode, target, `${tag}: iter=${i} mode`);
    assert.equal(applied.value.brokerGeneration, expectedNextGen, `${tag}: iter=${i} exact gen increment`);
    assert.equal(ctrl.getSnapshot().phase, 'ready', `${tag}: iter=${i} phase ready`);
  }

  // 4. Microtask batching & reentrant mutator exclusion
  ctrl.choose('strict');
  if (currentMode !== 'strict') {
    await ctrl.apply();
  }
  await flushMicrotasks();
  const log = [];
  let mutatorRuns = 0;
  let lateRuns = 0;
  let unsubLate = () => {};
  const unsubA = ctrl.subscribe(() => {
    mutatorRuns++;
    log.push(`A:${ctrl.getSnapshot().proposedMode}`);
    if (mutatorRuns === 1) {
      unsubLate = ctrl.subscribe(() => { lateRuns++; });
      ctrl.choose('strict');
    }
  });
  const unsubThrow = ctrl.subscribe(() => {
    log.push(`T:${ctrl.getSnapshot().proposedMode}`);
    throw new Error('boom');
  });
  const unsubB = ctrl.subscribe(() => {
    log.push(`B:${ctrl.getSnapshot().proposedMode}`);
  });
  ctrl.choose('ordinary');
  await flushMicrotasks();
  unsubA();
  unsubThrow();
  unsubB();
  unsubLate();
  assert.equal(mutatorRuns, 1, `${tag}: mutator A excluded from catch-up pass`);
  assert.equal(lateRuns, 0, `${tag}: mid-batch subscriber excluded from initial cohort`);
  assert.equal(log.filter((x) => x.startsWith('B:')).at(-1), 'B:strict', `${tag}: stable observer B sees final state`);

  // 5. Monotonicity & protocol-violation defenses (regression gen, changed channels, wrong apply increment/mode, hostile getter reply)
  nextGetOverride = () => ({ ok: true, value: makeSelection(currentMode, brokerGen - 1) });
  const regressed = await ctrl.refresh();
  assert.equal(regressed.ok, false, `${tag}: generation regression rejected`);
  assert.equal(regressed.error.code, 'PROTOCOL_ERROR', `${tag}: regression PROTOCOL_ERROR`);

  // Recover to ready then test changed brokeredChannels
  assert.equal((await ctrl.refresh()).ok, true, `${tag}: refresh recovers`);
  nextGetOverride = () => ({ ok: true, value: makeSelection(currentMode, brokerGen, ['relay']) });
  const changedCh = await ctrl.refresh();
  assert.equal(changedCh.ok, false, `${tag}: changed brokeredChannels rejected`);
  assert.equal(changedCh.error.code, 'PROTOCOL_ERROR', `${tag}: channels PROTOCOL_ERROR`);

  // Recover then verify selectTransportMode returning wrong generation delta or wrong mode fails PROTOCOL_ERROR
  assert.equal((await ctrl.refresh()).ok, true, `${tag}: refresh recovers before apply mismatch`);
  ctrl.choose('ordinary');
  ctrl.acknowledgeOrdinary(true);
  nextSelectOverride = () => ({ ok: true, value: makeSelection('ordinary', brokerGen + 2) });
  assert.equal((await ctrl.apply()).error.code, 'PROTOCOL_ERROR', `${tag}: apply gen jump +2 rejected`);
  assert.equal((await ctrl.refresh()).ok, true, `${tag}: refresh recovers before mode mismatch`);
  ctrl.choose('ordinary');
  ctrl.acknowledgeOrdinary(true);
  nextSelectOverride = () => ({ ok: true, value: makeSelection('strict', brokerGen + 1) });
  assert.equal((await ctrl.apply()).error.code, 'PROTOCOL_ERROR', `${tag}: apply wrong returned mode rejected`);

  // Hostile getter on reply must not execute
  let replyGetterHits = 0;
  nextGetOverride = () => {
    const obj = {};
    Object.defineProperty(obj, 'ok', { enumerable: true, get() { replyGetterHits++; return true; } });
    return obj;
  };
  const hostileRes = await ctrl.refresh();
  assert.equal(hostileRes.ok, false, `${tag}: hostile reply rejected`);
  assert.equal(hostileRes.error.code, 'PROTOCOL_ERROR', `${tag}: hostile reply PROTOCOL_ERROR`);
  assert.equal(replyGetterHits, 0, `${tag}: hostile reply getter never executed`);

  // Concurrent refresh returns BUSY; deactivation mid-flight returns CANCELLED
  let releasePending;
  const pendingEntered = Promise.withResolvers();
  nextGetOverride = () => new Promise((resolve) => {
    releasePending = () => resolve({ ok: true, value: makeSelection() });
    pendingEntered.resolve();
  });
  const p1 = ctrl.refresh();
  await pendingEntered.promise;
  const busy = await ctrl.refresh();
  assert.equal(busy.ok, false, `${tag}: concurrent refresh refused`);
  assert.equal(busy.error.code, 'BUSY', `${tag}: concurrent BUSY`);
  stop();
  releasePending();
  const cancelled = await p1;
  assert.equal(cancelled.ok, false, `${tag}: deactivated in-flight refused`);
  assert.equal(cancelled.error.code, 'CANCELLED', `${tag}: deactivated CANCELLED`);
  assert.equal(ctrl.getSnapshot().phase, 'unavailable', `${tag}: phase unavailable after stop`);

  // Invalid scope values fail closed with PROTOCOL_ERROR; mismatched expectedScope fails with LOCKED
  for (const badScope of [-1, -0, NaN, MAX_TRANSPORT_SELECTION_GENERATION + 1]) {
    const badScopeCtrl = createPrivacyPolicyController({ ...port, selectionScope: () => badScope });
    const s = badScopeCtrl.activate();
    assert.equal(badScopeCtrl.getSnapshot().phase, 'unavailable', `${tag}: badScope ${Object.is(badScope, -0) ? '-0' : badScope}`);
    assert.equal(badScopeCtrl.getSnapshot().error, 'PROTOCOL_ERROR', `${tag}: badScope PROTOCOL_ERROR`);
    s();
  }
  const mismatchCtrl = createPrivacyPolicyController({ ...port, selectionScope: () => 99 }, 7);
  const sMismatch = mismatchCtrl.activate();
  assert.equal(mismatchCtrl.getSnapshot().phase, 'unavailable', `${tag}: scope mismatch unavailable`);
  assert.equal(mismatchCtrl.getSnapshot().error, 'LOCKED', `${tag}: scope mismatch LOCKED`);
  sMismatch();
});

test('PBT: web diagnostics adapter localStorage key isolation (unconfigured & verified release) and safe failure handling', async () => {
  const SEED = 0x0;
  const tag = `seed=0x${SEED.toString(16)}`;
  const DIAG_KEY = 'p2p-offramp-diagnostics-v1';
  const FIXED_TIME_SEC = 1_700_000_000;
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDateNow = Date.now;
  const sampleInput = {
    module: 'runtime',
    errorCode: 'TIMEOUT',
    operation: 'unlock',
    routeState: 'unsupported',
    chainNamespace: 'none',
  };

  try {
    Date.now = () => FIXED_TIME_SEC * 1000;
    const backing = new Map([['unrelated-key', 'keep-me']]);
    const ops = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem(k) { ops.push(['get', k]); return backing.has(k) ? backing.get(k) : null; },
          setItem(k, v) { ops.push(['set', k]); backing.set(k, String(v)); },
          removeItem(k) { ops.push(['remove', k]); backing.delete(k); },
        },
      },
    });

    // 1. Default unconfigured shell (no release): record refuses RELEASE_UNAVAILABLE, collect returns configured=false and clears ring
    const unconfigured = createLocalDiagnostics();
    assert.deepEqual(unconfigured.record(sampleInput), { ok: false, error: { code: 'RELEASE_UNAVAILABLE' } }, `${tag}: unconfigured record refused`);
    const uncfgSnap = unconfigured.collectDiagnostics();
    assert.equal(uncfgSnap.ok, true, `${tag}: unconfigured collect ok`);
    assert.equal(uncfgSnap.value.configured, false, `${tag}: unconfigured configured=false`);
    assert.deepEqual(uncfgSnap.value.events, [], `${tag}: unconfigured empty events`);

    // 2. Verified release exercises read (getItem), write (setItem), and clear (removeItem) exclusively on DIAG_KEY
    const f = releaseFixture((m) => { m.createdAt = FIXED_TIME_SEC - 3600; m.expiresAt = FIXED_TIME_SEC + 86_400; });
    const verified = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, nowSeconds: () => FIXED_TIME_SEC });
    assert.equal(verified.ok, true, `${tag}: fixture release verified`);
    const configured = createLocalDiagnostics(verified.value);
    assert.equal(configured.record(sampleInput).ok, true, `${tag}: configured record ok`);
    assert.equal(backing.has(DIAG_KEY), true, `${tag}: record persisted under ${DIAG_KEY}`);
    const collected = configured.collectDiagnostics();
    assert.equal(collected.ok, true, `${tag}: configured collect ok`);
    assert.equal(collected.value.configured, true, `${tag}: configured=true`);
    assert.equal(collected.value.events.length, 1, `${tag}: 1 event collected`);
    assert.equal(collected.value.events[0].storageSchema, 1, `${tag}: storageSchema pinned to 1`);
    assert.equal(configured.clearDiagnostics().ok, true, `${tag}: clearDiagnostics ok`);
    assert.equal(backing.has(DIAG_KEY), false, `${tag}: ${DIAG_KEY} removed on clear`);
    assert.equal(backing.get('unrelated-key'), 'keep-me', `${tag}: unrelated localStorage key untouched`);
    assert.deepEqual(
      new Set(ops.map(([op]) => op)),
      new Set(['get', 'set', 'remove']),
      `${tag}: all three localStorage callbacks (get/set/remove) exercised`,
    );
    assert.equal(ops.every(([, key]) => key === DIAG_KEY), true, `${tag}: adapter only ever accesses ${DIAG_KEY}`);

    // 3. Throwing localStorage fails closed with STORAGE_UNAVAILABLE instead of throwing uncaught errors
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem() { throw new Error('storage blocked'); },
          setItem() { throw new Error('storage blocked'); },
          removeItem() { throw new Error('storage blocked'); },
        },
      },
    });
    const diagBlocked = createLocalDiagnostics(verified.value);
    assert.deepEqual(diagBlocked.record(sampleInput), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: blocked record STORAGE_UNAVAILABLE`);
    assert.deepEqual(diagBlocked.collectDiagnostics(), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: blocked collect STORAGE_UNAVAILABLE`);
    assert.deepEqual(diagBlocked.clearDiagnostics(), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: blocked clear STORAGE_UNAVAILABLE`);
  } finally {
    Date.now = prevDateNow;
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
  }
});
