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
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;

const NativeWindow = typeof window === 'object' && window !== null ? window : null;
const windowLocalStorageGet: ((this: object) => Storage) | null = (() => {
  const proto =
    typeof Window === 'function'
      ? Window.prototype
      : NativeWindow !== null
        ? objectGetPrototypeOf(NativeWindow)
        : null;
  const desc = proto ? objectGetOwnPropertyDescriptor(proto, 'localStorage') : undefined;
  if (desc && typeof desc.get === 'function') return desc.get as (this: object) => Storage;
  const globalDesc = objectGetOwnPropertyDescriptor(globalThis, 'localStorage');
  return globalDesc && typeof globalDesc.get === 'function' ? (globalDesc.get as (this: object) => Storage) : null;
})();

const storageProto = typeof Storage === 'function' ? Storage.prototype : null;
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

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function definePlain(target: object, key: string, value: unknown): void {
  objectDefineProperty(target, key, makeDesc(value, true, true, true));
}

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

function resolveStorage(): object {
  const winCandidate: unknown = NativeWindow !== null ? NativeWindow : globalThis.window;
  const win = typeof winCandidate === 'object' && winCandidate !== null ? (winCandidate as object) : null;
  if (!win) throw new NativeTypeError('Window storage is unavailable.');
  if (windowLocalStorageGet) {
    try {
      const s = fnCall(windowLocalStorageGet, win);
      if (typeof s === 'object' && s !== null) return s;
    } catch {
      if (NativeWindow !== null) throw new NativeTypeError('Window storage is unavailable.');
    }
  }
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
      if (NativeWindow !== null) throw new NativeTypeError('Storage getItem failed.');
    }
  }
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
      if (NativeWindow !== null) throw new NativeTypeError('Storage setItem failed.');
    }
  }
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
      if (NativeWindow !== null) throw new NativeTypeError('Storage removeItem failed.');
    }
  }
  const fn = ownFunction(store, 'removeItem');
  if (!fn) throw new NativeTypeError('Storage removeItem is unavailable.');
  fnCall(fn, store, KEY);
}

export function createLocalDiagnostics(release?: unknown): Diagnostics {
  const storageAdapter = {} as {
    read: () => string | null;
    write: (value: string) => void;
    clear: () => void;
  };
  definePlain(storageAdapter, 'read', readStorage);
  definePlain(storageAdapter, 'write', writeStorage);
  definePlain(storageAdapter, 'clear', clearStorage);

  const options = {} as {
    release?: unknown;
    storageSchema: 1;
    storage: typeof storageAdapter;
  };
  definePlain(options, 'release', release);
  definePlain(options, 'storageSchema', 1);
  definePlain(options, 'storage', storageAdapter);
  return createDiagnostics(options);
}
