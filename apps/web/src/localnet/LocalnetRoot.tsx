/** Explicit localnet journey; the build policy excludes this subtree from ordinary artifacts. */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MAX_BACKUP_BYTES } from '../../../../packages/schemas/index.ts';
import type { Eip1193Provider } from '../../../../packages/wallet/localnet.ts';
import { createLocalnetClient } from './client.ts';
import { LOCALNET_BANNER, loadInjectedLocalnetConfig, type LocalnetConfig } from './config.ts';
import type { LocalnetClient, LocalnetCommand, LocalnetQuarantinedTrade, LocalnetResult, LocalnetReview, LocalnetSnapshot, LocalnetTradeView } from './protocol.ts';
import { AUTO_LOCK_NOTICE, AUTO_LOCK_TITLE, SESSION_LOCK_NOTE, observeLock, reviewCountdown, type LockEvent, type LockWatch } from './lock-notice.ts';
import { resultCopy } from './result-copy.ts';
import { exactAmount } from './display.ts';
import { ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming } from './offer-timing.ts';
import { chainLagNote, holdNote } from './hold-status.ts';
import { relayOffersNote, relayStatusNote, walletNote } from './relay-note.ts';
import { autoRefreshPausedNote, isEditingField, scheduleAutoRefresh, shouldAutoRefresh } from './refresh-schedule.ts';
import { runLocalnetUiCommand, type LocalnetUiCommand } from './ui-command.ts';
import { tradeMessages as t } from '../ui/trade/trade-messages.ts';
import { downloadEncryptedBackup, LockedBackup } from '../ui/LockedBackup.tsx';
import { LocalBackupVerification, type Verify } from '../ui/LocalBackupVerification.tsx';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../ui/local-restore-outcome.ts';
import { checkDisplayText } from '../ui/trade/display-text.ts';
import { SettlementReceipt } from './SettlementReceipt.tsx';
import { LocalnetTradeStatus } from './LocalnetTradeStatus.tsx';
import { LocalnetAssetsContext, LocalnetReviewReading, LocalnetTradeFacts } from './LocalnetTradeFacts.tsx';
import { LocalnetWalletPicker } from './LocalnetWalletPicker.tsx';
import { createVaultEvidenceStorage, LocalnetEvidencePanel } from './LocalnetEvidencePanel.tsx';
import { AD_PUBLISH_AMOUNT_MAX_DIGITS } from './validation.ts';
import {
  buildRepublishDraft,
  filterLocalnetAds,
  filterLocalnetTrades,
  type MarketFilterCriteria,
  type MarketScopeFilter,
  type MarketSortOrder,
  type TradeCategoryFilter,
} from './market-filter.ts';
import { copyTextToClipboard } from './clipboard.ts';
import { projectTradeChat } from './chat-view.ts';
import './localnet.css';

type Send = (command: LocalnetUiCommand) => Promise<LocalnetResult | undefined>;
const labels = { offer: 'Offer these terms', accept: 'Accept these terms', approve: 'Submit this allowance change', fund: 'Fund escrow', release: 'Release to buyer', refund: 'Refund to seller', withdraw: 'Withdraw deferred credit' };
const safeCode = (code: string) => /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'OPERATION_REFUSED';

/** Fallback notice for a controller code with no dedicated notice above it. The literal code stays in a code element. */
function ResultNotice({ code }: { code: string }) {
  const copy = resultCopy(code);
  return <p className="notice error" role="alert" data-tone={copy.tone}>{copy.lead ? `${copy.lead} ` : ''}<code>{code}</code>. {copy.text}</p>;
}

// The session-limit notes read their copy inside the component, so the tests that execute slices of this file need no imports.
function SessionLockNote() {
  return <p className="helper" data-testid="session-lock-note">{SESSION_LOCK_NOTE}</p>;
}
function StoragePersistenceNote({ client }: { client: LocalnetClient | null }) {
  const [persistence, setPersistence] = useState(() =>
    typeof client?.storagePersistence === 'function' ? client.storagePersistence() : null,
  );
  useEffect(() => {
    if (typeof client?.storagePersistence !== 'function') {
      setPersistence(null);
      return;
    }
    setPersistence(client.storagePersistence());
    if (typeof client.subscribeStoragePersistence !== 'function') return;
    return client.subscribeStoragePersistence(() => {
      if (typeof client.storagePersistence === 'function') setPersistence(client.storagePersistence());
    });
  }, [client]);
  if (!persistence) return null;
  const text = persistence.status === 'persisted'
    ? 'Browser persistent storage is granted for this origin. Clearing site data or resetting this browser can still remove local profiles; keep an encrypted backup.'
    : persistence.status === 'not-persisted'
      ? 'Browser persistent storage is not granted. This browser can evict local encrypted profiles under storage pressure or inactivity; keep an encrypted backup.'
      : persistence.status === 'unsupported'
        ? 'Browser persistent storage is unsupported or unavailable in this browser. Local encrypted profiles can be evicted; keep an encrypted backup.'
        : 'Checking browser persistent storage status… Local encrypted profiles may be evictable; keep an encrypted backup.';
  return <p className="helper" role="status" data-testid="storage-persistence-note" data-persistence-status={persistence.status}>{text}</p>;
}
function AutoLockNotice() {
  return <div className="notice" role="status" data-testid="auto-lock-notice"><strong>{AUTO_LOCK_TITLE}</strong> {AUTO_LOCK_NOTICE}</div>;
}
function ReviewCountdown({ expiresAtMs, now }: { expiresAtMs: number; now: number }) {
  const text = reviewCountdown(expiresAtMs, now);
  return text ? <p className="helper" data-testid="review-seconds-left">{text}</p> : null;
}
// Sentences for the relay and a missing wallet. Their helpers are read inside the components, never in the slices of this file
// that the tests execute, and the notes reach Market as props (see localnet-relay-note.test.mjs).
function RelayNote({ state, offers }: { state: string; offers?: boolean }) {
  return <>{offers ? relayOffersNote(state) : relayStatusNote(state)}</>;
}
function WalletNote() {
  return <>{walletNote(null)}</>;
}
function AutoRefreshPausedNote({ snapshot }: { snapshot: LocalnetSnapshot }) {
  const note = autoRefreshPausedNote(snapshot);
  return note ? <p className="helper" data-testid="auto-refresh-paused">{note}</p> : null;
}
// Why a trade is waiting on the chain. Passed to each trade as a render function, like its facts.
function TradeNotes({ trade }: { trade: LocalnetTradeView }) {
  const lag = chainLagNote(trade);
  return <>
    {trade.intents.map(intent => { const note = holdNote(intent); return note && <p className="notice" role="status" data-testid="hold-note" key={intent.id}>{intent.action} · {note}</p>; })}
    {trade.chatRefusal && <p className="notice" role="status" data-testid="chat-refusal"><code>{trade.chatRefusal}</code>. The saved chat of this trade is full. New messages in either direction are not saved or shown here. Release, refund and receipt checks work directly on chain without chat.</p>}
    {lag && <p className="notice" role="status" data-testid="chain-lag-note">{lag}</p>}
  </>;
}
// Hands the registry's asset decimals to every trade card below it. Its context is read inside the component, never in
// the slices of this file that the tests execute.
function FactsScope({ config, children }: { config: LocalnetConfig | null; children: ReactNode }) {
  return <LocalnetAssetsContext.Provider value={config?.network.assets ?? null}>{children}</LocalnetAssetsContext.Provider>;
}

function InterruptedRestore({ profileId, busy, send }: { profileId: string; busy: boolean; send: Send }) {
  const finish = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget, data = new FormData(form);
    const sourceProfileId = data.get('source'), passphrase = data.get('passphrase');
    if (busy || data.get('confirm') !== 'yes' || typeof sourceProfileId !== 'string' || typeof passphrase !== 'string') return;
    form.reset();
    void send({ type: 'profile.adoptRestored', profileId, sourceProfileId, passphrase, confirmed: true });
  };
  return <details>
    <summary>Finish an interrupted restore</summary>
    <p>Try unlocking first. Use this only if a restore saved the selected profile but stopped before linking its messaging identity.</p>
    <p>Destination profile <code>{profileId}</code></p>
    <form onSubmit={finish}>
      <label htmlFor="localnet-recovery-source">Original profile ID</label>
      <input id="localnet-recovery-source" name="source" required pattern="[0-9a-f]{32}" maxLength={32} autoComplete="off" aria-describedby="localnet-recovery-help" />
      <p id="localnet-recovery-help" className="helper">Use the 32 lowercase hexadecimal characters in <code>envelope.profileId</code> in your original backup file. Keep the file private.</p>
      <label htmlFor="localnet-recovery-pass">Destination profile passphrase</label>
      <input id="localnet-recovery-pass" name="passphrase" type="password" autoComplete="off" maxLength={1024} required />
      <label className="checkbox-label"><input name="confirm" type="checkbox" value="yes" required />
        I checked both IDs and want to link the same messaging key to this profile. Other copies may still exist.</label>
      <button type="submit" disabled={busy}>Link messaging identity and unlock</button>
    </form>
  </details>;
}

function ProfileForms({ snapshot, busy, send }: { snapshot: LocalnetSnapshot; busy: boolean; send: Send }) {
  const [createPass, setCreatePass] = useState(''), [createConfirm, setCreateConfirm] = useState(''), [unlockPass, setUnlockPass] = useState('');
  const [profile, setProfile] = useState(snapshot.restoredProfileId && snapshot.profileIds.includes(snapshot.restoredProfileId)
    ? snapshot.restoredProfileId : snapshot.profileIds[0] ?? '');
  // A typo here locks the profile for good: there is no passphrase recovery, and backups need the same passphrase. The vault imposes
  // no minimum, so it is enforced here. The second field only reports a mismatch once it is as long as the first.
  const createReady = createPass.length >= 12 && createPass === createConfirm;
  const mismatch = createConfirm !== '' && createConfirm.length >= createPass.length && createConfirm !== createPass;
  const create = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !createReady) return;
    const passphrase = createPass; setCreatePass(''); setCreateConfirm(''); void send({ type: 'profile.create', passphrase });
  };
  const unlock = (event: FormEvent) => { event.preventDefault(); const passphrase = unlockPass; setUnlockPass(''); void send({ type: 'profile.unlock', profileId: profile, passphrase }); };
  return <section className="panel" aria-labelledby="profile-title">
    <h2 id="profile-title">Your encrypted profile</h2>
    <p>Your profile keeps private terms, messages, and recovery records in this browser. Your external wallet holds the keys that control funds.</p>
    <div className="localnet-columns">
      <form onSubmit={create}>
        <h3>Create a profile</h3>
        <label htmlFor="localnet-create-pass">New profile passphrase</label>
        <input id="localnet-create-pass" type="password" autoComplete="new-password" minLength={12} maxLength={1024} required aria-describedby="localnet-create-help" value={createPass} onChange={event => setCreatePass(event.target.value)} />
        <label htmlFor="localnet-create-confirm">Confirm new passphrase</label>
        <input id="localnet-create-confirm" type="password" autoComplete="new-password" minLength={12} maxLength={1024} required aria-invalid={mismatch} aria-describedby="localnet-create-help" value={createConfirm} onChange={event => setCreateConfirm(event.target.value)} />
        <p className="helper" id="localnet-create-help">Use at least 12 characters. There is no passphrase reset: a typo here locks this profile for good, and its encrypted backups need the same passphrase. Store the passphrase separately from your encrypted backup.</p>
        {mismatch && <p className="notice error" id="localnet-create-mismatch" role="alert">The passphrases do not match.</p>}
        <button className="primary" disabled={busy || !createReady} type="submit">Create profile</button>
      </form>
      {snapshot.profileIds.length > 0 && <form onSubmit={unlock}>
        <h3>Open an existing profile</h3>
        <label htmlFor="localnet-profile">Stored profile</label>
        <select id="localnet-profile" value={profile} onChange={event => { setProfile(event.target.value); setUnlockPass(''); }} required>
          <option value="" disabled>Choose a profile</option>
          {snapshot.profileIds.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
        <label htmlFor="localnet-unlock-pass">Profile passphrase</label>
        <input id="localnet-unlock-pass" type="password" autoComplete="current-password" maxLength={1024} required value={unlockPass} onChange={event => setUnlockPass(event.target.value)} />
        <div className="actions"><button disabled={busy} type="submit">Unlock profile</button></div>
      </form>}
    </div>
    {snapshot.profileIds.includes(profile) && <InterruptedRestore key={profile} profileId={profile} busy={busy} send={send} />}
  </section>;
}

function BackupPanel({ unlocked, busy, send, uncertain }: { unlocked: boolean; busy: boolean; send: Send; uncertain: boolean }) {
  const [sourcePass, setSourcePass] = useState(''), [destinationPass, setDestinationPass] = useState('');
  const [file, setFile] = useState<File | null>(null), [notice, setNotice] = useState('');
  const [restoring, setRestoring] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const exportBackup = async () => {
    const result = await send({ type: 'backup.export' });
    if (!result?.ok || !result.backupBytes || result.backupAuthentication !== 'not-checked') return;
    setNotice(downloadEncryptedBackup(result.backupBytes));
  };
  const restore = async (event: FormEvent) => {
    event.preventDefault();
    if (!file || restoring || uncertain) return;
    if (file.size === 0 || file.size > MAX_BACKUP_BYTES) { setNotice('Choose a supported encrypted backup no larger than 12 MiB.'); return; }
    const selected = file, sourcePassphrase = sourcePass, destinationPassphrase = destinationPass;
    setSourcePass(''); setDestinationPass(''); setFile(null); if (fileInput.current) fileInput.current.value = '';
    setRestoring(true); setNotice('');
    try {
      const result = await send(async () => ({ type: 'backup.restore', bytes: new Uint8Array(await selected.arrayBuffer()),
        sourcePassphrase, destinationPassphrase }));
      // Only a definitive refusal says nothing was saved. An uncertain outcome keeps the inventory hold below.
      if (result && !result.ok) setNotice(localRestoreRefusal(result.code) ?? '');
    } catch { setNotice('The backup file could not be read.'); }
    finally { setRestoring(false); }
  };
  return <section className="panel" aria-labelledby="backup-title">
    <h2 id="backup-title">Backup and recovery</h2>
    {unlocked && <>
      <p className="helper">Export copies encrypted data without checking its authentication or testing your passphrase. Store the file and passphrase separately.</p>
      <button disabled={busy} onClick={() => { void exportBackup(); }}>Download unchecked encrypted backup</button>
    </>}
    {uncertain && <div className="notice error" role="alert">
      <p>{LOCAL_RESTORE_UNCERTAIN}</p>
      <button disabled={busy} onClick={() => { void send({ type: 'status' }); }}>Recheck stored profiles</button>
    </div>}
    <details><summary>Restore an encrypted backup</summary>
      <p>The age of an offline backup cannot be verified. An old file can omit recent changes or bring back deleted records.</p>
      <p className="helper">Restoring creates a separate profile with a fresh encryption key and links the same messaging identity. Existing profiles stay intact. Check chain state before acting on saved trades.</p>
      <form onSubmit={event => { void restore(event); }}>
        <label htmlFor="localnet-backup-file">Encrypted backup file</label>
        <input ref={fileInput} id="localnet-backup-file" type="file" accept=".json,application/json,application/octet-stream" required onChange={event => setFile(event.target.files?.[0] ?? null)} />
        <label htmlFor="localnet-source-pass">Backup source passphrase</label>
        <input id="localnet-source-pass" type="password" autoComplete="off" maxLength={1024} required value={sourcePass} onChange={event => setSourcePass(event.target.value)} />
        <label htmlFor="localnet-restore-pass">Restored profile passphrase</label>
        <input id="localnet-restore-pass" type="password" autoComplete="new-password" minLength={12} maxLength={1024} required value={destinationPass} onChange={event => setDestinationPass(event.target.value)} />
        <div className="actions"><button disabled={busy || restoring || uncertain} type="submit">Restore to a fresh profile</button></div>
      </form>
    </details>
    {notice && <p role="status" className="notice">{notice}</p>}
  </section>;
}

// `exact`, `filterAds`, `republishDraft`, and `maxAmountDigits` come from the caller so this function stays free of module references (see localnet-market-expiry.test.mjs).
function Market({ config, snapshot, busy, send, exact, relayNote, walletNote: walletReason, filterAds, republishDraft, maxAmountDigits }: { config: LocalnetConfig; snapshot: LocalnetSnapshot; busy: boolean; send: Send;
  /** Display only: the exact decimal amount, or null. The Worker and the wallet review stay the authority for what is signed. */
  exact: (baseUnits: string, assetId: string) => string | null;
  /** Display only. Set while the relay is not open, so an empty list is not read as an empty market. */
  relayNote?: ReactNode;
  /** Display only. Set while no wallet account is connected, to say why the offer buttons are off. */
  walletNote?: ReactNode;
  /** Display only. Pure ad filter/sort engine supplied by LocalnetRoot. */
  filterAds?: typeof filterLocalnetAds;
  /** Display only. Pure own-offer prefill draft builder supplied by LocalnetRoot. */
  republishDraft?: typeof buildRepublishDraft;
  /** Shared parser digit bound for `ad.publish` base-unit amounts. */
  maxAmountDigits?: number }) {
  const publishAmountLimit = typeof maxAmountDigits === 'number' && Number.isSafeInteger(maxAmountDigits) && maxAmountDigits >= 1
    ? maxAmountDigits
    : typeof AD_PUBLISH_AMOUNT_MAX_DIGITS === 'number'
      ? AD_PUBLISH_AMOUNT_MAX_DIGITS
      : 38;
  const assets = config.network.assets.filter(asset => (asset.kind === 'native' || asset.kind === 'erc20') &&
    asset.transferPolicy === 'exact-transfer' && config.network.deployments[0]!.supportedAssetIds.includes(asset.id));
  const [assetId, setAssetId] = useState(assets[0]?.id ?? ''), [amount, setAmount] = useState('10000000000000000'), [currency, setCurrency] = useState('USD');
  const [withdrawnKey, setWithdrawnKey] = useState<string | null>(null);
  const amountHasValidChars = /^[1-9][0-9]*$/.test(amount);
  const amountTooLong = amountHasValidChars && amount.length > publishAmountLimit;
  const amountValid = amountHasValidChars && amount.length <= publishAmountLimit;
  const entered = amountValid ? exact(amount, assetId) : null;
  // Retire idle listings locally. The Worker still revalidates each action against its verified book.
  const [expiredThrough, setExpiredThrough] = useState(0);
  const [filterAsset, setFilterAsset] = useState('');
  const [filterCurrency, setFilterCurrency] = useState('');
  const [filterScope, setFilterScope] = useState<MarketScopeFilter>('all');
  const [filterSort, setFilterSort] = useState<MarketSortOrder>('soonest-expiry');
  const [filterMin, setFilterMin] = useState('');
  const [filterMax, setFilterMax] = useState('');
  const [editingNote, setEditingNote] = useState<string | null>(null);
  const [editingSourceAdKey, setEditingSourceAdKey] = useState<string | null>(null);
  const now = Math.max(expiredThrough, Date.now());
  const activeOffers = snapshot.ads.filter(ad => Number(ad.expiresAtSeconds) * 1000 > now);
  const nextExpiry = Math.min(...activeOffers.map(ad => Number(ad.expiresAtSeconds) * 1000));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setExpiredThrough(nextExpiry), Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  useEffect(() => {
    if (withdrawnKey && (busy || snapshot.ads.some(ad => ad.key === withdrawnKey))) setWithdrawnKey(null);
  }, [busy, snapshot.ads, withdrawnKey]);
  useEffect(() => {
    if (editingSourceAdKey && !activeOffers.some(ad => ad.own && ad.key === editingSourceAdKey)) {
      setEditingSourceAdKey(null);
      setEditingNote(null);
    }
  }, [activeOffers, editingSourceAdKey]);
  const criteria: MarketFilterCriteria = {
    assetId: filterAsset || undefined,
    currency: filterCurrency || undefined,
    scope: filterScope,
    minAmountBaseUnits: filterMin || undefined,
    maxAmountBaseUnits: filterMax || undefined,
    sort: filterSort,
  };
  const filtered = filterAds
    ? filterAds(snapshot.ads, criteria, now)
    : { offers: activeOffers, activeCount: activeOffers.length, expiredCount: snapshot.ads.length - activeOffers.length, activeFilterCount: 0, boundsError: null, hasInvalidBounds: false };
  const offers = filtered.offers;
  const availableAssets = Array.from(new Set([
    ...assets.map(asset => asset.id),
    ...activeOffers.map(ad => typeof ad.assetId === 'string' ? ad.assetId : '').filter(Boolean),
    ...(filterAsset ? [filterAsset] : []),
  ])).sort();
  const availableCurrencies = Array.from(new Set([
    ...activeOffers.map(ad => typeof ad.currency === 'string' ? ad.currency.trim().toUpperCase() : '').filter(Boolean),
    ...(filterCurrency ? [filterCurrency] : []),
  ])).sort();
  const hasActiveFilters = filterAsset !== '' || filterCurrency !== '' || filterScope !== 'all' || filterMin !== '' || filterMax !== '' || filterSort !== 'soonest-expiry';
  const clearFilters = () => {
    setFilterAsset(''); setFilterCurrency(''); setFilterScope('all'); setFilterSort('soonest-expiry'); setFilterMin(''); setFilterMax('');
  };
  const startEdit = (ad: LocalnetSnapshot['ads'][number]) => {
    const allowedIds = assets.map(asset => asset.id);
    const draft = republishDraft
      ? republishDraft(ad, allowedIds.length > 0 ? allowedIds : undefined)
      : ad.own
        ? {
            sourceAdKey: ad.key,
            assetId: ad.assetId,
            amountBaseUnits: ad.amountBaseUnits,
            currency: ad.currency,
            note: 'Publishing creates or updates your public listing only. Existing private negotiations, signed terms, and funded escrows remain unchanged.',
          }
        : null;
    if (!draft) return;
    if (assets.some(asset => asset.id === draft.assetId)) setAssetId(draft.assetId);
    setAmount(draft.amountBaseUnits);
    setCurrency(draft.currency);
    setEditingSourceAdKey(draft.sourceAdKey);
    setEditingNote(draft.note);
  };
  const withdraw = async (adKey: string, eventId: string | null) => {
    if (busy || !eventId) return;
    const result = await send({ type: 'ad.withdraw', adKey, eventId });
    if (result?.ok) {
      setWithdrawnKey(adKey);
      if (editingSourceAdKey === adKey) { setEditingSourceAdKey(null); setEditingNote(null); }
    }
  };
  const publish = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !snapshot.wallet || !assetId || !amountValid) return;
    const sourceAdKey = editingSourceAdKey && activeOffers.some(ad => ad.own && ad.key === editingSourceAdKey)
      ? editingSourceAdKey
      : undefined;
    const result = await send({
      type: 'ad.publish',
      assetId,
      amountBaseUnits: amount,
      currency,
      ...(sourceAdKey ? { sourceAdKey } : {}),
    });
    if (!result || result.ok || result.code === 'AD_EDIT_STILL_OPEN' || result.code === 'AD_EDIT_PARTLY_OPEN' ||
        result.code === 'NEGOTIATION_DELIVERY_UNKNOWN') {
      setEditingNote(null);
      setEditingSourceAdKey(null);
    }
  };
  return <section className="panel" aria-labelledby="market-title">
    <h2 id="market-title">Local offers</h2>
    <p>Publish a public sell offer or request terms from another profile. Only the chosen trade's private messages carry payment instructions.</p>
    <p className="helper">Your public offer expires in one hour. Relays and observers may keep copies after expiry or withdrawal.</p>
    {relayNote && <p className="notice" role="status" data-testid="relay-note">{relayNote}</p>}
    <form onSubmit={event => { void publish(event); }}>
      {editingNote && <div className="notice" role="status" data-testid="republish-note">
        <span>{editingNote}</span>{' '}
        <button type="button" disabled={busy} onClick={() => { setEditingNote(null); setEditingSourceAdKey(null); }}>Cancel edit</button>
      </div>}
      <div className="localnet-columns">
        <div><label htmlFor="localnet-asset">Asset</label><select id="localnet-asset" value={assetId} onChange={event => setAssetId(event.target.value)}>{assets.map(asset => <option key={asset.id} value={asset.id}>{asset.id} · {asset.decimals} decimals</option>)}</select></div>
        <div><label htmlFor="localnet-amount">Amount in base units</label><input id="localnet-amount" type="text" inputMode="numeric" pattern={`[1-9][0-9]{0,${publishAmountLimit - 1}}`} maxLength={78} required aria-invalid={amount.length > 0 && !amountValid} aria-describedby="localnet-amount-display" value={amount} onChange={event => setAmount(event.target.value)} />
          <p className={amountTooLong ? 'notice error' : 'helper'} id="localnet-amount-display" role={amountTooLong ? 'alert' : undefined} aria-live="polite">{amountTooLong
            ? `Amount is too large. Enter at most ${publishAmountLimit} digits (whole number of base units, without leading zeros).`
            : entered === null
              ? 'Enter a whole number of base units, without leading zeros.'
              : `${entered}. The buyer receives exactly this amount on release. No protocol fee is deducted. Network fees are paid separately and shown in each wallet review.`}</p></div>
        <div><label htmlFor="localnet-currency">Fiat currency</label><input id="localnet-currency" type="text" pattern="[A-Z]{3}" maxLength={3} required value={currency} onChange={event => setCurrency(event.target.value.toUpperCase())} /></div>
      </div>
      {walletReason && <p className="helper" id="localnet-wallet-note" data-testid="wallet-note">{walletReason}</p>}
      <div className="actions"><button disabled={busy || !snapshot.wallet || !assetId || !amountValid} aria-describedby={walletReason ? 'localnet-wallet-note' : undefined} type="submit">Publish sell offer</button></div>
    </form>
    {withdrawnKey && <p role="status">The relay accepted the withdrawal request. Others may still see the offer until it expires.</p>}
    <div className="localnet-filter-bar" role="region" aria-label="Filter local offers">
      <div className="localnet-filter-grid">
        <div>
          <label htmlFor="localnet-market-filter-asset">Filter asset</label>
          <select id="localnet-market-filter-asset" value={filterAsset} onChange={event => setFilterAsset(event.target.value)}>
            <option value="">All assets</option>
            {availableAssets.map(id => <option key={id} value={id}>{id}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="localnet-market-filter-currency">Filter currency</label>
          <select id="localnet-market-filter-currency" value={filterCurrency} onChange={event => setFilterCurrency(event.target.value)}>
            <option value="">All currencies</option>
            {availableCurrencies.map(code => <option key={code} value={code}>{code}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="localnet-market-filter-scope">Show offers</label>
          <select id="localnet-market-filter-scope" value={filterScope} onChange={event => setFilterScope(event.target.value as MarketScopeFilter)}>
            <option value="all">All</option>
            <option value="others">Counterparty</option>
            <option value="own">Mine</option>
          </select>
        </div>
        <div>
          <label htmlFor="localnet-market-filter-sort">Sort by</label>
          <select id="localnet-market-filter-sort" value={filterSort} onChange={event => setFilterSort(event.target.value as MarketSortOrder)}>
            <option value="soonest-expiry">Soonest expiry</option>
            <option value="latest-expiry">Latest expiry</option>
            <option value="amount-asc">Amount: low to high</option>
            <option value="amount-desc">Amount: high to low</option>
          </select>
        </div>
        <div>
          <label htmlFor="localnet-market-filter-min">Min base units</label>
          <input id="localnet-market-filter-min" type="text" inputMode="numeric" maxLength={78} placeholder="Any" aria-invalid={filtered.hasInvalidBounds} value={filterMin} onChange={event => setFilterMin(event.target.value)} />
        </div>
        <div>
          <label htmlFor="localnet-market-filter-max">Max base units</label>
          <input id="localnet-market-filter-max" type="text" inputMode="numeric" maxLength={78} placeholder="Any" aria-invalid={filtered.hasInvalidBounds} value={filterMax} onChange={event => setFilterMax(event.target.value)} />
        </div>
      </div>
      <div className="localnet-filter-footer">
        <span className="helper" role="status" aria-live="polite" data-testid="market-filter-summary">
          Showing {offers.length} of {activeOffers.length} active {activeOffers.length === 1 ? 'offer' : 'offers'}
        </span>
        <button type="button" disabled={!hasActiveFilters} onClick={clearFilters}>Clear filters</button>
      </div>
      {filtered.boundsError && <p className="notice error" role="alert" data-testid="market-filter-error">{filtered.boundsError}</p>}
    </div>
    <div className="localnet-list" aria-label="Available offers">
      {activeOffers.length === 0 && !relayNote && <p className="helper">No current verified offers.</p>}
      {activeOffers.length > 0 && offers.length === 0 && !filtered.boundsError && <p className="helper" role="status" data-testid="market-filter-empty">No offers match the current filters. Clear filters to view all active offers.</p>}
      {offers.map(ad => { const amountText = exact(ad.amountBaseUnits, ad.assetId); return <article className="localnet-item" key={ad.withdrawEventId ?? ad.key} data-ad-key={ad.key}>
        <h3>{ad.amountBaseUnits} base units · {ad.assetId} / {ad.currency}</h3>
        {amountText !== null && <p className="helper">{amountText}</p>}
        <p className="helper">Maker <code>{ad.maker}</code></p>
        <p className="helper">Expires {new Date(Number(ad.expiresAtSeconds) * 1000).toLocaleString()}</p>
        {ad.own ? <div className="localnet-item-actions">
          <p>{ad.consumed ? 'Your offer · used by a funded trade' : 'Your offer'}</p>
          {ad.consumed && <p className="notice" role="status" data-testid="ad-consumed-note">Used by a funded trade. New requests on this listing are refused; withdraw it or edit in form to publish a fresh offer.</p>}
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => startEdit(ad)}>Edit in form</button>
            {ad.withdrawEventId && <button type="button" disabled={busy} onClick={() => { void withdraw(ad.key, ad.withdrawEventId); }}>Withdraw offer</button>}
          </div>
          {ad.withdrawEventId && <p className="helper">Withdrawing the public listing leaves private agreements and funds unchanged.</p>}
        </div> : <button disabled={busy || !snapshot.wallet} aria-describedby={walletReason ? 'localnet-wallet-note' : undefined} onClick={() => { void send({ type: 'ad.take', adKey: ad.key }); }}>Request private terms</button>}
      </article>; })}
    </div>
  </section>;
}

/** Remount when the negotiation or wallet changes so private drafts cannot cross counterparties. */
function OfferForm({ sessionId, offer, outdated, busy, send }: { sessionId: string;
  /** Display only. The Worker reads the listing again when it drafts the terms. */
  offer?: string | null; outdated?: boolean; busy: boolean; send: Send }) {
  const [fiatMinorUnits, setFiat] = useState('1000'), [paymentInstructions, setPayment] = useState('');
  const [acceptMinutes, setAcceptMinutes] = useState(String(ACCEPT_MINUTES.default)), [escrowHours, setEscrowHours] = useState(String(ESCROW_HOURS.default));
  // Display and pre-check only. The Worker counts the deadlines from its own clock when the review opens, and both reviews show them.
  const timing = parseOfferTiming(acceptMinutes, escrowHours, Date.now());
  return <form autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!busy && timing.ok) void send({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits, fiatScale: 2, paymentInstructions,
      acceptForSeconds: timing.timing.acceptForSeconds, escrowForSeconds: timing.timing.escrowForSeconds });
  }}>
    <h3>{offer ? `Terms for your offer: ${offer}` : outdated ? 'Terms for an older version of your offer' : 'Terms for an offer that is no longer listed'}</h3>
    <label htmlFor="localnet-fiat">Fiat amount in minor units</label>
    <input id="localnet-fiat" type="text" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={30} required disabled={busy} value={fiatMinorUnits} onChange={event => setFiat(event.target.value)} />
    <p className="helper">Scale 2: 1000 minor units means 10.00 in the offer's currency.</p>
    <label htmlFor="localnet-payment">Private payment instructions</label>
    <textarea id="localnet-payment" rows={4} maxLength={4000} required disabled={busy} spellCheck={false} value={paymentInstructions} onChange={event => setPayment(event.target.value)} />
    <div className="localnet-columns">
      <div>
        <label htmlFor="localnet-accept-minutes">Minutes to accept and fund</label>
        <input id="localnet-accept-minutes" type="number" inputMode="numeric" min={ACCEPT_MINUTES.min} max={ACCEPT_MINUTES.max} step={1} required disabled={busy}
          aria-describedby="localnet-timing-help" aria-invalid={!timing.ok} value={acceptMinutes} onChange={event => setAcceptMinutes(event.target.value)} />
        <p className="helper">{ACCEPT_MINUTES.min} to {ACCEPT_MINUTES.max} minutes. The buyer must accept and you must fund before this deadline. Default {ACCEPT_MINUTES.default}.</p>
      </div>
      <div>
        <label htmlFor="localnet-escrow-hours">Hours until refund deadline</label>
        <input id="localnet-escrow-hours" type="number" inputMode="numeric" min={ESCROW_HOURS.min} max={ESCROW_HOURS.max} step={1} required disabled={busy}
          aria-describedby="localnet-timing-help" aria-invalid={!timing.ok} value={escrowHours} onChange={event => setEscrowHours(event.target.value)} />
        <p className="helper">{ESCROW_HOURS.min} to {ESCROW_HOURS.max} hours. The escrow stays locked until then unless you release it. Default {ESCROW_HOURS.default}.</p>
      </div>
    </div>
    <p className="helper" id="localnet-timing-help">The buyer pays by bank transfer and you check it before this deadline, so slower payment methods need more hours. After the refund deadline you can take the funds back if you did not release them.</p>
    {timing.ok
      ? <p className="helper" id="localnet-timing-times" aria-live="polite">If you review now: accept and fund by {new Date(timing.timing.acceptAtMs).toLocaleString()}, refund opens {new Date(timing.timing.refundAtMs).toLocaleString()}. The review shows the exact deadlines.</p>
      : <p className="notice error" id="localnet-timing-error" role="alert">{timing.error}</p>}
    <div className="actions"><button disabled={busy || !timing.ok} type="submit">Review terms to offer</button></div>
  </form>;
}

function Sessions({ snapshot, busy, send }: { snapshot: LocalnetSnapshot; busy: boolean; send: Send }) {
  const selected = snapshot.sessions.find(session => session.selected), endId = selected?.endId;
  const refusals = { REVIEW_FAILED: 'Its terms did not pass the review on this device.', AD_MISMATCH: 'Its terms differ from the public offer.',
    TERMS_MISMATCH: 'Its terms name another order or buyer wallet.', EXPIRED: 'It arrived after its deadline.' };
  const offerOf = (session: LocalnetSnapshot['sessions'][number]) => session.amountBaseUnits ? `${session.amountBaseUnits} base units · ${session.assetId} / ${session.currency}` : null;
  const missingOfferLabel = (session: LocalnetSnapshot['sessions'][number]) => session.adOutdated ? 'offer updated (older version)' : 'offer no longer listed';
  return <section className="panel" aria-labelledby="sessions-title">
    <h2 id="sessions-title">Private negotiations</h2>
    {snapshot.sessions.length === 0 && <p className="helper">A request for terms starts a private negotiation.</p>}
    <ul className="localnet-session-list">{snapshot.sessions.map(session => <li key={session.id}>
      <button data-session-key={session.id} disabled={busy} aria-pressed={session.selected} onClick={() => { void send({ type: 'session.select', sessionId: session.id }); }}>{session.role} · {session.state} · {offerOf(session) ?? missingOfferLabel(session)} · {session.id.slice(-12)}</button>
    </li>)}</ul>
    {snapshot.sessions.map(({ id, role, state, deliveryPending }) => deliveryPending && <section className="notice" key={'delivery:' + deliveryPending.rumorId} aria-label="Unconfirmed message" data-delivery-session={id}>
      <p id={'delivery-' + deliveryPending.rumorId}>The relay did not confirm your last message in {role} · {state} · {id.slice(-12)}. Your peer may not have it.</p>
      <p className="helper">Retry delivery sends the identical signed message again. It opens no wallet prompt, signs nothing and moves no funds. Attempts left: {deliveryPending.retriesLeft}.</p>
      <p className="helper">Retry works only in this unlocked session and until the message expires. After a lock or reload it is unavailable: cancel the negotiation if that is still offered, or wait for it to expire, then negotiate again from Local offers.</p>
      <div className="actions"><button aria-describedby={'delivery-' + deliveryPending.rumorId} disabled={busy || deliveryPending.retriesLeft < 1}
        onClick={() => { void send({ type: 'delivery.retry', sessionId: id, rumorId: deliveryPending.rumorId }); }}>Retry delivery</button></div>
    </section>)}
    {snapshot.sessions.map(({ id, role, state, refusedOffer }) => refusedOffer && <section className="notice" key={'refused:' + id} aria-label="Refused offer" data-refused-session={id}>
      <p role="status">An offer in {role} · {state} · {id.slice(-12)} was refused here with <code>{refusedOffer}</code>. {refusals[refusedOffer]} You cannot accept it, and nothing was signed or sent.</p>
      <p className="helper">Your seller may still see that offer as open until it expires. To stop waiting, select this negotiation and use Cancel negotiation under End this negotiation, then request terms again from Local offers.</p>
    </section>)}
    {selected && <div data-session-id={selected.id}>
      <p>Buyer wallet <code>{selected.buyerAddress}</code></p>
      {selected.adOutdated && selected.state === 'taken' && !selected.tradeId && <p className="notice" role="status" data-testid="session-ad-outdated">{selected.role === 'seller'
        ? 'This buyer request was sent for an older version of your public offer whose asset, amount, or currency changed. End this negotiation; the buyer can request terms again from your updated listing.'
        : 'This request was sent for an older version of the public offer whose asset, amount, or currency changed. Request terms again from the updated listing under Local offers, or cancel this request.'}</p>}
      {selected.role === 'seller' && selected.state === 'taken' && !selected.tradeId && !selected.adOutdated && <OfferForm
        key={`${selected.id}:${selected.buyerAddress}:${snapshot.wallet?.account}`} sessionId={selected.id} offer={offerOf(selected)} outdated={false} busy={busy || !snapshot.wallet} send={send} />}
      {selected.tradeId && <p>Trade <code>{selected.tradeId}</code></p>}
      {selected.role === 'buyer' && selected.state === 'offered' && selected.tradeId && <button disabled={busy || !snapshot.wallet} onClick={() => { void send({ type: 'review.prepare', action: 'accept', sessionId: selected.id }); }}>Review terms to accept</button>}
      {endId && <details key={endId + selected.tradeId}>
        <summary>End this negotiation</summary>
        <p>{selected.tradeId ? 'Ending this negotiation permanently blocks these terms in this profile.' : 'This ends the current request before any terms are offered.'} Your peer may miss the message. No funds move.</p>
        <div className="actions">
          {selected.role === 'buyer' && selected.state === 'offered' && selected.tradeId && <button disabled={busy} onClick={() => {
            void send({ type: 'session.reject', sessionId: selected.id, endId, tradeId: selected.tradeId });
          }}>Reject these terms</button>}
          <button disabled={busy} onClick={() => {
            void send({ type: 'session.cancel', sessionId: selected.id, endId, tradeId: selected.tradeId });
          }}>Cancel negotiation</button>
        </div>
      </details>}
      {(selected.state === 'cancelled' || selected.state === 'rejected') && <p role="status">Negotiation {selected.state}. The other party may miss this message. A new request on the same offer may be ignored until the old request expires. Relay delivery does not mean acceptance.</p>}
    </div>}
  </section>;
}

/** The Worker issues a new one-shot review ID for the exact terms and wallet prompt sequence.
 * The parent keys this component by that ID and role. This local consent never proves fiat receipt. */
function ReviewActions({ review, busy, expired, send }: { review: LocalnetReview; busy: boolean; expired: boolean; send: Send }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const disclosure = review.manualRisk;
  const required = review.action === 'offer' || review.action === 'accept' || disclosure !== null;
  const roleValid = disclosure !== null && (review.action === 'withdraw'
    ? disclosure.role === 'buyer' || disclosure.role === 'seller'
    : disclosure.role === (review.action === 'accept' ? 'buyer' : 'seller'));
  const blocked = busy || expired || (required && (!acknowledged || disclosure?.disclosureVersion !== 'manual-v1' || !roleValid));
  const confirm = () => {
    if (blocked || Date.now() >= review.expiresAtMs) return;
    setAcknowledged(false);
    void send({ type: 'review.confirm', reviewId: review.id, ...(disclosure ? { manualRisk: { ...disclosure,
      sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true } } : {}) });
  };
  return <>
    {disclosure && <section className="warning" aria-labelledby="manual-risk-title">
      <h3 id="manual-risk-title">{t.riskTitle}</h3>
      <p>{t.manualTerms}</p>
      <p>{t.risk}</p>
      <p>{disclosure.role === 'seller' ? t.paymentSafetyReceipt : t.paymentSafetyPayee}</p>
      <p>{t.paymentSafetyReversal}</p>
      <label className="checkbox-label">
        <input type="checkbox" autoComplete="off" checked={acknowledged} disabled={busy || expired}
          onChange={event => setAcknowledged(event.target.checked)} />
        {disclosure.role === 'seller' ? t.sellerRiskConsent : t.buyerRiskConsent}
      </label>
    </section>}
    <div className="actions">
      <button className="primary" data-testid="review-confirm" disabled={blocked} onClick={confirm}>Confirm and open wallet</button>
      <button onClick={() => { setAcknowledged(false); void send({ type: 'review.cancel' }); }}>Cancel review</button>
    </div>
  </>;
}

// `status`, `facts` and `notes` come from the caller so this function stays free of module references (see localnet-resumption-ui.test.mjs).
// `facts` and `notes` are render functions because the tests that execute TradeList do not define the components they render.
/** `exitBusy` ignores peer messages still being applied, and `chatBusy` covers chat alone: neither may hold back a release, refund or withdrawal. */
function Trade({ trade, busy, exitBusy = busy, chatBusy = false, send, status, facts, notes, evidence }: { trade: LocalnetTradeView; busy: boolean; exitBusy?: boolean; chatBusy?: boolean; send: Send; status?: ReactNode; facts?: () => ReactNode; notes?: () => ReactNode; evidence?: () => ReactNode }) {
  const [fiatReceived, setFiatReceived] = useState(false), [text, setText] = useState('');
  const [checkedApproval, setCheckedApproval] = useState<string | null>(null);
  const mountedRef = typeof useRef === 'function' ? useRef(true) : { current: true };
  const tradeIdRef = typeof useRef === 'function' ? useRef(trade.id) : { current: trade.id };
  const textRef = typeof useRef === 'function' ? useRef(text) : { current: text };
  tradeIdRef.current = trade.id;
  textRef.current = text;
  const recovered = trade.intents.find(intent => intent.id === checkedApproval && intent.action === 'approve' && intent.hash);
  // Drop the bank check on wallet or chain invalidation without discarding the unsent message.
  useEffect(() => { if (!trade.canRelease) setFiatReceived(false); }, [trade.canRelease]);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const prepare = (action: 'approve' | 'fund' | 'release' | 'refund' | 'withdraw') => {
    const confirmed = fiatReceived; setFiatReceived(false);
    void send({ type: 'review.prepare', action, tradeId: trade.id, ...(action === 'release' ? { fiatReceiptConfirmed: confirmed } : {}) });
  };
  const submitChat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = textRef.current;
    if (busy || chatBusy || !!trade.chatRefusal || !body.trim()) return;
    const targetTradeId = trade.id;
    const result = await send({ type: 'chat.send', tradeId: targetTradeId, text: body });
    if (!mountedRef.current || tradeIdRef.current !== targetTradeId) return;
    if ((result?.ok || result?.code === 'CHAT_DELIVERY_UNKNOWN') && textRef.current === body) {
      textRef.current = '';
      setText('');
    }
  };
  const chatView = typeof projectTradeChat === 'function'
    ? projectTradeChat({ chat: trade.chat, chatUnavailable: trade.chatUnavailable, chatRefusal: trade.chatRefusal })
    : {
        entries: trade.chat.map((message, index) => ({
          id: message.id,
          sequence: index + 1,
          direction: message.direction,
          senderLabel: (message.direction === 'outbound' ? 'You' : 'Peer') as 'You' | 'Peer',
          text: message.text,
          sanitized: false,
          controlFlags: [] as readonly string[],
          createdAt: message.createdAt,
          formattedTime: '',
          deliveryIndicator: (message.direction === 'outbound' ? 'saved-local' : 'peer-received') as 'saved-local' | 'peer-received',
          deliveryState: (message.direction === 'outbound' ? 'unknown' : 'accepted') as 'unknown' | 'accepted',
          deliveryLabel: message.direction === 'outbound' ? 'Saved locally · delivery unconfirmed' : 'Received from peer',
          canResend: false,
          retriesLeft: 0,
          authoritative: false as const,
        })),
        unavailable: trade.chatUnavailable === true,
        refusal: trade.chatRefusal === 'CHAT_HISTORY_FULL' ? 'CHAT_HISTORY_FULL' : null,
        commsStatus: trade.chatUnavailable ? 'unavailable' : trade.chatRefusal ? 'degraded' : 'healthy',
        totalCount: trade.chat.length,
        sanitizedCount: 0,
        independentEscrowRecoveryAvailable: true as const,
        economicAuthority: false as const,
      };
  return <article className="panel" data-trade-id={trade.id}>
    <h3 id={`trade-title-${trade.id}`}>{trade.role === 'seller' ? 'Your sale' : 'Your purchase'} · <span data-testid="chain-state">{trade.chainState ?? 'unverified'}</span></h3>
    <p className="helper localnet-copy-row">Trade <code>{trade.id}</code>{' '}<CopyButton value={trade.id} label="trade ID" />{trade.restored ? ' · Restored profile' : ''}</p>
    <dl className="localnet-facts">
      <dt>Asset and amount</dt><dd>{trade.amountBaseUnits} base units · {trade.assetId}</dd>
      <dt>Seller wallet</dt><dd><code>{trade.seller}</code></dd>
      <dt>Buyer wallet</dt><dd><code>{trade.buyer}</code></dd>
      <dt>Fiat amount</dt><dd>{trade.fiatMinorUnits} minor units · {trade.fiatCurrency} · scale {trade.fiatScale}</dd>
      <dt>Acceptance deadline</dt><dd>{trade.acceptBeforeSeconds} Unix seconds</dd>
      <dt>Refund deadline</dt><dd>{trade.escrowExpirySeconds} Unix seconds</dd>
      <dt>Peer acceptance</dt><dd>{trade.peerAcceptance}</dd>
    </dl>
    {facts?.()}
    {status}
    {notes?.()}
    {trade.restored && trade.chainState === 'absent' && <section aria-label="Resume saved trade">
      <p>Recheck this saved agreement before preparing a transaction. Resuming verifies the original wallet acceptances; it does not ask your peer to sign again or send a transaction.</p>
      {trade.resumption === 'ready' ? <p role="status">The original agreement has been rechecked. Each allowance or funding transaction still needs its own review and wallet confirmation.</p> : <>
        {trade.resumption === 'unavailable' && <p role="status">This backup has no complete bilateral acceptance proof. Start a new negotiation from Local offers; saved terms alone cannot authorize funding.</p>}
        {trade.resumption === 'blocked' && <p role="status">The saved agreement could not be resumed. Check the wallet and network, refresh transaction recovery, or start a new negotiation if the original agreement expired or was withdrawn.</p>}
        {!trade.canResume && <p className="helper">Connect the wallet listed for your role and refresh chain state. Resolve any pending transaction first. If the original acceptance or funding window has passed, start a new negotiation from Local offers.</p>}
        <button disabled={busy || !trade.canResume} onClick={() => { void send({ type: 'trade.resume', tradeId: trade.id }); }}>Recheck and resume saved trade</button>
      </>}
    </section>}
    {trade.role === 'buyer' && (trade.manualRiskAcknowledged
      ? <div>
        <p className="helper">Use test funds only. Check escrow again after any interruption. Chat cannot verify a payment.</p>
        <button disabled={busy || !trade.canCheckPayment} onClick={() => { void send({ type: 'payment.check', tradeId: trade.id }); }}>Check escrow for simulated payment</button>
      </div>
      : <p className="warning">Do not pay. This profile has no current acknowledgement of the manual settlement risks for these terms.</p>)}
    {trade.canRelease && <label className="checkbox-label"><input type="checkbox" checked={fiatReceived} onChange={event => setFiatReceived(event.target.checked)} />I checked my bank account and received the agreed fiat payment.</label>}
    {trade.tokenReadError && <p className="notice" role="status">Token allowance could not be checked. Refresh before preparing an approval or funding this trade.</p>}
    {trade.approval && <section aria-label="Token allowance">
      <p>Token <code>{trade.approval.token}</code> · Escrow spender <code>{trade.approval.spender}</code></p>
      <p>Finalized allowance: {trade.approval.allowanceBaseUnits} base units. Available balance: {trade.approval.balanceBaseUnits} base units.</p>
      {!trade.approval.settled && <p className="helper">The latest allowance or token code differs from finalized state. Refresh after finality before continuing.</p>}
      <p className="helper">Each allowance change has its own wallet review. An existing non-exact allowance is reset to zero first. The next approval grants only this trade's principal. Funding requires a separate review.</p>
      {trade.approval.allowanceBaseUnits !== '0' && <p className="helper">Ending a negotiation leaves token approvals in place. If you abandon this trade, check the token and spender above before revoking any unused allowance in your wallet.</p>}
    </section>}
    <div className="actions">
      {trade.approval && <button disabled={busy || !trade.canApprove} onClick={() => prepare('approve')}>{trade.approval.nextAmountBaseUnits === '0' ? 'Review allowance reset' : 'Review exact token allowance'}</button>}
      <button disabled={busy || !trade.canFund} onClick={() => prepare('fund')}>Review funding</button>
      <button disabled={exitBusy || !trade.canRelease || !fiatReceived} onClick={() => prepare('release')}>Review release</button>
      <button disabled={exitBusy || !trade.canRefund} onClick={() => prepare('refund')}>Review refund</button>
      {trade.canWithdraw && <button disabled={exitBusy} onClick={() => prepare('withdraw')}>Review withdrawal</button>}
    </div>
    {trade.recoveryUnresolved && <p className="notice" role="status" data-testid="recovery-unresolved">Unresolved: an earlier transaction of this trade could not be checked, so this trade offers no new transaction.
      The escrow state above and the exits of your other trades are checked separately. Do not send the transaction again. Refresh, and compare with your wallet history.</p>}
    {trade.intents.length > 0 && <details><summary>Transaction recovery status</summary><ul>{trade.intents.map(intent => <li key={intent.id} className="localnet-copy-row">{intent.action} · {intent.state}{intent.unsettled && ' (not verified)'}{intent.hash && <> · <code>{intent.hash}</code>{' '}<CopyButton value={intent.hash} label="transaction hash" /></>}</li>)}</ul><p className="helper">An uncertain submission must be reconciled before another transaction can be prepared.</p></details>}
    {trade.intents.map(intent => intent.canRecoverApproval === true && intent.action === 'approve' &&
      intent.state === 'broadcast-unknown' && intent.hash === null
      ? <ApprovalRecovery key={`${trade.id}:${intent.id}`} tradeId={trade.id} intentId={intent.id} busy={busy} send={send}
          onVerified={setCheckedApproval} />
      : null)}
    {recovered && (recovered.state === 'finalized' || recovered.state === 'failed') &&
      <p role="status">Approval receipt verified. The original transaction {recovered.state === 'failed' ? 'reverted' : 'succeeded'}.
        This check sent no transaction. See Transaction recovery status for the hash.</p>}
    <h4>Encrypted trade messages</h4>
    {chatView.unavailable ? <p className="notice" role="status">Encrypted chat history is unavailable. Refresh to try again. See the escrow status above for release, refund, or receipt options that work directly on chain without chat.</p> : <>
      <ol className="localnet-messages" aria-label="Trade messages">{chatView.entries.map(entry => <li key={entry.id} className={`localnet-message localnet-message-${entry.direction}`} data-chat-seq={entry.sequence} data-delivery={entry.deliveryIndicator}>
        <div className="localnet-message-meta">
          <span className="localnet-message-seq" aria-label={`Message ${entry.sequence}`}>{'#'}{entry.sequence}</span>
          <strong>{entry.senderLabel}:</strong>
          {entry.formattedTime && <time className="localnet-message-time">{entry.formattedTime}</time>}
          <span className={`localnet-delivery-badge localnet-delivery-${entry.deliveryIndicator}`}>{entry.deliveryLabel}</span>
          {entry.canResend && <button type="button" className="localnet-chat-retry-btn" disabled={busy || chatBusy} onClick={() => { void send({ type: 'chat.retry', tradeId: trade.id, messageId: entry.id }); }}>
            Resend ({entry.retriesLeft} left)
          </button>}
        </div>
        <span className="localnet-preserve">{entry.text}</span>
      </li>)}</ol>
      <form onSubmit={event => submitChat(event)}>
        <label htmlFor={`chat-${trade.id}`}>Message to peer</label><textarea id={`chat-${trade.id}`} rows={2} maxLength={4000} required value={text} onChange={event => { const next = event.target.value; textRef.current = next; setText(next); }} />
        <div className="actions"><button disabled={busy || chatBusy || !!trade.chatRefusal || !text.trim()} type="submit">Send encrypted message</button></div>
      </form>
    </>}
    {evidence?.()}
    {trade.canArchive && <ArchiveTrade key={`archive:${trade.id}`} tradeId={trade.id} settled={trade.chainState !== 'absent'} busy={busy} send={send} />}
  </article>;
}

/** Explicit, per-trade deletion. Unmounting drops the tick, so a trade that stops qualifying needs a new decision. */
function ArchiveTrade({ tradeId, settled, busy, send }: { tradeId: string; settled: boolean; busy: boolean; send: Send }) {
  const [confirmed, setConfirmed] = useState(false);
  const archive = () => {
    if (busy || !confirmed) return;
    setConfirmed(false);
    void send({ type: 'trade.archive', tradeId, confirmed: true });
  };
  return <details>
    <summary>Archive this trade</summary>
    <p>Archiving permanently deletes the saved terms, payment instructions and acceptance proof of this trade from this profile, and frees one trade slot. It cannot be undone, opens no wallet prompt and moves no funds. These terms stay blocked in this profile.</p>
    <p>First use Download unchecked encrypted backup under Backup and recovery if you may need this record later.{settled ? ' If the payout was deferred, check the settlement receipt and note the escrow address before you archive.' : ''}</p>
    <p className="helper">Encrypted messages and transaction recovery records stay in the profile. They are no longer shown here.</p>
    <label className="checkbox-label"><input type="checkbox" autoComplete="off" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
      I understand that this profile will permanently lose its record of this trade.</label>
    <div className="actions"><button disabled={busy || !confirmed} onClick={archive}>Archive trade permanently</button></div>
  </details>;
}

function ApprovalRecovery({ tradeId, intentId, busy, send, onVerified }: {
  tradeId: string; intentId: string; busy: boolean; send: Send; onVerified: (id: string) => void;
}) {
  const id = useId(), [valid, setValid] = useState<boolean | null>(null);
  const matches = (value: string) => value.length === 66 && /^0x[0-9a-fA-F]{64}$/.test(value);
  const check = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('approval-hash') as HTMLInputElement;
    if (busy || !matches(field.value)) return;
    const hash = field.value.toLowerCase();
    field.value = ''; setValid(null);
    void send({ type: 'approval.recover', tradeId, intentId, hash }).then(result => {
      if (result?.ok) onVerified(intentId);
    });
  };
  return <form aria-label="Recover an unconfirmed approval" autoComplete="off" onSubmit={check}>
    <p className="helper" id={id + '-help'}>Find the original token approval in your wallet history. Enter its hash as 0x followed by 64 hexadecimal characters.
      This check opens no wallet prompt and never retries the approval. Its status stays uncertain until a matching receipt is finalized.</p>
    <label htmlFor={id}>Approval transaction hash</label>
    {/* One extra character keeps a long paste invalid instead of silently truncating it to a valid hash. */}
    <input id={id} name="approval-hash" type="text" dir="ltr" required maxLength={67} disabled={busy} autoComplete="off" spellCheck={false}
      autoCapitalize="none" autoCorrect="off" aria-describedby={id + '-help'} aria-invalid={valid === false}
      pattern="0x[0-9a-fA-F]{64}" onChange={event => setValid(matches(event.currentTarget.value))} />
    <div className="actions"><button type="submit" disabled={busy || !valid}>Check approval receipt</button></div>
  </form>;
}

/** Accessible copy control for public identifiers only (never passphrases or secrets) with manual-selection fallback. */
function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState('');
  const [copied, setCopied] = useState(false);
  const copy = async (button: HTMLButtonElement | null) => {
    const fallbackTarget = button?.parentElement?.previousElementSibling ?? null;
    const result = await copyTextToClipboard(value, { label, fallbackTarget });
    setStatus(result.message);
    setCopied(result.ok);
  };
  return <span className="localnet-copy-wrap">
    <button type="button" className="localnet-copy-btn" aria-label={`Copy ${label}`} onClick={event => { void copy(event.currentTarget); }}>
      {copied ? 'Copied' : 'Copy'}
    </button>
    {status && <span className="localnet-copy-status" role="status" aria-live="polite">{status}</span>}
  </span>;
}

export function LocalnetRoot() {
  const [config, setConfig] = useState<LocalnetConfig | null>(null), [snapshot, setSnapshot] = useState<LocalnetSnapshot | null>(null);
  const [startup, setStartup] = useState('Checking the local test network configuration.'), [error, setError] = useState<string | null>(null);
  const [walletAvailable, setWalletAvailable] = useState(false);
  const [choosingWallet, setChoosingWallet] = useState(false), [walletName, setWalletName] = useState<string | null>(null);
  const [pending, setPending] = useState(false), [clock, setClock] = useState(Date.now());
  const [autoLocked, setAutoLocked] = useState(false);
  const client = useRef<LocalnetClient | null>(null), pendingRef = useRef(false), epoch = useRef(0), lockWatch = useRef<LockWatch | null>(null);
  const [chatPending, setChatPending] = useState(false), chatRef = useRef(0);
  useEffect(() => {
    let ended = false, owned: LocalnetClient | null = null, unsubscribe = () => {};
    void (async () => {
      try {
        const loaded = await loadInjectedLocalnetConfig(); if (ended) return;
        let provider: Eip1193Provider | null = null;
        try {
          provider = (window as Window & { ethereum?: Eip1193Provider }).ethereum ?? null;
        } catch { /* Locked ciphertext export remains available without an injected wallet. */ }
        owned = createLocalnetClient(loaded, provider); client.current = owned; setConfig(loaded); setWalletAvailable(owned.walletAvailable);
        unsubscribe = owned.subscribe(value => { if (!ended) setSnapshot(value); });
        const result = await owned.request({ type: 'status' });
        if (!ended) { setSnapshot(result.snapshot); setStartup(''); }
      } catch { if (!ended) setStartup('The local test configuration or profile service could not start. Reload after checking the local harness.'); }
    })();
    const hide = () => {
      if (document.visibilityState !== 'hidden') return;
      const generation = ++epoch.current;
      pendingRef.current = false; setPending(false); setSnapshot(null);
      void owned?.request({ type: 'profile.lock' }).then(result => {
        if (!ended && generation === epoch.current) setSnapshot(result.snapshot);
      }, () => { if (!ended && generation === epoch.current) setStartup('The profile session ended. Reload to reopen it.'); });
    };
    document.addEventListener('visibilitychange', hide);
    return () => { ended = true; epoch.current++; document.removeEventListener('visibilitychange', hide); unsubscribe(); owned?.dispose(); client.current = null; };
  }, []);
  const watchLock = (event: LockEvent) => { const next = observeLock(lockWatch.current, event); lockWatch.current = next; setAutoLocked(next.notice); };
  useEffect(() => { watchLock({ type: 'snapshot', snapshot }); }, [snapshot]);
  useEffect(() => { if (!snapshot?.review) return; const timer = setInterval(() => setClock(Date.now()), 500); return () => clearInterval(timer); }, [snapshot?.review]);
  /** Chat has its own pending state, so a slow message never disables an exit. Its result is dropped once the profile changed. */
  const sendChat = async (command: Extract<LocalnetCommand, { type: 'chat.send' | 'chat.retry' }>): Promise<LocalnetResult | undefined> => {
    const owned = client.current, profileId = owned?.snapshot()?.profileId;
    if (!owned || !profileId || pendingRef.current || chatRef.current) return undefined;
    const own = chatRef.current = ++epoch.current;
    const current = () => chatRef.current === own && client.current === owned && owned.snapshot()?.profileId === profileId;
    setChatPending(true); setError(null);
    try {
      const result = await owned.request(command);
      if (!current()) return undefined;
      setSnapshot(owned.snapshot());
      if (!result.ok && !pendingRef.current) setError(safeCode(result.code));
      return result;
    } catch { if (current() && !pendingRef.current) setError('SERVICE_UNAVAILABLE'); return undefined; }
    finally { if (chatRef.current === own) { chatRef.current = 0; setChatPending(false); } }
  };
  const send: Send = async command => {
    if (typeof command !== 'function' && (command.type === 'chat.send' || command.type === 'chat.retry')) return sendChat(command);
    const owned = client.current;
    const interrupts = typeof command !== 'function' && (command.type === 'profile.lock' || command.type === 'review.cancel');
    if (!owned || (pendingRef.current && !interrupts)) return undefined;
    const profileId = owned.snapshot()?.profileId;
    const generation = ++epoch.current;
    pendingRef.current = true; setPending(true); setError(null);
    try {
      const result = await runLocalnetUiCommand(command,
        () => generation === epoch.current && client.current === owned && owned.snapshot()?.profileId === profileId,
        prepared => owned.request(prepared));
      if (!result || generation !== epoch.current) return undefined;
      setSnapshot(owned.snapshot());
      if (!result.ok && !(typeof command !== 'function' && command.type === 'backup.verify' && result.snapshot.profileId))
        setError(typeof command !== 'function' && command.type === 'payment.check' && result.code !== 'PAYMENT_WINDOW_CLOSED'
        ? 'PAYMENT_UNVERIFIED' : safeCode(result.code));
      return result;
    } catch { if (generation === epoch.current) setError('SERVICE_UNAVAILABLE'); return undefined; }
    finally { if (generation === epoch.current) { pendingRef.current = false; setPending(false); } }
  };
  const verificationProfile = snapshot?.profileId;
  const verifyBackup = useCallback<Verify>(async command => {
    const owner = client.current;
    if (!owner || verificationProfile !== command.profileId || owner.snapshot()?.profileId !== command.profileId) return null;
    const result = await send(command);
    if (!result || owner !== client.current || owner.snapshot()?.profileId !== command.profileId) return null;
    return result.ok ? result.backupVerification ?? null : result.code;
  }, [verificationProfile]);
  const unlocked = snapshot?.profileId !== null && snapshot?.profileId !== undefined && snapshot.phase !== 'locked';
  // Chain state changes only on explicit commands, and a trade card is stale after 60 s. While this tab is visible, repeat the same
  // read-only refresh the button sends, every 30 s, for a profile that has a trade waiting on the chain. Any other command stays
  // explicit. The loop is armed only when a trade exists and no error is showing (so a silent poll never wipes a notice and a failed
  // one pauses until a person acts); each tick re-judges visibility, wallet, review, typing and any command in flight on live state.
  // `refresh` is not counted as activity by the controller, so polling cannot extend the idle lock. While it runs, the screen is busy.
  // Known and accepted: the controller's refresh clears each trade's checked settlement receipt, exactly as the button does, so a
  // receipt shown for a settled trade can disappear on a tick while another trade still waits. Checking it again brings it back.
  const watchChain = unlocked && !error && (snapshot?.trades.length ?? 0) > 0;
  useEffect(() => {
    if (!watchChain) return;
    return scheduleAutoRefresh({
      due: () => shouldAutoRefresh(client.current?.snapshot() ?? null,
        { visible: document.visibilityState === 'visible', pending: pendingRef.current, editing: isEditingField(document.activeElement) }),
      run: () => send({ type: 'refresh' }),
    });
  }, [watchChain]);
  const busy = pending || snapshot?.phase === 'working', review = snapshot?.review;
  const exitBusy = pending || snapshot?.phase === 'working' && snapshot.receiving !== true;
  const selectWallet = (provider: Eip1193Provider, name: string): boolean => {
    const owner = client.current;
    if (!owner || pendingRef.current || owner.snapshot()?.phase !== 'locked') return false;
    const selected = owner.selectLockedWallet(provider);
    setWalletAvailable(owner.walletAvailable);
    if (selected || !owner.walletAvailable) setWalletName(selected ? name : null);
    return selected;
  };
  return <FactsScope config={config}><main className="localnet-journey" data-profile="localnet" data-release-enabled="0">
    <p className="warning" role="note">{LOCALNET_BANNER}</p>
    <h1>Trade on your local network</h1>
    <p className="lead">Separate buyer and seller profiles, private terms, and an external wallet for every signature and transaction.</p>
    {startup && <p role="status">{startup}</p>}
    {error === 'PAYMENT_WINDOW_CLOSED' ? <p className="warning" role="alert">{t.paymentWindowClosed}</p>
      : error === 'PAYMENT_UNVERIFIED' ? <p className="warning" role="alert">{t.paymentUnavailable}</p>
      : error === 'UNSAFE_PAYMENT_TEXT' ? <p className="warning" role="alert">{t.instructionsHidden}</p>
      : error === 'NEGOTIATION_DELIVERY_UNKNOWN' ? <p className="notice error" role="alert">The negotiation ended here. The relay did not confirm delivery, so your peer may still see it as open. Ending is final here and this message cannot be retried.</p>
      : error === 'RELAY_ACK_UNKNOWN' && snapshot?.sessions.some(session => session.deliveryPending && session.deliveryPending.retriesLeft > 0)
        ? <p className="notice error" role="alert"><code>RELAY_ACK_UNKNOWN</code>. The relay did not confirm it received the last message, so it may already have been delivered. Messages waiting for confirmation are listed under Private negotiations, where Retry delivery sends the identical message again. Do not create or sign a new one.</p>
      : error === 'DELIVERY_RETRY_UNAVAILABLE' ? <p className="notice error" role="alert">This message can no longer be sent again, and nothing was sent. The negotiation moved on, the message expired, or its attempts are used up. Check Private negotiations. If it is stuck, cancel it where offered or wait for it to expire, then negotiate again from Local offers.</p>
      : error === 'AD_WITHDRAWAL_DELIVERY_UNKNOWN' ? <p className="notice error" role="alert">The offer was withdrawn in this session. The relay did not confirm the request. The offer may reappear until it expires.</p>
      : error === 'CHAT_DELIVERY_UNKNOWN' ? <p className="notice error" role="alert">The message was saved locally, but the relay did not confirm delivery. Your peer may not see it. You can use Resend on the message while this session stays unlocked. Funded escrow release, timeout refund, and receipt checks work directly on chain without chat.</p>
      : error === 'CHAT_HISTORY_FULL' ? <p className="notice error" role="alert"><code>CHAT_HISTORY_FULL</code>. The message was not sent, because the saved chat of this trade is full. Release, refund and receipt checks work directly on chain without chat.</p>
      : error === 'AD_UNAVAILABLE' ? <p className="notice error" role="alert">This offer changed or is no longer available. Check the current listing before trying again.</p>
      : error === 'WRONG_CHAIN' ? <p className="notice error" role="alert"><code>WRONG_CHAIN</code>. Reconnect the original wallet on local chain 31337 and refresh. If a transaction is still marked prepared, wait for more blocks and refresh again before starting a new review.</p>
      : error === 'APPROVAL_UNVERIFIED' ? <p className="notice error" role="alert">The approval receipt could not be verified. The transaction remains uncertain. Check the original transaction in your wallet history. Do not submit another approval.</p>
      : error === 'TRADE_NOT_ARCHIVABLE' ? <p className="notice error" role="alert">This trade cannot be archived yet, and nothing was deleted. It must be released or refunded, or stay unfunded past its acceptance deadline on the chain, with no unresolved transaction. Refresh and check again.</p>
      : error === 'LIMIT_EXCEEDED' && snapshot?.tradeCapacity && snapshot.tradeCapacity.used >= snapshot.tradeCapacity.limit
        ? <p className="notice error" role="alert">All {snapshot.tradeCapacity.limit} trade slots in this profile are in use. Archive a finished trade under Your trades, then try again.</p>
      : error === 'RECEIPT_UNVERIFIED' ? <p className="notice error" role="alert">{t.receiptFailed}</p>
      : error && <ResultNotice code={error} />}
    {snapshot && config && <>
      <section className="localnet-status" aria-label="Current session" data-profile-id={snapshot.profileId ?? ''}>
        <p>Profile: <strong>{unlocked ? 'unlocked' : 'locked'}</strong> · Relay: <span data-testid="relay-state">{snapshot.relay}</span></p>
        <p className="helper" data-testid="relay-sentence"><RelayNote state={snapshot.relay} /></p>
        {walletAvailable && <p>Wallet provider: <bdi>{walletName ?? 'Browser default'}</bdi> (unverified)</p>}
        {unlocked && <><p className="helper">Profile <code>{snapshot.profileId}</code><br />Messaging identity <code>{snapshot.publicKey}</code></p>
          <p className="localnet-copy-row">Wallet: <code data-testid="wallet-account">{snapshot.wallet?.account ?? 'not connected'}</code>{snapshot.wallet?.account && <>{' '}<CopyButton value={snapshot.wallet.account} label="wallet account" /></>}</p>
          <SessionLockNote />
          <p className="helper localnet-copy-row" data-testid="wallet-network">Wallet prompts here use local EVM chain <code>{config.network.chainIdentity}</code> and
            {' '}escrow <code>{config.network.deployments[0]?.address}</code>{config.network.deployments[0]?.address && <>{' '}<CopyButton value={config.network.deployments[0].address} label="escrow address" /></>}. Check that your wallet shows this chain before approving.
            Connecting asks your wallet to share an account. It moves no funds.</p>
          <div className="actions"><button disabled={exitBusy} onClick={() => { void send({ type: 'wallet.connect' }); }}>Connect wallet</button><button disabled={exitBusy || !snapshot.wallet} onClick={() => { void send({ type: 'refresh' }); }}>Refresh chain and messages</button><button onClick={() => { watchLock({ type: 'user-lock' }); void send({ type: 'profile.lock' }); }}>Lock profile</button></div>
          <StoragePersistenceNote client={client.current} />
          {error && <AutoRefreshPausedNote snapshot={snapshot} />}</>}
      </section>
      {!unlocked && autoLocked && <AutoLockNotice />}
      {!unlocked && <LocalnetWalletPicker disabled={busy || !!startup || !!snapshot.restoreUncertain} onActive={setChoosingWallet} onSelect={selectWallet} />}
      {!walletAvailable && <p className="notice">No compatible EVM wallet is selected. You can still export a locked profile stored in this browser. Use Find wallets to select one before opening or restoring a profile.</p>}
      {snapshot.restoredProfileId && <p className="notice" role="status">
        Backup saved as profile <code>{snapshot.restoredProfileId}</code>. {snapshot.profileId === snapshot.restoredProfileId
          ? 'Connect your wallet and refresh chain state before acting.'
          : 'It is locked. Select this ID and unlock it before importing again. If identity linking was interrupted, use Finish an interrupted restore.'}
      </p>}
      {!unlocked && walletAvailable && <ProfileForms key={snapshot.profileIds.join(',')} snapshot={snapshot} busy={busy || choosingWallet} send={send} />}
      {!unlocked && snapshot.profileIds.length > 0 && <LockedBackup profiles={snapshot.profileIds} busy={busy} send={send} />}
      {unlocked && <div key={`private:${snapshot.profileId}`} data-private="localnet-profile">
        {review && <section className="panel localnet-review" role="region" aria-label="Wallet action review">
          <h2>Review: {labels[review.action]}</h2>
          {(review.action === 'offer' || review.action === 'accept') && <p className="warning">{t.paymentSafetyReview}</p>}
          <dl className="localnet-facts">{review.fields.map((field, index) => {
            const checked = field.label === 'Payment instructions' ? checkDisplayText(field.value) : null;
            return <div key={index}><dt>{field.label}</dt><dd className="localnet-preserve">
              {checked?.ok && checked.mixedScript && <span className="notice error" role="alert">{t.mixedScript}</span>}
              {checked && !checked.ok ? t.instructionsHidden : field.value}
            </dd></div>;
          })}</dl>
          <LocalnetReviewReading fields={review.fields} assets={config.network.assets} requests={review.walletRequests} />
          <p>{review.walletRequests.length} wallet {review.walletRequests.length === 1 ? 'prompt' : 'prompts'} will follow your confirmation. Check each wallet request against these terms.</p>
          <ReviewCountdown expiresAtMs={review.expiresAtMs} now={clock} />
          {clock >= review.expiresAtMs && <p role="alert">This review expired. Cancel it and prepare a fresh review.</p>}
          <ReviewActions key={`${review.action}:${review.id}`} review={review} busy={review.action === 'release' || review.action === 'refund' || review.action === 'withdraw' ? exitBusy : busy} expired={clock >= review.expiresAtMs} send={send} />
        </section>}
        <Market config={config} snapshot={snapshot} busy={busy || Boolean(review)} send={send}
          exact={(baseUnits, assetId) => exactAmount(baseUnits, assetId, config.network.assets)}
          filterAds={(ads, criteria, nowMs) => filterLocalnetAds(ads, criteria, nowMs)}
          republishDraft={(ad, allowedAssetIds) => buildRepublishDraft(ad, allowedAssetIds)}
          maxAmountDigits={typeof AD_PUBLISH_AMOUNT_MAX_DIGITS === 'number' ? AD_PUBLISH_AMOUNT_MAX_DIGITS : 38}
          relayNote={snapshot.relay === 'open' ? undefined : <RelayNote state={snapshot.relay} offers />}
          walletNote={snapshot.wallet ? undefined : <WalletNote />} />
        <Sessions snapshot={snapshot} busy={busy || Boolean(review)} send={send} />
        <TradeList snapshot={snapshot} busy={busy || Boolean(review)} exitBusy={exitBusy || Boolean(review)} chatBusy={chatPending} send={send} />
      </div>}
      {walletAvailable && <BackupPanel key={`backup:${snapshot.profileId ?? 'locked'}`} unlocked={unlocked} busy={busy || choosingWallet} send={send} uncertain={!!snapshot.restoreUncertain} />}
      {unlocked && snapshot.profileId && <LocalBackupVerification key={snapshot.profileId}
        profileId={snapshot.profileId} busy={busy || !!review} verify={verifyBackup} />}
    </>}
  </main></FactsScope>;
}

/** Every trade gets its own display-only status card, derived from the session list and the clock at render time. */
function TradeList({ snapshot, busy, exitBusy = busy, chatBusy = false, send, now }: { snapshot: LocalnetSnapshot; busy: boolean; exitBusy?: boolean; chatBusy?: boolean; send: Send; now?: () => number }) {
  const [category, setCategory] = typeof useState === 'function' ? useState<TradeCategoryFilter>('all') : (['all', () => {}] as const);
  const [query, setQuery] = typeof useState === 'function' ? useState('') : (['', () => {}] as const);
  const capacity = snapshot.tradeCapacity;
  const filtered = typeof filterLocalnetTrades === 'function'
    ? filterLocalnetTrades(snapshot.trades, { category, query })
    : {
        trades: snapshot.trades,
        counts: { all: snapshot.trades.length, active: 0, 'action-needed': 0, settled: 0, 'expired-or-unfunded': 0 },
        total: snapshot.trades.length,
      };
  const visibleTradeIds = new Set(filtered.trades.map(trade => trade.id));
  const tabs: readonly { readonly id: TradeCategoryFilter; readonly label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'active', label: 'Active' },
    { id: 'action-needed', label: 'Needs action' },
    { id: 'settled', label: 'Settled' },
    { id: 'expired-or-unfunded', label: 'Expired / unfunded' },
  ];
  const hasFilter = category !== 'all' || query.trim() !== '';
  return <section aria-labelledby="trades-title">
    <h2 id="trades-title">Your trades</h2>
    {capacity && <p className="helper" data-testid="trade-capacity">Trade slots used: {capacity.used} of {capacity.limit}</p>}
    {capacity && capacity.used >= capacity.limit && <p className="notice" role="status">This profile cannot save another trade. New terms cannot be offered or accepted until you archive a finished one. Open trades keep working.</p>}
    {snapshot.quarantinedTrades?.map(trade => <QuarantinedTrade key={trade.key} trade={trade} />)}
    {snapshot.trades.length === 0 && !snapshot.quarantinedTrades && <p className="helper">Agreed terms and recovery records will appear here.</p>}
    {snapshot.trades.length > 0 && <div className="localnet-trade-filters" role="region" aria-label="Filter trades">
      <div className="localnet-filter-tabs" role="group" aria-label="Trade status filters">
        {tabs.map(tab => <button key={tab.id} type="button" className="localnet-filter-tab" aria-pressed={category === tab.id} onClick={() => setCategory(tab.id)}>
          {tab.label} ({filtered.counts[tab.id]})
        </button>)}
      </div>
      <div className="localnet-trade-search">
        <label htmlFor="localnet-trade-search">Search trades</label>
        <div className="localnet-trade-search-row">
          <input id="localnet-trade-search" type="search" value={query} placeholder="Trade ID, wallet, currency, or asset" onChange={event => setQuery(event.target.value)} />
          {hasFilter && <button type="button" onClick={() => { setCategory('all'); setQuery(''); }}>Clear filters</button>}
        </div>
      </div>
    </div>}
    {snapshot.trades.length > 0 && filtered.trades.length === 0 && <p className="notice" role="status" data-testid="trades-filter-empty">
      No trades match the current filter. Clear the search or select All ({filtered.total}) to see all saved trades.
    </p>}
    {snapshot.trades.map(trade => {
      const isHidden = !visibleTradeIds.has(trade.id);
      return <div key={trade.id} hidden={isHidden} data-trade-filtered-out={isHidden ? 'true' : undefined}>
        <Trade trade={trade} busy={busy} exitBusy={exitBusy} chatBusy={chatBusy} send={send} facts={() => <LocalnetTradeFacts trade={trade} />} notes={() => <TradeNotes trade={trade} />}
          evidence={() => <LocalnetEvidencePanel trade={trade} storage={createVaultEvidenceStorage(trade, send)} />} status={
            <LocalnetTradeStatus trade={trade} sessions={snapshot.sessions} now={now}
              renderReceipt={() => <SettlementReceipt trade={trade} busy={busy}
                priorCreditOf={trade.priorCreditOf ?? undefined}
                withdrawalReceipt={trade.withdrawalReceipt ?? null}
                check={hash => { void send({ type: 'receipt.check', tradeId: trade.id, hash }); }}
                checkWithdrawal={hash => { void send({ type: 'withdrawal.check', tradeId: trade.id, hash }); }} />} />
          } />
      </div>;
    })}
  </section>;
}

/** Read-only record of a saved trade this build cannot act on. It takes no `send`, so it can never offer an action. */
function QuarantinedTrade({ trade }: { trade: LocalnetQuarantinedTrade }) {
  const reasons: Record<LocalnetQuarantinedTrade['reason'], string> = {
    UNKNOWN_NETWORK: 'This build does not list its network.', UNKNOWN_DEPLOYMENT: 'This build does not list its escrow deployment.',
    UNSUPPORTED_ASSET: 'This build does not support its asset.', UNSUPPORTED_CAPABILITY: 'Its terms need a capability this build does not support.',
    DEPLOYMENT_CHANGED: 'This build lists a different escrow address under the same deployment ID.',
    OVER_CAPACITY: 'This profile holds more trades than this build can open at once.' };
  return <article className="panel" data-testid="quarantined-trade">
    <h3>{trade.role === 'seller' ? 'Your sale' : 'Your purchase'} · not supported by this build</h3>
    <p className="notice" role="status"><code>{trade.reason}</code>. {reasons[trade.reason]} This record is read-only. Its chain state was not checked, so do not pay or assume that it is settled.</p>
    <dl className="localnet-facts">
      <dt>Trade ID (terms hash)</dt><dd>{trade.termsHash ? <code>{trade.termsHash}</code> : 'Unknown. This profile has no complete acceptance proof for these terms.'}</dd>
      <dt>Network and deployment</dt><dd><code>{trade.networkId}</code> · <code>{trade.deploymentId}</code></dd>
      <dt>Asset and amount</dt><dd>{trade.amountBaseUnits} base units · {trade.assetKind} <code>{trade.asset}</code></dd>
      <dt>Seller wallet</dt><dd><code>{trade.seller}</code></dd>
      <dt>Buyer wallet</dt><dd><code>{trade.buyer}</code></dd>
      <dt>Refund deadline</dt><dd>{trade.escrowExpirySeconds} Unix seconds</dd>
    </dl>
    <p>If this escrow was funded, use the offline canonical EVM recovery guide, <code>docs/recovery/CANONICAL-EVM.md</code>, with the trade ID and the original deployment.
      Its <code>inspect</code> command reads the escrow. <code>prepare-release</code>, <code>prepare-refund</code> and <code>prepare-withdraw</code> build unsigned calls for your own wallet.</p>
    <p className="helper">{trade.reason === 'OVER_CAPACITY' ? 'Archive a finished trade, then lock and unlock this profile to open this one.'
      : 'A build that lists the original deployment and asset opens this trade again.'} It uses one trade slot and cannot be archived here.</p>
  </article>;
}
