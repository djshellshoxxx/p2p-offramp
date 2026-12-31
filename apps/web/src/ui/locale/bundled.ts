/** Maintained build composition. No reviewed translated bundle is configured.
 * Test builds may explicitly replace this module with draft fixtures; production never reads a remote catalog.
 */
import type { BundledLocaleConfiguration, LocalePreferencePort } from './runtime.ts';

const KEY = 'p2p-offramp.locale.v1';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeTypeError = TypeError;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const MAX_PROTO_DEPTH = 32;

const NativeWindow = typeof window === 'object' && window !== null ? window : null;
const hasBrowserWindow = typeof Window === 'function';

function captureGetterOnChain(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'get') && typeof desc.get === 'function'
        ? (desc.get as (this: object) => unknown)
        : null;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}

const windowLocalStorageGet: ((this: object) => unknown) | null = (() => {
  const fromWindowProto = hasBrowserWindow ? captureGetterOnChain(Window.prototype, 'localStorage') : null;
  if (fromWindowProto) return fromWindowProto;
  if (NativeWindow !== null) {
    const fromNativeWin = captureGetterOnChain(NativeWindow, 'localStorage');
    if (fromNativeWin) return fromNativeWin;
  }
  return null;
})();

const storageProto = typeof Storage === 'function' ? Storage.prototype : null;
const hasBrowserStorage = storageProto !== null;
const nativeGetItem = (() => {
  const d = storageProto ? objectGetOwnPropertyDescriptor(storageProto, 'getItem') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function' ? (d.value as Storage['getItem']) : null;
})();
const nativeSetItem = (() => {
  const d = storageProto ? objectGetOwnPropertyDescriptor(storageProto, 'setItem') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function' ? (d.value as Storage['setItem']) : null;
})();

function ownFunction(target: object, key: string): ((...args: unknown[]) => unknown) | null {
  try {
    const desc = objectGetOwnPropertyDescriptor(target, key);
    return desc && objectHasOwn(desc, 'value') && typeof desc.value === 'function'
      ? (desc.value as (...args: unknown[]) => unknown)
      : null;
  } catch {
    return null;
  }
}

function readAmbientWindow(): object | null {
  if (NativeWindow !== null) return NativeWindow;
  try {
    let cursor: object | null = globalThis;
    for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
      const desc = objectGetOwnPropertyDescriptor(cursor, 'window');
      if (desc !== undefined) {
        let candidate: unknown;
        if (objectHasOwn(desc, 'value')) {
          candidate = desc.value;
        } else if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
          candidate = fnCall(desc.get as (this: object) => unknown, globalThis);
        } else {
          return null;
        }
        return typeof candidate === 'object' && candidate !== null ? (candidate as object) : null;
      }
      cursor = objectGetPrototypeOf(cursor);
    }
  } catch {
    return null;
  }
  return null;
}

function resolveStorageOrAbsent(): object | null {
  const win = readAmbientWindow();
  if (!win) return null;
  if (windowLocalStorageGet) {
    let store: unknown;
    try {
      store = fnCall(windowLocalStorageGet, win);
    } catch {
      throw new NativeTypeError('Window storage is unavailable.');
    }
    if (typeof store === 'object' && store !== null) return store;
    throw new NativeTypeError('Window storage is unavailable.');
  }
  if (hasBrowserWindow) throw new NativeTypeError('Window storage is unavailable.');
  let store: unknown;
  try {
    const desc = objectGetOwnPropertyDescriptor(win, 'localStorage');
    if (desc !== undefined) {
      if (objectHasOwn(desc, 'value')) store = desc.value;
      else if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
        store = fnCall(desc.get as (this: object) => unknown, win);
      }
    }
  } catch {
    throw new NativeTypeError('Window storage is unavailable.');
  }
  if (typeof store !== 'object' || store === null) throw new NativeTypeError('Window storage is unavailable.');
  return store;
}

function readPreference(): string | null {
  const store = resolveStorageOrAbsent();
  if (!store) return null;
  if (nativeGetItem) {
    try {
      return fnCall(nativeGetItem, store as Storage, KEY);
    } catch {
      throw new NativeTypeError('Storage getItem failed.');
    }
  }
  if (hasBrowserWindow || hasBrowserStorage) throw new NativeTypeError('Storage getItem is unavailable.');
  const fn = ownFunction(store, 'getItem');
  if (!fn) throw new NativeTypeError('Storage getItem is unavailable.');
  return fnCall(fn, store, KEY) as string | null;
}

function writePreference(id: string): void {
  if (typeof id !== 'string') throw new NativeTypeError('Locale identifier must be a string.');
  const store = resolveStorageOrAbsent();
  if (!store) return;
  if (nativeSetItem) {
    try {
      fnCall(nativeSetItem, store as Storage, KEY, id);
      return;
    } catch {
      throw new NativeTypeError('Storage setItem failed.');
    }
  }
  if (hasBrowserWindow || hasBrowserStorage) throw new NativeTypeError('Storage setItem is unavailable.');
  const fn = ownFunction(store, 'setItem');
  if (!fn) throw new NativeTypeError('Storage setItem is unavailable.');
  fnCall(fn, store, KEY, id);
}

const preferences = objectCreate(null) as { read: () => string | null; write: (id: string) => void };
preferences.read = readPreference;
preferences.write = writePreference;
const frozenPreferences: LocalePreferencePort = objectFreeze(preferences);

const emptyFixtures = objectFreeze([]) as readonly [];

const config = objectCreate(null) as {
  developmentFixtures: boolean;
  fixtures: readonly [];
  preferences: LocalePreferencePort;
};
config.developmentFixtures = false;
config.fixtures = emptyFixtures;
config.preferences = frozenPreferences;

export const bundledLocaleConfiguration: BundledLocaleConfiguration = objectFreeze(config);
