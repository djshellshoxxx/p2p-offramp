import { requiredApiStatus } from '../compatibility/startup.ts';
import type { RequiredStartupApi, StartupCapabilitySnapshot } from '../compatibility/probe.ts';
import { messages as m } from './messages.ts';

const objectCreate = Object.create;
const objectHasOwn = Object.hasOwn;

/** Explain an unavailable private runtime without turning feature presence into device support.
 * The normal workspace stays uncluttered; optional features do not block core private operations. */
export function StartupCompatibilityNotice({ snapshot, runtimeUnavailable }: {
  readonly snapshot: StartupCapabilitySnapshot; readonly runtimeUnavailable: boolean;
}) {
  const { eligible, missing } = requiredApiStatus(snapshot);
  if (eligible && !runtimeUnavailable) return null;
  const c = m.compatibility;
  const labels = objectCreate(null) as Record<RequiredStartupApi, string>;
  labels['secure-context'] = c.secureContext;
  labels.webcrypto = c.encryption;
  labels['bounded-worker'] = c.processing;
  labels.indexeddb = c.storage;
  labels['file-import'] = c.fileImport;
  labels['file-export'] = c.fileExport;

  let missingList = '';
  for (let i = 0; i < missing.length; i++) {
    if (!objectHasOwn(missing, i)) continue;
    const key = missing[i];
    if (typeof key !== 'string' || !objectHasOwn(labels, key)) continue;
    missingList = missingList.length === 0 ? labels[key] : `${missingList}, ${labels[key]}`;
  }
  const hasMissing = missingList.length > 0;

  return <section className="notice" aria-labelledby="startup-compatibility-title">
    <h2 id="startup-compatibility-title">{hasMissing ? c.readOnlyTitle : c.recoveryTitle}</h2>
    <p>{hasMissing ? c.readOnlyHelp : c.runtimeFailure}</p>
    {hasMissing ? <p>{c.missingFeatures(missingList)}</p> : null}
    <p>{c.recoveryHelp} <a href="#/recovery">{c.recoveryLink}</a></p>
    <p>{c.qualificationWarning}</p>
  </section>;
}
