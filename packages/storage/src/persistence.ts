/**
 * Best-effort request for persistent browser storage. Without it, storage pressure can evict the vault and
 * Safari's 7-day script-writable-storage cap can clear it while a funded escrow is still live. A denial,
 * absent API or hostile StorageManager only reports "not persisted": nothing here blocks, throws, retries
 * on its own or shows text, and nothing about vault safety depends on the outcome.
 */
/** Structural subset of the DOM `StorageManager`; kept partial so absent or fake managers type-check. */
export interface StorageManagerPort {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}
/** `supported` means a persistence request can be made (`persist()` exists); `persisted` is the last answer. */
export interface StoragePersistence { readonly supported: boolean; readonly persisted: boolean; }
const UNSUPPORTED: StoragePersistence = Object.freeze({ supported: false, persisted: false });

/** The ambient `navigator.storage`, or undefined where there is none (Node, old engines, hostile globals). */
export function browserStorageManager(): StorageManagerPort | undefined {
  try {
    const storage = (globalThis as unknown as { navigator?: { storage?: unknown } }).navigator?.storage;
    return typeof storage === 'object' && storage !== null ? storage as StorageManagerPort : undefined;
  } catch { return undefined; }
}
/** Reads a method once (accessors are untrusted) and binds it to its manager. */
function method(manager: unknown, name: keyof StorageManagerPort): (() => unknown) | undefined {
  try {
    if (typeof manager !== 'object' || manager === null) return undefined;
    const fn: unknown = (manager as Record<string, unknown>)[name];
    return typeof fn === 'function' ? () => Reflect.apply(fn, manager, []) : undefined;
  } catch { return undefined; }
}
/** Only a literal `true` counts; a throw, rejection or any other value is "no". */
async function granted(call: (() => unknown) | undefined): Promise<boolean> {
  if (call === undefined) return false;
  try { return (await call()) === true; } catch { return false; }
}
/**
 * Asks the manager to persist storage unless it already does. Always resolves, never rejects. The returned
 * promise can stay pending if the user agent keeps a permission prompt open, so callers must not await it
 * on a path that has to stay responsive.
 */
export async function requestPersistentStorage(manager: StorageManagerPort | null | undefined): Promise<StoragePersistence> {
  const persist = method(manager, 'persist'), already = method(manager, 'persisted');
  if (persist === undefined && already === undefined) return UNSUPPORTED;
  const supported = persist !== undefined;
  if (await granted(already)) return Object.freeze({ supported, persisted: true });
  return Object.freeze({ supported, persisted: await granted(persist) });
}
