import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AppServices } from '../app-services.ts';
import { CreateForm, ExportForm, RestoreForm, UnlockForm } from './VaultForms.tsx';
import { messages as m } from './messages.ts';
import type { Route } from './routes.ts';
import type { Diagnostics } from '../../../../packages/diagnostics/index.ts';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import { RecoveryReferencesPanel } from './RecoveryReferencesPanel.tsx';
import { BackupVerificationForm } from './BackupVerificationForm.tsx';
import { BackupInspectionForm, type BackupInspectionServices } from './BackupInspectionForm.tsx';
import { backupInspectionCopy } from './backup-inspection-copy.ts';
import { RetentionPreviewPanel } from './RetentionPreviewPanel.tsx';
import { PrivacyStatusPanel, type SettingsEndpointSource } from './PrivacyStatusPanel.tsx';
import { SignedUpdatePanel } from './SignedUpdatePanel.tsx';
import { GenericAppShare } from './GenericAppShare.tsx';
import type { AssetUpdateController } from '../../../../packages/security/update-view.ts';
import { localeStore, type BundledLocaleStore } from './locale/runtime.ts';
import { TradeGuide } from './guide/TradeGuide.tsx';

const pageTitleSources: Readonly<Record<Route['page'], () => string>> = {
  home: () => m.homeTitle, offers: () => m.offersTitle, trade: () => m.tradeTitle,
  recovery: () => m.recoveryTitle, settings: () => m.settingsTitle, unknown: () => m.unknownTitle,
};
/** Live getters: a title read after a language change shows the selected bundle, never the load-time text. */
export const pageTitle: Readonly<Record<Route['page'], string>> = Object.freeze(Object.defineProperties({},
  Object.fromEntries(Object.entries(pageTitleSources).map(([page, read]) => [page, { enumerable: true, get: read }]))) as Record<Route['page'], string>);

export function Home({ services, unlocked, restoredProfileId, onSelectionConsumed }: { readonly services: AppServices | null; readonly unlocked: boolean;
  readonly restoredProfileId: string; readonly onSelectionConsumed: () => void }) {
  const [open, setOpen] = useState<'none' | 'unlock' | 'create'>(restoredProfileId ? 'unlock' : 'none');
  const [createdId, setCreatedId] = useState('');
  const unlockButton = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const previous = useRef<'none' | 'unlock' | 'create'>('none');
  const wasUnlocked = useRef(unlocked);
  useEffect(() => {
    // The unlock notification may unmount the form before its command reply. Consume the handoff
    // on that transition; arriving here with another unlocked profile still requires explicit lock.
    const opened = unlocked && !wasUnlocked.current;
    wasUnlocked.current = unlocked;
    if (opened) { setOpen('none'); onSelectionConsumed(); }
  }, [unlocked, onSelectionConsumed]);
  useEffect(() => {
    if (previous.current !== 'none' && open === 'none') (previous.current === 'create' ? createButton : unlockButton).current?.focus();
    previous.current = open;
  }, [open]);
  return <>
    <p className="lead">{m.homeIntro}</p>
    <section className="panel" aria-labelledby="available-title">
      <p className="eyebrow">{m.localOnly}</p>
      <h2 id="available-title">{m.readyTitle}</h2>
      <p>{services ? m.readyText : m.unavailable}</p>
      {restoredProfileId ? <p role="status">{m.restoredSelection(restoredProfileId)}</p> : null}
      {restoredProfileId && unlocked ? <p>{m.lockToOpenRestored}</p> : null}
      {unlocked ? <>{createdId ? <p className="notice" role="status">{m.created(createdId)}</p> : null}<p role="status">{m.unlockedHelp}</p></> :
        services ? open === 'unlock' ? <UnlockForm services={services} initialProfileId={restoredProfileId} onCancel={() => { setOpen('none'); onSelectionConsumed(); }} />
          : open === 'create' ? <CreateForm services={services} onDone={id => { setCreatedId(id ?? ''); setOpen('none'); }} />
          : <div className="actions">
            <button ref={unlockButton} className="primary" type="button" onClick={() => { setCreatedId(''); setOpen('unlock'); }}>{m.unlock}</button>
            <button ref={createButton} type="button" onClick={() => { setCreatedId(''); setOpen('create'); }}>{m.create}</button>
          </div>
        : null}
    </section>
    <TradeGuide />
    <section className="plain-section" aria-labelledby="disabled-title">
      <h2 id="disabled-title">{m.disabledTitle}</h2><p>{m.disabledText}</p>
      <div className="actions"><a href="#/offers">{m.openOffers}<span aria-hidden="true"> →</span></a>
        <a href="#/recovery">{m.openRecovery}<span aria-hidden="true"> →</span></a></div>
    </section>
  </>;
}

const noPersistenceSubscription = () => () => {};
const missingPersistence = () => null;

function StoragePersistenceStatus({ services }: { readonly services: AppServices | null }) {
  const read = services?.storagePersistence ?? missingPersistence;
  const subscribe = services?.subscribeStoragePersistence ?? noPersistenceSubscription;
  const persistence = useSyncExternalStore(subscribe, read, read);
  if (!persistence) return null;
  const copy = persistence.status === 'persisted' ? m.storagePersistencePersisted
    : persistence.status === 'not-persisted' ? m.storagePersistenceNotPersisted
    : persistence.status === 'unsupported' ? m.storagePersistenceUnsupported
    : m.storagePersistenceUnknown;
  return <p role="status">{copy}</p>;
}

export function Recovery({ services, onOpenRestored, recoveryVerifier = null }: {
  readonly services: AppServices | null;
  readonly onOpenRestored: (profileId: string) => void;
  readonly recoveryVerifier?: import('react').ComponentType<{ readonly defaultOpen?: boolean }> | null;
}) {
  const [inventoryVersion, setInventoryVersion] = useState(0);
  const inspectable: BackupInspectionServices | null = services;
  return <>
    <p className="lead">{m.recoveryIntro}</p>
    <section className="plain-section" aria-labelledby="origin-title"><h2 id="origin-title">{m.originTitle}</h2><p>{m.originHelp}</p><StoragePersistenceStatus services={services} /></section>
    <section className="panel" aria-labelledby="backup-title">
      <h2 id="backup-title">{m.backupTitle}</h2><p>{m.backupHelp}</p>
      <div className="warning"><strong>{m.unchecked}</strong><p>{m.uncheckedHelp}</p></div>
      {services ? <ExportForm services={services} refresh={inventoryVersion} /> : <p>{m.unavailable}</p>}
    </section>
    <section className="panel" aria-labelledby="verification-title">
      <h2 id="verification-title">{m.backupVerifyTitle}</h2><p>{m.backupVerifyHelp}</p><p className="helper">{m.backupVerifyScope}</p>
      {services ? <BackupVerificationForm services={services} /> : <p>{m.unavailable}</p>}
    </section>
    {typeof inspectable?.inspectBackup === 'function' ? <section className="panel" aria-labelledby="inspection-title">
      <h2 id="inspection-title">{backupInspectionCopy.title}</h2><p>{backupInspectionCopy.help}</p>
      <BackupInspectionForm services={inspectable} />
    </section> : null}
    <section className="panel" aria-labelledby="restore-title">
      <h2 id="restore-title">{m.restoreTitle}</h2><p>{m.restoreHelp}</p><p>{m.recoveryRisk}</p>
      {services ? <RestoreForm services={services} onOpenRestored={onOpenRestored} onInventoryChanged={() => setInventoryVersion(v => v + 1)} /> : <p>{m.unavailable}</p>}
    </section>
    <RecoveryReferencesPanel services={services} VerifierPanel={recoveryVerifier} />
  </>;
}

export function Settings({ endpoints = null, diagnostics = null, services = null, scope, updates = null, appLink = null }: {
  readonly endpoints?: SettingsEndpointSource | null; readonly diagnostics?: Diagnostics | null;
  readonly services?: AppServices | null; readonly scope?: number;
  readonly updates?: AssetUpdateController | null; readonly appLink?: string | null;
}) {
  return <><p className="lead">{m.settingsIntro}</p>
    <section className="plain-section" aria-labelledby="privacy-title"><h2 id="privacy-title">{m.privacyTitle}</h2><p>{m.privacyHelp}</p></section>
    <PrivacyStatusPanel endpoints={endpoints} services={services} {...(scope === undefined ? {} : { scope })} />
    <RetentionPreviewPanel services={services} />
    {services?.storagePersistence ? <section className="plain-section" aria-labelledby="storage-persistence-title"><h2 id="storage-persistence-title">{m.storagePersistenceTitle}</h2><StoragePersistenceStatus services={services} /></section> : null}
    <section className="plain-section" aria-labelledby="trust-title"><h2 id="trust-title">{m.trustTitle}</h2><p>{m.trustHelp}</p></section>
    <SignedUpdatePanel controller={updates} />
    <section className="warning" aria-labelledby="framing-title"><h2 id="framing-title">{m.framingTitle}</h2><p>{m.framingHelp}</p></section>
    <section className="plain-section" aria-labelledby="locale-title"><h2 id="locale-title">{m.localeTitle}</h2><p>{m.localeHelp}</p><LocaleSelector /></section>
    <GenericAppShare appLink={appLink} />
    <DiagnosticsPanel service={diagnostics} />
  </>;
}

export function UnavailablePage({ page }: { readonly page: 'offers' | 'trade' | 'unknown' }) {
  const intro = page === 'offers' ? m.offersIntro : page === 'trade' ? m.tradeIntro : m.unknownHelp;
  return <section className="empty-state"><p className="lead">{intro}</p>
    {page === 'offers' ? <p>{m.offersHelp}</p> : page === 'trade' ? <p>{m.tradeHelp}</p> : null}
    <div className="actions"><a href="#/home">{m.returnHome}</a><a href="#/recovery">{m.openRecovery}</a></div>
  </section>;
}

/** Explicit display-language choice among compiled bundles. Never sniffs the browser language or loads a catalog. */
export function LocaleSelector({ store = localeStore }: { readonly store?: BundledLocaleStore }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const options = store.available();
  return <>
    {options.length > 1 ? <div className="field"><label htmlFor="locale-choose">{m.localeChoose}</label>
      <select id="locale-choose" value={snapshot.id} onChange={event => { store.select(event.currentTarget.value); }} aria-describedby="locale-choose-help">
        {options.map(option => <option key={option.id} value={option.id} lang={option.locale} dir={option.direction}>{option.locale}{option.display === 'development-fixture' ? ` (${option.id})` : ''}</option>)}
      </select><p id="locale-choose-help">{m.localeChooseHelp}</p></div> : null}
    {snapshot.display === 'development-fixture' ? <p role="note">{m.localeFixture}</p> : null}
    {snapshot.fallback ? <><p role="status">{m.localeFallback}</p><button type="button" onClick={() => { store.select('en'); }}>{m.localeUseSource}</button></> : null}
  </>;
}
