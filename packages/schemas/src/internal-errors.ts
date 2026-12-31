/** Package-internal ValidationError brand table. Not re-exported from packages/schemas/index.ts. */
const NativeWeakSet = WeakSet;
const reflectApply = Reflect.apply;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;

const brandedValidationErrors = new NativeWeakSet<object>();

export function markValidationError(error: object): void {
  reflectApply(weakSetAdd, brandedValidationErrors, [error]);
}

export function isBrandedValidationError(thrown: unknown): thrown is object {
  if (typeof thrown !== 'object' || thrown === null) return false;
  return reflectApply(weakSetHas, brandedValidationErrors, [thrown]) as boolean;
}
