/** Small live-proof bridge. Only the trusted verifier registers successful values;
 * this is not a sandbox against other same-origin executable code. Imported data
 * cannot register a callback. The writer is deliberately absent from the facade.
 * No manifest bytes, public keys, signatures or asset buffers are retained here.
 */
import type { ReleaseResult } from './release-manifest.ts';

const NativeTypeError = TypeError;
const NativeWeakMap = WeakMap;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const weakMapGet = WeakMap.prototype.get;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;

function def(target: object, key: PropertyKey, value: unknown): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

const checks = new NativeWeakMap<object, () => ReleaseResult>();

function refused(): ReleaseResult {
  const err = objectCreate(objectProto) as Record<string, unknown>;
  def(err, 'code', 'MANIFEST_UNSUPPORTED');
  const out = objectCreate(objectProto) as Record<string, unknown>;
  def(out, 'ok', false);
  def(out, 'error', objectFreeze(err));
  return objectFreeze(out) as unknown as ReleaseResult;
}

/** Internal trusted-writer capability: register once, never replace a proof lease. */
export function registerReleaseProof(value: object, check: () => ReleaseResult): void {
  if (typeof value !== 'object' || value === null || typeof check !== 'function') {
    throw new NativeTypeError('Invalid release proof registration.');
  }
  if (reflectApply(weakMapHas, checks, [value])) throw new NativeTypeError('Release proof already registered.');
  reflectApply(weakMapSet, checks, [value, check]);
}

/** Recheck original verifier lifetime/clock. A clone or JSON projection has no lease. */
export function revalidateRelease(value: unknown): ReleaseResult {
  if (typeof value !== 'object' || value === null) return refused();
  const check = reflectApply(weakMapGet, checks, [value]) as (() => ReleaseResult) | undefined;
  if (!check) return refused();
  try { return check(); } catch { return refused(); }
}
