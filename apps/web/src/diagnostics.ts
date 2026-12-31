/** Browser-only G26 storage adapter. No release context exists in the default unsigned shell. */
import { createDiagnostics, type Diagnostics } from '../../../packages/diagnostics/index.ts';

const KEY = 'p2p-offramp-diagnostics-v1';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeTypeError = TypeError;
const objectCreate = Object.create;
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
  return NativeWindow === globalThis ? captureGetterOnChain(globalThis, 'localStorage') : null;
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
const nativeRemoveItem = (() => {
  const d = storageProto ? objectGetOwnPropertyDescriptor(storageProto, 'removeItem') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function' ? (d.value as Storage['removeItem']) : null;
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

/** Read `window` on globalThis without walking into Object.prototype.window. */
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

function resolveStorage(): object {
  const win = readAmbientWindow();
  if (!win) throw new NativeTypeError('Window storage is unavailable.');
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
  const desc = objectGetOwnPropertyDescriptor(win, 'localStorage');
  const store = desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  if (typeof store !== 'object' || store === null) throw new NativeTypeError('Window storage is unavailable.');
  return store;
}

function readStorage(): string | null {
  const store = resolveStorage();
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

function writeStorage(value: string): void {
  const store = resolveStorage();
  if (nativeSetItem) {
    try {
      fnCall(nativeSetItem, store as Storage, KEY, value);
      return;
    } catch {
      throw new NativeTypeError('Storage setItem failed.');
    }
  }
  if (hasBrowserWindow || hasBrowserStorage) throw new NativeTypeError('Storage setItem is unavailable.');
  const fn = ownFunction(store, 'setItem');
  if (!fn) throw new NativeTypeError('Storage setItem is unavailable.');
  fnCall(fn, store, KEY, value);
}

function clearStorage(): void {
  const store = resolveStorage();
  if (nativeRemoveItem) {
    try {
      fnCall(nativeRemoveItem, store as Storage, KEY);
      return;
    } catch {
      throw new NativeTypeError('Storage removeItem failed.');
    }
  }
  if (hasBrowserWindow || hasBrowserStorage) throw new NativeTypeError('Storage removeItem is unavailable.');
  const fn = ownFunction(store, 'removeItem');
  if (!fn) throw new NativeTypeError('Storage removeItem is unavailable.');
  fnCall(fn, store, KEY);
}

export function createLocalDiagnostics(release?: unknown): Diagnostics {
  // Null-prototype adapters prevent inherited optional fields (e.g. Object.prototype.nowSeconds) from leaking into createDiagnostics.
  const storageAdapter = objectCreate(null) as {
    read: () => string | null;
    write: (value: string) => void;
    clear: () => void;
  };
  storageAdapter.read = readStorage;
  storageAdapter.write = writeStorage;
  storageAdapter.clear = clearStorage;

  const options = objectCreate(null) as {
    release?: unknown;
    storageSchema: 1;
    storage: typeof storageAdapter;
  };
  options.release = release;
  options.storageSchema = 1;
  options.storage = storageAdapter;
  return createDiagnostics(options);
}
