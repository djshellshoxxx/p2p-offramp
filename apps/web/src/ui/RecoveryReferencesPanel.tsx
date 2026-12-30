import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react';
import { MAX_RECOVERY_REFERENCE_EXPORT_BYTES, type RuntimeRecoveryReferences, type UnresolvedSubmission } from '../../../../packages/schemas/index.ts';
import type { AppServices, RuntimeErrorCode } from '../app-services.ts';
import { errorMessage } from './routes.ts';
import { recoveryReferenceMessages as m } from './recovery-reference-messages.ts';
const noSubscribe = () => () => {}, noScope = () => 0, locked = Object.freeze({ state: 'locked' as const }), lockedSnapshot = () => locked;
const copyMessages = Object.freeze({
  button: 'Copy previewed JSON',
  copied: 'Copied previewed recovery references to clipboard.',
  manual: 'Clipboard access is unavailable. Select and copy the exact JSON text above.',
});
const submissionMessages = Object.freeze({
  title: 'Unresolved submission',
  recorded: 'This transaction may have been sent, and this journal holds no final result. Do not send it again.',
  notRecorded: 'This journal holds no send marker and no final result. That does not prove the transaction was never sent. Do not send it again.',
  known: 'Look up this transaction on the original network first:',
  unknown: 'No transaction hash or signature is recorded. Check the wallet history and the escrow on the original network first.',
  missing: 'Unresolved submissions are not recorded in this view. That does not mean that nothing is pending.',
  scope: 'The file lists unresolved submissions for the selected references only.',
});
function SubmissionWarning({ entry }: { readonly entry: UnresolvedSubmission }) {
  return <p className="warning" data-unresolved-submission={entry.sendMarker}><strong>{submissionMessages.title}: {entry.action} · {entry.chain}.</strong>{' '}
    {entry.sendMarker === 'recorded' ? submissionMessages.recorded : submissionMessages.notRecorded}{' '}
    {entry.chainReference === null ? submissionMessages.unknown : <>{submissionMessages.known} <code><bdi dir="ltr">{entry.chainReference}</bdi></code></>}</p>;
}
interface Preview { readonly bytes: Uint8Array; readonly text: string; readonly revision: number; readonly offset: number; }
function download(bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/json' })), anchor = document.createElement('a');
  try { anchor.href = url; anchor.download = 'p2p-private-recovery-references.json'; document.body.append(anchor); anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
export function RecoveryReferencesPanel({ services, VerifierPanel = null }: {
  readonly services: AppServices | null;
  readonly VerifierPanel?: ComponentType<{ readonly defaultOpen?: boolean }> | null;
}) {
  const status = useSyncExternalStore(services?.subscribe ?? noSubscribe, services?.getSnapshot ?? lockedSnapshot, lockedSnapshot);
  const scope = useSyncExternalStore(services?.subscribe ?? noSubscribe, services?.selectionScope ?? noScope, noScope);
  const [loaded, setLoaded] = useState<{ readonly scope: number; readonly value: RuntimeRecoveryReferences } | null>(null);
  const [selected, setSelected] = useState<readonly number[]>([]), [consent, setConsent] = useState(false), [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<RuntimeErrorCode | null>(null), [notice, setNotice] = useState<'downloaded' | null>(null);
  const [copyNotice, setCopyNotice] = useState<'copied' | 'manual' | null>(null);
  const request = useRef<AbortController | null>(null), sequence = useRef(0), retainedPreview = useRef<Preview | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const previewTextarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);
  const page = status.state === 'unlocked' && loaded?.scope === scope ? loaded.value : null;
  const pageSummary = useRef<HTMLParagraphElement>(null);
  const pageTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const trigger = pageTrigger.current;
    if (page && trigger && (document.activeElement === trigger || document.activeElement === document.body)) {
      pageSummary.current?.focus();
    }
    pageTrigger.current = null;
  }, [page]);
  function discardPreview() { retainedPreview.current?.bytes.fill(0); retainedPreview.current = null; setPreview(null); setCopyNotice(null); }
  useLayoutEffect(() => {
    request.current?.abort(); sequence.current++; setLoaded(null); setSelected([]); setConsent(false); discardPreview(); setError(null); setNotice(null); setBusy(false);
  }, [scope, services]);
  useEffect(() => () => { request.current?.abort(); sequence.current++; retainedPreview.current?.bytes.fill(0); retainedPreview.current = null; }, [services]);
  const isCurrent = (token: number, captured: number, controller: AbortController) => !controller.signal.aborted && sequence.current === token &&
    services?.current.state === 'unlocked' && services.selectionScope() === captured;
  async function load(trigger: HTMLButtonElement, offset = 0, expectedRevision: number | null = null) {
    if (!services || services.current.state !== 'unlocked' || busy) return;
    const captured = services.selectionScope(), token = ++sequence.current, controller = new AbortController();
    pageTrigger.current = document.activeElement === trigger ? trigger : null;
    request.current?.abort(); request.current = controller; discardPreview(); setSelected([]); setConsent(false); setNotice(null); setError(null); setBusy(true);
    try {
      const result = await services.listRecoveryReferences(offset, expectedRevision, controller.signal);
      if (!isCurrent(token, captured, controller)) return;
      if (result.ok) setLoaded({ scope: captured, value: result.value }); else { setLoaded(null); setError(result.error.code); }
    } catch { if (isCurrent(token, captured, controller)) { setLoaded(null); setError('PROTOCOL_ERROR'); } }
    finally { if (isCurrent(token, captured, controller)) setBusy(false); if (request.current === controller) request.current = null; }
  }
  function showPreview() {
    discardPreview(); setError(null); setNotice(null);
    if (!page || !consent || selected.length === 0 || services?.selectionScope() !== scope) return;
    const items = selected.map(index => page.items[index]!), evidence = page.unresolvedSubmissions;
    const common = { authority: page.authority, localSnapshotRevision: page.revision, items };
    // Without evidence the file stays v1, which says "not recorded"; an empty v2 list would claim more than is known.
    const text = JSON.stringify(evidence === undefined ? { format: 'p2p-offramp/offline-recovery-references/v1', ...common }
      : { format: 'p2p-offramp/offline-recovery-references/v2', ...common, evidenceScope: 'listed-items-only',
        unresolvedSubmissions: evidence.filter(entry => items.some(item => item.recordId === entry.recordId)) }, null, 2), bytes = new TextEncoder().encode(text);
    if (bytes.length > MAX_RECOVERY_REFERENCE_EXPORT_BYTES) { bytes.fill(0); setError('LIMIT_EXCEEDED'); return; }
    const value = Object.freeze({ bytes, text, revision: page.revision, offset: page.offset }); retainedPreview.current = value; setPreview(value);
  }
  async function savePreview() {
    if (!services || !page || !preview || busy || !consent) return;
    const captured = services.selectionScope(), token = ++sequence.current, controller = new AbortController(), saved = preview;
    request.current = controller; setBusy(true); setNotice(null); setCopyNotice(null); setError(null);
    try {
      // The same revision must still be durable just before download; never export a mixed-page/profile result.
      const fresh = await services.listRecoveryReferences(saved.offset, saved.revision, controller.signal);
      if (!isCurrent(token, captured, controller) || retainedPreview.current !== saved) return;
      if (!fresh.ok || JSON.stringify(fresh.value) !== JSON.stringify(page)) {
        setLoaded(null); discardPreview(); setError(fresh.ok ? 'PROTOCOL_ERROR' : fresh.error.code); return;
      }
      download(saved.bytes); setNotice('downloaded');
    } catch { if (isCurrent(token, captured, controller)) { discardPreview(); setError('PROTOCOL_ERROR'); } }
    finally { if (isCurrent(token, captured, controller)) setBusy(false); if (request.current === controller) request.current = null; }
  }
  async function copyPreview() {
    if (!services || !page || !preview || busy || !consent) return;
    const captured = services.selectionScope(), token = ++sequence.current, controller = new AbortController(), saved = preview;
    request.current = controller; setBusy(true); setNotice(null); setCopyNotice(null); setError(null);
    try {
      // Re-verify the durable revision before copying so retired profiles or stale previews can never be copied.
      const fresh = await services.listRecoveryReferences(saved.offset, saved.revision, controller.signal);
      if (!isCurrent(token, captured, controller) || retainedPreview.current !== saved) return;
      if (!fresh.ok || JSON.stringify(fresh.value) !== JSON.stringify(page)) {
        setLoaded(null); discardPreview(); setError(fresh.ok ? 'PROTOCOL_ERROR' : fresh.error.code); return;
      }
      let copied = false;
      try {
        const nav = typeof navigator !== 'undefined' ? navigator : undefined;
        if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
          await nav.clipboard.writeText(saved.text);
          copied = true;
        }
      } catch { /* Fixed manual fallback never exposes browser or private exception text. */ }
      if (!isCurrent(token, captured, controller) || retainedPreview.current !== saved) return;
      if (copied) {
        setCopyNotice('copied');
      } else {
        previewTextarea.current?.focus();
        previewTextarea.current?.select();
        setCopyNotice('manual');
      }
    } catch { if (isCurrent(token, captured, controller)) { discardPreview(); setError('PROTOCOL_ERROR'); } }
    finally { if (isCurrent(token, captured, controller)) setBusy(false); if (request.current === controller) request.current = null; }
  }
  return <><section className="panel" aria-labelledby="recovery-references-title">
    <h2 id="recovery-references-title">{m.title}</h2><p>{m.help}</p><p className="warning">{m.unverified}</p><p className="helper">{m.private}</p>
    {status.state !== 'unlocked' ? <p role="status">{m.locked}</p> : <div className="actions">
      <button type="button" disabled={busy} onClick={event => { void load(event.currentTarget); }}>{page ? m.refresh : m.load}</button>
      {page && page.offset > 0 ? <button type="button" disabled={busy} onClick={event => { void load(event.currentTarget, page.offset - 64, page.revision); }}>{m.previous}</button> : null}
      {page?.nextOffset !== null && page?.nextOffset !== undefined ? <button type="button" disabled={busy} onClick={event => { void load(event.currentTarget, page.nextOffset!, page.revision); }}>{m.next}</button> : null}
    </div>}
    {busy ? <p role="status">{m.loading}</p> : null}{error ? <p className="notice error" role="alert">{errorMessage(error)}</p> : null}{notice ? <p className="notice" role="status">{m[notice]}</p> : null}
    {page ? <>
      <p className="helper" ref={pageSummary} tabIndex={-1}>{m.page(page.offset, page.totalJournalRecords, page.revision)}</p>
      {page.unsupported ? <p className="notice">{m.unsupported(page.unsupported)}</p> : null}
      {page.items.length === 0 ? <p>{m.empty}</p> : <fieldset className="profile-choices"><legend>{m.select}</legend>
        {page.items.map((item, index) => <div key={item.recordId}>
          <label className="checkbox-label"><input type="checkbox" disabled={busy} checked={selected.includes(index)} onChange={event => {
            const checked = event.currentTarget.checked; discardPreview(); setNotice(null); setSelected(old => checked ? [...old, index] : old.filter(value => value !== index));
          }} /><span>{m.reference(index + 1)} · <code><bdi dir="ltr">{item.recordId}</bdi></code> · {item.action}</span></label>
          <dl className="terms"><dt>{m.storedLabel}</dt><dd>{item.storedState}</dd>
            <dt>{m.networkDeployment}</dt><dd><code><bdi dir="ltr">{item.binding.networkId} / {item.binding.deploymentId}</bdi></code></dd>
            <dt>{m.tradeId}</dt><dd><code><bdi dir="ltr">{item.binding.tradeId}</bdi></code></dd><dt>{m.walletAccount}</dt><dd><code><bdi dir="ltr">{item.account}</bdi></code></dd>
            <dt>{m.intentId}</dt><dd><code><bdi dir="ltr">{item.intentId}</bdi></code></dd><dt>{m.transaction}</dt><dd><code><bdi dir="ltr">{item.chainReference ?? m.unknown}</bdi></code></dd>
            {item.nonce !== null ? <><dt>{m.nonce}</dt><dd><code><bdi dir="ltr">{item.nonce}</bdi></code></dd></> : null}
          </dl>
          {page.unresolvedSubmissions?.filter(entry => entry.recordId === item.recordId).map(entry => <SubmissionWarning key={entry.intentId} entry={entry} />)}
        </div>)}
      </fieldset>}
      {page.unresolvedSubmissions === undefined ? <p className="notice">{submissionMessages.missing}</p> : <p className="helper">{submissionMessages.scope}</p>}
      {page.items.length > 0 ? <><label className="checkbox-label"><input type="checkbox" disabled={busy} checked={consent} onChange={event => { discardPreview(); setConsent(event.currentTarget.checked); }} /><span>{m.consent}</span></label>
        <button type="button" disabled={busy || !consent || selected.length === 0} onClick={showPreview}>{m.preview}</button></> : null}
      {preview ? <section className="plain-section" aria-labelledby="recovery-reference-preview-title">
        <h3 id="recovery-reference-preview-title" ref={previewHeading} tabIndex={-1} aria-describedby="recovery-reference-preview-help">{m.previewTitle}</h3>
        <p id="recovery-reference-preview-help">{m.previewHelp}</p>
        <label htmlFor="recovery-reference-bytes">{m.exact}</label><textarea id="recovery-reference-bytes" ref={previewTextarea} className="recovery-export" rows={12} readOnly value={preview.text} />
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => { void savePreview(); }}>{m.download}</button>
          <button type="button" disabled={busy} onClick={() => { void copyPreview(); }}>{copyMessages.button}</button>
        </div>
        {copyNotice ? <p className="helper" role="status">{copyMessages[copyNotice]}</p> : null}
      </section> : null}
    </> : null}
  </section>
  {typeof VerifierPanel === 'function' ? <VerifierPanel defaultOpen={status.state === 'unlocked'} /> : null}</>;
}
