import { useState } from 'react';
import { messages as m } from './messages.ts';

type LockedExport = { readonly type: 'backup.exportLocked'; readonly profileId: string; readonly uncheckedAcknowledged: true };
type ExportResult = { readonly ok: boolean; readonly backupBytes?: Uint8Array; readonly backupAuthentication?: 'not-checked' };

/** The browser controls saving. An emitted download cannot authenticate the file. */
export function downloadEncryptedBackup(input: Uint8Array): string {
  try {
    const bytes = Uint8Array.from(input);
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    try {
      link.href = url; link.download = 'p2p-offramp-profile.backup.json';
      document.body.append(link); link.click();
      return m.exported;
    } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  } catch { return m.lockedExportFailed; }
}

/** Export one encrypted profile without opening a private session or contacting a relay. */
export function LockedBackup({ profiles, busy, send }: {
  profiles: readonly string[]; busy: boolean; send: (command: LockedExport) => Promise<ExportResult | undefined>;
}) {
  const [profile, setProfile] = useState(''), [consent, setConsent] = useState(false);
  const [notice, setNotice] = useState('');
  const eligible = !busy && consent && profiles.includes(profile);
  async function download() {
    if (!eligible) return;
    setConsent(false); setNotice('');
    const result = await send({ type: 'backup.exportLocked', profileId: profile, uncheckedAcknowledged: true });
    if (!result?.ok || !result.backupBytes || result.backupAuthentication !== 'not-checked') return;
    setNotice(downloadEncryptedBackup(result.backupBytes));
  }
  return <details className="panel">
    <summary>{m.lockedExportTitle}</summary>
    <p>{m.backupHelp}</p>
    <p className="warning"><strong>{m.unchecked}</strong> {m.uncheckedHelp}</p>
    <label htmlFor="locked-export-profile">{m.lockedExportProfile}</label>
    <select id="locked-export-profile" disabled={busy} value={profile}
      onChange={event => { setProfile(event.target.value); setConsent(false); setNotice(''); }}>
      <option value="">{m.lockedExportChoose}</option>
      {profiles.map(id => <option key={id} value={id}>{id}</option>)}
    </select>
    <label className="checkbox-label">
      <input type="checkbox" checked={consent} disabled={busy || !profiles.includes(profile)}
        onChange={event => setConsent(event.target.checked)} />{m.consent}
    </label>
    <button disabled={!eligible} onClick={() => { void download(); }}>{m.export}</button>
    {notice && <p role="status">{notice}</p>}
  </details>;
}
