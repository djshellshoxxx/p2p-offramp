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
import {
  DIAGNOSTIC_CHAINS,
  DIAGNOSTIC_ERRORS,
  DIAGNOSTIC_MODULES,
  DIAGNOSTIC_OPERATIONS,
  DIAGNOSTIC_ROUTES,
} from '../../../packages/diagnostics/index.ts';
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

function independentRemainingText(rem) {
  const days = rem / 86400n;
  const hours = (rem % 86400n) / 3600n;
  const minutes = (rem % 3600n) / 60n;
  const seconds = rem % 60n;
  const parts = [];
  if (days > 0n) parts.push(`${days} d`);
  if (hours > 0n) parts.push(`${hours} h`);
  if (minutes > 0n) parts.push(`${minutes} min`);
  if (seconds > 0n) parts.push(`${seconds} s`);
  const dur = parts.length === 0 ? '0 s' : parts.join(' ');
  return `${dur} remaining`;
}

const macrotaskTick = () => new Promise((resolve) => setImmediate(resolve));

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

  // 2. REDTEAM-P2-LOC1: visible vs invisible, non-shadowed per-branch visibility, and critical lettered-own-text rules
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
  // Both empty-literal AND visible-literal-prefix invisible branches must be refused (proves catalog.ts:107 per-branch guard is non-shadowed)
  for (const badPlural of [
    '{n|one=\u200b|other=items}',
    '{n|one=item|other=\u2800}',
    'Items: {n|one=\u200b|other=items}',
    'Items: {n|one=item|other=\u2800}',
  ]) {
    assertLocaleThrows(
      () => createMessage({ ...baseMeta, severity: 'information', source: badPlural, variables: { n: 'count' } }),
      'MESSAGE_VARIABLE_MISMATCH',
      `${tag}: invisible branch ${JSON.stringify(badPlural)}`,
    );
  }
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

  // 4. Shorthand plural formatting positive check + forged uncompiled entry refusal
  const countEntry = createMessage({
    ...baseMeta,
    severity: 'information',
    source: 'Count {n} ({n|one item|many items})',
    variables: { n: 'count' },
  });
  assert.equal(formatMessage(countEntry, { n: 1 }), 'Count 1 (one item)', `${tag}: shorthand plural one`);
  assert.equal(formatMessage(countEntry, { n: 2 }), 'Count 2 (many items)', `${tag}: shorthand plural other`);
  const forgedEntry = { ...countEntry, variables: { ...countEntry.variables } };
  assertLocaleThrows(() => formatMessage(forgedEntry, { n: 1 }), 'MESSAGE_VARIABLE_MISMATCH', `${tag}: forged entry`);

  // 5. Seeded cross-locale formatting, concrete Arabic plural categories (zero/one/two/few/many/other), ?? other fallback, and RTL LRI/PDI isolation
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
  // Concrete ground-truth anchors: en ISO-8601 epoch & all 6 Arabic plural categories with Arabic-Indic numerals
  assert.equal(
    formatMessage(countDateEntry, { cnt: 1, dt: 0 }, { locale: 'en' }),
    'C=1 single D=1970-01-01T00:00:00.000Z',
    `${tag}: en epoch ground truth`,
  );
  for (const [n, arabDigits, branchLabel] of [
    [0, '٠', 'none'],
    [1, '١', 'single'],
    [2, '٢', 'pair'],
    [3, '٣', 'few'],
    [11, '١١', 'many'],
    [100, '١٠٠', 'other'],
  ]) {
    const out = formatMessage(countDateEntry, { cnt: n, dt: 0 }, { locale: 'ar' });
    assert.equal(out.startsWith(`C=${arabDigits} ${branchLabel} D=`), true, `${tag}: ar plural ground truth n=${n} -> ${out}`);
  }
  // Partial-branch fallback (?? part.forms.other): ar selects 'two' for n=2, absent from {one, other} -> must fall back to 'other'
  const partialPluralEntry = createMessage({
    ...baseMeta,
    key: 'pbt.partialPlural',
    severity: 'information',
    source: 'Items: {n|one=single|other=fallback}',
    variables: { n: 'count' },
  });
  assert.equal(formatMessage(partialPluralEntry, { n: 2 }, { locale: 'ar' }), 'Items: fallback', `${tag}: ar n=2 falls back to other`);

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
  const validArabicMessages = Object.fromEntries(allKeys.map((k) => [k, `AR: ${sourceCatalog[k].source}`]));
  const brokenMissingKey = Object.fromEntries(allKeys.slice(1).map((k) => [k, `FR: ${sourceCatalog[k].source}`]));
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

  // 2. Non-shadowed startup persist=false check: reading a VALID saved fixture selects it WITHOUT calling preferences.write
  const validReadWrites = [];
  const startupValidStore = createBundledLocaleStore({
    developmentFixtures: true,
    fixtures: [{ id: 'fixture-ar', locale: 'ar', messages: validArabicMessages }],
    preferences: {
      read: () => 'fixture-ar',
      write: (id) => { validReadWrites.push(id); },
    },
  });
  assert.equal(startupValidStore.getSnapshot().id, 'fixture-ar', `${tag}: valid saved fixture restored on startup`);
  assert.equal(startupValidStore.getSnapshot().fallback, false, `${tag}: valid startup no fallback`);
  assert.equal(startupValidStore.getSnapshot().reason, null, `${tag}: valid startup reason null`);
  assert.equal(validReadWrites.length, 0, `${tag}: startup restore of valid fixture must not write preferences (persist=false)`);

  // 3. Atomic invalid-fixture exclusion: invalid fixtures dropped wholesale, valid fixture retained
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
  const initSnap = store.getSnapshot();
  assert.equal(initSnap.id, 'en', `${tag}: startup fallback id`);
  assert.equal(initSnap.fallback, true, `${tag}: startup fallback true`);
  assert.equal(initSnap.reason, 'LOCALE_INCOMPLETE', `${tag}: startup fallback reason`);
  assert.equal(initSnap.fundsLocaleEligible, false, `${tag}: fundsLocaleEligible false`);
  assert.equal(writes.length, 0, `${tag}: startup fallback never writes preferences`);

  // 4. Reentrant observer order + throwing observer isolation + persistence ordering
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

  // 5. Stateful randomized selection sequence & integer formatting invariants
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

  // 6. Non-English store.format dispatch (selected bundle text + RTL isolation) & BigInt integer bounds
  const realEntry = sourceCatalog['shell.created'];
  store.select('fixture-ar');
  const arRendered = store.format(realEntry, { id: 'abc123' });
  assert.equal(arRendered.startsWith('AR: '), true, `${tag}: fixture-ar store.format uses selected bundle text`);
  assert.equal(arRendered.includes('\u2066abc123\u2069'), true, `${tag}: fixture-ar store.format applies RTL LRI/PDI isolation`);

  store.select('en');
  const enRendered = store.format(realEntry, { id: 'abc123' });
  assert.equal(enRendered.startsWith('AR: '), false, `${tag}: en store.format omits AR prefix`);
  assert.equal(enRendered.includes('abc123') && !enRendered.includes('\u2066'), true, `${tag}: en store.format no RTL isolate`);

  const maxBig = 10n ** 78n - 1n;
  assert.equal(store.integer(0n), '0', `${tag}: integer(0n)`);
  assert.equal(store.integer(maxBig), '9'.repeat(78), `${tag}: integer(10^78-1)`);
  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, -1n, 10n ** 78n, '123']) {
    assertLocaleThrows(() => store.integer(bad), 'LOCALE_INCOMPLETE', `${tag}: bad integer ${String(bad)}`);
  }

  // 7. Forged MessageEntry refused by store.format, plus ground-truth messageGroup / mergeMessageViews / messageText
  const clonedEntry = { ...realEntry, variables: { ...realEntry.variables } };
  assertLocaleThrows(() => store.format(clonedEntry, { id: 'abc123' }), 'LOCALE_INCOMPLETE', `${tag}: forged catalog entry`);
  assertLocaleThrows(() => store.subscribe('not-fn'), 'LOCALE_INCOMPLETE', `${tag}: subscribe non-fn`);

  const groupView = messageGroup('shell');
  assert.ok(Object.isFrozen(groupView), `${tag}: messageGroup frozen`);
  const merged = mergeMessageViews(groupView, { extraFn: () => 'ok' });
  assert.ok(Object.isFrozen(merged), `${tag}: mergeMessageViews frozen`);
  assert.equal(merged.extraFn(), 'ok', `${tag}: mergeMessageViews preserves added function`);
  const firstStaticKey = Object.keys(groupView)[0];
  const desc = Object.getOwnPropertyDescriptor(merged, firstStaticKey);
  assert.equal(typeof desc?.get, 'function', `${tag}: mergeMessageViews preserves live getter`);
  const groundTruthStatic = sourceCatalog[`shell.${firstStaticKey}`].source;
  assert.equal(groupView[firstStaticKey], groundTruthStatic, `${tag}: groupView matches sourceCatalog ground truth`);
  assert.equal(messageText(`shell.${firstStaticKey}`), groundTruthStatic, `${tag}: messageText matches sourceCatalog ground truth`);
  assertLocaleThrows(() => messageText('shell.created'), 'LOCALE_INCOMPLETE', `${tag}: messageText rejects dynamic key`);
  assertLocaleThrows(() => messageText('nonexistent.key'), 'LOCALE_INCOMPLETE', `${tag}: messageText rejects unknown key`);
  assert.equal(message('shell', 'created', { id: 'p1' }).includes('p1'), true, `${tag}: module message()`);
  assert.equal(localeStore.getSnapshot().locale, SOURCE_LOCALE.locale, `${tag}: default localeStore en`);
});

test('PBT: untrusted display-text checks (all 8 rejection classes, priority order, zero normalization, mixed-script detection)', () => {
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
  const exact4096 = checkDisplayText('a'.repeat(4096));
  assert.ok(Object.isFrozen(exact4096), `${tag}: ok result frozen`);
  assert.deepEqual(exact4096, { ok: true, text: 'a'.repeat(4096), mixedScript: false }, `${tag}: exact 4096 ok`);
  assert.deepEqual(checkDisplayText('a'.repeat(4097)), { ok: false, reason: 'too_long' }, `${tag}: 4097 too_long`);
  // Priority order: O(1) length bound precedes character scan, and character scan is left-to-right!
  assert.deepEqual(checkDisplayText('\u202e' + 'a'.repeat(4096)), { ok: false, reason: 'too_long' }, `${tag}: too_long precedes bidi_control`);
  assert.deepEqual(checkDisplayText('\ud800' + 'a'.repeat(4096)), { ok: false, reason: 'too_long' }, `${tag}: too_long precedes unpaired_surrogate`);
  assert.deepEqual(checkDisplayText('\u200b\ud800'), { ok: false, reason: 'default_ignorable' }, `${tag}: left-to-right default_ignorable before surrogate`);
  assert.deepEqual(checkDisplayText('\ud800\u200b'), { ok: false, reason: 'unpaired_surrogate' }, `${tag}: left-to-right surrogate before default_ignorable`);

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

  // 3. Seeded mixed-script token invariant (including Cyrillic+Greek without Latin -> mixedScript: false)
  const cyrGreekOnly = checkDisplayText('АлисаΑλφα');
  assert.ok(Object.isFrozen(cyrGreekOnly), `${tag}: cyrillic+greek result frozen`);
  assert.deepEqual(cyrGreekOnly, { ok: true, text: 'АлисаΑλφα', mixedScript: false }, `${tag}: cyrillic+greek without Latin not mixedScript`);

  const latinWords = ['Alice', 'bank', 'SEPA', 'USD', 'WireTransfer', 'pay123'];
  const cyrillicWords = ['Алиса', 'банк', 'перевод', 'рубль'];
  const greekWords = ['Αλφα', 'τραπεζα', 'Ευρω'];
  const otherWords = ['12345', '東京', 'تحويل', '서울'];
  for (let i = 0; i < 80; i++) {
    const separate = `${pick(rng, latinWords)} ${pick(rng, cyrillicWords)}\n${pick(rng, greekWords)} ${pick(rng, otherWords)}`;
    const sepRes = checkDisplayText(separate);
    assert.ok(Object.isFrozen(sepRes), `${tag}: iter=${i} sepRes frozen`);
    assert.equal(sepRes.ok, true, `${tag}: iter=${i} separate scripts ok`);
    assert.equal(sepRes.text, separate, `${tag}: iter=${i} verbatim`);
    assert.equal(sepRes.mixedScript, false, `${tag}: iter=${i} separate tokens not mixedScript`);

    const lookalike = i % 2 === 0 ? pick(rng, cyrillicWords) : pick(rng, greekWords);
    const mixed = `${pick(rng, otherWords)} ${pick(rng, latinWords)}${lookalike} ${pick(rng, latinWords)}`;
    const mixRes = checkDisplayText(mixed);
    assert.ok(Object.isFrozen(mixRes), `${tag}: iter=${i} mixRes frozen`);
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

  // 1. formatUnits exact BigInt round-trip & strict canonical regex across decimals 0..38 and wide uint256 values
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
    assert.match(formatted, /^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/, `${tag}: strict canonical formatUnits shape (${formatted})`);
    const [whole, frac = ''] = formatted.split('.');
    assert.ok(frac.length <= decimals, `${tag}: frac len <= decimals`);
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

  // 2. formatFiatMinor exact fixed-scale preservation (including zero across scales 0..6) & strict shape
  for (let s = 0; s <= MAX_FIAT_SCALE; s++) {
    const expectedZero = s === 0 ? '0 USD' : `0.${'0'.repeat(s)} USD`;
    assert.deepEqual(formatFiatMinor('0', s, 'USD'), { ok: true, value: expectedZero }, `${tag}: zero fiat scale=${s}`);
  }
  const currencies = ['USD', 'EUR', 'JPY', 'GBP', 'CAD', 'MXN'];
  for (let i = 0; i < 80; i++) {
    const minor = i === 0 ? '0' : randomDecimal(rng, 1, 40);
    const scale = i <= 6 ? i : randInt(rng, 0, MAX_FIAT_SCALE);
    const currency = pick(rng, currencies);
    const res = formatFiatMinor(minor, scale, currency);
    assert.equal(res.ok, true, `${tag}: formatFiatMinor(${minor}, ${scale}, ${currency})`);
    const parts = res.value.split(' ');
    assert.equal(parts.length, 2, `${tag}: exact 2 space-delimited tokens`);
    const [numStr, curStr] = parts;
    assert.equal(curStr, currency, `${tag}: exact currency suffix`);
    assert.match(numStr, /^(0|[1-9][0-9]*)(\.[0-9]+)?$/, `${tag}: strict fiat numeric shape (${numStr})`);
    if (scale === 0) {
      assert.equal(numStr, minor, `${tag}: scale 0 exact`);
    } else {
      const [w, f] = numStr.split('.');
      assert.equal(f.length, scale, `${tag}: fixed fractional width preserved`);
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

  // 3. describeDeadline inclusive expiry, literal 'Expired' oracle, U64_MAX boundaries, and full BigInt duration decomposition!
  assert.deepEqual(describeDeadline('1000', '1000'), { ok: true, value: { state: { kind: 'expired' }, text: 'Expired' } }, `${tag}: now===target expired literal`);
  assert.deepEqual(describeDeadline('1000', '1001'), { ok: true, value: { state: { kind: 'expired' }, text: 'Expired' } }, `${tag}: now>target expired literal`);
  assert.deepEqual(describeDeadline('90061', '0'), { ok: true, value: { state: { kind: 'remaining', seconds: '90061' }, text: '1 d 1 h 1 min 1 s remaining' } }, `${tag}: exact 90061s decomposition`);
  assert.deepEqual(describeDeadline(U64_MAX.toString(), U64_MAX.toString()), { ok: true, value: { state: { kind: 'expired' }, text: 'Expired' } }, `${tag}: U64_MAX===U64_MAX expired`);
  assert.deepEqual(
    describeDeadline(U64_MAX.toString(), '0'),
    { ok: true, value: { state: { kind: 'remaining', seconds: U64_MAX.toString() }, text: independentRemainingText(U64_MAX) } },
    `${tag}: full U64_MAX remaining decomposition`,
  );
  const over53Rem = (1n << 56n) + 90061n;
  assert.deepEqual(
    describeDeadline((1000n + over53Rem).toString(), '1000'),
    { ok: true, value: { state: { kind: 'remaining', seconds: over53Rem.toString() }, text: independentRemainingText(over53Rem) } },
    `${tag}: >Number.MAX_SAFE_INTEGER remaining decomposition`,
  );

  for (let i = 0; i < 80; i++) {
    const useHighRange = i % 4 === 0;
    const base = useHighRange
      ? U64_MAX - BigInt(randInt(rng, 0, 50_000_000))
      : BigInt(randomDecimal(rng, 1, 18));
    const delta = useHighRange
      ? BigInt(randInt(rng, 0, Number(U64_MAX - base)))
      : (i % 5 === 1 ? (1n << 55n) + BigInt(randInt(rng, 1, 100_000)) : BigInt(randInt(rng, 0, 10_000_000)));
    const target = base + delta;
    const extra = BigInt(randInt(rng, 0, 5000));
    const now = i % 3 === 0
      ? (target + extra <= U64_MAX ? target + extra : U64_MAX)
      : base;
    const res = describeDeadline(target.toString(), now.toString());
    assert.equal(res.ok, true, `${tag}: iter=${i} describeDeadline ok`);
    if (now >= target) {
      assert.deepEqual(res.value, { state: { kind: 'expired' }, text: 'Expired' }, `${tag}: iter=${i} expired`);
    } else {
      const rem = target - now;
      assert.deepEqual(
        res.value,
        { state: { kind: 'remaining', seconds: rem.toString() }, text: independentRemainingText(rem) },
        `${tag}: iter=${i} exact remaining & decomposition`,
      );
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

test('PBT: trade-status-copy pairwise distinctness & tones, routes, and tooltip help-registry invariants', () => {
  const SEED = 0x51a7c005;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  // 1. trade-status-copy exhaustive pairwise-distinct coverage & safety-critical tones
  const tones = new Set(['info', 'neutral', 'warning', 'success']);
  const statuses = ['proposed', 'accepted', 'awaiting-confirmation', 'in-escrow', 'refund-available', 'completed', 'refunded', 'expired', 'cancelled', 'indeterminate'];
  const statusResults = statuses.map((st) => [st, statusCopy(st)]);
  for (const [st, c] of statusResults) {
    assert.equal(typeof c.text === 'string' && c.text.length > 0, true, `${tag}: statusCopy(${st}) text`);
    assert.ok(tones.has(c.tone), `${tag}: statusCopy(${st}) tone=${c.tone}`);
  }
  assert.equal(new Set(statusResults.map(([, c]) => c.text)).size, statuses.length, `${tag}: all 10 status texts distinct`);
  assert.equal(statusCopy('completed').tone, 'success', `${tag}: completed tone success`);
  assert.equal(statusCopy('refund-available').tone, 'warning', `${tag}: refund-available tone warning`);
  assert.equal(statusCopy('indeterminate').tone, 'warning', `${tag}: indeterminate tone warning`);

  const reasons = ['invalid-input', 'chain-loading', 'chain-stale', 'chain-unavailable', 'chain-reorged', 'acceptance-unverified', 'acceptance-invalid', 'conflicting-records'];
  const reasonTexts = reasons.map((r) => reasonCopy(r));
  assert.equal(reasonTexts.every((t) => t.length > 0), true, `${tag}: all reasonCopy non-empty`);
  assert.equal(new Set(reasonTexts).size, reasons.length, `${tag}: all 8 reasonCopy texts distinct`);

  const actions = [
    'send-offer', 'wait-for-offer', 'review-offer', 'wait-for-acceptance', 'fund-escrow', 'wait-for-funding',
    'wait-for-confirmation', 'reconcile-pending', 'check-bank-then-release', 'pay-with-agreed-instructions',
    'refund-escrow', 'do-not-pay-contact-seller', 'keep-receipt', 'check-wallet-keep-receipt', 'if-paid-contact-seller',
    'start-new-negotiation', 'refresh', 'too-late-to-pay', 'check-refund-return-payment', 'wait-to-fund', 'too-late-to-fund',
  ];
  const actionTexts = actions.map((a) => nextActionCopy(a));
  assert.equal(actionTexts.every((t) => t.length > 0), true, `${tag}: all nextActionCopy non-empty`);
  assert.equal(new Set(actionTexts).size, actions.length, `${tag}: all 21 nextActionCopy texts distinct`);

  const evidences = ['none', 'local', 'peer-signed', 'chain-provisional', 'chain-finalized'];
  const evidenceTexts = evidences.map((ev) => evidenceCopy(ev));
  assert.equal(evidenceTexts.every((t) => t.length > 0), true, `${tag}: all evidenceCopy non-empty`);
  assert.equal(new Set(evidenceTexts).size, evidences.length, `${tag}: all 5 evidenceCopy texts distinct`);

  assert.equal(paymentCopy('not-applicable'), null, `${tag}: not-applicable null`);
  const doNotPay = paymentCopy('do-not-pay');
  const followAgreed = paymentCopy('follow-agreed-instructions');
  assert.ok(doNotPay.length > 0 && followAgreed.length > 0, `${tag}: payment copy non-empty`);
  assert.notEqual(doNotPay, followAgreed, `${tag}: do-not-pay and follow-agreed-instructions must be distinct`);

  const stepLabels = [];
  for (const step of ['agree', 'fund', 'pay', 'release', 'done']) {
    const rel = stepCopy(step, 'release');
    const ref = stepCopy(step, 'refund');
    assert.ok(rel.length > 0 && ref.length > 0, `${tag}: stepCopy(${step}) non-empty`);
    stepLabels.push(rel);
    if (step === 'release') {
      assert.notEqual(rel, ref, `${tag}: refund path relabels release step`);
      stepLabels.push(ref);
    } else {
      assert.equal(rel, ref, `${tag}: step ${step} identical across paths`);
    }
  }
  assert.equal(new Set(stepLabels).size, 6, `${tag}: all 6 step labels (5 release + refund) distinct`);

  const reqIds = ['escrow-funded', 'no-pending-transactions', 'before-refund-deadline', 'seller-confirmed-bank-receipt'];
  const reqTexts = reqIds.map((id) => requirementCopy(id));
  assert.equal(reqTexts.every((t) => t.length > 0), true, `${tag}: all requirementCopy non-empty`);
  assert.equal(new Set(reqTexts).size, reqIds.length, `${tag}: all 4 requirementCopy texts distinct`);

  const reqStates = [
    ['met', 'success'],
    ['unmet', 'neutral'],
    ['unknown', 'warning'],
    ['manual', 'info'],
  ];
  const reqStateTexts = reqStates.map(([st, expectedTone]) => {
    const c = requirementStateCopy(st);
    assert.equal(c.tone, expectedTone, `${tag}: requirementStateCopy(${st}) exact tone ${expectedTone}`);
    assert.ok(c.text.length > 0, `${tag}: requirementStateCopy(${st}) non-empty`);
    return c.text;
  });
  assert.equal(new Set(reqStateTexts).size, reqStates.length, `${tag}: all 4 requirementState texts distinct`);

  // 2. routes.ts: parseRoute, isProfileId, errorMessage (including non-string coercing to a real key!)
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
  // Non-shadowed typeof code === 'string' guard: coercible non-string matching real key 'TIMEOUT' must NOT coerce or invoke toString()!
  let coerceHits = 0;
  const hostileCoercible = { toString() { coerceHits++; return 'TIMEOUT'; } };
  assert.equal(errorMessage(hostileCoercible), messages.errors.PROTOCOL_ERROR, `${tag}: hostile toString object falls back`);
  assert.equal(coerceHits, 0, `${tag}: hostile toString never invoked`);
  assert.equal(errorMessage(['TIMEOUT']), messages.errors.PROTOCOL_ERROR, `${tag}: array ['TIMEOUT'] never coerced`);
  for (const fallbackCode of ['toString', 'constructor', '__proto__', 'valueOf', 'UNKNOWN_XYZ', '', null, undefined, 404]) {
    assert.equal(errorMessage(fallbackCode), messages.errors.PROTOCOL_ERROR, `${tag}: fallback errorMessage(${String(fallbackCode)})`);
  }

  // 3. help-registry.ts: default TooltipRegistry invariants, all 3 severities, list() hostile arrays, and caller-mutation detachment
  assert.equal(TooltipRegistry.size, 10, `${tag}: default TooltipRegistry size`);
  assert.ok(Object.isFrozen(TooltipRegistry), `${tag}: TooltipRegistry frozen`);
  const validInteractions = ['hover', 'focus', 'tap', 'escape', 'blur'];
  const defaultControls = [
    'unlock-profile', 'unlock-passphrase', 'export-profile', 'create-passphrase', 'restore-file',
    'restore-passphrase', 'verification-file', 'export-consent', 'create-consent', 'restore-consent',
  ];
  for (const id of defaultControls) {
    const entry = TooltipRegistry.get(id);
    assert.ok(entry && Object.isFrozen(entry), `${tag}: default control ${id} present & frozen`);
    assert.equal(entry.helpLink, `#${id}-help`, `${tag}: default control ${id} helpLink`);
    assert.equal(entry.severity, id.endsWith('-consent') ? 'critical' : 'warning', `${tag}: default control ${id} severity`);
    assert.deepEqual(entry.interactionTests, validInteractions, `${tag}: default control ${id} interactions`);
  }

  const staticKey = 'help.profile';
  const validEntry = (controlId, severity = 'warning') => ({
    controlId,
    messageKey: staticKey,
    severity,
    helpLink: `#${controlId}-help`,
    interactionTests: [...validInteractions],
  });
  const mutableSource = [validEntry('ctrl-info', 'information'), validEntry('ctrl-warn', 'warning'), validEntry('ctrl-crit', 'critical')];
  const built = createTooltipRegistry(mutableSource);
  assert.equal(built.size, 3, `${tag}: all 3 severities accepted`);
  assert.ok(Object.isFrozen(built.get('ctrl-info')), `${tag}: entry frozen`);
  assert.equal(built.get('ctrl-info').severity, 'information', `${tag}: information severity`);
  assert.equal(built.get('ctrl-crit').severity, 'critical', `${tag}: critical severity`);
  assert.equal(built.get('missing'), undefined, `${tag}: unknown control undefined`);
  // Caller-mutation detachment: mutating original objects/arrays must not mutate registry entries
  mutableSource[0].severity = 'critical';
  mutableSource[0].interactionTests[0] = 'mutated';
  mutableSource.push(validEntry('ctrl-late'));
  assert.equal(built.size, 3, `${tag}: registry detached from input array push`);
  assert.equal(built.get('ctrl-info').severity, 'information', `${tag}: entry detached from input mutation`);
  assert.deepEqual(built.get('ctrl-info').interactionTests, validInteractions, `${tag}: interactionTests detached`);

  // Boundary: 64 entries accepted, 65 refused
  const sixtyFour = Array.from({ length: 64 }, (_, i) => validEntry(`ctrl-${i}`));
  assert.equal(createTooltipRegistry(sixtyFour).size, 64, `${tag}: 64 entries accepted`);
  assert.throws(
    () => createTooltipRegistry([...sixtyFour, validEntry('ctrl-64')]),
    { message: 'Invalid local help registry.' },
    `${tag}: 65 entries rejected`,
  );

  // Hostile getters (entry property, outer array index, interactionTests index) must not execute!
  let helpGetterHits = 0;
  const getterEntry = validEntry('ctrl-getter');
  Object.defineProperty(getterEntry, 'helpLink', {
    enumerable: true,
    get() { helpGetterHits++; return '#ctrl-getter-help'; },
  });
  const getterList = [];
  Object.defineProperty(getterList, '0', {
    enumerable: true,
    get() { helpGetterHits++; return validEntry('ctrl-list-getter'); },
  });
  const getterInteractions = ['hover', 'focus', 'tap', 'escape'];
  Object.defineProperty(getterInteractions, '4', {
    enumerable: true,
    get() { helpGetterHits++; return 'blur'; },
  });
  const sparseList = new Array(1);
  assert.throws(() => createTooltipRegistry([getterEntry]), { message: 'Invalid local help registry.' }, `${tag}: getter entry`);
  assert.throws(() => createTooltipRegistry(getterList), { message: 'Invalid local help registry.' }, `${tag}: getter array index`);
  assert.throws(() => createTooltipRegistry([{ ...validEntry('ctrl-ig'), interactionTests: getterInteractions }]), { message: 'Invalid local help registry.' }, `${tag}: getter interaction index`);
  assert.equal(helpGetterHits, 0, `${tag}: help registry getters never executed`);

  for (const [label, badList] of [
    ['non-array-obj', {}],
    ['non-array-null', null],
    ['sparse-array', sparseList],
    ['invalid-severity', [{ ...validEntry('ctrl-1'), severity: 'bogus' }]],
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

test('PBT: privacy policy-controller state machine, generation/channel monotonicity, hints, and reentrant catch-up batching', async () => {
  const SEED = 0x51a7c006;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  function waitForPhase(ctrl, targetPhase) {
    if (ctrl.getSnapshot().phase === targetPhase) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers();
    const off = ctrl.subscribe(() => {
      if (ctrl.getSnapshot().phase === targetPhase) {
        off();
        resolve();
      }
    });
    return promise;
  }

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
  const readyPromise = waitForPhase(ctrl, 'ready');
  const stop = ctrl.activate();
  await readyPromise;
  assert.equal(ctrl.getSnapshot().phase, 'ready', `${tag}: initial ready`);
  assert.equal(ctrl.getSnapshot().selection.mode, 'strict', `${tag}: initial strict`);

  // Strict -> ordinary downgrade without explicit consent must return INVALID_INPUT
  ctrl.choose('ordinary');
  assert.equal(ctrl.getSnapshot().ordinaryConsent, false, `${tag}: consent default false`);
  const noConsent = await ctrl.apply();
  assert.equal(noConsent.ok, false, `${tag}: strict->ordinary requires consent`);
  assert.equal(noConsent.error.code, 'INVALID_INPUT', `${tag}: strict->ordinary INVALID_INPUT`);

  // Port invalidation hint clears staged selection/consent immediately and reloads cleanly to ready
  ctrl.acknowledgeOrdinary(true);
  assert.equal(ctrl.getSnapshot().ordinaryConsent, true, `${tag}: consent staged before hint`);
  for (const listener of [...portListeners]) listener();
  assert.equal(ctrl.getSnapshot().phase, 'loading', `${tag}: hint resets to loading`);
  assert.equal(ctrl.getSnapshot().selection, null, `${tag}: hint clears selection`);
  assert.equal(ctrl.getSnapshot().ordinaryConsent, false, `${tag}: hint clears staged consent`);
  await waitForPhase(ctrl, 'ready');
  assert.equal(ctrl.getSnapshot().phase, 'ready', `${tag}: hint reload ready`);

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

  // 4. Non-shadowed microtask catch-up pass & reentrant mutator exclusion:
  //    Subscribe stable observer S BEFORE mutator A so S sees Pass 1 ('ordinary') AND Pass 2 catch-up ('strict'),
  //    while mutator A is excluded from Pass 2 (mutatorRuns === 1), T throws safely, B sees 'strict', and late never runs!
  ctrl.choose('strict');
  if (currentMode !== 'strict') {
    await ctrl.apply();
  }
  await macrotaskTick();
  const logS = [];
  const logB = [];
  let mutatorRuns = 0;
  let lateRuns = 0;
  let unsubLate = () => {};
  const unsubS = ctrl.subscribe(() => {
    logS.push(`S:${ctrl.getSnapshot().proposedMode}`);
  });
  const unsubA = ctrl.subscribe(() => {
    mutatorRuns++;
    if (mutatorRuns === 1) {
      unsubLate = ctrl.subscribe(() => { lateRuns++; });
      ctrl.choose('strict');
    }
  });
  const unsubThrow = ctrl.subscribe(() => {
    throw new Error('boom');
  });
  const unsubB = ctrl.subscribe(() => {
    logB.push(`B:${ctrl.getSnapshot().proposedMode}`);
  });
  ctrl.choose('ordinary');
  await macrotaskTick();
  unsubS();
  unsubA();
  unsubThrow();
  unsubB();
  unsubLate();
  assert.deepEqual(logS, ['S:ordinary', 'S:strict'], `${tag}: earlier observer S catches up on Pass 2`);
  assert.equal(mutatorRuns, 1, `${tag}: mutator A excluded from catch-up pass`);
  assert.equal(lateRuns, 0, `${tag}: mid-batch subscriber excluded from initial cohort`);
  assert.equal(logB.at(-1), 'B:strict', `${tag}: stable observer B after throwing observer sees final state`);

  // 5. Monotonicity & protocol-violation defenses (regression gen, changed channels, wrong apply increment/mode, hostile getter reply)
  nextGetOverride = () => ({ ok: true, value: makeSelection(currentMode, brokerGen - 1) });
  const regressed = await ctrl.refresh();
  assert.equal(regressed.ok, false, `${tag}: generation regression rejected`);
  assert.equal(regressed.error.code, 'PROTOCOL_ERROR', `${tag}: regression PROTOCOL_ERROR`);

  assert.equal((await ctrl.refresh()).ok, true, `${tag}: refresh recovers`);
  nextGetOverride = () => ({ ok: true, value: makeSelection(currentMode, brokerGen, ['relay']) });
  const changedCh = await ctrl.refresh();
  assert.equal(changedCh.ok, false, `${tag}: changed brokeredChannels rejected`);
  assert.equal(changedCh.error.code, 'PROTOCOL_ERROR', `${tag}: channels PROTOCOL_ERROR`);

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

  // Concurrent refresh AND apply return BUSY; deactivation mid-flight returns CANCELLED
  let releasePending;
  const pendingEntered = Promise.withResolvers();
  nextGetOverride = () => new Promise((resolve) => {
    releasePending = () => resolve({ ok: true, value: makeSelection() });
    pendingEntered.resolve();
  });
  const p1 = ctrl.refresh();
  await pendingEntered.promise;
  assert.equal((await ctrl.refresh()).error.code, 'BUSY', `${tag}: concurrent refresh BUSY`);
  assert.equal((await ctrl.apply()).error.code, 'BUSY', `${tag}: concurrent apply BUSY`);
  stop();
  releasePending();
  const cancelled = await p1;
  assert.equal(cancelled.ok, false, `${tag}: deactivated in-flight refused`);
  assert.equal(cancelled.error.code, 'CANCELLED', `${tag}: deactivated CANCELLED`);
  assert.equal(ctrl.getSnapshot().phase, 'unavailable', `${tag}: phase unavailable after stop`);

  // Unpinned controller handles runtime scope transitions by resetting and reloading cleanly
  const dynamicCtrl = createPrivacyPolicyController(port);
  const dynReady1 = waitForPhase(dynamicCtrl, 'ready');
  const stopDyn = dynamicCtrl.activate();
  await dynReady1;
  currentScope = 8;
  assert.equal(dynamicCtrl.getSnapshot().phase, 'loading', `${tag}: observed scope change triggers reload`);
  await waitForPhase(dynamicCtrl, 'ready');
  assert.equal(dynamicCtrl.getSnapshot().phase, 'ready', `${tag}: dynamic scope change reloads to ready`);
  stopDyn();
  currentScope = 7;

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

test('PBT: web diagnostics adapter localStorage key isolation (unconfigured & verified release) and isolated storage failures', async () => {
  const SEED = 0x51a7c007;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;
  const DIAG_KEY = 'p2p-offramp-diagnostics-v1';
  const FIXED_TIME_SEC = 1_700_000_000;
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDateNow = Date.now;
  const randomInput = () => ({
    module: pick(rng, DIAGNOSTIC_MODULES),
    errorCode: pick(rng, DIAGNOSTIC_ERRORS),
    operation: pick(rng, DIAGNOSTIC_OPERATIONS),
    routeState: pick(rng, DIAGNOSTIC_ROUTES),
    chainNamespace: pick(rng, DIAGNOSTIC_CHAINS),
  });

  try {
    Date.now = () => FIXED_TIME_SEC * 1000;
    const backing = new Map([
      ['unrelated-key', 'keep-me'],
      [DIAG_KEY, JSON.stringify({ v: 1, events: [] })],
    ]);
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

    // 1. Default unconfigured shell (no release): both record() and collectDiagnostics() clear stale DIAG_KEY while preserving unrelated-key!
    const unconfigured = createLocalDiagnostics();
    assert.deepEqual(unconfigured.record(randomInput()), { ok: false, error: { code: 'RELEASE_UNAVAILABLE' } }, `${tag}: unconfigured record refused`);
    assert.equal(backing.has(DIAG_KEY), false, `${tag}: unconfigured record clears stale DIAG_KEY`);
    assert.equal(backing.get('unrelated-key'), 'keep-me', `${tag}: unconfigured record preserves unrelated-key`);
    backing.set(DIAG_KEY, JSON.stringify({ v: 1, events: [] }));
    assert.equal(backing.has(DIAG_KEY), true, `${tag}: stale DIAG_KEY re-seeded before collect`);
    const uncfgSnap = unconfigured.collectDiagnostics();
    assert.equal(uncfgSnap.ok, true, `${tag}: unconfigured collect ok`);
    assert.equal(uncfgSnap.value.configured, false, `${tag}: unconfigured configured=false`);
    assert.deepEqual(uncfgSnap.value.events, [], `${tag}: unconfigured empty events`);
    assert.equal(backing.has(DIAG_KEY), false, `${tag}: unconfigured collect clears stale DIAG_KEY`);
    assert.equal(backing.get('unrelated-key'), 'keep-me', `${tag}: unconfigured collect preserves unrelated-key`);

    // 2. Verified release exercises read (getItem), write (setItem), and clear (removeItem) across randomized allowlisted DiagnosticInput batches!
    const f = releaseFixture((m) => { m.createdAt = FIXED_TIME_SEC - 3600; m.expiresAt = FIXED_TIME_SEC + 86_400; });
    const verified = await verifyRelease(f.bytes, f.envelope, [f.key], 0, { ...f.options, nowSeconds: () => FIXED_TIME_SEC });
    assert.equal(verified.ok, true, `${tag}: fixture release verified`);
    const configured = createLocalDiagnostics(verified.value);
    const expectedInputs = Array.from({ length: 12 }, () => randomInput());
    for (let i = 0; i < expectedInputs.length; i++) {
      assert.equal(configured.record(expectedInputs[i]).ok, true, `${tag}: iter=${i} configured record ok`);
    }
    assert.equal(backing.has(DIAG_KEY), true, `${tag}: records persisted under ${DIAG_KEY}`);
    const collected = configured.collectDiagnostics();
    assert.equal(collected.ok, true, `${tag}: configured collect ok`);
    assert.equal(collected.value.configured, true, `${tag}: configured=true`);
    assert.equal(collected.value.events.length, expectedInputs.length, `${tag}: all ${expectedInputs.length} randomized events collected`);
    for (let i = 0; i < expectedInputs.length; i++) {
      const ev = collected.value.events[i];
      assert.equal(ev.storageSchema, 1, `${tag}: iter=${i} storageSchema pinned to 1`);
      assert.equal(ev.module, expectedInputs[i].module, `${tag}: iter=${i} module`);
      assert.equal(ev.errorCode, expectedInputs[i].errorCode, `${tag}: iter=${i} errorCode`);
      assert.equal(ev.operation, expectedInputs[i].operation, `${tag}: iter=${i} operation`);
      assert.equal(ev.routeState, expectedInputs[i].routeState, `${tag}: iter=${i} routeState`);
      assert.equal(ev.chainNamespace, expectedInputs[i].chainNamespace, `${tag}: iter=${i} chainNamespace`);
    }
    assert.equal(configured.clearDiagnostics().ok, true, `${tag}: clearDiagnostics ok`);
    assert.equal(backing.has(DIAG_KEY), false, `${tag}: ${DIAG_KEY} removed on clear`);
    assert.equal(backing.get('unrelated-key'), 'keep-me', `${tag}: unrelated localStorage key untouched`);
    assert.deepEqual(
      new Set(ops.map(([op]) => op)),
      new Set(['get', 'set', 'remove']),
      `${tag}: all three localStorage callbacks (get/set/remove) exercised`,
    );
    assert.equal(ops.every(([, key]) => key === DIAG_KEY), true, `${tag}: adapter only ever accesses ${DIAG_KEY}`);

    // 3. Isolated storage failures: write-only throw (non-shadowed setItem failure), read-only throw, and remove-only throw!
    let setCalls = 0;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem() { return null; },
          setItem() { setCalls++; throw new Error('quota exceeded'); },
          removeItem() {},
        },
      },
    });
    const writeBlocked = createLocalDiagnostics(verified.value);
    assert.deepEqual(writeBlocked.record(randomInput()), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: write-only failure STORAGE_UNAVAILABLE`);
    assert.equal(setCalls, 1, `${tag}: setItem genuinely reached (not shadowed by getItem)`);

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        localStorage: {
          getItem() { throw new Error('read blocked'); },
          setItem() {},
          removeItem() { throw new Error('remove blocked'); },
        },
      },
    });
    const readRemoveBlocked = createLocalDiagnostics(verified.value);
    assert.deepEqual(readRemoveBlocked.collectDiagnostics(), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: read failure STORAGE_UNAVAILABLE`);
    assert.deepEqual(readRemoveBlocked.clearDiagnostics(), { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } }, `${tag}: remove failure STORAGE_UNAVAILABLE`);
  } finally {
    Date.now = prevDateNow;
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
  }
});
