/** Scalar receipt only. Imported receipt JSON never establishes a Worker-owned verification fact. */
import { MAX_REVISION, ValidationError } from './vault.ts';
export interface BackupVerificationReceipt {
  readonly profileId: string; readonly revision: number; readonly scope: 'complete-profile-v1';
  readonly envelopeSha256: string; readonly backupSha256: string;
}
/** Rechecked by the Worker against its live session and committed row; not a persisted readiness flag. */
export interface RuntimeBackupVerification { readonly verification: BackupVerificationReceipt | null; }

const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const NativeArray = Array;
const numberIsSafeInteger = Number.isSafeInteger;
const stringCharCodeAt = String.prototype.charCodeAt;
const NativeValidationError = ValidationError;
const nativeGlobal = globalThis;

const nativeIsProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const ownData = (obj: unknown, key: string): unknown => {
      if (typeof obj !== 'object' || obj === null) return undefined;
      const d = objectGetOwnPropertyDescriptor(obj, key);
      return d && objectHasOwn(d, 'value') ? d.value : undefined;
    };
    const proc = (nativeGlobal as { process?: unknown }).process;
    const getBuiltin = ownData(proc, 'getBuiltinModule');
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = reflectApply(getBuiltin, proc, ['node:util']);
    const types = ownData(mod, 'types');
    const isProxy = ownData(types, 'isProxy');
    return typeof isProxy === 'function' ? (isProxy as (value: unknown) => boolean).bind(types) : undefined;
  } catch { return undefined; }
})();

const RECEIPT_KEYS: readonly string[] = (() => {
  const keys = ['profileId', 'revision', 'scope', 'envelopeSha256', 'backupSha256'];
  const arr = new NativeArray<string>();
  for (let i = 0; i < keys.length; i++) {
    const desc = objectCreate(null) as PropertyDescriptor;
    desc.value = keys[i]!;
    desc.writable = true;
    desc.enumerable = true;
    desc.configurable = true;
    objectDefineProperty(arr, i, desc);
  }
  return objectFreeze(arr);
})();

function isLowerHex(input: unknown, length: number): input is string {
  if (typeof input !== 'string' || input.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export function parseBackupVerificationReceipt(input: unknown): BackupVerificationReceipt {
  try {
    if (typeof input !== 'object' || input === null) throw new NativeValidationError();
    if (nativeIsProxy && nativeIsProxy(input)) throw new NativeValidationError();
    if (arrayIsArray(input)) throw new NativeValidationError();
    const proto: unknown = objectGetPrototypeOf(input);
    if (proto !== objectPrototype && proto !== null) throw new NativeValidationError();
    if (reflectOwnKeys(input).length !== RECEIPT_KEYS.length) throw new NativeValidationError();
    const data = objectCreate(null) as Record<string, unknown>;
    for (let i = 0; i < RECEIPT_KEYS.length; i++) {
      const key = RECEIPT_KEYS[i]!;
      const descriptor = objectGetOwnPropertyDescriptor(input, key);
      if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) {
        throw new NativeValidationError();
      }
      data[key] = descriptor.value;
    }
    const rev = data.revision;
    if (
      !isLowerHex(data.profileId, 32) ||
      typeof rev !== 'number' ||
      objectIs(rev, -0) ||
      !numberIsSafeInteger(rev) ||
      rev < 0 ||
      rev > MAX_REVISION ||
      data.scope !== 'complete-profile-v1' ||
      !isLowerHex(data.envelopeSha256, 64) ||
      !isLowerHex(data.backupSha256, 64)
    ) {
      throw new NativeValidationError();
    }
    return objectFreeze({
      profileId: data.profileId,
      revision: rev,
      scope: data.scope,
      envelopeSha256: data.envelopeSha256,
      backupSha256: data.backupSha256,
    });
  } catch {
    throw new NativeValidationError();
  }
}
