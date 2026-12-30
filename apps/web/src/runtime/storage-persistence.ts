/** Window-side browser persistent-storage tracker. Workers lack `StorageManager.persist()`; pages request it after create/unlock. */

/** Structural subset of the window DOM `StorageManager`, kept partial for absent or test managers. */
export interface StorageManagerPort {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}

export type StoragePersistenceState = 'unknown' | 'persisted' | 'not-persisted' | 'unsupported';

/** Honest window-runtime observation of browser persistent storage; never claims absolute durability. */
export interface StoragePersistenceSnapshot {
  readonly status: StoragePersistenceState;
  readonly supported: boolean;
  readonly persisted: boolean;
}

export interface WindowStoragePersistence {
  snapshot(): StoragePersistenceSnapshot;
  subscribe(listener: () => void): () => void;
  check(): void;
  request(): void;
  dispose(): void;
}

const PERSISTENCE_UNKNOWN: StoragePersistenceSnapshot = Object.freeze({ status: 'unknown', supported: false, persisted: false });
const PERSISTENCE_UNSUPPORTED: StoragePersistenceSnapshot = Object.freeze({ status: 'unsupported', supported: false, persisted: false });
const PERSISTENCE_NOT_GRANTED: StoragePersistenceSnapshot = Object.freeze({ status: 'not-persisted', supported: true, persisted: false });
const PERSISTENCE_GRANTED: StoragePersistenceSnapshot = Object.freeze({ status: 'persisted', supported: true, persisted: true });
const PERSISTENCE_GRANTED_READONLY: StoragePersistenceSnapshot = Object.freeze({ status: 'persisted', supported: false, persisted: true });

function browserWindowStorageManager(): StorageManagerPort | undefined {
  try {
    const storage = (globalThis as unknown as { navigator?: { storage?: unknown } }).navigator?.storage;
    return typeof storage === 'object' && storage !== null ? (storage as StorageManagerPort) : undefined;
  } catch {
    return undefined;
  }
}

function storageMethod(manager: unknown, name: keyof StorageManagerPort): (() => unknown) | undefined {
  try {
    if (typeof manager !== 'object' || manager === null) return undefined;
    const fn: unknown = (manager as Record<string, unknown>)[name];
    return typeof fn === 'function' ? () => Reflect.apply(fn, manager, []) : undefined;
  } catch {
    return undefined;
  }
}

async function storageGranted(call: (() => unknown) | undefined): Promise<boolean> {
  if (call === undefined) return false;
  try {
    return (await call()) === true;
  } catch {
    return false;
  }
}

function persistenceState(supported: boolean, persisted: boolean): StoragePersistenceSnapshot {
  if (persisted) return supported ? PERSISTENCE_GRANTED : PERSISTENCE_GRANTED_READONLY;
  return supported ? PERSISTENCE_NOT_GRANTED : PERSISTENCE_UNSUPPORTED;
}

/**
 * Tracks browser storage persistence on the document side.
 * `storageOption === undefined` defaults to `globalThis.navigator?.storage`; `null` disables tracking (`unsupported`).
 */
export function createWindowStoragePersistence(storageOption?: StorageManagerPort | null): WindowStoragePersistence {
  const storageManager = storageOption === undefined ? browserWindowStorageManager() : (storageOption ?? undefined);
  let disposed = false;
  let current: StoragePersistenceSnapshot = storageManager ? PERSISTENCE_UNKNOWN : PERSISTENCE_UNSUPPORTED;
  let epoch = 0;
  let requesting = false;
  const listeners = new Set<() => void>();

  const publish = (next: StoragePersistenceSnapshot): void => {
    if (disposed || Object.is(current, next)) return;
    current = next;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try {
        listener();
      } catch {
        /* A UI observer cannot break persistence tracking. */
      }
    }
  };

  /** Read-only check of `persisted()` in the window runtime; never triggers a browser prompt. */
  const check = (): void => {
    try {
      if (disposed || requesting || !storageManager) return;
      const persist = storageMethod(storageManager, 'persist');
      const already = storageMethod(storageManager, 'persisted');
      if (persist === undefined && already === undefined) {
        publish(PERSISTENCE_UNSUPPORTED);
        return;
      }
      const supported = persist !== undefined;
      const mine = ++epoch;
      void storageGranted(already).then(
        granted => {
          if (!disposed && !requesting && mine === epoch) publish(persistenceState(supported, granted));
        },
        () => undefined,
      );
    } catch {
      publish(PERSISTENCE_UNSUPPORTED);
    }
  };

  /** Best-effort window-side `navigator.storage.persist()` after create/unlock/restore. Never blocks or throws. */
  const request = (): void => {
    try {
      if (disposed || requesting || current.persisted || !storageManager) return;
      const persist = storageMethod(storageManager, 'persist');
      const already = storageMethod(storageManager, 'persisted');
      if (persist === undefined && already === undefined) {
        publish(PERSISTENCE_UNSUPPORTED);
        return;
      }
      const supported = persist !== undefined;
      const mine = ++epoch;
      requesting = true;
      void (async () => {
        if (await storageGranted(already)) return persistenceState(supported, true);
        if (!supported) return PERSISTENCE_UNSUPPORTED;
        return persistenceState(true, await storageGranted(persist));
      })()
        .then(
          next => {
            if (!disposed && mine === epoch) publish(next);
          },
          () => undefined,
        )
        .finally(() => {
          requesting = false;
        });
    } catch {
      requesting = false;
    }
  };

  check();

  return Object.freeze({
    snapshot: () => current,
    subscribe: (listener: () => void) => {
      if (typeof listener !== 'function' || disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check,
    request,
    dispose: () => {
      disposed = true;
      listeners.clear();
    },
  });
}
