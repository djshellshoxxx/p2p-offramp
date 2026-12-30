import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { LocalPolicyError, localPolicyCode, runBoundedImport } from '../content-policy/local-policy.ts';
import type { AppResult, AppServices, RuntimeErrorCode } from '../app-services.ts';
import { BACKUP_RECORD_KINDS, MAX_BACKUP_BYTES, type BackupInspection } from '../../../../packages/schemas/index.ts';
import { backupInspectionCopy as c } from './backup-inspection-copy.ts';
import { errorMessage } from './routes.ts';

/** The read-only file inspection is the only operation this form can reach besides the selection state. */
export type BackupInspectionServices = Pick<AppServices, 'subscribe' | 'getSnapshot' | 'selectionScope'> & {
  inspectBackup?(bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<AppResult<BackupInspection>>;
};
type Notice = { readonly error: boolean; readonly key: 'cancelled' | 'fileRequired' } | { readonly error: true; readonly code: RuntimeErrorCode } | null;
const CHAINS = ['evm', 'solana'] as const;

/** Counts of one supplied file. The result is display text only: no restore, unlock or verification fact follows from it. */
export function BackupInspectionForm({ services }: { readonly services: BackupInspectionServices }) {
  const form = useRef<HTMLFormElement>(null), request = useRef<AbortController | null>(null);
  const mounted = useRef(true), generation = useRef(0), owner = useRef(services);
  owner.current = services;
  const scope = useSyncExternalStore(services.subscribe, services.selectionScope, services.selectionScope);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [result, setResult] = useState<{ readonly scope: number; readonly owner: BackupInspectionServices; readonly value: BackupInspection } | null>(null);
  // Lock, unlock, profile switch and navigation all retire the running job, its inputs and the displayed counts.
  useLayoutEffect(() => {
    mounted.current = true; generation.current++; request.current?.abort(); request.current = null;
    form.current?.reset(); setBusy(false); setNotice(null); setResult(null);
    return () => { mounted.current = false; generation.current++; request.current?.abort(); request.current = null; form.current?.reset(); };
  }, [services, scope]);
  const clear = () => { setResult(null); setNotice(null); };
  const cancel = () => {
    generation.current++; request.current?.abort(); request.current = null; form.current?.reset();
    setResult(null); setBusy(false); setNotice({ error: false, key: 'cancelled' });
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || typeof services.inspectBackup !== 'function') return;
    const elements = event.currentTarget.elements;
    const input = elements.namedItem('inspection-passphrase') as HTMLInputElement, fileInput = elements.namedItem('inspection-file') as HTMLInputElement;
    let secret = input.value; input.value = ''; clear();
    const file = fileInput.files?.[0];
    if (!file) { secret = ''; setNotice({ error: true, key: 'fileRequired' }); return; }
    if (file.size > MAX_BACKUP_BYTES) { secret = ''; setNotice({ error: true, code: 'LIMIT_EXCEEDED' }); return; }
    const controller = new AbortController(), mine = ++generation.current, started = services.selectionScope();
    request.current = controller; setBusy(true); fileInput.value = '';
    const current = () => mounted.current && owner.current === services && !controller.signal.aborted && generation.current === mine && services.selectionScope() === started;
    try {
      const reply = await runBoundedImport('verify-backup', file, controller.signal, bytes => {
        if (!current()) throw new LocalPolicyError('CANCELLED');
        return services.inspectBackup!(bytes, secret, controller.signal);
      });
      secret = ''; if (!current()) return;
      if (reply.ok) setResult({ scope: started, owner: services, value: reply.value }); else setNotice({ error: true, code: reply.error.code });
    } catch (error) {
      if (current()) {
        const code = localPolicyCode(error);
        setNotice({ error: true, code: code === 'LOCAL_LIMIT_REACHED' ? 'BUSY' : code === 'LIMIT_EXCEEDED' || code === 'INVALID_INPUT' || code === 'CANCELLED' ? code : 'STORAGE_UNAVAILABLE' });
      }
    } finally { secret = ''; if (mine === generation.current && owner.current === services) { request.current = null; if (mounted.current) setBusy(false); } }
  }
  const visible = result?.owner === services && result.scope === services.selectionScope() ? result.value : null;
  return <form ref={form} onSubmit={event => { void submit(event); }} noValidate autoComplete="off" aria-label={c.title} aria-busy={busy}>
    <label htmlFor="inspection-file">{c.file}</label>
    <input id="inspection-file" name="inspection-file" type="file" accept=".json,application/json" onChange={clear} disabled={busy} aria-describedby="inspection-file-help" />
    <p id="inspection-file-help" className="helper">{c.fileHelp}</p>
    <label htmlFor="inspection-passphrase">{c.passphrase}</label>
    <input id="inspection-passphrase" name="inspection-passphrase" type="password" maxLength={1024} autoComplete="off" onChange={clear} readOnly={busy} aria-describedby="inspection-passphrase-help" />
    <p id="inspection-passphrase-help" className="helper">{c.passphraseHelp}</p>
    <div className="actions">
      <button className="primary" type="submit" disabled={busy}>{c.submit}</button>
      {busy ? <button type="button" onClick={cancel}>{c.cancel}</button> : null}
    </div>
    {busy ? <p role="status">{c.busy}</p> : null}
    {notice ? <div className={notice.error ? 'notice error' : 'notice'} role={notice.error ? 'alert' : 'status'}>
      <p>{'key' in notice ? c[notice.key] : errorMessage(notice.code)}</p>{'code' in notice && notice.code === 'AUTHENTICATION_FAILED' ? <p>{c.refused}</p> : null}
    </div> : null}
    {visible ? <InspectionResult value={visible} /> : null}
  </form>;
}

function InspectionResult({ value }: { readonly value: BackupInspection }) {
  const journal = value.records.journal, chains = CHAINS.map(name => ({ name, counts: value.chains[name] }));
  return <div className="notice" role="status" aria-labelledby="inspection-result-title">
    <h3 id="inspection-result-title">{c.resultTitle}</h3>
    <dl>
      <dt>{c.exportedTitle}</dt><dd>{c.exported(value)}</dd>
      <dt>{c.authenticTitle}</dt><dd>{c.authentic}</dd>
      <dt>{c.recoverableTitle}</dt><dd>{c.recoverable(value)}</dd>
      <dt>{c.sourceProfile}</dt><dd><code><bdi dir="ltr">{value.sourceProfileId}</bdi></code></dd>
    </dl>
    <p><strong>{c.stored(value)}</strong></p>
    <p><strong>{c.walletKeys}</strong></p>
    <h4>{c.recordsTitle(value.recordCount)}</h4>
    <dl>{BACKUP_RECORD_KINDS.map(kind => <div key={kind}><dt>{c.kind(kind)}</dt><dd>{c.recordRow(value.records[kind])}</dd></div>)}</dl>
    {journal.unsupportedVersion + journal.damaged > 0 ? <p>{c.journalBlocked}</p> : null}
    {chains.map(({ name, counts }) => <div key={name}><h4>{c.chainTitle(name)}</h4>
      <ul>{c.chainRows(counts).map(row => <li key={row}>{row}</li>)}</ul></div>)}
    <p><strong>{c.limits}</strong></p>
    <p className="helper">{c.chainsHelp}</p>
    {chains.some(({ counts }) => counts.unresolved > 0) ? <p>{c.unresolved}</p> : null}
    {chains.every(({ counts }) => counts.deployments === 0) ? <p>{c.noReferences}</p> : null}
  </div>;
}
