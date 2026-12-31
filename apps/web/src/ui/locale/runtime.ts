/** Trusted compiled display composition, with complete-catalog selection and no economic authority.
 * Catalog metadata is never a review capability. This implementation has no published translation policy:
 * every selection remains ineligible for funds, including the draft English source and development fixtures.
 */
import { formatMessage, localeFormattingTag, validateLocale, LocaleError, type LocaleCatalog,
  type MessageEntry, type MessageValues, type MessageVariables } from './catalog.ts';
import { sourceCatalog, SOURCE_LOCALE, type SourceGroup, type SourceKey, type SourceVariables, type SourceStaticGroup } from './en.ts';
import { bundledLocaleConfiguration } from './bundled.ts';

export interface CompiledLocaleFixture {
  readonly id: string; readonly locale: LocaleCatalog['locale']; readonly messages: Readonly<Record<string, string>>;
}
export interface BundledLocaleConfiguration {
  readonly developmentFixtures: boolean; readonly fixtures: readonly CompiledLocaleFixture[];
  readonly preferences?: LocalePreferencePort;
}
/** Local preference capability supplied by trusted composition. It stores only a bundled ID, never identity or private data. */
export interface LocalePreferencePort { read(): unknown; write(id: string): void; }
export interface LocaleSnapshot {
  readonly id: string; readonly locale: LocaleCatalog['locale']; readonly direction: 'ltr' | 'rtl'; readonly revision: number;
  readonly display: 'source-draft' | 'development-fixture'; readonly fallback: boolean;
  readonly reason: 'LOCALE_INCOMPLETE' | null; readonly fundsLocaleEligible: false;
}
export interface LocaleOption { readonly id: string; readonly locale: LocaleCatalog['locale']; readonly direction: 'ltr' | 'rtl'; readonly display: LocaleSnapshot['display'] }
export interface BundledLocaleStore {
  getSnapshot(): LocaleSnapshot; subscribe(listener: () => void): () => void;
  /** Explicit selection only; no browser-language sniffing, network or imported catalog registration. */
  select(requested: unknown): LocaleSnapshot;
  /** Compiled bundles only (English source plus explicit development fixtures); never discovered or imported. */
  available(): readonly LocaleOption[];
  format<V extends MessageVariables>(source: MessageEntry<V>, values: MessageValues<V>): string;
  integer(value: number | bigint): string;
}
const NativeMap = Map;
const NativeSet = Set;
const NativeIntlNumberFormat = Intl.NumberFormat;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const intlNumberFormatFormatGet = objectGetOwnPropertyDescriptor(NativeIntlNumberFormat.prototype, 'format')!.get!;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const functionPrototype = Function.prototype;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringStartsWith = String.prototype.startsWith;
const mapGet = NativeMap.prototype.get;
const mapSet = NativeMap.prototype.set;
const mapHas = NativeMap.prototype.has;
const mapForEach = NativeMap.prototype.forEach;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setHas = NativeSet.prototype.has;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;

const MAX_PROTO_DEPTH = 32;
const MAX_INT_BIGINT = 10n ** 78n;
const MISSING = {};
const EMPTY_VALUES = objectFreeze(objectCreate(null)) as MessageValues<Record<string, never>>;
const INTEGER_FORMAT_OPTIONS: Intl.NumberFormatOptions = (() => {
  const opts = objectCreate(null) as { useGrouping: false; maximumFractionDigits: 0 };
  opts.useGrouping = false;
  opts.maximumFractionDigits = 0;
  return objectFreeze(opts) as Intl.NumberFormatOptions;
})();

const incomplete = (): never => { throw new LocaleError('LOCALE_INCOMPLETE'); };

function defineDataElement(target: unknown[], index: number, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== 'object' || input === null || arrayIsArray(input)) return false;
  try {
    const proto: unknown = objectGetPrototypeOf(input);
    return proto === objectPrototype || proto === null;
  } catch {
    return false;
  }
}

function ownData(input: object, key: PropertyKey): unknown {
  try {
    const desc = objectGetOwnPropertyDescriptor(input, key);
    if (!desc || desc.enumerable !== true || !objectHasOwn(desc, 'value')) return MISSING;
    return desc.value;
  } catch {
    return MISSING;
  }
}

function hasOwnOrSubProtoProp(target: object, prop: string): boolean {
  let cur: object | null = target;
  for (let depth = 0; cur !== null && cur !== objectPrototype && cur !== functionPrototype; depth++) {
    if (depth >= MAX_PROTO_DEPTH) return false;
    if (objectHasOwn(cur, prop)) return true;
    cur = objectGetPrototypeOf(cur) as object | null;
  }
  return false;
}

function isFixtureId(input: unknown): input is string {
  // Matches /^fixture-[a-z0-9-]{1,48}$/ without RegExp.prototype.test.
  if (typeof input !== 'string' || input.length < 9 || input.length > 56) return false;
  if (!(reflectApply(stringStartsWith, input, ['fixture-']) as boolean)) return false;
  for (let i = 8; i < input.length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

const sourceCatalogKeys: readonly string[] = objectFreeze(objectKeys(sourceCatalog));
const sourceStaticKeys = (() => {
  const set = new NativeSet<string>();
  for (let i = 0; i < sourceCatalogKeys.length; i++) {
    const key = sourceCatalogKeys[i]!;
    const entry = sourceCatalog[key]!;
    if (objectKeys(entry.variables).length === 0) reflectApply(setAdd, set, [key]);
  }
  return set;
})();
const sourceTexts = (() => {
  const texts: Record<string, string> = objectCreate(null) as Record<string, string>;
  for (let i = 0; i < sourceCatalogKeys.length; i++) {
    const key = sourceCatalogKeys[i]!;
    texts[key] = sourceCatalog[key]!.source;
  }
  return objectFreeze(texts);
})();
const sourceLocale = validateLocale({ locale: SOURCE_LOCALE.locale, translator: null, reviewer: null, revision: SOURCE_LOCALE.revision,
  status: 'draft', messages: sourceTexts }, sourceCatalog);
type Bundle = Readonly<{ id: string; catalog: LocaleCatalog; formattingTag: string; display: LocaleSnapshot['display'] }>;
const sourceBundle: Bundle = objectFreeze({
  id: 'en',
  catalog: sourceLocale,
  formattingTag: localeFormattingTag(sourceLocale.locale),
  display: 'source-draft',
});

/** Constructor arguments are compiled application capabilities, not a parsed locale/reviewer/status envelope.
 * The app singleton is closed over bundled.ts. Only explicit development builds can include draft fixture text.
 * An invalid fixture is unavailable as a whole; individual strings never fall back across languages.
 */
export function createBundledLocaleStore(configuration: BundledLocaleConfiguration, explicitPreferences?: LocalePreferencePort): BundledLocaleStore {
  let developmentFixtures: unknown;
  let fixtures: unknown;
  let fixtureCount = 0;
  let configPreferences: unknown = undefined;
  try {
    if (!isPlainRecord(configuration)) return incomplete();
    const configKeys = reflectOwnKeys(configuration);
    for (let i = 0; i < configKeys.length; i++) {
      const key = configKeys[i];
      if (key !== 'developmentFixtures' && key !== 'fixtures' && key !== 'preferences') return incomplete();
      const val = ownData(configuration, key);
      if (val === MISSING) return incomplete();
      if (key === 'developmentFixtures') developmentFixtures = val;
      else if (key === 'fixtures') fixtures = val;
      else configPreferences = val;
    }
    if (typeof developmentFixtures !== 'boolean' || !arrayIsArray(fixtures)) return incomplete();
    const lenDesc = objectGetOwnPropertyDescriptor(fixtures, 'length');
    if (!lenDesc || !objectHasOwn(lenDesc, 'value') || typeof lenDesc.value !== 'number' ||
        !numberIsSafeInteger(lenDesc.value) || lenDesc.value < 0 || objectIs(lenDesc.value, -0)) {
      return incomplete();
    }
    fixtureCount = lenDesc.value;
    if (fixtureCount > 19 || (!developmentFixtures && fixtureCount !== 0)) return incomplete();
  } catch {
    return incomplete();
  }

  const prefPort: unknown = explicitPreferences !== undefined ? explicitPreferences : configPreferences;
  let prefRead: (() => unknown) | undefined;
  let prefWrite: ((id: string) => void) | undefined;
  if (prefPort !== undefined) {
    if (typeof prefPort !== 'object' || prefPort === null) return incomplete();
    try {
      if (!hasOwnOrSubProtoProp(prefPort, 'read') || !hasOwnOrSubProtoProp(prefPort, 'write')) return incomplete();
      const r: unknown = (prefPort as LocalePreferencePort).read;
      const w: unknown = (prefPort as LocalePreferencePort).write;
      if (typeof r !== 'function' || typeof w !== 'function') return incomplete();
      prefRead = r as () => unknown;
      prefWrite = w as (id: string) => void;
    } catch {
      return incomplete();
    }
  }

  const bundles = new NativeMap<string, Bundle>();
  reflectApply(mapSet, bundles, ['en', sourceBundle]);
  const listeners = new NativeSet<() => void>();
  const mutators = new NativeSet<() => void>();
  let notifying = false;
  let dirty = false;
  let activeListener: (() => void) | undefined;

  if (developmentFixtures && fixtureCount > 0) {
    for (let i = 0; i < fixtureCount; i++) {
      try {
        const fixture = ownData(fixtures as object, i);
        if (fixture === MISSING || !isPlainRecord(fixture)) continue;
        const own = reflectOwnKeys(fixture);
        if (own.length !== 3) continue;
        const id = ownData(fixture, 'id');
        const locale = ownData(fixture, 'locale');
        const messages = ownData(fixture, 'messages');
        if (id === MISSING || locale === MISSING || messages === MISSING) continue;
        if (!isFixtureId(id) || (reflectApply(mapHas, bundles, [id]) as boolean)) continue;
        const catalog = validateLocale({ locale, translator: null, reviewer: null, revision: 1, status: 'draft', messages }, sourceCatalog);
        const formattingTag = localeFormattingTag(catalog.locale);
        reflectApply(mapSet, bundles, [id, objectFreeze({ id, catalog, formattingTag, display: 'development-fixture' })]);
      } catch { /* The entire incomplete fixture remains unavailable; source is retained atomically. */ }
    }
  }

  const optionsList: LocaleOption[] = [];
  let optIdx = 0;
  reflectApply(mapForEach, bundles, [(bundle: Bundle) => {
    defineDataElement(optionsList, optIdx++, objectFreeze({
      id: bundle.id,
      locale: bundle.catalog.locale,
      direction: bundle.catalog.direction,
      display: bundle.display,
    }));
  }]);
  const options: readonly LocaleOption[] = objectFreeze(optionsList);

  let selected = sourceBundle;
  let snapshot: LocaleSnapshot = objectFreeze({ id: 'en', locale: 'en', direction: 'ltr', revision: 0, display: 'source-draft',
    fallback: false, reason: null, fundsLocaleEligible: false });

  function select(requested: unknown, persist: boolean): LocaleSnapshot {
    const next = typeof requested === 'string' ? (reflectApply(mapGet, bundles, [requested]) as Bundle | undefined) : undefined;
    const bundle = next ?? sourceBundle, fallback = next === undefined;
    const changed = snapshot.id !== bundle.id || snapshot.fallback !== fallback;
    if (changed) {
      selected = bundle;
      snapshot = objectFreeze({ id: bundle.id, locale: bundle.catalog.locale, direction: bundle.catalog.direction,
        revision: snapshot.revision + 1, display: bundle.display, fallback, reason: fallback ? 'LOCALE_INCOMPLETE' : null, fundsLocaleEligible: false });
    }
    // Persist before notifying: a reentrant observer's newer explicit choice must be the final retained preference.
    if (persist && next && prefWrite) {
      try { reflectApply(prefWrite, prefPort as object, [bundle.id]); }
      catch { /* Selection is local for this session if storage refuses. */ }
    }
    if (changed) {
      if (notifying) {
        dirty = true;
        if (activeListener) reflectApply(setAdd, mutators, [activeListener]);
        return snapshot;
      }
      notifying = true;
      const cohort = objectCreate(null) as Record<number, () => void>;
      let cohortLen = 0;
      reflectApply(setForEach, listeners, [(fn: () => void) => { cohort[cohortLen++] = fn; }]);
      reflectApply(setClear, mutators, []);
      try {
        do {
          dirty = false;
          for (let i = 0; i < cohortLen; i++) {
            const listener = cohort[i]!;
            if (!(reflectApply(setHas, listeners, [listener]) as boolean) || (reflectApply(setHas, mutators, [listener]) as boolean)) continue;
            activeListener = listener;
            try { listener(); }
            catch { /* One observer cannot suppress the coherent selection for others. */ }
            finally { activeListener = undefined; }
          }
        } while (dirty);
      } finally {
        notifying = false;
        activeListener = undefined;
        reflectApply(setClear, mutators, []);
      }
    }
    return snapshot;
  }

  const store: BundledLocaleStore = objectFreeze({
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (typeof listener !== 'function') return incomplete();
      reflectApply(setAdd, listeners, [listener]);
      return () => { reflectApply(setDelete, listeners, [listener]); };
    },
    select: (requested: unknown) => select(requested, true),
    available: () => options,
    format<V extends MessageVariables>(source: MessageEntry<V>, values: MessageValues<V>): string {
      if (typeof source !== 'object' || source === null) return incomplete();
      const key = ownData(source, 'key');
      if (typeof key !== 'string' || !objectHasOwn(sourceCatalog, key) || sourceCatalog[key] !== source) return incomplete();
      const catalogMessages = selected.catalog.messages;
      if (!objectHasOwn(catalogMessages, key)) return incomplete();
      const entry = catalogMessages[key];
      if (!entry) return incomplete();
      const formatOpts = objectCreate(null) as { locale: LocaleCatalog['locale'] };
      formatOpts.locale = selected.catalog.locale;
      return formatMessage(entry as MessageEntry<V>, values, formatOpts);
    },
    integer(value: number | bigint) {
      if (typeof value === 'number'
        ? !numberIsSafeInteger(value) || value < 0 || objectIs(value, -0)
        : typeof value !== 'bigint' || value < 0n || value >= MAX_INT_BIGINT) return incomplete();
      const formatter = new NativeIntlNumberFormat(selected.formattingTag, INTEGER_FORMAT_OPTIONS);
      const formatFn = reflectApply(intlNumberFormatFormatGet, formatter, []) as (n: number | bigint) => string;
      return formatFn(value);
    },
  });

  if (prefRead) {
    try {
      const saved = reflectApply(prefRead, prefPort as object, []);
      if (saved !== null && saved !== undefined) select(saved, false);
    } catch {
      select(undefined, false);
    }
  }
  return store;
}

export const localeStore = createBundledLocaleStore(bundledLocaleConfiguration);

/** Typed dynamic messages retain the exact source variable contract, regardless of selected display text. */
export function message<G extends SourceGroup, K extends SourceKey<G>>(group: G, key: K, values: MessageValues<SourceVariables<G, K>>): string {
  if (typeof group !== 'string' || typeof key !== 'string') return incomplete();
  const fullKey = `${group}.${key}`;
  if (!objectHasOwn(sourceCatalog, fullKey)) return incomplete();
  const entry = sourceCatalog[fullKey];
  if (!entry) return incomplete();
  return localeStore.format(entry as MessageEntry<SourceVariables<G, K>>, values);
}

/** Static message views evaluate at property access; spreading them would freeze a language at module load. */
export function messageGroup<G extends SourceGroup>(group: G): SourceStaticGroup<G> {
  if (typeof group !== 'string') return incomplete();
  const view: Record<string, string> = objectCreate(null) as Record<string, string>;
  const prefix = `${group}.`;
  for (let i = 0; i < sourceCatalogKeys.length; i++) {
    const key = sourceCatalogKeys[i]!;
    if ((reflectApply(stringStartsWith, key, [prefix]) as boolean) && (reflectApply(setHas, sourceStaticKeys, [key]) as boolean)) {
      const entry = sourceCatalog[key]!;
      const desc = objectCreate(null) as PropertyDescriptor;
      desc.enumerable = true;
      desc.configurable = false;
      desc.get = () => localeStore.format(entry, EMPTY_VALUES);
      objectDefineProperty(view, reflectApply(stringSlice, key, [prefix.length]) as string, desc);
    }
  }
  return objectFreeze(view) as SourceStaticGroup<G>;
}

export function messageText(key: string): string {
  if (typeof key !== 'string' || !objectHasOwn(sourceCatalog, key) || !(reflectApply(setHas, sourceStaticKeys, [key]) as boolean)) {
    return incomplete();
  }
  return localeStore.format(sourceCatalog[key]!, EMPTY_VALUES);
}

function collectOwnDescriptors(dest: Record<PropertyKey, PropertyDescriptor>, source: object): void {
  const own = reflectOwnKeys(source);
  for (let i = 0; i < own.length; i++) {
    const key = own[i]!;
    const orig = objectGetOwnPropertyDescriptor(source, key);
    if (!orig) continue;
    const clean = objectCreate(null) as Record<string, unknown>;
    clean.enumerable = orig.enumerable === true;
    clean.configurable = orig.configurable === true;
    if (objectHasOwn(orig, 'value')) {
      clean.value = orig.value;
      clean.writable = orig.writable === true;
    } else {
      clean.get = orig.get;
      clean.set = orig.set;
    }
    dest[key] = clean as PropertyDescriptor;
  }
}

/** Preserve live getters when adding typed dynamic adapters to a static catalog group. */
export function mergeMessageViews<A extends object, B extends object>(first: A, second: B): Readonly<A & B> {
  if (typeof first !== 'object' || first === null || typeof second !== 'object' || second === null) return incomplete();
  try {
    const descriptors = objectCreate(null) as Record<PropertyKey, PropertyDescriptor>;
    collectOwnDescriptors(descriptors, first);
    collectOwnDescriptors(descriptors, second);
    const merged = objectCreate(null) as Record<PropertyKey, unknown>;
    const keys = reflectOwnKeys(descriptors);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      objectDefineProperty(merged, key, descriptors[key]!);
    }
    return objectFreeze(merged) as Readonly<A & B>;
  } catch {
    return incomplete();
  }
}
