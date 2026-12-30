/**
 * Connected, accessible local payment evidence and dispute evidence-pack UI panel for one localnet trade.
 *
 * Non-authority guarantee:
 * - Basic escrow has NO on-chain arbitration authority.
 * - Local notes, payment references, receipts, and evidence packs NEVER establish fiat receipt,
 *   irreversibility, or release authority (`PAYMENT_EVIDENCE_NON_AUTHORITY`).
 * - Works 100% offline with zero proof providers (`advisoryProofProvider = null`).
 */
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { LocalnetTradeView } from './protocol.ts';
import {
  buildEvidencePack,
  clearTradeEvidenceStateAsync,
  computeEvidenceDeadlines,
  createEvidenceEntry,
  EVIDENCE_PACK_LIMITS,
  evaluateDisputeEligibility,
  loadTradeEvidenceState,
  localEvidenceStorageKey,
  LOCAL_EVIDENCE_KINDS,
  PAYMENT_EVIDENCE_NON_AUTHORITY,
  saveTradeEvidenceState,
  verifyEvidencePackJson,
  type BuiltEvidencePack,
  type EvidenceDisclosureScope,
  type EvidenceSessionEntry,
  type EvidenceStorageLike,
  type LocalEvidenceKind,
  type Sha256DigestFn,
  type VerifyEvidencePackResult,
} from './evidence-pack.ts';

export const localnetEvidenceMessages = Object.freeze({
  title: 'Local payment evidence & dispute pack',
  nonAuthorityLead: 'No arbitration authority — local documentation only.',
  nonAuthorityBody:
    'BasicEscrow has no on-chain arbitrator, escrow judge, or dispute override. Screenshots, chat messages, local notes, payment references, and exported evidence packs NEVER prove fiat receipt, irreversibility, or release authority. Authoritative on-chain escrow state always wins, and manual settlement works independently with zero proof providers.',
  nonAuthorityFlags:
    'Non-authority invariants: establishesFiatReceipt=false · establishesIrreversibility=false · grantsArbitrationAuthority=false · overridesChainState=false · overridesSellerReleaseAuthority=false',
  eligibleBadge: '✓ Eligible for local evidence',
  ineligibleBadge: 'ℹ Not eligible yet',
  factsTradeId: 'Trade ID (terms hash)',
  factsRoleState: 'Role & observed chain state',
  factsPaymentCutoff: 'Buyer payment cutoff',
  factsEscrowExpiry: 'Escrow refund deadline',
  factsArbitration: 'On-chain arbitration / proof provider',
  factsArbitrationValue: 'None (no arbitration; advisory proof provider = null)',
  openSummaryLabel: 'Optional brief context note (stored redacted only)',
  openSummaryHelp:
    'Do not enter passphrases, private keys, bank account numbers, IBANs, or emails. Stored summaries are strictly PII-redacted.',
  openButton: 'Open local evidence record',
  openedNotice: 'Local payment evidence record is open for this trade. Only SHA-256 commitments and redacted previews are kept in session state.',
  recoveredNotice: 'Restored saved local evidence commitments for this trade after reload.',
  corruptedNotice: (ignored: number) =>
    ignored > 0
      ? `Recovered valid evidence commitments after reload; ${ignored} invalid or foreign entry(s) were ignored.`
      : 'Local storage checksum differed after reload; verified valid entries were restored.',
  addHeading: 'Attach local payment evidence',
  kindLabel: 'Evidence entry type',
  kindLabels: Object.freeze({
    'payment-reference': 'Payment reference / transfer ID',
    'bank-receipt-hash': 'Bank receipt / document SHA-256 hash',
    'transfer-note': 'Transfer reconciliation note',
    'seller-reconciliation-note': 'Seller account reconciliation note',
  } as Readonly<Record<LocalEvidenceKind, string>>),
  railHintLabel: 'Payment rail hint (optional)',
  railHintPlaceholder: 'SEPA, ACH, FPS, Interac, Wire',
  paymentRefLabel: 'Payment reference (committed via SHA-256)',
  paymentRefHelp:
    'Committed locally via SHA-256. Never persisted in plaintext to browser storage; redacted in summaries and redacted packs. Never enter private keys or passphrases.',
  artifactHashLabel: 'Receipt file SHA-256 digest (optional, 64 hex characters)',
  noteLabel: 'Reconciliation note (optional)',
  addButton: 'Commit evidence entry',
  addingButton: 'Computing SHA-256 commitment…',
  limitReached: `Maximum of ${EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade} evidence entries reached for this trade.`,
  entriesHeading: (count: number) =>
    `Recorded local evidence (${count} of ${EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade})`,
  entriesEmpty: 'No evidence entries recorded yet. Attach a payment reference, receipt SHA-256 hash, or reconciliation note above.',
  removeEntryButton: 'Remove entry',
  clearRecordButton: 'Clear local evidence record',
  clearedNotice: 'Local evidence record cleared for this trade.',
  exportHeading: 'Export tamper-evident evidence pack',
  scopeLabel: 'Disclosure scope',
  scopeRedacted: 'Selected redacted (Recommended — SHA-256 commitments & PII-redacted previews only)',
  scopeFullCounterparty: 'Full private for counterparty (includes in-session plaintext references/notes alongside SHA-256 commitments)',
  consentRedacted:
    'I understand this JSON bundle contains trade metadata, SHA-256 commitments, and redacted previews for offline reconciliation, and grants no arbitration, fiat-receipt proof, or release authority.',
  consentFullCounterparty:
    'I explicitly consent to include my in-session plaintext payment references and notes in this JSON export for direct counterparty reconciliation. I understand it grants no arbitration or release authority.',
  generatePackButton: 'Generate tamper-evident evidence pack',
  generatingPackButton: 'Generating integrity digest…',
  packPreviewLabel: 'Tamper-evident evidence pack (UTF-8 JSON)',
  copyPackButton: 'Copy evidence pack JSON',
  downloadPackButton: 'Download evidence pack JSON',
  copiedNotice: 'Copied evidence pack JSON to clipboard.',
  copyFallbackNotice: 'Clipboard access is unavailable. The exact JSON text above has been selected for manual copy.',
  downloadedNotice: 'Downloaded tamper-evident evidence pack JSON.',
  verifySummary: 'Verify an evidence pack offline',
  verifyIntro: 'Paste or upload a dispute evidence pack JSON file to verify its canonical SHA-256 integrity digest, entry commitments, terms binding, and non-authority flags offline with zero network calls.',
  verifyInputLabel: 'Evidence pack JSON to verify',
  verifyFileLabel: 'Or load evidence pack file (.json)',
  verifyBindLabel: 'Require terms hash and trade ID to match this trade',
  verifyButton: 'Verify evidence pack offline',
  verifyingButton: 'Verifying offline…',
  verifyPassBadge: '✓ Evidence pack verified offline (non-authoritative)',
  verifyFailBadge: '✕ Evidence pack verification refused',
  fileReadError: 'The selected file could not be read as UTF-8 JSON within size limits.',
});

export interface LocalnetEvidencePanelProps {
  readonly trade: LocalnetTradeView;
  readonly nowMs?: number;
  readonly storage?: EvidenceStorageLike | null;
  readonly sha256?: Sha256DigestFn;
}

export type VaultEvidenceCommand =
  | { readonly type: 'evidence.save'; readonly tradeId: string; readonly stateJson: string }
  | { readonly type: 'evidence.clear'; readonly tradeId: string };

/**
 * Profile-scoped encrypted storage adapter backed by the localnet Worker vault.
 * Reads pre-decrypted redacted JSON from the unlocked trade snapshot and persists changes via
 * `evidence.save` / `evidence.clear`. Never touches `window.localStorage`.
 */
export function createVaultEvidenceStorage(
  trade: Pick<LocalnetTradeView, 'id' | 'evidenceJson'>,
  send: (command: VaultEvidenceCommand) => Promise<{ readonly ok: boolean } | undefined>,
): EvidenceStorageLike {
  const expectedKey = localEvidenceStorageKey(trade.id);
  return {
    getItem(key: string): string | null {
      return expectedKey !== null && key === expectedKey ? (trade.evidenceJson ?? null) : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (expectedKey === null || key !== expectedKey) throw new Error('INVALID_EVIDENCE_KEY');
      const result = await send({ type: 'evidence.save', tradeId: trade.id, stateJson: value });
      if (!result?.ok) throw new Error('EVIDENCE_SAVE_REFUSED');
    },
    async removeItem(key: string): Promise<void> {
      if (expectedKey === null || key !== expectedKey) throw new Error('INVALID_EVIDENCE_KEY');
      const result = await send({ type: 'evidence.clear', tradeId: trade.id });
      if (!result?.ok) throw new Error('EVIDENCE_CLEAR_REFUSED');
    },
  };
}

function downloadJsonFile(text: string, filename: string): void {
  const bytes = new TextEncoder().encode(text);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function nowSeconds(nowMs?: number): string {
  const ms = nowMs !== undefined && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  return String(Math.max(1, Math.floor(ms / 1000)));
}

export function LocalnetEvidencePanel({ trade, nowMs, storage, sha256 }: LocalnetEvidencePanelProps) {
  const m = localnetEvidenceMessages;
  const uid = useId();
  const effectiveNowMs = nowMs ?? Date.now();
  const eligibility = evaluateDisputeEligibility(trade, effectiveNowMs);
  const deadlines = computeEvidenceDeadlines(trade, effectiveNowMs);

  const [recordOpen, setRecordOpen] = useState(false);
  const [openedAtSeconds, setOpenedAtSeconds] = useState<string | null>(null);
  const [summaryNote, setSummaryNote] = useState('');
  const [entries, setEntries] = useState<readonly EvidenceSessionEntry[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  // Add entry form state.
  const [kind, setKind] = useState<LocalEvidenceKind>(
    trade.role === 'seller' ? 'seller-reconciliation-note' : 'payment-reference',
  );
  const [railHint, setRailHint] = useState('');
  const [paymentRef, setPaymentRef] = useState('');
  const [artifactSha256, setArtifactSha256] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);

  // Export pack state.
  const [scope, setScope] = useState<EvidenceDisclosureScope>('selected-redacted');
  const [consent, setConsent] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [builtPack, setBuiltPack] = useState<BuiltEvidencePack | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const packTextareaRef = useRef<HTMLTextAreaElement>(null);

  // Offline verifier state.
  const [verifyText, setVerifyText] = useState('');
  const [requireTradeMatch, setRequireTradeMatch] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VerifyEvidencePackResult | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const verifyResultRef = useRef<HTMLDivElement>(null);

  // Privacy boundary: keep evidence state session-only in memory unless a caller explicitly injects
  // a vault-backed or test storage adapter. Never write unencrypted trade IDs or previews to window.localStorage.
  const resolveStorage = (): EvidenceStorageLike | null => storage ?? null;

  // Reset session state and draft inputs on mount or trade change; restore only when an explicit storage adapter is injected.
  useEffect(() => {
    let active = true;
    setRecordOpen(false);
    setOpenedAtSeconds(null);
    setSummaryNote('');
    setEntries([]);
    setPaymentRef('');
    setArtifactSha256('');
    setNote('');
    setRailHint('');
    setVerifyText('');
    setStatusNotice(null);
    setErrorNotice(null);
    setBuiltPack(null);
    setConsent(false);
    setExportNotice(null);
    setVerifyResult(null);
    setVerifyError(null);

    if (!eligibility.normalizedTermsHash) return () => { active = false; };
    const store = resolveStorage();
    if (!store) return () => { active = false; };

    void loadTradeEvidenceState(store, eligibility.normalizedTermsHash, eligibility.normalizedTermsHash, sha256).then(loaded => {
      if (!active || !loaded.found) return;
      if (loaded.state) {
        setRecordOpen(loaded.state.disputeOpenedAtSeconds !== null || loaded.state.entries.length > 0);
        setOpenedAtSeconds(loaded.state.disputeOpenedAtSeconds);
        setSummaryNote(loaded.state.disputeSummaryRedacted ?? '');
        setEntries(
          loaded.state.entries.map(record =>
            Object.freeze({
              record,
              domainRecord: null,
              privatePlaintextAvailable: false,
            }),
          ),
        );
        if (loaded.recoveredFromCorruption) {
          setStatusNotice(m.corruptedNotice(loaded.ignoredInvalidEntryCount));
        } else if (loaded.state.entries.length > 0 || loaded.state.disputeOpenedAtSeconds !== null) {
          setStatusNotice(m.recoveredNotice);
        }
      } else if (loaded.recoveredFromCorruption) {
        setStatusNotice(m.corruptedNotice(loaded.ignoredInvalidEntryCount));
      }
    });

    return () => { active = false; };
  }, [trade.id, eligibility.normalizedTermsHash]);

  async function persistState(
    nextOpenedAt: string | null,
    nextSummary: string,
    nextEntries: readonly EvidenceSessionEntry[],
  ): Promise<void> {
    if (!eligibility.normalizedTermsHash) return;
    const store = resolveStorage();
    if (!store) return;
    const saved = await saveTradeEvidenceState(
      store,
      {
        termsHash: eligibility.normalizedTermsHash,
        tradeId: eligibility.normalizedTermsHash,
        disputeOpenedAtSeconds: nextOpenedAt,
        disputeSummaryNote: nextSummary,
        entries: nextEntries.map(item => item.record),
        updatedAtSeconds: nowSeconds(nowMs),
      },
      sha256,
    );
    if (!saved.ok) {
      setErrorNotice(
        saved.error.code === 'STORAGE_UNAVAILABLE'
          ? 'Could not save redacted evidence to your encrypted profile right now. It remains in this session only; retry after the current action finishes.'
          : `${saved.error.code}: ${saved.error.detail}`,
      );
    }
  }

  async function handleOpenRecord(): Promise<void> {
    if (!eligibility.eligible || !eligibility.normalizedTermsHash) return;
    setErrorNotice(null);
    const ts = nowSeconds(nowMs);
    setRecordOpen(true);
    setOpenedAtSeconds(ts);
    setStatusNotice(m.openedNotice);
    await persistState(ts, summaryNote, entries);
  }

  async function handleAddEntry(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (adding || !eligibility.normalizedTermsHash) return;
    if (entries.length >= EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade) {
      setErrorNotice(m.limitReached);
      return;
    }
    setAdding(true);
    setErrorNotice(null);
    setStatusNotice(null);
    setBuiltPack(null);
    setExportNotice(null);
    try {
      const created = await createEvidenceEntry(
        {
          termsHash: eligibility.normalizedTermsHash,
          tradeId: eligibility.normalizedTermsHash,
          role: trade.role,
          kind,
          createdAtSeconds: nowSeconds(nowMs),
          ...(paymentRef.trim() ? { paymentReference: paymentRef } : {}),
          ...(artifactSha256.trim() ? { artifactSha256 } : {}),
          ...(note.trim() ? { note } : {}),
          ...(railHint.trim() ? { counterpartyRailHint: railHint } : {}),
        },
        sha256,
      );
      if (!created.ok) {
        setErrorNotice(`${created.error.code}: ${created.error.detail}`);
        return;
      }
      const nextOpened = openedAtSeconds ?? nowSeconds(nowMs);
      const nextEntries = [...entries, created.value];
      setRecordOpen(true);
      setOpenedAtSeconds(nextOpened);
      setEntries(nextEntries);
      setPaymentRef('');
      setArtifactSha256('');
      setNote('');
      setRailHint('');
      setStatusNotice(`Committed ${created.value.record.kind} entry (${created.value.record.bindingDigest.slice(0, 12)}…).`);
      await persistState(nextOpened, summaryNote, nextEntries);
    } finally {
      setAdding(false);
    }
  }

  async function handleRemoveEntry(bindingDigest: string): Promise<void> {
    const nextEntries = entries.filter(item => item.record.bindingDigest !== bindingDigest);
    setEntries(nextEntries);
    setBuiltPack(null);
    setExportNotice(null);
    setErrorNotice(null);
    await persistState(openedAtSeconds, summaryNote, nextEntries);
  }

  async function handleClearRecord(): Promise<void> {
    const store = resolveStorage();
    if (store && eligibility.normalizedTermsHash) {
      const cleared = await clearTradeEvidenceStateAsync(store, eligibility.normalizedTermsHash);
      if (!cleared) {
        setErrorNotice('Could not clear saved evidence from your encrypted profile right now. Retry after the current action finishes.');
        return;
      }
    }
    setRecordOpen(false);
    setOpenedAtSeconds(null);
    setSummaryNote('');
    setEntries([]);
    setBuiltPack(null);
    setConsent(false);
    setExportNotice(null);
    setErrorNotice(null);
    setStatusNotice(m.clearedNotice);
  }

  async function handleGeneratePack(): Promise<void> {
    if (generating || !consent || !eligibility.normalizedTermsHash) return;
    setGenerating(true);
    setErrorNotice(null);
    setExportNotice(null);
    try {
      const result = await buildEvidencePack(
        {
          trade,
          entries,
          disclosureScope: scope,
          disclosureConsentConfirmed: consent,
          disputeOpenedAtSeconds: openedAtSeconds ?? nowSeconds(nowMs),
          ...(summaryNote.trim() ? { disputeSummaryNote: summaryNote } : {}),
          exportedAtSeconds: nowSeconds(nowMs),
          ...(nowMs !== undefined ? { nowMs } : {}),
        },
        sha256,
      );
      if (!result.ok) {
        setBuiltPack(null);
        setErrorNotice(`${result.error.code}: ${result.error.detail}`);
        return;
      }
      setBuiltPack(result.value);
    } finally {
      setGenerating(false);
    }
  }

  async function handleCopyPack(): Promise<void> {
    if (!builtPack) return;
    setExportNotice(null);
    let copied = false;
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : undefined;
      if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
        await nav.clipboard.writeText(builtPack.jsonText);
        copied = true;
      }
    } catch {
      /* Fixed manual fallback never reflects browser or private exception details. */
    }
    if (copied) {
      setExportNotice(m.copiedNotice);
    } else {
      packTextareaRef.current?.focus();
      packTextareaRef.current?.select();
      setExportNotice(m.copyFallbackNotice);
    }
  }

  function handleDownloadPack(): void {
    if (!builtPack) return;
    const shortId = (eligibility.normalizedTermsHash ?? 'trade').slice(0, 8);
    downloadJsonFile(builtPack.jsonText, `p2p-evidence-pack-${shortId}.json`);
    setExportNotice(m.downloadedNotice);
  }

  async function handleVerifyFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    setVerifyError(null);
    setVerifyResult(null);
    if (file.size === 0 || file.size > EVIDENCE_PACK_LIMITS.maxPackJsonBytes) {
      setVerifyError(m.fileReadError);
      return;
    }
    try {
      const text = await file.text();
      setVerifyText(text);
    } catch {
      setVerifyError(m.fileReadError);
    }
  }

  async function handleVerifyPack(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (verifying) return;
    setVerifying(true);
    setVerifyError(null);
    setVerifyResult(null);
    try {
      const expected =
        requireTradeMatch && eligibility.normalizedTermsHash
          ? { termsHash: eligibility.normalizedTermsHash, tradeId: eligibility.normalizedTermsHash }
          : undefined;
      const checked = await verifyEvidencePackJson(verifyText, expected, sha256);
      setVerifyResult(checked);
      queueMicrotask(() => verifyResultRef.current?.focus());
    } finally {
      setVerifying(false);
    }
  }

  const headingId = `${uid}-evidence-title`;
  const summaryInputId = `${uid}-summary`;
  const kindId = `${uid}-kind`;
  const railId = `${uid}-rail`;
  const refId = `${uid}-ref`;
  const artifactId = `${uid}-artifact`;
  const noteId = `${uid}-note`;
  const scopeId = `${uid}-scope`;
  const consentId = `${uid}-consent`;
  const previewId = `${uid}-pack-preview`;
  const verifyInputId = `${uid}-verify-json`;
  const verifyFileId = `${uid}-verify-file`;
  const verifyBindId = `${uid}-verify-bind`;

  return (
    <section
      className="panel"
      aria-labelledby={headingId}
      data-testid="localnet-evidence-panel"
      data-arbitration-authority="none"
      data-non-authority={String(!PAYMENT_EVIDENCE_NON_AUTHORITY.grantsArbitrationAuthority)}
    >
      <h4 id={headingId}>{m.title}</h4>

      <div className="warning" role="note" data-testid="evidence-non-authority-notice">
        <strong>{m.nonAuthorityLead}</strong>
        <p>{m.nonAuthorityBody}</p>
        <p className="helper">{m.nonAuthorityFlags}</p>
      </div>

      <p>
        <span
          className={`status-badge ${eligibility.eligible ? 'tone-info' : 'tone-neutral'}`}
          data-testid="evidence-eligibility-badge"
        >
          {eligibility.eligible ? m.eligibleBadge : m.ineligibleBadge}
        </span>
      </p>
      <p>{eligibility.summary}</p>
      <p className="helper">{eligibility.guidance}</p>

      <dl className="localnet-facts">
        <dt>{m.factsTradeId}</dt>
        <dd>
          <code>
            <bdi dir="ltr">{eligibility.normalizedTermsHash ?? trade.id}</bdi>
          </code>
        </dd>
        <dt>{m.factsRoleState}</dt>
        <dd>
          {trade.role} · {trade.chainState ?? 'unobserved'}
        </dd>
        <dt>{m.factsPaymentCutoff}</dt>
        <dd data-testid="evidence-payment-cutoff">{deadlines.paymentCutoffLabel}</dd>
        <dt>{m.factsEscrowExpiry}</dt>
        <dd data-testid="evidence-escrow-expiry">{deadlines.escrowExpiryLabel}</dd>
        <dt>{m.factsArbitration}</dt>
        <dd>{m.factsArbitrationValue}</dd>
      </dl>

      {deadlines.postExpiryGuidance ? (
        <p className="notice" role="status" data-testid="evidence-deadline-guidance">
          {deadlines.postExpiryGuidance}
        </p>
      ) : null}

      {statusNotice ? (
        <p className="notice" role="status" data-testid="evidence-status-notice">
          {statusNotice}
        </p>
      ) : null}
      {errorNotice ? (
        <p className="notice error" role="alert" data-testid="evidence-error-notice">
          {errorNotice}
        </p>
      ) : null}

      {eligibility.eligible && !recordOpen ? (
        <div className="plain-section">
          <label htmlFor={summaryInputId}>{m.openSummaryLabel}</label>
          <input
            id={summaryInputId}
            type="text"
            maxLength={EVIDENCE_PACK_LIMITS.maxDisputeSummaryBytes}
            autoComplete="off"
            value={summaryNote}
            onChange={event => setSummaryNote(event.currentTarget.value)}
            aria-describedby={`${summaryInputId}-help`}
          />
          <p id={`${summaryInputId}-help`} className="helper">
            {m.openSummaryHelp}
          </p>
          <div className="actions">
            <button type="button" className="primary" onClick={() => { void handleOpenRecord(); }}>
              {m.openButton}
            </button>
          </div>
        </div>
      ) : null}

      {eligibility.eligible && recordOpen ? (
        <div className="plain-section" data-testid="evidence-active-workflow">
          <h5>{m.addHeading}</h5>
          <form onSubmit={event => { void handleAddEntry(event); }} autoComplete="off">
            <label htmlFor={kindId}>{m.kindLabel}</label>
            <select
              id={kindId}
              value={kind}
              disabled={adding}
              onChange={event => setKind(event.currentTarget.value as LocalEvidenceKind)}
            >
              {LOCAL_EVIDENCE_KINDS.map(itemKind => (
                <option key={itemKind} value={itemKind}>
                  {m.kindLabels[itemKind]}
                </option>
              ))}
            </select>

            <label htmlFor={railId}>{m.railHintLabel}</label>
            <input
              id={railId}
              type="text"
              maxLength={EVIDENCE_PACK_LIMITS.maxRailHintChars}
              placeholder={m.railHintPlaceholder}
              disabled={adding}
              value={railHint}
              onChange={event => setRailHint(event.currentTarget.value)}
            />

            <label htmlFor={refId}>{m.paymentRefLabel}</label>
            <input
              id={refId}
              type="text"
              maxLength={EVIDENCE_PACK_LIMITS.maxPaymentReferenceBytes}
              disabled={adding}
              aria-describedby={`${refId}-help`}
              value={paymentRef}
              onChange={event => setPaymentRef(event.currentTarget.value)}
            />
            <p id={`${refId}-help`} className="helper">
              {m.paymentRefHelp}
            </p>

            <label htmlFor={artifactId}>{m.artifactHashLabel}</label>
            <input
              id={artifactId}
              type="text"
              dir="ltr"
              spellCheck={false}
              maxLength={66}
              disabled={adding}
              value={artifactSha256}
              onChange={event => setArtifactSha256(event.currentTarget.value)}
            />

            <label htmlFor={noteId}>{m.noteLabel}</label>
            <textarea
              id={noteId}
              rows={3}
              maxLength={EVIDENCE_PACK_LIMITS.maxNoteBytes}
              disabled={adding}
              value={note}
              onChange={event => setNote(event.currentTarget.value)}
            />

            <div className="actions">
              <button
                type="submit"
                className="primary"
                disabled={adding || entries.length >= EVIDENCE_PACK_LIMITS.maxEvidenceRecordsPerTrade}
                aria-busy={adding}
              >
                {adding ? m.addingButton : m.addButton}
              </button>
              <button type="button" disabled={adding} onClick={() => { void handleClearRecord(); }}>
                {m.clearRecordButton}
              </button>
            </div>
          </form>

          <h5>{m.entriesHeading(entries.length)}</h5>
          {entries.length === 0 ? (
            <p className="helper">{m.entriesEmpty}</p>
          ) : (
            <ol className="localnet-messages" data-testid="evidence-entries-list">
              {entries.map(item => (
                <li key={item.record.bindingDigest} className="localnet-item">
                  <p>
                    <strong>{m.kindLabels[item.record.kind]}</strong> · {item.record.role}
                    {item.record.counterpartyRailHint ? ` · ${item.record.counterpartyRailHint}` : ''} ·{' '}
                    <code>{item.record.createdAtSeconds}s</code>
                  </p>
                  <dl className="localnet-facts">
                    <dt>Binding SHA-256</dt>
                    <dd>
                      <code>
                        <bdi dir="ltr">{item.record.bindingDigest}</bdi>
                      </code>
                    </dd>
                    {item.record.paymentReferenceSha256 ? (
                      <>
                        <dt>Payment reference SHA-256 (redacted preview)</dt>
                        <dd>
                          <code>
                            <bdi dir="ltr">{item.record.paymentReferenceSha256}</bdi>
                          </code>
                          {item.record.redactedReferencePreview ? ` · ${item.record.redactedReferencePreview}` : ''}
                        </dd>
                      </>
                    ) : null}
                    {item.record.artifactSha256 ? (
                      <>
                        <dt>Receipt artifact SHA-256</dt>
                        <dd>
                          <code>
                            <bdi dir="ltr">{item.record.artifactSha256}</bdi>
                          </code>
                        </dd>
                      </>
                    ) : null}
                    {item.record.noteSha256 ? (
                      <>
                        <dt>Note SHA-256 (redacted preview)</dt>
                        <dd>
                          <code>
                            <bdi dir="ltr">{item.record.noteSha256}</bdi>
                          </code>
                          {item.record.redactedNotePreview ? ` · ${item.record.redactedNotePreview}` : ''}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                  <div className="actions">
                    <button
                      type="button"
                      onClick={() => { void handleRemoveEntry(item.record.bindingDigest); }}
                    >
                      {m.removeEntryButton}
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          )}

          <h5>{m.exportHeading}</h5>
          <label htmlFor={scopeId}>{m.scopeLabel}</label>
          <select
            id={scopeId}
            value={scope}
            disabled={generating}
            onChange={event => {
              setScope(event.currentTarget.value as EvidenceDisclosureScope);
              setConsent(false);
              setBuiltPack(null);
              setExportNotice(null);
            }}
          >
            <option value="selected-redacted">{m.scopeRedacted}</option>
            <option value="full-private-for-counterparty">{m.scopeFullCounterparty}</option>
          </select>

          <label className="checkbox-label" htmlFor={consentId}>
            <input
              id={consentId}
              type="checkbox"
              checked={consent}
              disabled={generating}
              onChange={event => {
                setConsent(event.currentTarget.checked);
                if (!event.currentTarget.checked) {
                  setBuiltPack(null);
                  setExportNotice(null);
                }
              }}
            />
            <span>{scope === 'selected-redacted' ? m.consentRedacted : m.consentFullCounterparty}</span>
          </label>

          <div className="actions">
            <button
              type="button"
              className="primary"
              disabled={generating || !consent}
              aria-busy={generating}
              onClick={() => { void handleGeneratePack(); }}
            >
              {generating ? m.generatingPackButton : m.generatePackButton}
            </button>
          </div>

          {builtPack ? (
            <div className="plain-section" data-testid="evidence-pack-preview">
              <p className="helper">
                Integrity SHA-256:{' '}
                <code>
                  <bdi dir="ltr">{builtPack.pack.integritySha256}</bdi>
                </code>{' '}
                · {builtPack.byteLength} UTF-8 bytes
              </p>
              <label htmlFor={previewId}>{m.packPreviewLabel}</label>
              <textarea
                id={previewId}
                ref={packTextareaRef}
                className="recovery-export"
                rows={10}
                readOnly
                value={builtPack.jsonText}
              />
              <div className="actions">
                <button type="button" onClick={() => { void handleCopyPack(); }}>
                  {m.copyPackButton}
                </button>
                <button type="button" onClick={handleDownloadPack}>
                  {m.downloadPackButton}
                </button>
              </div>
              {exportNotice ? (
                <p className="helper" role="status" data-testid="evidence-export-notice">
                  {exportNotice}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <details className="disclosure" data-testid="evidence-pack-verifier">
        <summary>{m.verifySummary}</summary>
        <div className="plain-section">
          <p className="helper">{m.verifyIntro}</p>
          <form onSubmit={event => { void handleVerifyPack(event); }} autoComplete="off">
            <label htmlFor={verifyFileId}>{m.verifyFileLabel}</label>
            <input
              id={verifyFileId}
              className="recovery-export"
              type="file"
              accept=".json,application/json"
              disabled={verifying}
              onChange={event => { void handleVerifyFile(event); }}
            />

            <label htmlFor={verifyInputId}>{m.verifyInputLabel}</label>
            <textarea
              id={verifyInputId}
              className="recovery-export"
              rows={8}
              disabled={verifying}
              value={verifyText}
              onChange={event => setVerifyText(event.currentTarget.value)}
            />

            {eligibility.normalizedTermsHash ? (
              <label className="checkbox-label" htmlFor={verifyBindId}>
                <input
                  id={verifyBindId}
                  type="checkbox"
                  checked={requireTradeMatch}
                  disabled={verifying}
                  onChange={event => setRequireTradeMatch(event.currentTarget.checked)}
                />
                <span>{m.verifyBindLabel}</span>
              </label>
            ) : null}

            <div className="actions">
              <button type="submit" disabled={verifying || verifyText.trim().length === 0} aria-busy={verifying}>
                {verifying ? m.verifyingButton : m.verifyButton}
              </button>
            </div>
          </form>

          {verifyError ? (
            <p className="notice error" role="alert">
              {verifyError}
            </p>
          ) : null}

          {verifyResult ? (
            <div
              ref={verifyResultRef}
              tabIndex={-1}
              className={verifyResult.ok ? 'notice' : 'notice error'}
              role={verifyResult.ok ? 'status' : 'alert'}
              data-testid="evidence-verify-result"
            >
              <p>
                <span className={`status-badge ${verifyResult.ok ? 'tone-success' : 'tone-danger'}`}>
                  {verifyResult.ok ? m.verifyPassBadge : m.verifyFailBadge}
                </span>
              </p>
              {verifyResult.ok ? (
                <dl className="localnet-facts">
                  <dt>Integrity SHA-256</dt>
                  <dd>
                    <code>
                      <bdi dir="ltr">{verifyResult.summary.integritySha256}</bdi>
                    </code>
                  </dd>
                  <dt>Terms hash</dt>
                  <dd>
                    <code>
                      <bdi dir="ltr">{verifyResult.summary.termsHash}</bdi>
                    </code>
                  </dd>
                  <dt>Disclosure scope & entries</dt>
                  <dd>
                    {verifyResult.summary.disclosureScope} · {verifyResult.summary.entryCount} entry(s)
                    {verifyResult.summary.verifiedPlaintextEntryCount > 0
                      ? ` (${verifyResult.summary.verifiedPlaintextEntryCount} plaintext hash-verified)`
                      : ''}
                  </dd>
                  <dt>Authority</dt>
                  <dd>None (arbitrationAuthority=null · establishesFiatReceipt=false · overridesChainState=false)</dd>
                </dl>
              ) : (
                <p>
                  <code>{verifyResult.code}</code>: {verifyResult.detail}
                </p>
              )}
            </div>
          ) : null}
        </div>
      </details>
    </section>
  );
}
