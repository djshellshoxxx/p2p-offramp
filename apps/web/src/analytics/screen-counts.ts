/** Opt-in memory-only category counts. No routes, identities, clocks, persistence or event payloads. */
export const SCREEN_CATEGORIES = Object.freeze(['home', 'offers', 'trade', 'recovery', 'settings'] as const);
export type ScreenCategory = typeof SCREEN_CATEGORIES[number];
export type ScreenCounts = Readonly<Record<ScreenCategory, number>>;
export interface ScreenCountPreview { readonly text: string; }
export interface ScreenCountSnapshot {
  readonly enabled: boolean;
  readonly retired: boolean;
  readonly counts: ScreenCounts;
  readonly preview: ScreenCountPreview | null;
}
/** User controls only. The Settings component receives no observer capability. */
export interface ScreenCountsController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ScreenCountSnapshot;
  optIn(): void;
  optOut(): void;
  clear(): void;
  reviewExport(): ScreenCountPreview | null;
  confirmExport(preview: unknown): string | null;
}
export interface ScreenCountsObserver {
  /** Trusted App composition supplies only an actually committed category and native foreground state. */
  commit(category: ScreenCategory | null, foreground: boolean): void;
  /** Owner/lock/pagehide retirement is permanent; replacement sessions start off. */
  retire(): void;
}
const NativeSet = Set;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const numberToString = Number.prototype.toString;
const setAdd = NativeSet.prototype.add;
const setDelete = NativeSet.prototype.delete;
const setHas = NativeSet.prototype.has;
const setClear = NativeSet.prototype.clear;
const setForEach = NativeSet.prototype.forEach;
const setSizeGet = objectGetOwnPropertyDescriptor(NativeSet.prototype, 'size')!.get!;

const ZERO: ScreenCounts = objectFreeze({ home: 0, offers: 0, trade: 0, recovery: 0, settings: 0 });
const MAX_COUNT = 65535, MAX_EXPORT_UNITS = 1024, MAX_SUBSCRIBERS = 16;

function isScreenCategory(value: unknown): value is ScreenCategory {
  return value === 'home' || value === 'offers' || value === 'trade' || value === 'recovery' || value === 'settings';
}

function formatCount(value: number): string {
  return reflectApply(numberToString, value, [10]) as string;
}

function formatExportJson(counts: ScreenCounts): string {
  return '{\n' +
    '  "format": "p2p-offramp/local-screen-counts/v1",\n' +
    '  "counts": {\n' +
    `    "home": ${formatCount(counts.home)},\n` +
    `    "offers": ${formatCount(counts.offers)},\n` +
    `    "trade": ${formatCount(counts.trade)},\n` +
    `    "recovery": ${formatCount(counts.recovery)},\n` +
    `    "settings": ${formatCount(counts.settings)}\n` +
    '  }\n' +
    '}\n';
}

function incrementCounts(counts: ScreenCounts, entry: ScreenCategory): ScreenCounts {
  return objectFreeze({
    home: entry === 'home' ? counts.home + 1 : counts.home,
    offers: entry === 'offers' ? counts.offers + 1 : counts.offers,
    trade: entry === 'trade' ? counts.trade + 1 : counts.trade,
    recovery: entry === 'recovery' ? counts.recovery + 1 : counts.recovery,
    settings: entry === 'settings' ? counts.settings + 1 : counts.settings,
  });
}

export function createScreenCounts(): Readonly<{ controller: ScreenCountsController; observer: ScreenCountsObserver }> {
  let enabled = false, retired = false, foreground = false;
  let category: ScreenCategory | null = null, counts = ZERO, preview: ScreenCountPreview | null = null, previewText: string | null = null;
  let snapshot: ScreenCountSnapshot = objectFreeze({ enabled, retired, counts, preview });
  const listeners = new NativeSet<() => void>();
  let notifying = false, dirty = false, activeListener: (() => void) | undefined;
  const mutators = new NativeSet<() => void>();
  const publish = () => {
    snapshot = objectFreeze({ enabled, retired, counts, preview });
    if (notifying) {
      dirty = true;
      if (activeListener) reflectApply(setAdd, mutators, [activeListener]);
      return;
    }
    notifying = true;
    // A fixed cohort of at most 16 listeners excludes each mutator after its first change.
    // Stable readers catch up synchronously; subscribing cannot enlarge this publication.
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
          try { listener(); } catch { /* UI observers cannot interrupt erasure. */ }
          finally { activeListener = undefined; }
        }
      } while (dirty);
    } finally {
      notifying = false; activeListener = undefined; reflectApply(setClear, mutators, []);
      // Reentrant retirement must reach stable readers before subscriptions are released.
      if (retired) reflectApply(setClear, listeners, []);
    }
  };
  const count = (entry: ScreenCategory) => {
    if (counts[entry] < MAX_COUNT) counts = incrementCounts(counts, entry);
    preview = null; previewText = null; publish();
  };
  const erase = () => {
    if (retired) return;
    enabled = false; counts = ZERO; preview = null; previewText = null; publish();
  };
  const controller: ScreenCountsController = objectFreeze({
    subscribe(listener: () => void) {
      if (retired || typeof listener !== 'function' || (reflectApply(setSizeGet, listeners, []) as number) >= MAX_SUBSCRIBERS) return () => {};
      reflectApply(setAdd, listeners, [listener]);
      return () => { reflectApply(setDelete, listeners, [listener]); };
    },
    getSnapshot: () => snapshot,
    optIn() {
      if (retired || enabled) return;
      enabled = true;
      if (foreground && category !== null) count(category); else publish();
    },
    optOut: erase,
    clear: erase,
    reviewExport() {
      if (retired || !enabled || !foreground) return null;
      // Literal ASCII keys/format and bounded integers make this also the UTF-8 byte bound.
      const text = formatExportJson(counts);
      if (text.length > MAX_EXPORT_UNITS) return null;
      const issued = objectFreeze({ text }); preview = issued; previewText = text; publish();
      return preview === issued && !retired && enabled && foreground ? issued : null;
    },
    confirmExport(input: unknown) {
      // Identity comparison reads no foreign fields/getters. Every count/consent/lifetime change revokes it.
      return !retired && enabled && foreground && preview !== null && input === preview ? previewText : null;
    },
  });
  const observer: ScreenCountsObserver = objectFreeze({
    commit(next: ScreenCategory | null, visible: boolean) {
      if (retired || typeof visible !== 'boolean' || (next !== null && !isScreenCategory(next))) return;
      const entry = visible && (!foreground || next !== category);
      category = next; foreground = visible;
      if (enabled && entry && next !== null) count(next);
      else if (!visible && preview !== null) { preview = null; previewText = null; publish(); }
    },
    retire() {
      if (retired) return;
      retired = true; enabled = false; foreground = false; category = null; counts = ZERO; preview = null; previewText = null;
      publish();
    },
  });
  return objectFreeze({ controller, observer });
}
