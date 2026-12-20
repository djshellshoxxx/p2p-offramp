import { useState } from 'react';
import { messages as m } from '../ui/messages.ts';
import type { LocalnetCommand, LocalnetResult } from './protocol.ts';

/** Export a single encrypted profile without opening a private session or contacting a relay. */
export function LockedBackup({ profiles, busy, send }: {
  profiles: readonly string[]; busy: boolean; send: (command: LocalnetCommand) => Promise<LocalnetResult | undefined>;
}) {
  const [profile, setProfile] = useState(''), [consent, setConsent] = useState(false);
  const [notice, setNotice] = useState('');
  const eligible = !busy && consent && profiles.includes(profile);
  async function download() {
    if (!eligible) return;
    setConsent(false); setNotice('');
    const result = await send({ type: 'backup.exportLocked', profileId: profile, uncheckedAcknowledged: true });
    if (!result?.ok || !result.backupBytes || result.backupAuthentication !== 'not-checked') return;
    try {
      const bytes = Uint8Array.from(result.backupBytes);
      const link = document.createElement('a');
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      try {
        link.href = url; link.download = 'p2p-offramp-profile.backup.json';
        document.body.append(link); link.click();
        setNotice(m.exported);
      } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    } catch { setNotice('The browser could not prepare this download. Keep the original profile.'); }
  }
  return <details className="panel">
    <summary>Export a locked profile</summary>
    <p>{m.backupHelp}</p>
    <p className="warning"><strong>{m.unchecked}</strong> {m.uncheckedHelp}</p>
    <label htmlFor="locked-export-profile">Profile to export</label>
    <select id="locked-export-profile" disabled={busy} value={profile}
      onChange={event => { setProfile(event.target.value); setConsent(false); setNotice(''); }}>
      <option value="">Choose a profile</option>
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
