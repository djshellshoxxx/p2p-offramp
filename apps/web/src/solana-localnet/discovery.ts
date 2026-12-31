/** Wallet Standard event discovery, pinned interface: wallet-standard/wallet-standard@c49b56d6 core/app and core/base/window. */
import type { BrowserSolanaWallet } from './wallet-bridge.ts';

export interface DiscoveredSolanaWallet { readonly id: number; readonly name: string; readonly wallet: BrowserSolanaWallet }

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const NativeTypeError = TypeError;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;

const NativeWindow = typeof window === 'object' && window !== null ? window : null;
const eventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null;
const nativeAddEventListener = (() => {
  const d = eventTargetProto ? objectGetOwnPropertyDescriptor(eventTargetProto, 'addEventListener') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function'
    ? (d.value as EventTarget['addEventListener'])
    : null;
})();
const nativeRemoveEventListener = (() => {
  const d = eventTargetProto ? objectGetOwnPropertyDescriptor(eventTargetProto, 'removeEventListener') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function'
    ? (d.value as EventTarget['removeEventListener'])
    : null;
})();
const nativeDispatchEvent = (() => {
  const d = eventTargetProto ? objectGetOwnPropertyDescriptor(eventTargetProto, 'dispatchEvent') : undefined;
  return d && objectHasOwn(d, 'value') && typeof d.value === 'function'
    ? (d.value as EventTarget['dispatchEvent'])
    : null;
})();

const NativeCustomEvent = typeof CustomEvent === 'function' ? CustomEvent : null;
const customEventDetailGet = (() => {
  if (!NativeCustomEvent) return null;
  const d = objectGetOwnPropertyDescriptor(NativeCustomEvent.prototype, 'detail');
  return d && typeof d.get === 'function' ? (d.get as (this: CustomEvent<unknown>) => unknown) : null;
})();

const MAX_WALLETS = 16;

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

function makeReadyEvent(api: unknown): Event {
  const init = objectCreate(null) as CustomEventInit<unknown>;
  init.detail = api;
  init.bubbles = false;
  init.cancelable = false;
  init.composed = false;
  if (NativeCustomEvent) {
    return new NativeCustomEvent('wallet-standard:app-ready', init);
  }
  const ctor = (globalThis as { CustomEvent?: typeof CustomEvent }).CustomEvent;
  if (typeof ctor !== 'function') throw new NativeTypeError('CustomEvent is unavailable.');
  return new ctor('wallet-standard:app-ready', init);
}

function readEventDetail(event: Event): unknown {
  if (customEventDetailGet) {
    try {
      return fnCall(customEventDetailGet, event as CustomEvent<unknown>);
    } catch {
      return undefined;
    }
  }
  if (NativeWindow !== null || NativeCustomEvent !== null) return undefined;
  if (typeof event !== 'object' || event === null) return undefined;
  try {
    const desc = objectGetOwnPropertyDescriptor(event, 'detail');
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const MAX_PROTO_DEPTH = 32;

function readWalletName(wallet: object): unknown {
  let cursor: object | null = wallet;
  for (let depth = 0; depth < MAX_PROTO_DEPTH; depth++) {
    if (cursor === null || cursor === objectPrototype) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cursor, 'name');
    if (desc !== undefined) {
      if (objectHasOwn(desc, 'value')) return desc.value;
      if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return fnCall(desc.get as (this: object) => unknown, wallet);
      }
      return undefined;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return undefined;
}

export function discoverSolanaWallets(onChange: (wallets: readonly DiscoveredSolanaWallet[]) => void): () => void {
  if (typeof onChange !== 'function') throw new NativeTypeError('onChange must be a function.');
  const candidate: unknown = NativeWindow !== null ? NativeWindow : globalThis.window;
  const target = typeof candidate === 'object' && candidate !== null ? (candidate as object) : null;
  if (!target) throw new NativeTypeError('Window event target is unavailable.');

  const entries: DiscoveredSolanaWallet[] = [];
  let entryCount = 0;
  let next = 0;
  let closed = false;

  const hasWallet = (wallet: BrowserSolanaWallet): boolean => {
    for (let i = 0; i < entryCount; i++) {
      if (entries[i]!.wallet === wallet) return true;
    }
    return false;
  };

  const deleteWallet = (wallet: BrowserSolanaWallet): void => {
    for (let i = 0; i < entryCount; i++) {
      if (entries[i]!.wallet === wallet) {
        for (let j = i; j + 1 < entryCount; j++) {
          objectDefineProperty(entries, j, makeDesc(entries[j + 1], true, true, true));
        }
        entryCount--;
        entries.length = entryCount;
        return;
      }
    }
  };

  const emit = () => {
    if (closed) return;
    const snapshot: DiscoveredSolanaWallet[] = [];
    for (let i = 0; i < entryCount; i++) {
      objectDefineProperty(snapshot, i, makeDesc(entries[i], true, true, true));
    }
    onChange(snapshot);
  };

  const api = {} as { register(...inputs: BrowserSolanaWallet[]): () => void };
  objectDefineProperty(
    api,
    'register',
    makeDesc(
      function register(...inputs: BrowserSolanaWallet[]): () => void {
        if (closed) return () => {};
        const added: BrowserSolanaWallet[] = [];
        let addedCount = 0;
        const limit = inputs.length < MAX_WALLETS ? inputs.length : MAX_WALLETS;
        for (let i = 0; i < limit; i++) {
          const wallet = inputs[i];
          if (closed || entryCount >= MAX_WALLETS || !wallet || typeof wallet !== 'object' || hasWallet(wallet)) continue;
          try {
            const name = readWalletName(wallet);
            // Re-check invariants after getter execution to defend against reentrant register()/stop() TOCTOU.
            if (closed || entryCount >= MAX_WALLETS || hasWallet(wallet)) continue;
            if (typeof name !== 'string' || name.length === 0 || name.length > 80) continue;
            const record = {} as { id: number; name: string; wallet: BrowserSolanaWallet };
            objectDefineProperty(record, 'id', makeDesc(++next, false, true, false));
            objectDefineProperty(record, 'name', makeDesc(name, false, true, false));
            objectDefineProperty(record, 'wallet', makeDesc(wallet, false, true, false));
            objectDefineProperty(entries, entryCount++, makeDesc(objectFreeze(record), true, true, true));
            objectDefineProperty(added, addedCount++, makeDesc(wallet, true, true, true));
          } catch {
            /* One hostile discovery record cannot connect or sign. */
          }
        }
        emit();
        let unregistered = false;
        return () => {
          if (closed || unregistered) return;
          unregistered = true;
          for (let i = 0; i < addedCount; i++) {
            deleteWallet(added[i]!);
          }
          emit();
        };
      },
      false,
      true,
      false,
    ),
  );
  objectFreeze(api);

  const register = (event: Event) => {
    if (closed) return;
    try {
      const callback = readEventDetail(event);
      if (typeof callback === 'function') callback(api);
    } catch {
      /* No permission is granted. */
    }
  };

  let usedNativeTarget = false;
  let capturedRemoveFn: ((...args: unknown[]) => unknown) | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (usedNativeTarget) {
      try { fnCall(nativeRemoveEventListener!, target as EventTarget, 'wallet-standard:register-wallet', register); } catch { /* ignore */ }
    } else if (capturedRemoveFn) {
      try { fnCall(capturedRemoveFn, target, 'wallet-standard:register-wallet', register); } catch { /* ignore */ }
    }
    entryCount = 0;
    entries.length = 0;
  };

  if (nativeAddEventListener && nativeRemoveEventListener && nativeDispatchEvent) {
    try {
      fnCall(nativeAddEventListener, target as EventTarget, 'wallet-standard:register-wallet', register);
      usedNativeTarget = true;
    } catch {
      if (NativeWindow !== null) throw new NativeTypeError('Invalid window EventTarget.');
    }
  }

  if (usedNativeTarget) {
    try {
      fnCall(nativeDispatchEvent!, target as EventTarget, makeReadyEvent(api));
      emit();
    } catch (err) {
      cleanup();
      throw err;
    }
  } else {
    const addFn = ownFunction(target, 'addEventListener');
    const dispatchFn = ownFunction(target, 'dispatchEvent');
    const removeFn = ownFunction(target, 'removeEventListener');
    if (!addFn || !dispatchFn || !removeFn) throw new NativeTypeError('Invalid window EventTarget.');
    capturedRemoveFn = removeFn;
    fnCall(addFn, target, 'wallet-standard:register-wallet', register);
    try {
      fnCall(dispatchFn, target, makeReadyEvent(api));
      emit();
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  return cleanup;
}
