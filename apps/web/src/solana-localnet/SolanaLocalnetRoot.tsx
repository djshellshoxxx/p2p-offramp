import { useCallback, useEffect, useRef, useState } from 'react';
import { MAX_BACKUP_BYTES } from '../../../../packages/schemas/index.ts';
import { SOLANA_LOCALNET_BANNER, parseSolanaLocalnetConfig } from './config.ts';
import { LockedBackup } from '../ui/LockedBackup.tsx';
import { LocalBackupVerification, type Verify } from '../ui/LocalBackupVerification.tsx';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../ui/local-restore-outcome.ts';
import { createSolanaRecoveryClient } from './client.ts';
import { discoverSolanaWallets, type DiscoveredSolanaWallet } from './discovery.ts';
import type { ComposedSolanaProposal } from './proposal-composer.ts';
import type { RecoveryAction, SolanaBrowserClient, SolanaCommand, SolanaRebuild, SolanaSnapshot, SolanaTradeView } from './protocol.ts';
import './solana-localnet.css';

function download(bytes: Uint8Array, name = 'solana-recovery-encrypted.backup', type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const EMPTY_DRAFT = { seller: '', buyer: '', amountBaseUnits: '', fiatCurrency: '', fiatMinorUnits: '', fiatScale: '2',
  acceptWindowSeconds: '3600', escrowWindowSeconds: '86400', paymentInstructions: '' };
export function SolanaLocalnetRoot() {
  const client = useRef<SolanaBrowserClient | null>(null), observedProfile = useRef<string | null>(null);
  const active = useRef(true), commandEpoch = useRef(0), pendingRequest = useRef(false), inputEpoch = useRef(0);
  const backupInput = useRef<HTMLInputElement | null>(null), backupBytes = useRef<Uint8Array | null>(null);
  const [wallets, setWallets] = useState<readonly DiscoveredSolanaWallet[]>([]), [choice, setChoice] = useState('');
  const [snapshot, setSnapshot] = useState<SolanaSnapshot | null>(null), [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [passphrase, setPassphrase] = useState(''), [profile, setProfile] = useState('');
  const [proposal, setProposal] = useState(''), [recovery, setRecovery] = useState(''), [role, setRole] = useState<'seller' | 'buyer'>('seller');
  const [backup, setBackup] = useState<Uint8Array | null>(null), [sourcePass, setSourcePass] = useState(''), [newPass, setNewPass] = useState('');
  const [draft, setDraft] = useState(EMPTY_DRAFT), [composed, setComposed] = useState<ComposedSolanaProposal | null>(null);
  const walletScope = useRef<string | null>(null);
  const [riskChecks, setRiskChecks] = useState<Record<string, boolean>>({});
  const [received, setReceived] = useState<Record<string, boolean>>({}), [topUp, setTopUp] = useState<Record<string, string>>({});
  const busy = pending || snapshot?.phase === 'working', open = !!snapshot?.profileId;
  const exportOnly = client.current?.exportOnly === true, privateControls = !!client.current && !exportOnly;
  const clearPrivate = () => {
    inputEpoch.current++; backupBytes.current?.fill(0); backupBytes.current = null;
    if (backupInput.current) backupInput.current.value = '';
    setPassphrase(''); setSourcePass(''); setNewPass(''); setRiskChecks({}); setReceived({}); setProposal(''); setDraft(EMPTY_DRAFT); setComposed(null); setRecovery(''); setRole('seller'); setBackup(null); setTopUp({});
  };
  async function request(command: SolanaCommand) {
    const owned = client.current, interrupts = command.type === 'profile.lock' || command.type === 'review.cancel';
    if (!active.current || !owned || pendingRequest.current && !interrupts) {
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      return null;
    }
    const generation = ++commandEpoch.current, profileId = owned.snapshot()?.profileId;
    pendingRequest.current = true; setPending(true); setError(null);
    try {
      const response = owned.request(command);
      // postMessage has synchronously cloned the payload; the document retains no submitted bytes.
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      const result = await response;
      if (!active.current || generation !== commandEpoch.current || client.current !== owned) return null;
      if ((command.type === 'funding.proposal.import' || command.type === 'funding.proposal.compose') && (!profileId || result.snapshot.profileId !== profileId || owned.snapshot()?.profileId !== profileId)) return null;
      if (!result.ok) {
        if (command.type !== 'backup.verify' || !result.snapshot.profileId)
          setError(command.type === 'backup.restore' ? localRestoreRefusal(result.code) ?? result.code : result.code);
      } else if (command.type === 'backup.export' && result.backupBytes) download(result.backupBytes);
      else if (command.type === 'recovery.export' && result.recoveryJson && profileId &&
        result.snapshot.profileId === profileId && owned.snapshot()?.profileId === profileId) {
        download(new TextEncoder().encode(result.recoveryJson), `solana-escrow-${command.tradeId}.recovery.json`, 'application/json');
      }
      return result;
    } catch { if (active.current && generation === commandEpoch.current) setError('UNAVAILABLE'); return null; }
    finally {
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      if (active.current && generation === commandEpoch.current) { pendingRequest.current = false; setPending(false); }
    }
  }
  const verificationProfile = snapshot?.profileId;
  const verifyBackup = useCallback<Verify>(async command => {
    const owner = client.current;
    if (!owner || verificationProfile !== command.profileId || owner.snapshot()?.profileId !== command.profileId) return null;
    const result = await request(command);
    if (!result || owner !== client.current || owner.snapshot()?.profileId !== command.profileId) return null;
    return result.ok ? result.backupVerification ?? null : result.code;
  }, [verificationProfile]);
  async function readBackup(file: File | undefined) {
    const generation = ++inputEpoch.current, owned = client.current;
    backupBytes.current?.fill(0); backupBytes.current = null; setBackup(null);
    const current = () => active.current && generation === inputEpoch.current && client.current === owned &&
      !pendingRequest.current && owned?.snapshot()?.profileId === null && owned.snapshot()?.phase !== 'working';
    if (!current()) return;
    if (!file || !file.size || file.size > MAX_BACKUP_BYTES) { setError('BACKUP_TOO_LARGE'); return; }
    let bytes: Uint8Array | null = null;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      if (!current()) return;
      if (bytes.byteLength !== file.size || bytes.byteLength > MAX_BACKUP_BYTES) { setError('BACKUP_TOO_LARGE'); return; }
      backupBytes.current = bytes; setBackup(bytes); bytes = null;
    } catch { if (current()) setError('UNAVAILABLE'); }
    finally { bytes?.fill(0); }
  }
  useEffect(() => {
    active.current = true;
    const stop = discoverSolanaWallets(setWallets);
    const hide = () => { if (document.hidden) { clearPrivate(); void request({ type: 'profile.lock' }); } };
    document.addEventListener('visibilitychange', hide);
    return () => { active.current = false; commandEpoch.current++; clearPrivate(); stop(); document.removeEventListener('visibilitychange', hide); client.current?.dispose(); client.current = null; };
  }, []);
  async function selectWallet(lockedOnly = false) {
    if (client.current) return;
    const selected = wallets.find(w => String(w.id) === choice);
    if (!lockedOnly && !selected) { setError('Select a Wallet Standard wallet.'); return; }
    try {
      const config = await parseSolanaLocalnetConfig(__P2P_SOLANA_LOCALNET_CONFIG__);
      if (!active.current || client.current) return;
      const created = createSolanaRecoveryClient(config, lockedOnly ? null : selected!.wallet); client.current = created;
      created.subscribe(next => { if (active.current && client.current === created) {
        if (next.profileId === null || next.profileId !== observedProfile.current) clearPrivate();
        const scope = next.wallet ? next.wallet.tradeId + ':' + next.wallet.address : null;
        if (scope !== walletScope.current) { setReceived({}); setRiskChecks({}); }
        walletScope.current = scope; observedProfile.current = next.profileId; setSnapshot(next);
      } });
      await request({ type: 'status' });
    } catch { setError(lockedOnly ? 'Locked backup export is unavailable.' :
      'This wallet does not support localnet sign-only transactions and change notifications.'); }
  }
  async function prepare(trade: SolanaTradeView, action: RecoveryAction, rebuildOf?: SolanaRebuild) {
    const confirmed = received[trade.id] === true; setReceived({});
    await request({ type: 'review.prepare', tradeId: trade.id, action,
      ...(action === 'release' ? { fiatReceiptConfirmed: confirmed } : {}),
      ...(action === 'payout' ? { maxRentTopUpLamports: topUp[trade.id] ?? '0' } : {}),
      ...(rebuildOf ? { rebuildOf } : {}) });
  }
  async function compose() {
    if (pendingRequest.current) return;
    setComposed(null);
    const result = await request({ type: 'funding.proposal.compose', ...draft, fiatScale: Number(draft.fiatScale) });
    if (!result?.ok || !result.composedProposal) return;
    setComposed(result.composedProposal); setProposal(result.composedProposal.proposalJson); setDraft(EMPTY_DRAFT);
  }
  const draftInput = (name: keyof typeof EMPTY_DRAFT, label: string, maxLength: number, numeric = false) => <div className="solana-field">
    <label htmlFor={'solana-compose-' + name}>{label}</label>
    <input id={'solana-compose-' + name} value={draft[name]} maxLength={maxLength} inputMode={numeric ? 'numeric' : 'text'} autoComplete="off"
      spellCheck={false} disabled={blocked} onChange={event => setDraft({ ...draft, [name]: event.target.value })} /></div>;
  const message = error ?? snapshot?.error;
  const migration = snapshot?.migrationReview;
  const blocked = busy || !!migration;
  function manualRisk(termsHash: string, role: 'seller' | 'buyer', acknowledged: boolean) {
    const key = role + ':' + termsHash + ':';
    const withholding = riskChecks[key + 'withholding'] === true;
    const reversal = riskChecks[key + 'reversal'] === true;
    const deadline = riskChecks[key + 'deadline'] === true;
    const check = (name: string, label: string) => <label className="solana-check">
      <input type="checkbox" checked={riskChecks[key + name] === true} disabled={blocked || !!snapshot?.review}
        onChange={event => setRiskChecks({ ...riskChecks, [key + name]: event.target.checked })} />{label}
    </label>;
    return <div className="solana-risk" data-manual-risk={acknowledged ? 'acknowledged' : 'required'}>
      <h3>Manual settlement risks for the {role}</h3>
      <p>The seller funds SOL. The buyer sends fiat outside escrow and may lose it if the seller withholds release.
        No operator can force release or return the fiat.</p>
      <p>Only the seller can release before expiry. The seller must independently check the correct fiat amount,
        beneficiary and payment status. A payment may still be reversed after apparent receipt.</p>
      <p>At expiry anyone can refund an undecided escrow to the original seller only. After a decision,
        a separate payout transfers the SOL to the fixed recipient.</p>
      {acknowledged ? <p>Risks acknowledged for these terms. This does not verify payment or peer acceptance.</p> :
        <fieldset><legend>Before connecting a wallet, acknowledge each risk for these terms</legend>
          {check('withholding', 'I understand the buyer can lose fiat if the seller withholds release.')}
          {check('reversal', 'I understand fiat payments can be reversed after receipt.')}
          {check('deadline', 'I understand the seller alone can release before expiry and refunds go only to the seller.')}
          <div className="solana-actions">
            <button disabled={blocked || !!snapshot?.review || !withholding || !reversal || !deadline}
              onClick={() => {
                if (pendingRequest.current || !withholding || !reversal || !deadline) return;
                setRiskChecks({});
                void request({ type: 'manualRisk.acknowledge', acknowledgement: { termsHash, role,
                  disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: withholding,
                  railReversibilityAcknowledged: reversal, deadlineRiskAcknowledged: deadline } });
              }}>Acknowledge settlement risks</button>
            <button disabled={blocked} onClick={() => setRiskChecks({})}>Decline and stay read-only</button>
          </div>
        </fieldset>}
    </div>;
  }
  function journal(tradeId: string, version: 1 | 2 | null) {
    if (!version) return null;
    return <div data-journal-version={version}>
      <p>Encrypted transaction journal v{version}</p>
      {version === 1 && !migration && <button disabled={busy || !!snapshot?.review}
        onClick={() => void request({ type: 'journal.migration.prepare', tradeId })}>Review journal upgrade</button>}
      {migration?.binding.tradeId === tradeId && <div data-migration-id={migration.id}>
        <h3>Upgrade this journal from v1 to v2</h3>
        <p>Network <code>{migration.binding.networkId}</code>, deployment <code>{migration.binding.deploymentId}</code>,
          trade <code>{tradeId}</code>. Revision {migration.revision}, {migration.recordCount} records.</p>
        <p>Older readers cannot open this journal after upgrade. Export an encrypted backup before confirming.
          This local change keeps every record. At the 32-record limit, a new transaction may replace an older
          cancellation from this profile with no stored signature. Signed and restored records stay protected.</p>
        <p>Upgrading does not sign or send a transaction.</p>
        <div className="solana-actions">
          <button disabled={busy} onClick={() => void request({ type: 'backup.export' })}>Back up before upgrade</button>
          <button disabled={busy} onClick={() => void request({ type: 'journal.migration.confirm', reviewId: migration.id })}>Confirm journal upgrade</button>
          <button disabled={busy} onClick={() => void request({ type: 'journal.migration.cancel', reviewId: migration.id })}>Cancel journal upgrade</button>
        </div>
      </div>}
    </div>;
  }
  return <main className="solana-recovery" aria-busy={busy} data-release-enabled="0" data-profile-id={snapshot?.profileId ?? ''}
    data-phase={snapshot?.phase ?? 'locked'} data-wallet-account={snapshot?.wallet?.address ?? ''} data-wallet-trade={snapshot?.wallet?.tradeId ?? ''}>
    <header><p className="solana-banner">{SOLANA_LOCALNET_BANNER}</p><h1>Local Solana proposals and recovery</h1>
      <p>Save fixed seller proposals, explicitly review native SOL funding, or import the original recovery document for finalized escrow settlement.</p></header>
    {!client.current && <section><h2>Choose your wallet</h2><div className="solana-field"><label htmlFor="solana-wallet-choice">Wallet Standard wallet</label><select id="solana-wallet-choice" value={choice} onChange={e => setChoice(e.target.value)}>
      <option value="">Select wallet</option>{wallets.map(w => <option key={w.id} value={String(w.id)}>{w.name}</option>)}</select></div>
      <p>Wallet names are unverified. Choosing a wallet does not connect it or request an account. Each connection asks separately after you review the local cluster.</p>
      <button type="button" onClick={() => void selectWallet()}>Use selected wallet</button>
      {!wallets.length && <p>No compatible wallet has registered with this page.</p>}
      <button type="button" onClick={() => void selectWallet(true)}>Export a locked backup without a wallet</button></section>}
    {exportOnly && <section><h2>Locked backup export</h2>
      <p>Only encrypted copies of profiles stored in this browser are available here. Choose a wallet to open or restore a profile.</p>
      {!busy && !snapshot?.profileIds.length && !message && <p>No local profiles found.</p>}
      <button disabled={busy} onClick={() => {
        if (pendingRequest.current || !client.current?.exportOnly) return;
        const previous = client.current; client.current = null; previous.dispose();
        setSnapshot(null); setError(null); clearPrivate();
      }}>Return to wallet selection</button>
    </section>}
    {!open && !!snapshot?.profileIds.length && <LockedBackup profiles={snapshot.profileIds} busy={busy}
      send={async command => (await request(command)) ?? undefined} />}
    {privateControls && <section><h2>Your encrypted recovery profile</h2>
      {!open ? <><div className="solana-field"><label htmlFor="solana-profile-choice">Profile</label><select id="solana-profile-choice" disabled={busy} value={profile} onChange={e => setProfile(e.target.value)}><option value="">Choose an existing profile</option>
        {snapshot?.profileIds.map(id => <option key={id} value={id}>{id}</option>)}</select></div>
        <label>Profile passphrase<input type="password" disabled={busy} value={passphrase} autoComplete="off" onChange={e => setPassphrase(e.target.value)} /></label>
        <div className="solana-actions"><button disabled={busy || !passphrase} onClick={() => { const p = passphrase; clearPrivate(); void request({ type: 'profile.create', passphrase: p }); }}>Create recovery profile</button>
          <button disabled={busy || !profile || !passphrase} onClick={() => { const p = passphrase; clearPrivate(); void request({ type: 'profile.unlock', profileId: profile, passphrase: p }); }}>Unlock recovery profile</button>
          <button disabled={busy || !!snapshot?.restoreUncertain} onClick={() => {
            // Selection is not connection: a locked document may retire this binding before any account request.
            const previous = client.current;
            // Disposing the Worker drops its in-memory restore hold, so an unresolved add keeps this binding.
            if (pendingRequest.current || !previous || previous.exportOnly || previous.snapshot()?.profileId !== null || previous.snapshot()?.restoreUncertain) return;
            commandEpoch.current++; client.current = null; previous.dispose(); walletScope.current = null; observedProfile.current = null;
            setSnapshot(null); setError(null); setChoice(''); clearPrivate();
          }}>Choose a different wallet</button></div></>
        : <><p>Profile: <code>{snapshot?.profileId}</code></p>{snapshot?.wallet && <p>Connected wallet: <code>{snapshot.wallet.address}</code></p>}<div className="solana-actions"><button onClick={() => { clearPrivate(); void request({ type: 'profile.lock' }); }}>Lock profile</button>
          <button disabled={busy} onClick={() => void request({ type: 'backup.export' })}>Export encrypted backup</button>
          <button disabled={blocked} onClick={() => void request({ type: 'refresh' })}>Refresh finalized state</button></div></>}
    </section>}
    {privateControls && verificationProfile && <LocalBackupVerification key={verificationProfile}
      profileId={verificationProfile} busy={blocked || !!snapshot?.review} verify={verifyBackup} />}
    {privateControls && !open && snapshot?.restoredProfileId && <p role="status">Backup saved as profile <code>{snapshot.restoredProfileId}</code>.
      It is locked. Choose this profile and unlock it with the new passphrase before importing the file again.</p>}
    {privateControls && !open && snapshot?.restoreUncertain && <div role="alert"><p>{LOCAL_RESTORE_UNCERTAIN}</p>
      <button disabled={busy} onClick={() => void request({ type: 'status' })}>Recheck stored profiles</button></div>}
    {privateControls && !open && <section><h2>Restore an encrypted backup</h2>
      <label>Encrypted backup<input ref={backupInput} type="file" disabled={busy} onChange={e => readBackup(e.target.files?.[0])} /></label>
      <label>Backup passphrase<input type="password" disabled={busy} value={sourcePass} autoComplete="off" onChange={e => setSourcePass(e.target.value)} /></label>
      <label>New profile passphrase<input type="password" disabled={busy} value={newPass} autoComplete="off" onChange={e => setNewPass(e.target.value)} /></label>
      <button disabled={busy || !backup || !sourcePass || !newPass || !!snapshot?.restoreUncertain} onClick={() => { if (!backup || pendingRequest.current) return; const bytes = backup, s = sourcePass, d = newPass; backupBytes.current = null; clearPrivate(); void request({ type: 'backup.restore', bytes, sourcePassphrase: s, destinationPassphrase: d }); }}>Restore with a fresh key</button>
      <p>Restored transactions are reconciled with finalized chain state. They are never resent automatically.</p>
    </section>}
    {open && <section><h2>Compose a seller funding proposal</h2>
      <p>Fill in native SOL terms for this local validator. Composing does not sign, send, save or establish peer acceptance.
        Deadlines count from the finalized chain time, not this device's clock.</p>
      {draftInput('seller', 'Seller address (your wallet, checked when you connect)', 44)}
      {draftInput('buyer', 'Buyer address', 44)}
      {draftInput('amountBaseUnits', 'Principal in lamports (1 SOL = 1000000000 lamports)', 20, true)}
      {draftInput('fiatCurrency', 'Fiat currency code (three capital letters)', 3)}
      {draftInput('fiatMinorUnits', 'Fiat amount in minor units (12500 with 2 decimal places is 125.00)', 39, true)}
      <div className="solana-field"><label htmlFor="solana-compose-fiatScale">Fiat decimal places</label><select id="solana-compose-fiatScale" value={draft.fiatScale} disabled={blocked} onChange={event => setDraft({ ...draft, fiatScale: event.target.value })}>
        {['0', '1', '2', '3', '4', '5', '6'].map(scale => <option key={scale} value={scale}>{scale}</option>)}</select></div>
      {draftInput('acceptWindowSeconds', 'Time left to fund, in seconds', 6, true)}
      {draftInput('escrowWindowSeconds', 'Time until escrow expiry, in seconds (at least 1800 plus the submit margin, at most 604800)', 6, true)}
      <div className="solana-field"><label htmlFor="solana-compose-paymentInstructions">Private payment instructions</label><textarea id="solana-compose-paymentInstructions" rows={4} value={draft.paymentInstructions} maxLength={4096} spellCheck={false} disabled={blocked} onChange={event => setDraft({ ...draft, paymentInstructions: event.target.value })} /></div>
      <button disabled={blocked || Object.values(draft).some(entry => !entry)} onClick={() => void compose()}>Compose proposal</button>
      {composed && <div data-composed-terms={composed.termsHash}>
        <p>Composed terms SHA-256: <code>{composed.termsHash}</code>. The proposal JSON is copied to the form below. Composing did not save it.</p>
        <p>The private agreement holds the fiat amount and payment instructions in plain text. This app does not keep it, and it cannot be
          rebuilt from the proposal. Download it now, keep a copy, and share it only with the buyer over a private channel.</p>
        <div className="solana-actions">
          <button onClick={() => download(new TextEncoder().encode(composed.privateAgreementJson), `solana-private-agreement-${composed.termsHash}.json`, 'application/json')}>Download private agreement JSON</button>
          <button onClick={() => download(new TextEncoder().encode(composed.proposalJson), `solana-funding-proposal-${composed.termsHash}.json`, 'application/json')}>Download proposal JSON</button>
        </div></div>}
    </section>}
    {open && <section><h2>Save a seller funding proposal</h2>
      <p>Paste the complete proposal JSON for this local validator. Saving retains the fixed terms in your encrypted profile. Peer acceptance has not been established, and saving does not prepare or send a transaction.</p>
      <div className="solana-field"><label htmlFor="solana-funding-proposal-json">Funding proposal JSON</label><textarea id="solana-funding-proposal-json" rows={5} value={proposal} maxLength={4096} disabled={blocked} onChange={e => setProposal(e.target.value)} /></div>
      <button disabled={blocked || !proposal} onClick={() => { if (pendingRequest.current) return; const text = proposal; setProposal(''); void request({ type: 'funding.proposal.import', text }); }}>Save seller funding proposal</button>
      <p>Retained trade bindings: {snapshot?.tradeCapacity.used} of {snapshot?.tradeCapacity.limit}. Existing recovery remains available when a restored profile exceeds this admission limit.</p>
    </section>}
    {snapshot?.proposals.map(proposal => <section key={proposal.id} data-proposal-id={proposal.id} data-binding-status={proposal.bindingStatus}
      data-proposal-state={proposal.state} data-wallet-connected={String(proposal.walletConnected)}>
      <h2>Saved proposal</h2><p>Peer acceptance has not been established. Saving these terms does not prepare or send a transaction.</p>
      <p>Finalized escrow observation: {proposal.state}. Chain time: {proposal.chainTimeSeconds ?? 'Unavailable'}.</p>
      {proposal.restored && <p>Original provenance preserved after restore</p>}
      {proposal.bindingStatus === 'configuration-mismatch' && <p>Saved with a different local configuration</p>}
      {proposal.bindingStatus === 'unsupported' && <p>These terms are unsupported by this build</p>}
      {proposal.escrowConflict && <p>Another retained binding uses this escrow</p>}
      {proposal.recoveryRetained && <p>A recovery document is retained; use its settlement section</p>}
      <dl><dt>Terms SHA-256</dt><dd>{proposal.binding.tradeId}</dd><dt>Local network</dt><dd>{proposal.binding.networkId}</dd>
        <dt>Deployment</dt><dd>{proposal.binding.deploymentId}</dd><dt>Escrow</dt><dd>{proposal.escrow ?? 'Unavailable under this configuration'}</dd>
        {[
          ['Network genesis', proposal.terms.genesisHash], ['Wallet chain', 'solana:localnet'], ['Immutable program', proposal.terms.programId], ['Order ID', proposal.terms.orderId],
          ['Seller', proposal.terms.seller], ['Buyer', proposal.terms.buyer], ['Asset', 'Native SOL'], ['Mint', 'None'], ['Token program', 'None'],
          ['Private agreement SHA-256', proposal.terms.privateAgreementHash], ['Capabilities SHA-256', proposal.terms.capabilitiesHash],
          ['Seller nonce', proposal.terms.sellerNonce], ['Revision', proposal.terms.revision], ['Principal (lamports)', proposal.terms.amountBaseUnits],
          ['Acceptance deadline (chain seconds)', proposal.terms.acceptBeforeSeconds], ['Escrow expiry (chain seconds)', proposal.terms.escrowExpirySeconds],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {proposal.bindingStatus === 'available' && !proposal.recoveryRetained && !proposal.escrowConflict &&
        manualRisk(proposal.binding.tradeId, 'seller', proposal.manualRiskAcknowledged)}
      {proposal.bindingStatus === 'available' && !proposal.recoveryRetained && !proposal.escrowConflict && <div className="solana-actions">
        <button disabled={blocked || !proposal.manualRiskAcknowledged} onClick={() => void request({ type: 'funding.wallet.connect', proposalId: proposal.id })}>Connect seller wallet</button>
        <button disabled={blocked || !proposal.manualRiskAcknowledged || !proposal.walletConnected || proposal.state !== 'absent' ||
          proposal.intents.some(intent => !['finalized', 'failed', 'dropped', 'cancelled'].includes(intent.state)) ||
          proposal.intents.some(intent => intent.action === 'fund' && intent.state === 'dropped' && !proposal.intents.some(next => next.replacementOf === intent.id))}
          onClick={() => void request({ type: 'funding.prepare', proposalId: proposal.id })}>Review funding</button>
      </div>}
      {proposal.bindingStatus === 'available' && !proposal.recoveryRetained && !proposal.escrowConflict &&
        journal(proposal.binding.tradeId, proposal.journalVersion)}
      <ul>{proposal.intents.map(intent => <li key={intent.id}>{intent.action}: {intent.state} {intent.signature && <code>{intent.signature}</code>}
        {intent.action === 'fund' && intent.state === 'dropped' && !proposal.intents.some(next => next.replacementOf === intent.id) &&
          proposal.bindingStatus === 'available' && !proposal.recoveryRetained && !proposal.escrowConflict &&
          <button disabled={blocked || !proposal.manualRiskAcknowledged || !proposal.walletConnected || proposal.state !== 'absent' ||
            proposal.intents.some(record => !['finalized', 'failed', 'dropped', 'cancelled'].includes(record.state))}
            onClick={() => void request({ type: 'funding.prepare', proposalId: proposal.id, rebuildOf: intent.identity ?? intent.id })}>Review new funding after this definitive drop</button>}
      </li>)}</ul>
    </section>)}
    {open && <section><h2>Import the original recovery document</h2>
      <div className="solana-field"><label htmlFor="solana-recovery-json">Recovery JSON</label><textarea id="solana-recovery-json" rows={5} value={recovery} maxLength={16384} onChange={e => setRecovery(e.target.value)} /></div>
      <div className="solana-field"><label htmlFor="solana-recovery-role">Your role</label><select id="solana-recovery-role" value={role} onChange={e => setRole(e.target.value as 'seller' | 'buyer')}><option value="seller">Seller</option><option value="buyer">Buyer</option></select></div>
      <button disabled={blocked || !recovery} onClick={() => void request({ type: 'recovery.import', text: recovery, role })}>Verify and save recovery document</button>
      <p>The document must name this local validator and the original immutable program. The escrow must already be funded.</p>
    </section>}
    {snapshot?.trades.map(trade => <section key={trade.id} data-trade-id={trade.id} data-chain-state={trade.state} data-paid-out={String(trade.paidOut)}>
      <h2>Escrow settlement</h2><dl><dt>Local network</dt><dd>{trade.networkId}</dd><dt>Network genesis</dt><dd>{trade.genesisHash}</dd>
        <dt>Wallet chain</dt><dd>{trade.walletChain}</dd><dt>Escrow</dt><dd>{trade.escrow}</dd><dt>Terms SHA-256</dt><dd>{trade.id}</dd><dt>Principal</dt><dd>{trade.amountBaseUnits} lamports</dd>
        <dt>Seller</dt><dd>{trade.seller}</dd><dt>Buyer</dt><dd>{trade.buyer}</dd><dt>Finalized state</dt><dd>{trade.state}{trade.paidOut ? ' · paid out' : ''}</dd>
        <dt>Finalized chain time</dt><dd>{trade.chainTimeSeconds ?? 'Unavailable'}</dd><dt>Deadline</dt><dd>{trade.deadlineSeconds}</dd></dl>
      {trade.restored && <p>Recovered into this fresh profile. Original transaction provenance is preserved.</p>}
      <button disabled={blocked} onClick={() => void request({ type: 'recovery.export', tradeId: trade.id })}>Export public recovery JSON</button>
      <p>Public file: original trade terms, wallet addresses and deployment identity. Keep an encrypted backup for your private profile and transaction journal.</p>
      {manualRisk(trade.id, trade.role, trade.manualRiskAcknowledged)}
      <button disabled={blocked || !trade.manualRiskAcknowledged} onClick={() => void request({ type: 'wallet.connect', tradeId: trade.id })}>Connect {trade.role} wallet</button>
      {trade.role === 'seller' && <label className="solana-check"><input type="checkbox" disabled={blocked || !trade.manualRiskAcknowledged || snapshot.wallet?.tradeId !== trade.id} checked={received[trade.id] === true} onChange={e => setReceived({ ...received, [trade.id]: e.target.checked })} />I checked my bank account and received the agreed fiat payment.</label>}
      <div className="solana-actions"><button disabled={blocked || !trade.manualRiskAcknowledged || !trade.canRelease || !received[trade.id]} onClick={() => void prepare(trade, 'release')}>Review release</button>
        <button disabled={blocked || !trade.manualRiskAcknowledged || !trade.canRefund} onClick={() => void prepare(trade, 'refund')}>Review refund</button>
        <button disabled={blocked || !trade.manualRiskAcknowledged || !trade.canPayout} onClick={() => void prepare(trade, 'payout')}>Review separate payout</button></div>
      {trade.rentTopUpLamports !== null && <label>Maximum rent top-up (lamports; required: {trade.rentTopUpLamports})<input value={topUp[trade.id] ?? '0'} inputMode="numeric" onChange={e => setTopUp({ ...topUp, [trade.id]: e.target.value })} /></label>}
      {trade.payoutBlockedBy.length > 0 && <p>Payout condition: {trade.payoutBlockedBy.join(', ')}</p>}
      {journal(trade.id, trade.journalVersion)}
      <ul>{trade.intents.map(intent => <li key={intent.id}>{intent.action}: {intent.state} {intent.signature && <code>{intent.signature}</code>}
        {intent.canRebuild === true && intent.state === 'dropped' && ['release', 'refund', 'payout'].includes(intent.action) && <button disabled={blocked || !trade.manualRiskAcknowledged || (intent.action === 'release' && !received[trade.id])}
          onClick={() => void prepare(trade, intent.action as RecoveryAction, intent.identity ?? intent.id)}>Review a new {intent.action} after this definitive drop</button>}</li>)}</ul>
    </section>)}
    {snapshot?.review && <section aria-labelledby="solana-review-title" data-review-id={snapshot.review.id}><h2 id="solana-review-title">Review this exact transaction</h2>
      <dl>{snapshot.review.fields.map(field => <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}</dl>
      <p>Your wallet signs only this message. The client records the transaction signature before one broadcast attempt.</p>
      <button disabled={busy} onClick={() => void request({ type: 'review.confirm', reviewId: snapshot.review!.id })}>Confirm and sign in wallet</button>
      <button onClick={() => void request({ type: 'review.cancel' })}>Cancel transaction review</button></section>}
    {message && <p role="alert">{message === 'MANUAL_RISK_CONFLICT'
      ? 'An incompatible local record prevents acknowledgement. Export an encrypted backup, then restore it with a fresh key to acknowledge these terms in a new profile.'
      : message === 'MANUAL_RISK_REQUIRED' ? 'Acknowledge the settlement risks for these terms before connecting a wallet.'
      : message === 'UNFUNDABLE_WINDOW' ? 'These time limits cannot be funded. Allow more time to fund, and keep escrow expiry between 30 minutes plus the submit margin and 7 days.'
      : message === 'UNSAFE_PAYMENT_TEXT' ? 'The payment instructions contain hidden or control characters. Type them again as plain text.' : message}</p>}
  </main>;
}
