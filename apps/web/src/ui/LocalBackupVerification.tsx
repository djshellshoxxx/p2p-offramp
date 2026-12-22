import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { parseBackupVerificationReceipt, type BackupVerificationReceipt } from '../../../../packages/schemas/index.ts';
import { LocalPolicyError, localPolicyCode, runBoundedImport } from '../content-policy/local-policy.ts';
import { messages as m } from './messages.ts';

export type Verify = (command: { type: 'backup.verify'; profileId: string; bytes: Uint8Array; passphrase: string }) =>
  Promise<BackupVerificationReceipt | string | null>;
interface Attempt { controller: AbortController; passphrase: string; dispatched: boolean; }

/** Both local fixtures mount this only for an unlocked session and provide a stable, profile-bound callback. */
export function LocalBackupVerification({ profileId, busy, verify }: { profileId: string; busy: boolean; verify: Verify }) {
  const id = useId(), form = useRef<HTMLFormElement>(null);
  const owner = useRef<{ profileId: string; verify: Verify; busy: boolean } | null>(null);
  const active = useRef<Attempt | null>(null);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<BackupVerificationReceipt | string | null>(null);
  const valid = /^[0-9a-f]{32}$/.test(profileId);
  function revoke() {
    const attempt = active.current;
    active.current = null;
    if (attempt) { attempt.passphrase = ''; attempt.controller.abort(); }
  }
  useLayoutEffect(() => {
    const element = form.current;
    owner.current = { profileId, verify, busy };
    element?.reset(); setWorking(false); setResult(null);
    return () => { owner.current = null; revoke(); element?.reset(); };
  }, [profileId, verify]);
  useLayoutEffect(() => {
    if (owner.current) owner.current.busy = busy;
    if (!busy) return;
    form.current?.reset(); setResult(null);
    // A competing operation invalidates the file read. Dispatching verification itself also makes the parent busy.
    if (!active.current?.dispatched) { revoke(); setWorking(false); }
  }, [busy]);

  function changed() {
    revoke(); setWorking(false); setResult(null);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const session = owner.current, element = event.currentTarget;
    if (active.current || !valid || busy || !session || session.busy || session.profileId !== profileId ||
        session.verify !== verify || element !== form.current) return;
    const file = (element.elements.namedItem('verification-file') as HTMLInputElement).files?.[0];
    const attempt = { controller: new AbortController(), dispatched: false,
      passphrase: (element.elements.namedItem('verification-passphrase') as HTMLInputElement).value };
    element.reset(); setResult(null);
    if (!file || !attempt.passphrase || attempt.passphrase.length > 1024) {
      attempt.passphrase = ''; setResult(file ? m.errors.INVALID_INPUT : m.backupVerifyFileRequired); return;
    }
    active.current = attempt; setWorking(true);
    const current = () => owner.current === session && active.current === attempt && !attempt.controller.signal.aborted;
    try {
      // The bounded importer wipes the file buffer on abort and again when its consumer settles.
      const response = await runBoundedImport('verify-backup', file, attempt.controller.signal, bytes => {
        if (!current() || session.busy) throw new LocalPolicyError('CANCELLED');
        if (!bytes.length) throw new LocalPolicyError('INVALID_INPUT');
        attempt.dispatched = true;
        try { return verify({ type: 'backup.verify', profileId, bytes, passphrase: attempt.passphrase }); }
        finally { attempt.passphrase = ''; }
      });
      if (!current()) return;
      if (response === null || typeof response === 'string') {
        if (response === 'BACKUP_MISMATCH') setResult(m.backupVerifyMismatch);
        else if (response === 'AUTHENTICATION_FAILED') setResult(m.errors.AUTHENTICATION_FAILED);
        else if (response === 'INVALID_INPUT') setResult(m.errors.INVALID_INPUT);
        else if (response === 'BUSY') setResult(m.errors.BUSY);
        else setResult(m.errors.PROTOCOL_ERROR);
        return;
      }
      const receipt = parseBackupVerificationReceipt(response);
      if (current()) setResult(receipt.profileId === profileId ? receipt : m.backupVerifyMismatch);
    } catch (error) {
      if (!current()) return;
      const code = localPolicyCode(error);
      setResult(code === 'LOCAL_LIMIT_REACHED' ? m.errors.BUSY : code === 'LIMIT_EXCEEDED' ? m.restoreFileHelp :
        code === 'INVALID_INPUT' ? m.errors.INVALID_INPUT : m.errors.PROTOCOL_ERROR);
    } finally {
      attempt.passphrase = '';
      if (current()) { active.current = null; setWorking(false); }
    }
  }
  const blocked = busy || working || !valid;
  return <section className="panel">
    <h2 id={id + '-title'}>{m.backupVerifyTitle}</h2>
    <p className="helper" id={id + '-scope'}>{m.backupVerifyScope}</p>
    <form ref={form} onSubmit={submit} noValidate autoComplete="off" aria-labelledby={id + '-title'} aria-describedby={id + '-scope'} aria-busy={working}>
      <label htmlFor={id + '-file'}>{m.backupVerifyFile}</label>
      <input id={id + '-file'} name="verification-file" type="file" required disabled={blocked} onChange={changed}
        accept=".json,.backup,application/json,application/octet-stream" aria-describedby={id + '-limit'} />
      <p className="helper" id={id + '-limit'}>{m.restoreFileHelp}</p>
      <label htmlFor={id + '-passphrase'}>{m.backupVerifyPassphrase}</label>
      <input id={id + '-passphrase'} name="verification-passphrase" type="password" autoComplete="off" maxLength={1024}
        required disabled={blocked} onChange={changed} />
      <div className="actions">
        <button className="primary" type="submit" disabled={blocked}>{m.backupVerify}</button>
        {working && <button type="button" onClick={() => {
          changed(); form.current?.reset(); setResult(m.backupVerifyCancelled);
        }}>{m.backupVerifyCancel}</button>}
      </div>
    </form>
    {working && <p role="status">{m.backupVerifying}</p>}
    {result === m.backupVerifyCancelled ? <p role="status">{result}</p> : !blocked && result && (typeof result === 'string' ? <p className="notice error" role="alert">{result}</p>
      : <div className="notice" role="status" data-testid="local-backup-verification-result">
        <p>{m.backupVerified(result.profileId, result.revision)}</p>
        <dl><dt>{m.backupVerifyFileDigest}</dt><dd><code><bdi dir="ltr">{result.backupSha256}</bdi></code></dd></dl>
      </div>)}
  </section>;
}
