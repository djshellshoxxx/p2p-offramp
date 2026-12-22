/** Trusted Bootstrap composition only. API presence may refuse initialization; it never grants wallet,
 * device or storage qualification. The existing runtime still owns actual construction and service checks. */
import { runtimeFailure, type RuntimeResult } from '../../../../packages/schemas/index.ts';
import { REQUIRED_CAPABILITIES } from './model.ts';
import type { StartupCapabilitySnapshot } from './probe.ts';

// Use the same observation for service admission and the recovery notice.
// Read only own data properties. A missing field or failed read cannot grant admission.
function ownValue(object: unknown, key: string): unknown {
  if (!object || typeof object !== 'object') return undefined;
  const property = Object.getOwnPropertyDescriptor(object, key);
  return property && Object.hasOwn(property, 'value') ? property.value : undefined;
}

export function requiredApiStatus(snapshot: StartupCapabilitySnapshot) {
  try {
    const required = ownValue(snapshot, 'required');
    const storage = ownValue(snapshot, 'storageAccess');
    const missing = REQUIRED_CAPABILITIES.filter(key =>
      ownValue(required, key) !== 'present' ||
      (key === 'indexeddb' && storage !== 'available' && storage !== 'unverified'));
    return { eligible: !missing.length && ownValue(snapshot, 'mode') === 'runtime-candidate', missing };
  } catch {
    return { eligible: false, missing: REQUIRED_CAPABILITIES };
  }
}

export async function startWithRequiredApis<T>(snapshot: StartupCapabilitySnapshot,
  initialize: () => Promise<RuntimeResult<T>>): Promise<RuntimeResult<T>> {
  if (!requiredApiStatus(snapshot).eligible) return runtimeFailure('UNSUPPORTED_ENVIRONMENT');
  return initialize();
}
