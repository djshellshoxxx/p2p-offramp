/** Trusted Bootstrap composition only. API presence may refuse initialization; it never grants wallet,
 * device or storage qualification. The existing runtime still owns actual construction and service checks. */
import { runtimeFailure, type RuntimeResult } from '../../../../packages/schemas/index.ts';
import { REQUIRED_CAPABILITIES } from './model.ts';
import type { StartupCapabilitySnapshot } from './probe.ts';

export async function startWithRequiredApis<T>(snapshot: StartupCapabilitySnapshot,
  initialize: () => Promise<RuntimeResult<T>>): Promise<RuntimeResult<T>> {
  let eligible = false;
  try {
    eligible = Boolean(snapshot && typeof snapshot === 'object' && snapshot.mode === 'runtime-candidate' &&
      snapshot.required && typeof snapshot.required === 'object' &&
      REQUIRED_CAPABILITIES.every(key => Object.hasOwn(snapshot.required, key) && snapshot.required[key] === 'present'));
  } catch { eligible = false; }
  if (!eligible) return runtimeFailure('UNSUPPORTED_ENVIRONMENT');
  return initialize();
}
