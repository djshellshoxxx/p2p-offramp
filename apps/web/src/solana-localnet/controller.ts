/** One local trade owner per Worker. Canonical receipts and all native intents remain in the encrypted vault. */
import { TermsError } from '../../../../packages/domain/index.ts';
import { BackupError, EncryptedVaultService, EncryptedBackupService, type VaultStore } from '../../../../packages/storage/index.ts';
import { decodeBase64url, encodeBase64url, parseStrictJsonBytes, parseBackupVerificationReceipt, ValidationError, type BackupVerificationReceipt, type PrivateRecordV1, type TradeBinding, type VaultSession, type VaultSessionLease } from '../../../../packages/schemas/index.ts';
import { createSolanaEscrowClient, isSolanaSendRpc, SolanaVaultJournal, createRecoveryDocument, projectNativeFundingReview, parseRecoveryDocument, recoveryBinding, recoveryExits, decodeBase64,
  encodeBase64, unsignedTransaction, type SolanaEscrowClient, type PreparedSolanaAction, type SolanaRecoveryDocument,
  type BoundSolanaTrade, type SolanaWalletPort, type SolanaWalletSession, type SolanaReadRpc, type SolanaSendRpc, type SolanaEscrowSnapshot,
  type SolanaIntentRecord, type PreparedSolanaFunding, type SolanaJournalState, type PreparedSolanaJournalMigration } from '../../../../packages/chain-solana/localnet.ts';
import { solanaPayoutBlock, type SolanaPayoutRecipientBlock, type SolanaPayoutRecipients } from '../../../../packages/chain-solana/localnet.ts';
import type { SolanaIntentDiagnostic } from '../../../../packages/chain-solana/localnet.ts';
import { parseSolanaFundingProposal, createSolanaFundingProposalRecord, decodeSolanaFundingProposalRecord,
  SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT, type NativeSolanaFundingTerms, type SolanaFundingProposalRecord } from './funding-proposal.ts';
import { completeSolanaProposal, draftSolanaProposal, type ComposedSolanaProposal } from './proposal-composer.ts';
import { riskKey, riskRecord, riskRecordId, validRiskRecord } from './manual-risk.ts';
import type { SolanaLocalnetConfig } from './config.ts';
import type { SolanaCommand, SolanaResult, SolanaReview, SolanaRiskAcknowledgement, SolanaMigrationReview, SolanaFundingBalanceCheck, SolanaRebuild, SolanaSnapshot, SolanaTradeView, SolanaFundingProposalView, SolanaExitReason } from './protocol.ts';
import { clearVerificationInput, fields, fail, isLockedCommand, parseMigrationReview, parseSolanaCommand, SolanaUiFailure } from './validation.ts';
import { WATCH_ONLY_COMMANDS } from './protocol.ts';

const RECORD_FORMAT = 'p2p-offramp/solana-local-recovery/v1';
const MAX_TRADES = 8, REVIEW_MS = 30000, IDLE_MS = 300000;
const MAX_MISMATCHED_RECORDS = 32;
const hex = (bytes: Uint8Array): string => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(16)));
// Older clients persisted signed cancellations. Their signatures can still land and require reconciliation.
const displayState = (r: SolanaIntentRecord) => r.state === 'cancelled' && r.signature !== null ? 'signed' : r.state;
const pending = (r: SolanaIntentRecord) => !['finalized', 'failed', 'dropped', 'cancelled'].includes(displayState(r));
// A finalized signature can be observed after the first escrow read even at the same slot.
// Require the native reader to validate that effect before exposing any further actions.
function needsPostReconcileRead(previous: readonly SolanaIntentRecord[], intents: readonly SolanaIntentRecord[], slot: string) {
  return intents.some(r => r.outcome !== null && (BigInt(r.outcome.slot) > BigInt(slot) ||
    r.state === 'finalized' && !previous.some(p => p.intentId === r.intentId && p.state === 'finalized')));
}
/** Mirror the journal's replacement selection without turning a stale UI choice into a storage conflict. */
function intentSelectionAllowed(records: readonly SolanaIntentRecord[], action: string, rebuildOf?: string): boolean {
  const successors = new Set(records.map(record => record.replacementOf).filter(id => id !== null));
  if (rebuildOf !== undefined) return records.some(record => record.intentId === rebuildOf &&
    record.action === action && record.state === 'dropped' && !successors.has(record.intentId));
  const latest = records.filter(record => record.action === action).sort((a, b) => a.createdAt - b.createdAt).at(-1);
  return latest?.state !== 'dropped' || successors.has(latest.intentId);
}
function value<T>(r: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string } }): T {
  return r.ok ? r.value : fail(r.error.code);
}
interface Trade {
  readonly document: SolanaRecoveryDocument; readonly binding: TradeBinding; readonly bound: BoundSolanaTrade | null;
  readonly bindingStatus: SolanaTradeView['bindingStatus']; readonly role: 'seller' | 'buyer'; readonly restored: boolean;
  snapshot: SolanaEscrowSnapshot | null; observedAt: number; intents: readonly SolanaIntentRecord[];
  /** Shown only beside the escrow read it was refused against, so a refresh retires it. */
  payoutRefusal?: { readonly block: SolanaPayoutRecipientBlock; readonly snapshot: SolanaEscrowSnapshot | null } | null;
  diagnostics?: readonly SolanaIntentDiagnostic[];
}
interface Proposal {
  readonly record: PrivateRecordV1; readonly value: SolanaFundingProposalRecord; readonly bound: BoundSolanaTrade | null;
  readonly bindingStatus: SolanaFundingProposalView['bindingStatus'];
  readonly observation: { snapshot: SolanaEscrowSnapshot | null; observedAt: number; intents: readonly SolanaIntentRecord[];
    diagnostics?: readonly SolanaIntentDiagnostic[] };
}
const bindingId = (binding: TradeBinding): string => JSON.stringify([binding.chain, binding.networkId, binding.deploymentId, binding.tradeId]);
function reservations(terms: Pick<NativeSolanaFundingTerms, 'genesisHash' | 'programId' | 'seller' | 'sellerNonce'>, escrow: string | null): string[] {
  return [`seed:${JSON.stringify([terms.genesisHash, terms.programId, terms.seller, terms.sellerNonce])}`,
    ...(escrow === null ? [] : [`address:${JSON.stringify([terms.genesisHash, escrow])}`])];
}
interface FundingWalletOwner {
  readonly proposalId: string; readonly proposal: Proposal; readonly bound: BoundSolanaTrade;
  readonly wallet: SolanaWalletSession; readonly client: SolanaEscrowClient;
  readonly profileId: string; readonly sessionId: string; readonly epoch: number;
}
interface Migration {
  readonly public: SolanaMigrationReview; readonly prepared: PreparedSolanaJournalMigration;
  readonly epoch: number; readonly profileId: string; readonly deadline: number; readonly client: SolanaEscrowClient;
}
interface ReviewBase {
  readonly public: SolanaReview; readonly wallet: SolanaWalletSession; readonly epoch: number; readonly client: SolanaEscrowClient;
}
type Review = (ReviewBase & { readonly kind: 'recovery'; readonly prepared: PreparedSolanaAction })
  | (ReviewBase & { readonly kind: 'funding'; readonly prepared: PreparedSolanaFunding; readonly owner: FundingWalletOwner });
// Display-only seller affordability. The chain-solana facade does not export its rent rule, so this mirrors
// `escrowRentMinimum` (222-byte escrow, only the exact f64 rent thresholds 1.0 and 2.0); a test pins both against it.
const RENT_SYSVAR_ID = 'SysvarRent111111111111111111111111111111111', SYSVAR_OWNER_ID = 'Sysvar1111111111111111111111111111111111111';
const ESCROW_ACCOUNT_BYTES = 222n, RENT_SYSVAR_BYTES = 17, BALANCE_READ_MS = 5000;
interface SellerFunds { readonly balance: bigint | null; readonly rentMinimum: bigint | null }
const attr = (input: unknown, key: string): unknown => typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[key] : undefined;
function escrowRentMinimum(rent: Uint8Array): bigint | null {
  if (rent.length !== RENT_SYSVAR_BYTES) return null;
  const view = new DataView(rent.buffer, rent.byteOffset, rent.byteLength), threshold = view.getFloat64(8, true);
  const base = (128n + ESCROW_ACCOUNT_BYTES) * view.getBigUint64(0, true);
  return threshold === 1 ? base : threshold === 2 ? 2n * base : null;
}
/** Anything unexpected is unknown: this read never throws and never decides whether funding may proceed. */
function parseSellerFunds(reply: unknown): SellerFunds {
  const entries = attr(reply, 'value');
  if (!Number.isSafeInteger(attr(attr(reply, 'context'), 'slot')) || !Array.isArray(entries) || entries.length !== 2) return { balance: null, rentMinimum: null };
  let balance: bigint | null = null, rentMinimum: bigint | null = null;
  const seller: unknown = entries[0], lamports = attr(seller, 'lamports');
  // A null entry is a nonexistent account: zero lamports.
  if (seller === null) balance = 0n;
  else if (typeof lamports === 'number' && Number.isSafeInteger(lamports) && lamports >= 0) balance = BigInt(lamports);
  try {
    const rent: unknown = entries[1], data = attr(rent, 'data');
    if (attr(rent, 'owner') === SYSVAR_OWNER_ID && attr(rent, 'executable') === false && Array.isArray(data) && data[1] === 'base64')
      rentMinimum = escrowRentMinimum(decodeBase64(data[0], 24));
  } catch { rentMinimum = null; }
  return { balance, rentMinimum };
}
function fundingBalanceCheck(principal: string, funds: SellerFunds): SolanaFundingBalanceCheck {
  const required = funds.rentMinimum === null ? null : BigInt(principal) + funds.rentMinimum;
  const status = funds.balance === null || required === null ? 'unknown' : funds.balance >= required ? 'meets-minimum' : 'insufficient';
  return { status, balanceLamports: funds.balance === null ? null : String(funds.balance), requiredLamports: required === null ? null : String(required) };
}
function balanceFields(check: SolanaFundingBalanceCheck): SolanaReview['fields'] {
  const balance = check.balanceLamports ?? 'Unknown', required = check.requiredLamports ?? 'Unknown';
  const verdict = check.status === 'insufficient'
    ? `Warning: balance ${balance}, needs at least ${required} before fees. This funding can fail on chain and still burn its network fee. Nothing is blocked.`
    : check.status === 'meets-minimum'
      ? `Balance ${balance} is at least the necessary minimum (${required}): principal plus escrow rent. This is a lower bound, not a guarantee. ` +
        `The network fee and your wallet's own rent-exempt reserve are not included, so this funding can still fail on chain and burn its network fee. Nothing is blocked.`
      : 'Unknown: the finalized seller balance or the escrow rent minimum could not be read. Nothing is blocked.';
  return [{ label: 'Seller balance, finalized (lamports)', value: balance },
    { label: 'Needed before fees, at least (lamports)', value: required }, { label: 'Seller balance check', value: verdict }];
}
/** Advice beside the seller balance. Null means that the read failed, which is never a claim about the wallet. */
function readinessField(recipients: SolanaPayoutRecipients | null): SolanaReview['fields'][number] {
  const block = recipients?.buyer ?? null;
  const verdict = recipients === null ? 'Unknown: the buyer wallet could not be checked. Funding is not blocked. After a release, this app refuses the payout while that wallet cannot be read.'
    : block === null ? 'The buyer wallet could receive this principal at this finalized check. That can change before a payout.'
      : block.reason === 'recipient-executable' ? 'Warning: the buyer address is a program account and cannot receive a payout. Funding is not blocked.'
        : `Warning: the principal is too small for the buyer wallet to receive now. After a payout it would still be ${block.shortfallLamports} lamports below the ${block.rentExemptMinimum} lamports the network requires. ` +
          `A release would still work, but the payout would have to wait until that wallet holds at least ${block.rentExemptMinimum} lamports of its own. Funding is not blocked.`;
  return { label: 'Buyer payout readiness', value: verdict };
}
function fundingFields(view: ReturnType<typeof projectNativeFundingReview>, check: SolanaFundingBalanceCheck, recipients: SolanaPayoutRecipients | null): SolanaReview['fields'] {
  return [
    ['Action', 'fund'], ['Network', view.network.id], ['Network genesis', view.network.genesisHash], ['Wallet chain', 'solana:localnet'],
    ['Deployment', view.deployment.id], ['Immutable program', view.deployment.programId],
    ['ProgramData address', view.deployment.programDataAddress], ['ProgramData SHA-256', view.deployment.programDataSha256],
    ['Artifact SHA-256', view.deployment.artifactSha256], ['Deployment pin evidence', 'Supplied bound trade'],
    ['Escrow', view.escrow], ['Terms SHA-256', view.terms.hash], ['Order ID', view.terms.orderId],
    ['Seller', view.terms.seller], ['Buyer', view.terms.buyer], ['Seller nonce', view.terms.sellerNonce],
    ['Revision', view.terms.revision], ['Private agreement SHA-256', view.terms.privateAgreementHash],
    ['Capabilities SHA-256', view.terms.capabilitiesHash], ['Asset', 'Native SOL (' + view.principal.assetId + ')'],
    ['Principal (lamports)', view.principal.amountBaseUnits], ['Funding source', view.fundingSource.address],
    ['Acceptance deadline (chain seconds)', view.terms.acceptBeforeSeconds], ['Escrow expiry (chain seconds)', view.terms.escrowExpirySeconds],
    ['Fee payer', view.transaction.feePayer], ['Recent blockhash', view.transaction.blockhash],
    ['Last valid block height', view.transaction.lastValidBlockHeight], ['Height evidence', 'Supplied metadata; confirmation rechecks freshness'],
    ['Message (base64)', view.transaction.message], ['Network fee (lamports)', 'Unknown'], ['Escrow rent (lamports)', 'Unknown'],
    ['Total debit (lamports)', 'Unknown'],
  ].map(([label, value]) => ({ label: label!, value: value! })).concat(balanceFields(check), readinessField(recipients),
    [['Peer acceptance', 'Not established'], ['Funding outcome', 'Not established']].map(([label, value]) => ({ label: label!, value: value! })));
}
const refuseWatchOnly = async (): Promise<never> => { throw Error('WALLET_REQUIRED'); };
/** The native client requires both ports. In watch-only mode it holds these, which can only refuse. */
const WATCH_ONLY_WALLET: SolanaWalletPort = { features: {
  'standard:connect': { version: '1.0.0', connect: refuseWatchOnly },
  'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: [], signTransaction: refuseWatchOnly },
} };
const WATCH_ONLY_SEND: SolanaSendRpc = { sendTransaction: refuseWatchOnly };
export interface SolanaControllerOptions {
  readonly exportOnly?: boolean;
  /** Read finalized state without a wallet. Both ports must be null, so no caller can hand this mode a signer or sender. */
  readonly watchOnly?: boolean;
  readonly store?: VaultStore; readonly onSnapshot?: (snapshot: SolanaSnapshot) => void;
  readonly now?: () => number; readonly monotonicNow?: () => number;
}
export class SolanaRecoveryController {
  readonly #config: SolanaLocalnetConfig; readonly #walletPort: SolanaWalletPort;
  readonly #rpc: SolanaReadRpc; readonly #sendRpc: SolanaSendRpc;
  readonly #options: SolanaControllerOptions; readonly #vault: EncryptedVaultService; readonly #backup: EncryptedBackupService;
  #session: VaultSession | null = null; #lease: VaultSessionLease | null = null; #journal: SolanaVaultJournal | null = null;
  #client: SolanaEscrowClient | null = null; #wallet: SolanaWalletSession | null = null; #review: Review | null = null;
  #fundingWallet: FundingWalletOwner | null = null;
  readonly #acknowledged = new Set<string>();
  readonly #exportedRecoveryIds = new Set<string>();
  readonly #journals = new Map<string, SolanaJournalState>();
  #migration: Migration | null = null;
  #trades = new Map<string, Trade>(); #proposals = new Map<string, Proposal>(); #profiles: readonly string[] = []; #epoch = 0; #busy = false; #closed = false;
  #dropping = false; #error: string | null = null; #abort = new AbortController(); #deadline = 0; #lastMono = 0;
  /** G03: a committed restore destination stays reported; an unacknowledged add holds retries until a complete inventory. */
  #restoredProfileId: string | null = null; #restoreUncertain = false;
  #idle: ReturnType<typeof setTimeout> | undefined; #reviewTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    config: SolanaLocalnetConfig, wallet: SolanaWalletPort | null, rpc: SolanaReadRpc, sendRpc: SolanaSendRpc | null,
    options: SolanaControllerOptions = {},
  ) {
    if (options.watchOnly) {
      if (wallet !== null || sendRpc !== null || options.exportOnly) fail('INVALID_INPUT');
      wallet = WATCH_ONLY_WALLET; sendRpc = WATCH_ONLY_SEND;
    }
    if (wallet === null) fail('INVALID_INPUT');
    if (config.ReleaseEnabled !== 0 || config.network.chain !== 'solana' || config.network.environment !== 'local') fail('WRONG_CHAIN');
    if (!rpc || typeof rpc !== 'object' || !isSolanaSendRpc(sendRpc) || (sendRpc as unknown) === (rpc as unknown)) fail('INVALID_INPUT');
    this.#config = config; this.#walletPort = wallet; this.#rpc = rpc; this.#sendRpc = sendRpc; this.#options = options;
    this.#vault = new EncryptedVaultService(options.store, crypto, { lifecycle: false });
    this.#backup = new EncryptedBackupService(options.store);
  }
  #now = () => (this.#options.now ?? Date.now)();
  #mono = () => (this.#options.monotonicNow ?? (() => performance.now()))();
  #reviewDeadlines() {
    return { expiresAtMs: this.#now() + REVIEW_MS, monotonicExpiresAtMs: performance.timeOrigin + this.#mono() + REVIEW_MS };
  }
  #reviewFresh(review: SolanaReview): boolean {
    return this.#now() < review.expiresAtMs && performance.timeOrigin + this.#mono() < review.monotonicExpiresAtMs;
  }
  #current(epoch = this.#epoch): boolean {
    const now = this.#mono();
    if (!Number.isFinite(now) || now < this.#lastMono || this.#session && now >= this.#deadline) { this.#drop(); return false; }
    this.#lastMono = now;
    return !this.#closed && epoch === this.#epoch && this.#session !== null && !!this.#lease?.current();
  }
  #guard(epoch = this.#epoch): void { if (!this.#current(epoch)) fail('LOCKED'); }
  #touch(): void {
    clearTimeout(this.#idle); this.#deadline = this.#mono() + IDLE_MS;
    this.#idle = setTimeout(() => { this.#drop(); this.#emit(); }, IDLE_MS);
  }
  #clearReview(): void { this.#migration = null; this.#review = null; clearTimeout(this.#reviewTimer); }
  #drop(): void {
    if (this.#dropping) return; this.#dropping = true;
    this.#epoch++; this.#abort.abort(); this.#abort = new AbortController(); clearTimeout(this.#idle); this.#clearReview();
    this.#client?.dispose(); this.#client = null; this.#journal?.dispose(); this.#journal = null;
    this.#wallet = null; this.#fundingWallet = null; this.#lease?.dispose(); this.#lease = null; this.#session = null;
    this.#vault.lockAll(); this.#acknowledged.clear(); this.#exportedRecoveryIds.clear(); this.#journals.clear(); this.#trades.clear(); this.#proposals.clear(); this.#dropping = false;
  }
  /** Called synchronously by the Worker event handler. No existing prepared handle survives a wallet change. */
  walletChanged(): void {
    this.#epoch++; this.#abort.abort(); this.#abort = new AbortController(); this.#clearReview();
    this.#client?.dispose(); this.#client = null; this.#wallet = null; this.#fundingWallet = null; this.#emit();
  }
  dispose(): void { if (!this.#closed) { this.#drop(); this.#closed = true; this.#vault.dispose(); this.#backup.dispose(); } }
  #native(): SolanaEscrowClient {
    this.#guard();
    this.#client ??= createSolanaEscrowClient({ rpc: this.#rpc, sendRpc: this.#sendRpc, wallet: this.#walletPort,
      journal: this.#journal!, registry: this.#config.registry, clock: { now: this.#now }, margins: this.#config.margins,
      walletChain: 'solana:localnet' });
    return this.#client;
  }
  async #readRisk(termsHash: string, role: Trade['role'], epoch: number) {
    const key = riskKey(termsHash, role), session = this.#session!;
    const id = await riskRecordId(session.profileId, key); this.#guard(epoch);
    const record = value(await this.#vault.read(session.sessionId, id)); this.#guard(epoch);
    if (validRiskRecord(record, key)) this.#acknowledged.add(key);
    else this.#acknowledged.delete(key);
    return { key, id, record };
  }
  async #acknowledge(ack: SolanaRiskAcknowledgement): Promise<void> {
    if (this.#review) fail('REVIEW_ACTIVE');
    const trade = this.#trades.get(ack.termsHash);
    if (trade && !trade.bound) fail('WRONG_CHAIN');
    if (trade ? trade.role !== ack.role : ack.role !== 'seller' ||
        ![...this.#proposals.values()].some(p => p.bound?.termsHash === ack.termsHash)) fail('UNAUTHORIZED');
    const epoch = this.#epoch, session = this.#session!, revision = this.#lease!.current()!.revision;
    const { key, id, record } = await this.#readRisk(ack.termsHash, ack.role, epoch);
    if (this.#acknowledged.has(key)) return;
    // A reserved ID is never permission to replace an unknown, future or malformed preference.
    if (record !== null) fail('MANUAL_RISK_CONFLICT');
    value(await this.#vault.commit(session.sessionId, revision,
      [{ op: 'put', record: riskRecord(id, ack, this.#now()) }], this.#abort.signal, () => this.#guard(epoch)));
    this.#guard(epoch); this.#acknowledged.add(key);
  }
  #requireConsent(termsHash: string, role: Trade['role']): void {
    if (!this.#acknowledged.has(riskKey(termsHash, role))) fail('MANUAL_RISK_REQUIRED');
  }
  async #records(bound: BoundSolanaTrade, epoch: number): Promise<readonly SolanaIntentRecord[]> {
    const journal = value(await this.#native().journalState(bound)); this.#guard(epoch);
    this.#journals.set(bindingId(bound.binding), journal);
    return journal.entries.map(entry => entry.record);
  }
  #identity(record: SolanaIntentRecord) {
    if (record.state !== 'dropped') return {};
    const entry = this.#journals.get(bindingId(record.binding))?.entries.find(e => e.record.intentId === record.intentId);
    return entry?.identity ? { identity: entry.identity } : {};
  }
  #checkSelection(bound: BoundSolanaTrade, records: readonly SolanaIntentRecord[], action: string, rebuild?: SolanaRebuild) {
    const id = typeof rebuild === 'string' ? rebuild : rebuild?.intentId;
    if (!intentSelectionAllowed(records, action, id)) fail('REPLACEMENT_REQUIRED');
    if (rebuild === undefined) return;
    const journal = this.#journals.get(bindingId(bound.binding));
    const captured = journal?.entries.find(e => e.record.intentId === id)?.identity;
    if (typeof rebuild === 'string' ? journal?.version !== 1 : !captured ||
        captured.originProfileId !== rebuild.originProfileId || captured.generation !== rebuild.generation ||
        bindingId(captured.binding) !== bindingId(rebuild.binding)) fail('REPLACEMENT_REQUIRED');
  }
  #currentMigration(): Migration | null {
    const review = this.#migration;
    if (review && (review.epoch !== this.#epoch || review.profileId !== this.#session?.profileId ||
        review.client !== this.#client || !(this.#now() < review.public.expiresAtMs) || !(this.#mono() < review.deadline))) {
      this.#clearReview();
    }
    return this.#migration;
  }
  async #prepareMigration(tradeId: string): Promise<void> {
    if (this.#review || this.#currentMigration()) fail('REVIEW_ACTIVE');
    const trade = this.#trades.get(tradeId);
    if (trade && !trade.bound) fail('WRONG_CHAIN');
    const proposal = [...this.#proposals.values()].find(p => p.bound?.binding.tradeId === tradeId);
    const bound = trade?.bound ?? proposal?.bound;
    if (!bound) fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch, client = this.#native();
    const journal = value(await client.journalState(bound)); this.#guard(epoch);
    if (journal.version === 2) fail('ALREADY_UPGRADED');
    const prepared = value(await client.prepareJournalMigration(bound)); this.#guard(epoch);
    const display = parseMigrationReview({ ...prepared, id: randomId(), expiresAtMs: this.#now() + REVIEW_MS });
    const review = { public: display, prepared, epoch, profileId: this.#session!.profileId,
      client, deadline: this.#mono() + REVIEW_MS };
    this.#migration = review;
    this.#reviewTimer = setTimeout(() => {
      if (this.#migration === review) { this.#clearReview(); this.#emit(); }
    }, REVIEW_MS);
  }
  async #finishMigration(id: string, confirm: boolean): Promise<void> {
    const review = this.#currentMigration();
    if (!review || review.public.id !== id) fail('REVIEW_EXPIRED');
    this.#clearReview();
    if (!confirm) return;
    // The opaque handle is consumed before any write. No general refresh, network or wallet action.
    try {
      const journal = value(await review.client.confirmJournalMigration(review.prepared)); this.#guard(review.epoch);
      this.#journals.set(bindingId(review.prepared.binding), journal);
    } catch (error) {
      // Reopen the vault to determine the outcome of an uncertain CAS. Never retry it automatically.
      this.#drop(); throw error;
    }
  }
  #inventory(): readonly { readonly identity: string; readonly active: boolean; readonly reservations: readonly string[] }[] {
    return [...[...this.#trades.values()].map(trade => ({
      identity: bindingId(trade.binding),
      active: trade.bound !== null && trade.bindingStatus === 'available',
      reservations: reservations(trade.document.terms, trade.bound?.escrow.address ?? trade.document.escrow.address),
    })),
    ...[...this.#proposals.values()].map(proposal => ({
      identity: bindingId(proposal.value.binding),
      active: proposal.bound !== null && proposal.bindingStatus === 'available',
      reservations: reservations(proposal.value.proposal.terms, proposal.bound?.escrow.address ?? null),
    }))];
  }
  #capacity(binding: TradeBinding): void {
    const identities = new Set(this.#inventory().filter(item => item.active).map(item => item.identity));
    if (!identities.has(bindingId(binding)) && identities.size >= MAX_TRADES) fail('LIMIT_EXCEEDED');
  }
  #retainedProposal(record: PrivateRecordV1, data: SolanaFundingProposalRecord): Proposal {
    const config = this.#config, network = config.network, deployment = network.deployments[0]!, pins = data.configuration;
    const compatible = data.binding.networkId === network.id && data.binding.deploymentId === deployment.id &&
      data.proposal.terms.genesisHash === network.genesisHash && data.proposal.terms.programId === deployment.address &&
      pins.registrySha256 === config.registrySha256 && deployment.runtime.kind === 'solana-program' &&
      pins.programDataSha256 === deployment.runtime.programDataSha256 && pins.artifactSha256 === deployment.artifactSha256 &&
      pins.assetId === network.assets[0]!.id && pins.rpcUrl === config.rpcUrl &&
      pins.margins.submitMarginSeconds === config.margins.submitMarginSeconds && pins.margins.releaseMarginSeconds === config.margins.releaseMarginSeconds;
    const bound = compatible ? this.#native().bind(data.binding, data.proposal.terms) : null;
    return Object.freeze({ record: Object.freeze({ ...record }), value: data, bound: bound?.ok ? bound.value : null,
      bindingStatus: !compatible ? 'configuration-mismatch' : bound?.ok ? 'available' : 'unsupported',
      observation: { snapshot: null, observedAt: 0, intents: [] } });
  }
  #emit(): void { try { this.#options.onSnapshot?.(this.snapshot()); } catch { /* Display observers have no authority. */ } }
  snapshot(): SolanaSnapshot {
    const open = this.#current(), wallet = this.#wallet, migration = open ? this.#currentMigration() : null;
    const allowArchive = !this.#options.watchOnly && !this.#review && !migration;
    const shownMismatched = new Set<string>(), totalMismatched = new Set<string>();
    if (open) {
      // Prioritize funded recovery trades ahead of unfunded proposals within the 32-record display projection cap.
      for (const trade of this.#trades.values()) {
        if (trade.bound !== null && trade.bindingStatus === 'available') continue;
        const identity = bindingId(trade.binding);
        totalMismatched.add(identity);
        if (shownMismatched.size < MAX_MISMATCHED_RECORDS) shownMismatched.add(identity);
      }
      for (const proposal of this.#proposals.values()) {
        if (proposal.bound !== null && proposal.bindingStatus === 'available') continue;
        const identity = bindingId(proposal.value.binding);
        totalMismatched.add(identity);
        if (!shownMismatched.has(identity) && shownMismatched.size < MAX_MISMATCHED_RECORDS) shownMismatched.add(identity);
      }
    }
    const omittedMismatchedCount = totalMismatched.size - shownMismatched.size;
    const trades: SolanaTradeView[] = open ? [...this.#trades.values()]
      .filter(trade => (trade.bound !== null && trade.bindingStatus === 'available') || shownMismatched.has(bindingId(trade.binding)))
      .map(trade => {
      const d = trade.document, s = trade.bound ? trade.snapshot : null;
      const fresh = trade.bound !== null && s !== null && this.#now() >= trade.observedAt && this.#now() - trade.observedAt < 60000;
      const exits = fresh && trade.bound ? recoveryExits(d, trade.bound, s!, this.#config.margins) : null;
      const custody = s?.custody, blockers: readonly string[] = custody?.payoutBlockedBy ?? [];
      const topUp = custody?.kind === 'native' && blockers.includes('rent-shortfall') && custody.rentExemptMinimum !== null
        ? (BigInt(custody.rentExemptMinimum) - (BigInt(custody.lamports) - BigInt(custody.principalHeld))).toString() : null;
      // A known shortfall may enter review; prepare still enforces the caller's explicit top-up cap.
      const manualRiskAcknowledged = trade.bound !== null && this.#acknowledged.has(riskKey(d.termsHash, trade.role));
      // Display only. The same finalized exits that gate `eligible` say why an exit is closed; nothing here grants anything.
      const reasonFor = (name: 'release' | 'refund' | 'payout'): SolanaExitReason => {
        const exit = exits?.ok === true ? exits.value.exits.find(e => e.exit === name) : undefined;
        return !exit ? 'unverified' : !exit.roles.includes(trade.role) ? 'seller-only' : exit.reason;
      };
      const eligible = (name: 'release' | 'refund' | 'payout', rebuildOf?: string) => trade.bound !== null && manualRiskAcknowledged && !!wallet &&
        wallet.tradeId === d.termsHash && wallet.role === trade.role && !trade.intents.some(pending) &&
        intentSelectionAllowed(trade.intents, name, rebuildOf) &&
        (name !== 'payout' || !blockers.includes('rent-unknown')) && exits?.ok === true &&
        exits.value.exits.some(e => e.exit === name && e.roles.includes(trade.role) &&
          (e.open || name === 'payout' && e.reason === 'rent-shortfall' && topUp !== null));
      const canArchive = allowArchive && trade.bound !== null && trade.bindingStatus === 'available' && fresh &&
        (s?.escrow?.state === 'released' || s?.escrow?.state === 'refunded') && s.escrow.paidOut === true &&
        !trade.intents.some(pending);
      const canRemoveMismatched = allowArchive && trade.bindingStatus === 'configuration-mismatch';
      return { id: d.termsHash, role: trade.role, seller: d.roles.seller, buyer: d.roles.buyer, amountBaseUnits: d.terms.amountBaseUnits,
        networkId: d.network.networkId, genesisHash: d.network.genesisHash, walletChain: 'solana:localnet',
        bindingStatus: trade.bindingStatus,
        deadlineSeconds: d.terms.escrowExpirySeconds, escrow: d.escrow.address, state: fresh && s?.escrow ? s.escrow.state : 'unverified',
        paidOut: fresh && s?.escrow?.paidOut === true, chainTimeSeconds: fresh ? s!.live.timestampSeconds : null, restored: trade.restored,
        manualRiskAcknowledged, journalVersion: this.#journals.get(bindingId(trade.binding))?.version ?? null,
        intents: trade.intents.map(r => ({ ...this.#identity(r), id: r.intentId, action: r.action, state: displayState(r), signature: r.signature,
          canRebuild: (r.action === 'release' || r.action === 'refund' || r.action === 'payout') && eligible(r.action, r.intentId) })),
        intentDiagnostics: trade.diagnostics ?? [],
        payoutRecipientBlock: fresh && trade.payoutRefusal?.snapshot === s ? trade.payoutRefusal.block : null,
        payoutBlockedBy: blockers, rentTopUpLamports: topUp, canRelease: eligible('release'), canRefund: eligible('refund'),
        canPayout: eligible('payout'), canArchive, canRemoveMismatched, recoveryExported: this.#exportedRecoveryIds.has(d.termsHash),
        releaseMarginSeconds: this.#config.margins.releaseMarginSeconds,
        exitReasons: { release: reasonFor('release'), refund: reasonFor('refund'), payout: reasonFor('payout') },
        ...(this.#options.watchOnly ? { exits: exits?.ok ? exits.value.exits : [] } : {}) };
    }) : [];
    const inventory = open ? this.#inventory() : [], groups = new Map<string, Set<string>>();
    for (const item of inventory) for (const key of item.reservations) {
      const identities = groups.get(key) ?? new Set<string>(); identities.add(item.identity); groups.set(key, identities);
    }
    const recovered = new Set(open ? [...this.#trades.values()].map(trade => bindingId(trade.binding)) : []);
    const proposals: SolanaFundingProposalView[] = open ? [...this.#proposals.values()]
      .filter(proposal => (proposal.bound !== null && proposal.bindingStatus === 'available') || shownMismatched.has(bindingId(proposal.value.binding)))
      .map(proposal => {
      const data = proposal.value, escrow = proposal.bound?.escrow.address ?? null;
      const observation = this.#paired(proposal) ?? proposal.observation, read = observation.snapshot;
      const fresh = read !== null && this.#now() >= observation.observedAt && this.#now() - observation.observedAt < 60000;
      const recoveryRetained = recovered.has(bindingId(data.binding));
      const tradeSharesEscrow = proposal.bound !== null && [...this.#trades.values()].some(trade =>
        trade.document.terms.genesisHash === proposal.bound!.terms.genesisHash &&
        (trade.bound?.escrow.address ?? trade.document.escrow.address) === proposal.bound!.escrow.address);
      const canArchive = allowArchive && proposal.bound !== null && proposal.bindingStatus === 'available' &&
        !recoveryRetained && !tradeSharesEscrow && fresh && read.escrow === null &&
        BigInt(read.live.timestampSeconds) >= BigInt(data.proposal.terms.acceptBeforeSeconds) &&
        !observation.intents.some(pending);
      const canRemoveMismatched = allowArchive && proposal.bindingStatus === 'configuration-mismatch';
      return { id: proposal.record.id, binding: data.binding, terms: data.proposal.terms, escrow,
        restored: data.originProfileId !== this.#session!.profileId, bindingStatus: proposal.bindingStatus,
        recoveryRetained, canArchive, canRemoveMismatched,
        state: fresh ? read.escrow?.state ?? 'absent' : 'unverified', chainTimeSeconds: fresh ? read.live.timestampSeconds : null,
        walletConnected: this.#fundingWallet?.proposal === proposal && this.#fundingReferences(this.#fundingWallet),
        manualRiskAcknowledged: this.#acknowledged.has(riskKey(data.binding.tradeId, 'seller')),
        journalVersion: this.#journals.get(bindingId(data.binding))?.version ?? null,
        intents: observation.intents.map(r => ({ ...this.#identity(r), id: r.intentId, action: r.action, state: displayState(r), signature: r.signature, replacementOf: r.replacementOf })),
        intentDiagnostics: observation.diagnostics ?? [],
        escrowConflict: reservations(data.proposal.terms, escrow).some(key => (groups.get(key)?.size ?? 0) > 1) };
    }) : [];
    return { version: 1, phase: this.#busy ? 'working' : !open ? 'locked' : 'ready', profileIds: this.#profiles,
      ...(this.#restoredProfileId ? { restoredProfileId: this.#restoredProfileId } : {}),
      ...(this.#restoreUncertain ? { restoreUncertain: true as const } : {}),
      ...(omittedMismatchedCount > 0 ? { omittedMismatchedCount } : {}),
      profileId: open ? this.#session!.profileId : null, wallet: open && wallet ? { address: wallet.address, tradeId: wallet.tradeId } : null,
      migrationReview: migration?.public ?? null,
      trades, proposals, tradeCapacity: { used: new Set(inventory.filter(item => item.active).map(item => item.identity)).size, limit: MAX_TRADES }, review: open ? this.#review?.public ?? null : null, error: this.#error };
  }
  #compatibleDocument(document: SolanaRecoveryDocument): boolean {
    const network = this.#config.network, deployment = network.deployments[0]!;
    return document.network.networkId === network.id && document.network.genesisHash === network.genesisHash && document.network.environment === 'local' &&
      document.network.deploymentId === deployment.id && document.network.programId === deployment.address &&
      deployment.runtime.kind === 'solana-program' && document.network.programDataSha256 === deployment.runtime.programDataSha256 &&
      document.network.artifactSha256 === deployment.artifactSha256 && document.asset.kind === 'native' && document.asset.decimals === 9 &&
      document.asset.id === network.assets[0]!.id;
  }
  #bind(document: SolanaRecoveryDocument): BoundSolanaTrade {
    if (!this.#compatibleDocument(document)) fail('WRONG_CHAIN');
    return value(this.#native().bind(recoveryBinding(document), document.terms));
  }
  async #recordId(hash: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${RECORD_FORMAT}\0${hash}`));
    return hex(new Uint8Array(digest).subarray(0, 16));
  }
  async #activate(session: VaultSession): Promise<void> {
    const epoch = this.#epoch; this.#session = session; this.#touch();
    this.#lease = value(this.#vault.captureSession(session, () => { this.#drop(); this.#emit(); }));
    this.#journal = new SolanaVaultJournal(this.#vault, session);
    const records = value(await this.#vault.list(session.sessionId, 'trade')); this.#guard(epoch);
    const trades = new Map<string, Trade>(), proposals = new Map<string, Proposal>();
    const proposalBindings = new Set<string>();
    for (const record of records) {
      const raw = parseStrictJsonBytes(decodeBase64url(record.payload, 1, 16384), 16384) as Record<string, unknown>;
      if (raw?.format === SOLANA_FUNDING_PROPOSAL_RECORD_FORMAT) {
        const data = await decodeSolanaFundingProposalRecord(record); this.#guard(epoch);
        const identity = bindingId(data.binding);
        if (proposalBindings.has(identity) || proposals.has(record.id)) fail('INTEGRITY_FAILURE');
        proposalBindings.add(identity);
        proposals.set(record.id, this.#retainedProposal(record, data)); continue;
      }
      if (!raw || raw.format !== RECORD_FORMAT) continue;
      const data = fields(raw, ['format', 'document', 'role', 'originProfileId']);
      if (record.schemaVersion !== 1 || !['seller', 'buyer'].includes(data.role as string) || typeof data.originProfileId !== 'string' || !/^[0-9a-f]{32}$/.test(data.originProfileId)) fail('INTEGRITY_FAILURE');
      const document = parseRecoveryDocument(data.document);
      if (record.id !== await this.#recordId(document.termsHash) || trades.has(document.termsHash)) fail('INTEGRITY_FAILURE');
      this.#guard(epoch);
      const binding = recoveryBinding(document);
      const boundResult = this.#compatibleDocument(document) ? this.#native().bind(binding, document.terms) : null;
      const bound = boundResult?.ok ? boundResult.value : null;
      trades.set(document.termsHash, { document, binding, bound, bindingStatus: bound ? 'available' : 'configuration-mismatch',
        role: data.role as 'seller' | 'buyer', restored: data.originProfileId !== session.profileId,
        snapshot: null, observedAt: 0, intents: [] });
    }
    this.#guard(epoch); this.#trades = trades; this.#proposals = proposals;
    for (const proposal of proposals.values()) if (proposal.bound) {
      await this.#readRisk(proposal.bound.termsHash, 'seller', epoch);
      proposal.observation.intents = await this.#records(proposal.bound, epoch);
    }
    for (const trade of trades.values()) if (trade.bound) {
      await this.#readRisk(trade.bound.termsHash, trade.role, epoch);
      trade.intents = await this.#records(trade.bound, epoch);
    }
    await this.#refresh(true);
  }
  /** Startup recovery cancels this profile's unsigned intents. Watch-only observes them and leaves that write to the wallet mode. */
  #recover(client: SolanaEscrowClient, bound: BoundSolanaTrade) {
    return this.#options.watchOnly ? client.reconcile(bound) : client.recover(bound);
  }
  /** Display only. A failed explanation is simply absent: it never changes a record, the escrow read or an exit. */
  async #explain(client: SolanaEscrowClient, bound: BoundSolanaTrade, intents: readonly SolanaIntentRecord[], epoch: number) {
    if (!intents.some(r => pending(r) || r.state === 'dropped' && r.signature === null)) return [];
    const explained = await client.explainIntents(bound); this.#guard(epoch);
    return explained.ok ? explained.value : [];
  }
  async #refresh(recover = false): Promise<void> {
    const epoch = this.#epoch, client = this.#native();
    for (const trade of this.#trades.values()) {
      trade.snapshot = null;
      trade.diagnostics = [];
      if (!trade.bound) continue;
      try {
        if (recover) {
          trade.intents = value(await this.#recover(client, trade.bound)); this.#guard(epoch);
        }
        let read = value(await client.read(trade.bound)); this.#guard(epoch);
        if (!read.escrow || read.custody?.kind !== 'native') fail('FUNDED_ESCROW_REQUIRED');
        // Reconcile after read (and again if recover left an open intent) so a finalized slot advance
        // cannot expose a settled snapshot while the preceding intent stays pending, then re-read if
        // reconciliation observed a landing at a newer slot.
        const intents = !recover || trade.intents.some(pending)
          ? value(await client.reconcile(trade.bound))
          : trade.intents;
        this.#guard(epoch);
        const recheck = needsPostReconcileRead(trade.intents, intents, read.live.height);
        trade.intents = intents;
        if (recheck) {
          read = value(await client.read(trade.bound)); this.#guard(epoch);
          if (!read.escrow || read.custody?.kind !== 'native') fail('FUNDED_ESCROW_REQUIRED');
        }
        trade.snapshot = read; trade.observedAt = this.#now();
        trade.diagnostics = await this.#explain(client, trade.bound, intents, epoch);
      } catch (error) {
        const code = error instanceof SolanaUiFailure ? error.code : 'UNAVAILABLE';
        if (['LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE'].includes(code)) fail(code);
        this.#guard(epoch);
        this.#error = code;
      }
    }
  }
  async #import(text: string, role: 'seller' | 'buyer'): Promise<void> {
    const epoch = this.#epoch, document = parseRecoveryDocument(parseStrictJsonBytes(new TextEncoder().encode(text), 16384));
    if (this.#trades.has(document.termsHash)) fail('CONFLICT');
    const bound = this.#bind(document); this.#capacity(bound.binding);
    const client = this.#native(), read = value(await client.read(bound)); this.#guard(epoch);
    if (!read.escrow || read.custody?.kind !== 'native') fail('FUNDED_ESCROW_REQUIRED');
    const id = await this.#recordId(document.termsHash); this.#guard(epoch);
    const session = this.#session!, revision = this.#lease!.current()!.revision, signal = this.#abort.signal;
    const occupied = value(await this.#vault.read(session.sessionId, id)); this.#guard(epoch);
    if (occupied !== null) fail('CONFLICT');
    const payload = encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: RECORD_FORMAT, document, role, originProfileId: session.profileId })));
    value(await this.#vault.commit(session.sessionId, revision, [{ op: 'put', record: { id, kind: 'trade', schemaVersion: 1, payload } }], signal, () => this.#guard(epoch)));
    this.#guard(epoch);
    const intents = await this.#records(bound, epoch);
    this.#trades.set(document.termsHash, { document, binding: bound.binding, bound, bindingStatus: 'available', role, restored: false, snapshot: read, observedAt: this.#now(), intents });
    await this.#cancel(); this.#guard(epoch);
    await this.#refresh(true);
  }
  async #importProposal(text: string): Promise<void> {
    const epoch = this.#epoch, session = this.#session!, signal = this.#abort.signal, bytes = new TextEncoder().encode(text);
    let parsed: Awaited<ReturnType<typeof parseSolanaFundingProposal>>;
    try { parsed = await parseSolanaFundingProposal(bytes); }
    catch (error) { if (error instanceof TermsError || error instanceof ValidationError) fail(error.code); throw error; }
    this.#guard(epoch);
    const binding: TradeBinding = { chain: 'solana', networkId: this.#config.network.id,
      deploymentId: this.#config.network.deployments[0]!.id, tradeId: parsed.termsHash }, identity = bindingId(binding);
    if ([...this.#trades.values()].some(trade => bindingId(trade.binding) === identity)) fail('CONFLICT');
    const retained = [...this.#proposals.values()].find(proposal => bindingId(proposal.value.binding) === identity);
    if (retained) {
      if (JSON.stringify(retained.value.proposal) !== JSON.stringify(parsed.document)) fail('CONFLICT');
      return;
    }
    const candidate = await createSolanaFundingProposalRecord(bytes, this.#config, session.profileId); this.#guard(epoch);
    const bound = value(this.#native().bind(candidate.value.binding, candidate.value.proposal.terms));
    const occupied = reservations(bound.terms, bound.escrow.address);
    if (this.#inventory().some(item => item.identity !== identity && item.reservations.some(key => occupied.includes(key)))) fail('CONFLICT');
    this.#capacity(bound.binding);
    const revision = this.#lease!.current()!.revision;
    const existing = value(await this.#vault.read(session.sessionId, candidate.record.id)); this.#guard(epoch);
    if (existing !== null) fail('CONFLICT');
    value(await this.#vault.commit(session.sessionId, revision, [{ op: 'put', record: candidate.record }],
      signal, () => this.#guard(epoch))); this.#guard(epoch);
    const intents = await this.#records(bound, epoch);
    this.#proposals.set(candidate.record.id, Object.freeze({ ...candidate, bound, bindingStatus: 'available',
      observation: { snapshot: null, observedAt: 0, intents } }));
  }
  /** Unsaved, unsigned terms. The strict import command remains the only admission path. */
  async #composeProposal(command: Extract<SolanaCommand, { type: 'funding.proposal.compose' }>): Promise<ComposedSolanaProposal> {
    const epoch = this.#epoch, network = this.#config.network, deployment = network.deployments[0]!, client = this.#native();
    const bind = (terms: NativeSolanaFundingTerms, tradeId: string) => value(client.bind(
      { chain: 'solana', networkId: network.id, deploymentId: deployment.id, tradeId }, terms));
    const draft = await draftSolanaProposal(command, { genesisHash: network.genesisHash!, programId: deployment.address }); this.#guard(epoch);
    const read = value(await client.read(bind(draft.candidate, draft.candidateHash))); this.#guard(epoch);
    const { terms, ...composed } = await completeSolanaProposal(draft, read.live.timestampSeconds, this.#config.margins.submitMarginSeconds);
    this.#guard(epoch); bind(terms, composed.termsHash);
    return composed;
  }
  #paired(proposal: Proposal): Trade | null {
    const trade = this.#trades.get(proposal.value.binding.tradeId);
    return trade && bindingId(trade.binding) === bindingId(proposal.value.binding) ? trade : null;
  }
  /** Pure projection after snapshot's currentness admission; never revoke a session midway through its view. */
  #fundingReferences(owner: FundingWalletOwner): boolean {
    return this.#epoch === owner.epoch && this.#fundingWallet === owner && this.#client === owner.client && this.#wallet === owner.wallet &&
      this.#session?.profileId === owner.profileId && this.#session?.sessionId === owner.sessionId &&
      this.#proposals.get(owner.proposalId) === owner.proposal && owner.proposal.bound === owner.bound;
  }
  #ownsFunding(owner: FundingWalletOwner): boolean {
    return this.#current(owner.epoch) && this.#fundingReferences(owner);
  }
  #fundingProposal(id: string): Proposal {
    const proposal = this.#proposals.get(id); if (!proposal) fail('PROPOSAL_NOT_FOUND');
    if (!proposal.bound || proposal.bindingStatus !== 'available') fail('WRONG_CHAIN');
    const identity = bindingId(proposal.value.binding), occupied = reservations(proposal.value.proposal.terms, proposal.bound.escrow.address);
    if (this.#paired(proposal) || this.#inventory().some(item => item.identity !== identity && item.reservations.some(key => occupied.includes(key)))) fail('CONFLICT');
    return proposal;
  }
  async #promote(proposal: Proposal, read: SolanaEscrowSnapshot, epoch: number): Promise<void> {
    this.#guard(epoch);
    const bound = proposal.bound;
    if (!bound || this.#proposals.get(proposal.record.id) !== proposal || !read.escrow || read.custody?.kind !== 'native') fail('INTEGRITY_FAILURE');
    const existing = this.#trades.get(bound.termsHash);
    if (existing) {
      if (!existing.bound || bindingId(existing.binding) !== bindingId(bound.binding)) fail('CONFLICT');
      return;
    }
    const document = value(createRecoveryDocument(bound));
    // Maintained validation authenticates this reader snapshot, full binding and finalized observation.
    value(recoveryExits(document, bound, read, this.#config.margins));
    const id = await this.#recordId(document.termsHash); this.#guard(epoch);
    const session = this.#session!, revision = this.#lease!.current()!.revision;
    const occupied = value(await this.#vault.read(session.sessionId, id)); this.#guard(epoch);
    if (occupied !== null) fail('CONFLICT');
    const payload = encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: RECORD_FORMAT, document,
      role: 'seller', originProfileId: proposal.value.originProfileId })));
    value(await this.#vault.commit(session.sessionId, revision, [{ op: 'put', record: { id, kind: 'trade', schemaVersion: 1, payload } }],
      this.#abort.signal, () => this.#guard(epoch))); this.#guard(epoch);
    this.#trades.set(document.termsHash, { document, binding: bound.binding, bound, bindingStatus: 'available', role: 'seller',
      restored: proposal.value.originProfileId !== session.profileId,
      diagnostics: proposal.observation.diagnostics ?? [],
      snapshot: read, observedAt: proposal.observation.observedAt, intents: proposal.observation.intents });
  }
  async #observeProposal(proposal: Proposal): Promise<void> {
    if (!proposal.bound || this.#paired(proposal)) return;
    const epoch = this.#epoch, client = this.#native(), state = proposal.observation; state.snapshot = null;
    state.diagnostics = [];
    // A retained recovery has priority over an unfunded proposal for the same escrow. Reading it against
    // conflicting proposal terms would lock the profile and hide the genuine trade's recovery controls.
    if ([...this.#trades.values()].some(trade => trade.document.terms.genesisHash === proposal.bound!.terms.genesisHash &&
        (trade.bound?.escrow.address ?? trade.document.escrow.address) === proposal.bound!.escrow.address)) return;
    let read: SolanaEscrowSnapshot;
    try {
      // Restored proposals can share a PDA. Probe before recovery so a mismatched proposal cannot
      // block promotion of the actual funded terms. Keep all recovery and write conflicts fatal.
      if ([...this.#proposals.values()].some(p => p !== proposal &&
          p.bound?.escrow.address === proposal.bound!.escrow.address)) {
        const probe = await client.read(proposal.bound); this.#guard(epoch);
        if (!probe.ok && probe.error.code === 'CONFLICT') {
          value(await this.#vault.assertFresh(this.#session!.sessionId, this.#abort.signal)); this.#guard(epoch);
          return;
        }
        value(probe);
      }
      const retained = this.#review;
      const liveReview = retained && this.#reviewFresh(retained.public) &&
        retained.kind === 'funding' && retained.owner.proposal === proposal && this.#ownsFunding(retained.owner);
      if (!liveReview) {
        state.intents = value(await this.#recover(client, proposal.bound)); this.#guard(epoch);
      }
      read = value(await client.read(proposal.bound)); this.#guard(epoch);
      if (read.escrow && read.custody?.kind !== 'native') fail('FUNDED_ESCROW_REQUIRED');
      // Reconcile after read so a finalized slot advance cannot promote a funded trade while its funding
      // intent stays pending, then re-read if reconciliation observed a landing at a newer slot.
      const intents = liveReview || state.intents.some(pending)
        ? value(await client.reconcile(proposal.bound))
        : state.intents;
      this.#guard(epoch);
      const recheck = needsPostReconcileRead(state.intents, intents, read.live.height);
      state.intents = intents;
      if (recheck) {
        read = value(await client.read(proposal.bound)); this.#guard(epoch);
        if (read.escrow && read.custody?.kind !== 'native') fail('FUNDED_ESCROW_REQUIRED');
      }
      state.snapshot = read; state.observedAt = this.#now();
      state.diagnostics = await this.#explain(client, proposal.bound, intents, epoch);
    } catch (error) {
      this.#guard(epoch); const code = error instanceof SolanaUiFailure ? error.code : 'UNAVAILABLE';
      if (['LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE'].includes(code)) fail(code);
      this.#error = code; return;
    }
    // Persistence failures reach dispatch's lock/revocation path, outside the ordinary read-error catch.
    if (read.escrow) {
      if (this.#review?.kind === 'funding' && this.#review.owner.proposal === proposal) {
        await this.#cancel(); this.#guard(epoch);
      }
      await this.#promote(proposal, read, epoch);
    }
  }
  async #refreshProposals(): Promise<void> {
    for (const proposal of this.#proposals.values()) await this.#observeProposal(proposal);
  }
  async #connectFunding(id: string): Promise<void> {
    const epoch = this.#epoch, proposal = this.#fundingProposal(id), bound = proposal.bound!, client = this.#native();
    this.#requireConsent(bound.termsHash, 'seller');
    await this.#cancel(); this.#guard(epoch);
    this.#fundingWallet = null; this.#wallet = null;
    const wallet = value(await client.connect(bound, 'seller')); this.#guard(epoch);
    this.#wallet = wallet; this.#fundingWallet = { proposalId: id, proposal, bound, client, wallet,
      profileId: this.#session!.profileId, sessionId: this.#session!.sessionId, epoch };
    await this.#observeProposal(proposal);
  }
  /** One finalized getMultipleAccounts over the existing read port: the seller and the Rent sysvar. Failure is `unknown`, never an error. */
  async #readSellerFunds(seller: string): Promise<SellerFunds> {
    try {
      const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(BALANCE_READ_MS)]);
      return parseSellerFunds(await this.#rpc.request({ method: 'getMultipleAccounts',
        params: [[seller, RENT_SYSVAR_ID], { commitment: 'finalized', encoding: 'base64' }], signal }));
    } catch { return { balance: null, rentMinimum: null }; }
  }
  async #prepareFunding(command: Extract<SolanaCommand, { type: 'funding.prepare' }>): Promise<void> {
    const epoch = this.#epoch;
    const proposal = this.#proposals.get(command.proposalId), owner = this.#fundingWallet;
    if (!proposal) fail('PROPOSAL_NOT_FOUND');
    if (!owner || owner.proposal !== proposal || !this.#ownsFunding(owner)) fail('WALLET_REQUIRED');
    if (this.#paired(proposal)) fail('RECOVERY_REQUIRED');
    this.#fundingProposal(command.proposalId);
    this.#requireConsent(owner.bound.termsHash, 'seller');
    const intents = await this.#records(owner.bound, epoch);
    if (!this.#ownsFunding(owner)) fail('WALLET_REQUIRED');
    proposal.observation.intents = intents;
    this.#checkSelection(owner.bound, intents, 'fund', command.rebuildOf);
    await this.#cancel(); this.#guard(epoch);
    await this.#observeProposal(proposal); this.#guard(epoch);
    if (this.#paired(proposal)) return;
    this.#fundingProposal(command.proposalId);
    if (!this.#ownsFunding(owner)) fail('WALLET_REQUIRED');
    if (proposal.observation.intents.some(pending)) fail('PENDING_TRANSACTION');
    this.#checkSelection(owner.bound, proposal.observation.intents, 'fund', command.rebuildOf);
    // Before preparation, so no prepared intent waits on this display-only read. Locking or a wallet change aborts it.
    const [funds, recipients] = await Promise.all([this.#readSellerFunds(owner.bound.terms.seller), owner.client.payoutRecipients(owner.bound)]);
    const balanceCheck = fundingBalanceCheck(owner.bound.terms.amountBaseUnits, funds);
    this.#guard(epoch); if (!this.#ownsFunding(owner)) fail('WALLET_REQUIRED');
    const prepared = value(await owner.client.prepareFunding(owner.bound, owner.wallet,
      command.rebuildOf === undefined ? {} : { rebuildOf: command.rebuildOf })); this.#guard(epoch);
    try {
      if (!this.#ownsFunding(owner)) fail('WALLET_REQUIRED');
      const projection = projectNativeFundingReview(owner.bound, prepared);
      const publicReview: SolanaReview = { id: randomId(), action: 'fund', proposalId: owner.proposalId, balanceCheck,
        ...this.#reviewDeadlines(), fields: fundingFields(projection, balanceCheck, recipients.ok ? recipients.value : null),
        walletRequest: { method: 'signTransaction', account: owner.wallet.address, chain: 'solana:localnet',
          transaction: encodeBase64(unsignedTransaction(decodeBase64(prepared.message, 1644))) } };
      proposal.observation.intents = await this.#records(owner.bound, epoch);
      this.#review = { kind: 'funding', public: publicReview, prepared, owner, client: owner.client, wallet: owner.wallet, epoch };
      this.#reviewTimer = setTimeout(() => this.#expireFundingWhenIdle(publicReview.id), REVIEW_MS);
    } catch (error) {
      if (this.#ownsFunding(owner)) value(await owner.client.cancel(prepared));
      throw error;
    }
  }
  #expireFundingWhenIdle(reviewId: string): void {
    if (this.#review?.public.id !== reviewId) return;
    if (this.#busy) {
      this.#reviewTimer = setTimeout(() => this.#expireFundingWhenIdle(reviewId), 100);
      return;
    }
    void this.dispatch({ type: 'funding.review.expire', reviewId });
  }
  async #cancel(): Promise<void> {
    const review = this.#review; this.#clearReview();
    if (review && this.#client === review.client) {
      value(await review.client.cancel(review.prepared)); this.#guard(review.epoch);
      if (review.kind === 'funding') {
        review.owner.proposal.observation.intents = await this.#records(review.owner.bound, review.epoch);
        const paired = this.#paired(review.owner.proposal);
        if (paired) paired.intents = review.owner.proposal.observation.intents;
      } else {
        const trade = this.#trades.get(review.wallet.tradeId);
        if (trade?.bound) {
          trade.intents = await this.#records(trade.bound, review.epoch);
        }
      }
    }
  }
  /** A recipient refusal is chain advice, never a storage conflict: keep the profile open and show the reason. */
  #refusePayout(trade: Trade | undefined, error: Parameters<typeof solanaPayoutBlock>[0], epoch: number): void {
    const block = solanaPayoutBlock(error);
    if (!trade || !block || !this.#current(epoch)) return;
    trade.payoutRefusal = { block, snapshot: trade.snapshot };
    fail(block.reason === 'recipient-executable' ? 'PAYOUT_RECIPIENT_EXECUTABLE' : 'PAYOUT_RECIPIENT_RENT_SHORTFALL');
  }
  async #prepare(command: Extract<SolanaCommand, { type: 'review.prepare' }>): Promise<void> {
    const epoch = this.#epoch;
    const trade = this.#trades.get(command.tradeId), wallet = this.#wallet;
    if (trade && !trade.bound) fail('WRONG_CHAIN');
    if (!trade || !trade.bound || !wallet || wallet.tradeId !== command.tradeId || wallet.role !== trade.role) fail('WALLET_REQUIRED');
    const bound = trade.bound;
    this.#requireConsent(bound.termsHash, trade.role);
    if (command.action !== 'payout' && trade.role !== 'seller') fail('UNAUTHORIZED');
    if (command.action === 'release' && command.fiatReceiptConfirmed !== true) fail('FIAT_RECEIPT_REQUIRED');
    const client = this.#native();
    const currentIntents = await this.#records(bound, epoch);
    trade.intents = currentIntents;
    this.#checkSelection(bound, trade.intents, command.action, command.rebuildOf);
    await this.#cancel(); this.#guard(epoch);
    trade.intents = await this.#records(bound, epoch);
    if (trade.intents.some(pending)) fail('PENDING_TRANSACTION');
    this.#checkSelection(bound, trade.intents, command.action, command.rebuildOf);
    trade.payoutRefusal = null;
    const outcome = await client.prepare(bound, wallet, command.action, {
      ...(command.maxRentTopUpLamports === undefined ? {} : { maxRentTopUpLamports: command.maxRentTopUpLamports }),
      ...(command.rebuildOf === undefined ? {} : { rebuildOf: command.rebuildOf }),
    });
    if (!outcome.ok) this.#refusePayout(trade, outcome.error, epoch);
    const prepared = value(outcome); this.#guard(epoch);
    try {
      const intents = await this.#records(bound, epoch);
      trade.intents = intents;
    } catch (error) {
      if (this.#current(epoch) && this.#client === client && this.#wallet === wallet) value(await client.cancel(prepared));
      throw error;
    }
    const fields = [
      ['Action', command.action], ['Network', trade.document.network.networkId], ['Network genesis', trade.document.network.genesisHash],
      ['Wallet chain', 'solana:localnet'], ['Signing wallet', wallet.address],
      ['Deployment', trade.document.network.deploymentId], ['Immutable program', prepared.programId],
      ['ProgramData SHA-256', trade.document.network.programDataSha256], ['Escrow', prepared.escrow], ['Terms SHA-256', trade.document.termsHash],
      ['Seller', trade.document.roles.seller], ['Buyer', trade.document.roles.buyer], ['Principal (lamports)', trade.document.terms.amountBaseUnits],
      ['Deadline (chain seconds)', trade.document.terms.escrowExpirySeconds], ['Fee payer', prepared.feePayer], ['Recent blockhash', prepared.blockhash],
      ['Last valid block height', prepared.lastValidBlockHeight], ['Message (base64)', prepared.message],
      ['Rent top-up (lamports)', prepared.shape.action === 'payout' ? prepared.shape.rentTopUpLamports ?? '0' : '0'],
      // No fee quote is fetched here; the wallet shows its own fee. Never present an estimate as known.
      ['Network fee (lamports)', 'Unknown'], ['Total debit (lamports)', 'Unknown'],
      ['Settlement', command.action === 'payout' ? 'Separate payout to the original recipient' : 'State change only; payout requires another review'],
    ].map(([label, value]) => ({ label: label!, value: value! }));
    const publicReview: SolanaReview = { id: randomId(), action: command.action, ...this.#reviewDeadlines(), fields,
      walletRequest: { method: 'signTransaction', account: wallet.address, chain: 'solana:localnet',
        transaction: encodeBase64(unsignedTransaction(decodeBase64(prepared.message, 1644))) } };
    this.#review = { kind: 'recovery', public: publicReview, prepared, wallet, epoch, client: this.#native() };
    this.#reviewTimer = setTimeout(() => { if (this.#review?.public.id === publicReview.id) { this.walletChanged(); } }, REVIEW_MS);
  }
  async #confirm(id: string): Promise<void> {
    const review = this.#review;
    if (!review || review.public.id !== id || review.wallet !== this.#wallet || this.#client !== review.client) fail('REVIEW_EXPIRED');
    this.#guard(review.epoch);
    this.#requireConsent(review.prepared.binding.tradeId, review.prepared.role);
    if (review.kind === 'funding') {
      if (!this.#ownsFunding(review.owner)) fail('REVIEW_EXPIRED');
      this.#fundingProposal(review.owner.proposalId);
    }
    if (!this.#reviewFresh(review.public)) {
      await this.#cancel();
      fail('REVIEW_EXPIRED');
    }
    this.#clearReview();
    const result = await review.client.confirm(review.prepared, review.wallet);
    this.#guard(review.epoch);
    if (!result.ok && review.kind === 'funding' && this.#ownsFunding(review.owner)) {
      // A wallet refusal can cancel an intent before broadcasting. Read only the local journal.
      const intents = await review.client.intents(review.owner.bound);
      if (intents.ok && this.#ownsFunding(review.owner)) review.owner.proposal.observation.intents = intents.value;
    } else if (!result.ok && review.kind === 'recovery' && this.#client === review.client && this.#wallet === review.wallet) {
      const trade = this.#trades.get(review.wallet.tradeId);
      if (trade?.bound) {
        const intents = await review.client.intents(trade.bound);
        if (intents.ok && this.#current(review.epoch) && this.#client === review.client && this.#wallet === review.wallet &&
            this.#trades.get(review.wallet.tradeId) === trade) trade.intents = intents.value;
      }
      this.#refusePayout(trade, result.error, review.epoch);
    }
    value(result);
    await this.#refresh();
    if (review.kind === 'funding') await this.#observeProposal(review.owner.proposal);
  }
  async #archiveProposal(proposalId: string, unverifiedMismatchAcknowledged?: true): Promise<void> {
    if (this.#review || this.#currentMigration()) fail('REVIEW_ACTIVE');
    const proposal = this.#proposals.get(proposalId); if (!proposal) fail('PROPOSAL_NOT_FOUND');
    const epoch = this.#epoch;
    if (unverifiedMismatchAcknowledged === true) {
      if (proposal.bindingStatus !== 'configuration-mismatch') fail('INVALID_INPUT');
      const session = this.#session!, revision = this.#lease!.current()!.revision;
      // Delete ONLY the mismatched proposal record; preserve all encrypted SolanaVaultJournal records intact.
      value(await this.#vault.commit(session.sessionId, revision, [{ op: 'delete', id: proposal.record.id }],
        this.#abort.signal, () => this.#guard(epoch)));
      this.#guard(epoch);
      this.#proposals.delete(proposalId);
      if (!this.#paired(proposal)) this.#journals.delete(bindingId(proposal.value.binding));
      if (this.#fundingWallet?.proposal === proposal) { this.#fundingWallet = null; this.#wallet = null; }
      return;
    }
    if (!proposal.bound || proposal.bindingStatus !== 'available') fail('WRONG_CHAIN');
    if (this.#paired(proposal)) fail('TRADE_NOT_ARCHIVABLE');
    if ([...this.#trades.values()].some(trade => trade.document.terms.genesisHash === proposal.bound!.terms.genesisHash &&
        (trade.bound?.escrow.address ?? trade.document.escrow.address) === proposal.bound!.escrow.address)) fail('TRADE_NOT_ARCHIVABLE');
    const bound = proposal.bound, client = this.#native();
    const reconciled = value(await client.reconcile(bound)); this.#guard(epoch);
    proposal.observation.intents = reconciled;
    if (reconciled.some(pending)) fail('TRADE_NOT_ARCHIVABLE');
    const read = value(await client.read(bound)); this.#guard(epoch);
    if (read.escrow !== null) fail('TRADE_NOT_ARCHIVABLE');
    if (BigInt(read.live.timestampSeconds) < BigInt(proposal.value.proposal.terms.acceptBeforeSeconds)) fail('TRADE_NOT_ARCHIVABLE');
    const finalIntents = await this.#records(bound, epoch);
    proposal.observation.intents = finalIntents;
    if (finalIntents.some(pending)) fail('TRADE_NOT_ARCHIVABLE');
    if (this.#proposals.get(proposalId) !== proposal) fail('CONFLICT');
    const session = this.#session!, revision = this.#lease!.current()!.revision;
    // Delete ONLY the proposal trade record; preserve all encrypted SolanaVaultJournal records intact.
    value(await this.#vault.commit(session.sessionId, revision, [{ op: 'delete', id: proposal.record.id }],
      this.#abort.signal, () => this.#guard(epoch)));
    this.#guard(epoch);
    this.#proposals.delete(proposalId);
    this.#journals.delete(bindingId(proposal.value.binding));
    if (this.#fundingWallet?.proposal === proposal) { this.#fundingWallet = null; this.#wallet = null; }
  }
  async #archiveTrade(tradeId: string, unverifiedMismatchAcknowledged?: true): Promise<void> {
    if (this.#review || this.#currentMigration()) fail('REVIEW_ACTIVE');
    const trade = this.#trades.get(tradeId); if (!trade) fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch;
    if (unverifiedMismatchAcknowledged === true) {
      if (trade.bindingStatus !== 'configuration-mismatch') fail('INVALID_INPUT');
      if (!this.#exportedRecoveryIds.has(tradeId)) fail('RECOVERY_EXPORT_REQUIRED');
      const targetBinding = bindingId(trade.binding);
      const pairedProposals = [...this.#proposals.values()].filter(p => bindingId(p.value.binding) === targetBinding);
      const recordId = await this.#recordId(trade.document.termsHash); this.#guard(epoch);
      const session = this.#session!, revision = this.#lease!.current()!.revision;
      // Delete ONLY the mismatched recovery trade record (and any paired proposal); preserve ALL encrypted SolanaVaultJournal records intact.
      const mutations = [
        { op: 'delete' as const, id: recordId },
        ...pairedProposals.map(p => ({ op: 'delete' as const, id: p.record.id })),
      ];
      value(await this.#vault.commit(session.sessionId, revision, mutations, this.#abort.signal, () => this.#guard(epoch)));
      this.#guard(epoch);
      this.#trades.delete(tradeId);
      this.#exportedRecoveryIds.delete(tradeId);
      for (const p of pairedProposals) {
        this.#proposals.delete(p.record.id);
        if (this.#fundingWallet?.proposal === p) { this.#fundingWallet = null; this.#wallet = null; }
      }
      if (this.#wallet?.tradeId === tradeId) this.#wallet = null;
      this.#journals.delete(targetBinding);
      return;
    }
    if (!trade.bound || trade.bindingStatus !== 'available') fail('WRONG_CHAIN');
    const bound = trade.bound, client = this.#native();
    const reconciled = value(await client.reconcile(bound)); this.#guard(epoch);
    trade.intents = reconciled;
    if (reconciled.some(pending)) fail('TRADE_NOT_ARCHIVABLE');
    const read = value(await client.read(bound)); this.#guard(epoch);
    if (!read.escrow || read.custody?.kind !== 'native') fail('TRADE_NOT_ARCHIVABLE');
    if ((read.escrow.state !== 'released' && read.escrow.state !== 'refunded') || read.escrow.paidOut !== true) fail('TRADE_NOT_ARCHIVABLE');
    const finalIntents = await this.#records(bound, epoch);
    trade.intents = finalIntents;
    if (finalIntents.some(pending)) fail('TRADE_NOT_ARCHIVABLE');
    if (this.#trades.get(tradeId) !== trade) fail('CONFLICT');
    const targetBinding = bindingId(trade.binding);
    const pairedProposals = [...this.#proposals.values()].filter(p => bindingId(p.value.binding) === targetBinding);
    const recordId = await this.#recordId(trade.document.termsHash); this.#guard(epoch);
    const session = this.#session!, revision = this.#lease!.current()!.revision;
    // Delete ONLY the recovery trade record (plus any paired proposal for this exact binding so the slot is freed);
    // preserve ALL encrypted SolanaVaultJournal records intact.
    const mutations = [
      { op: 'delete' as const, id: recordId },
      ...pairedProposals.map(p => ({ op: 'delete' as const, id: p.record.id })),
    ];
    value(await this.#vault.commit(session.sessionId, revision, mutations, this.#abort.signal, () => this.#guard(epoch)));
    this.#guard(epoch);
    this.#trades.delete(tradeId);
    this.#exportedRecoveryIds.delete(tradeId);
    for (const p of pairedProposals) {
      this.#proposals.delete(p.record.id);
      if (this.#fundingWallet?.proposal === p) { this.#fundingWallet = null; this.#wallet = null; }
    }
    if (this.#wallet?.tradeId === tradeId) this.#wallet = null;
    this.#journals.delete(targetBinding);
  }
  async #verifyBackup(command: Extract<SolanaCommand, { type: 'backup.verify' }>, epoch: number, revision: number) {
    const session = this.#session!, signal = this.#abort.signal;
    const current = () => {
      this.#guard(epoch);
      if (this.#session !== session || session.profileId !== command.profileId ||
          this.#lease?.current()?.revision !== revision) fail('LOCKED');
    };
    current();
    const verified = await this.#vault.verifyBackup(session.sessionId, command.bytes, command.passphrase, signal, current);
    if (!verified.ok && verified.error.code === 'CONFLICT') {
      // A different file leaves the lease live. A changed backing row invalidates it.
      if (!this.#current(epoch)) fail('CONFLICT');
      const fresh = value(await this.#vault.assertFresh(session.sessionId, signal)); current();
      fail(fresh === revision ? 'BACKUP_MISMATCH' : 'CONFLICT');
    }
    current();
    const receipt = parseBackupVerificationReceipt(value(verified));
    if (receipt.profileId !== command.profileId || receipt.revision !== revision) fail('CONFLICT');
    return receipt;
  }
  async dispatch(input: unknown): Promise<SolanaResult> {
    let command: SolanaCommand;
    try { command = parseSolanaCommand(input); } catch (error) { return { ok: false, code: error instanceof SolanaUiFailure ? error.code : 'INVALID_INPUT', snapshot: this.snapshot() }; }
    finally { clearVerificationInput(input); }
    if (command.type !== 'backup.verify') return this.#execute(command);
    const epoch = this.#epoch;
    try {
      const result = await this.#execute(command);
      if (result.ok && (!this.#current(epoch) || this.#session?.profileId !== command.profileId ||
          result.backupVerification?.revision !== this.#lease?.current()?.revision))
        return { ok: false, code: 'LOCKED', snapshot: this.snapshot() };
      return result;
    } finally { command.bytes.fill(0); }
  }
  async #execute(command: SolanaCommand): Promise<SolanaResult> {
    if (this.#closed) return { ok: false, code: 'LOCKED', snapshot: this.snapshot() };
    if (this.#options.exportOnly && !isLockedCommand(command.type))
      return { ok: false, code: 'WALLET_REQUIRED', snapshot: this.snapshot() };
    if (this.#options.watchOnly && !WATCH_ONLY_COMMANDS.has(command.type))
      return { ok: false, code: 'WALLET_REQUIRED', snapshot: this.snapshot() };
    if (command.type === 'profile.lock') { this.#drop(); this.#emit(); return { ok: true, snapshot: this.snapshot() }; }
    if (command.type === 'status') {
      const epoch = this.#epoch, checkingRestore = this.#restoreUncertain && !this.#busy;
      try {
        const inventory = value(await this.#vault.listProfiles());
        if (epoch === this.#epoch && !this.#busy) {
          this.#profiles = inventory.profileIds;
          // Neither an old read nor an incomplete list can resolve an unacknowledged add.
          if (checkingRestore && !inventory.truncated) { this.#restoreUncertain = false; this.#error = null; }
        }
      } catch { this.#error = 'STORAGE_UNAVAILABLE'; }
      return { ok: true, snapshot: this.snapshot() };
    }
    if (command.type === 'review.cancel' && this.#busy) { this.walletChanged(); return { ok: true, snapshot: this.snapshot() }; }
    if (this.#busy) return { ok: false, code: 'BUSY', snapshot: this.snapshot() };
    this.#busy = true; this.#error = null; this.#emit();
    let savedId: string | undefined;
    try {
      if (command.type === 'backup.exportLocked') {
        // G03 allows only an explicit, unchecked copy of one known committed envelope.
        if (this.#session || !this.#profiles.includes(command.profileId)) fail('UNAUTHORIZED');
        const epoch = this.#epoch, signal = this.#abort.signal;
        const backup = await this.#backup.exportWithStatus(command.profileId, signal);
        if (signal.aborted || this.#closed || epoch !== this.#epoch || this.#session) fail('LOCKED');
        this.#busy = false;
        return { ok: true, snapshot: this.snapshot(), backupBytes: backup.bytes, backupAuthentication: backup.authentication };
      }
      let extra: { backupBytes?: Uint8Array; backupVerification?: BackupVerificationReceipt; recoveryJson?: string; restoredProfileId?: string; composedProposal?: ComposedSolanaProposal } = {};
      if (command.type === 'profile.create' || command.type === 'profile.unlock' || command.type === 'backup.restore') {
        this.#drop(); const epoch = this.#epoch;
        const opening = () => { if (this.#closed || epoch !== this.#epoch) fail('LOCKED'); };
        let session: VaultSession;
        if (command.type === 'backup.restore') {
          if (this.#restoreUncertain) fail('RESTORE_INVENTORY_REQUIRED');
          this.#restoredProfileId = null;
          const receipt = await this.#backup.restore(command.bytes, command.sourcePassphrase, command.destinationPassphrase, this.#abort.signal, opening);
          // G03 committed its byte-preserving add. Lock, cancellation or a later opening failure cannot undo it.
          savedId = this.#restoredProfileId = receipt.newProfileId;
          this.#profiles = [savedId, ...this.#profiles.filter(id => id !== savedId)];
          this.#emit(); opening(); extra.restoredProfileId = receipt.newProfileId;
          session = value(await this.#vault.unlock(receipt.newProfileId, command.destinationPassphrase, this.#abort.signal));
        } else session = value(await (command.type === 'profile.create' ? this.#vault.create(command.passphrase, this.#abort.signal, opening)
          : this.#vault.unlock(command.profileId, command.passphrase, this.#abort.signal)));
        opening(); await this.#activate(session); this.#guard(epoch); this.#profiles = value(await this.#vault.listProfiles()).profileIds;
        // The saved-profile notice is for a restore whose opening was interrupted. Once a profile is open it is retired,
        // so a later lock never replays it. A lock during the inventory read keeps it: that opening was interrupted.
        if (this.#current(epoch)) this.#restoredProfileId = null;
      } else {
        this.#guard(); const epoch = this.#epoch;
        if (command.type === 'backup.verify') {
          if (command.profileId !== this.#session!.profileId) fail('UNAUTHORIZED');
          if (this.#review || this.#currentMigration()) fail('REVIEW_PENDING');
        }
        const revision = value(await this.#vault.assertFresh(this.#session!.sessionId, this.#abort.signal)); this.#guard(epoch);
        if (command.type !== 'refresh' && command.type !== 'funding.review.expire') this.#touch();
        if (this.#currentMigration() && !['journal.migration.confirm', 'journal.migration.cancel', 'backup.export'].includes(command.type))
          fail('REVIEW_ACTIVE');
        if (command.type === 'backup.verify') extra.backupVerification = await this.#verifyBackup(command, epoch, revision);
        else if (command.type === 'journal.migration.prepare') await this.#prepareMigration(command.tradeId);
        else if (command.type === 'journal.migration.confirm' || command.type === 'journal.migration.cancel')
          await this.#finishMigration(command.reviewId, command.type === 'journal.migration.confirm');
        else if (command.type === 'manualRisk.acknowledge') await this.#acknowledge(command.acknowledgement);
        else if (command.type === 'funding.proposal.import') await this.#importProposal(command.text);
        else if (command.type === 'funding.proposal.compose') extra.composedProposal = await this.#composeProposal(command);
        else if (command.type === 'funding.proposal.archive') await this.#archiveProposal(command.proposalId, command.unverifiedMismatchAcknowledged);
        else if (command.type === 'funding.wallet.connect') await this.#connectFunding(command.proposalId);
        else if (command.type === 'funding.prepare') await this.#prepareFunding(command);
        else if (command.type === 'recovery.import') await this.#import(command.text, command.role);
        else if (command.type === 'recovery.archive') await this.#archiveTrade(command.tradeId, command.unverifiedMismatchAcknowledged);
        else if (command.type === 'recovery.export') {
          const trade = this.#trades.get(command.tradeId); if (!trade) fail('TRADE_NOT_FOUND');
          // The retained document passed the canonical parser on import/unlock. Export no profile or journal wrapper.
          const json = JSON.stringify(trade.document, null, 2) + '\n';
          if (new TextEncoder().encode(json).byteLength > 16384) fail('LIMIT_EXCEEDED');
          this.#exportedRecoveryIds.add(command.tradeId);
          extra.recoveryJson = json;
        }
        else if (command.type === 'wallet.connect') {
          const trade = this.#trades.get(command.tradeId); if (!trade) fail('TRADE_NOT_FOUND');
          if (!trade.bound) fail('WRONG_CHAIN');
          this.#requireConsent(trade.bound.termsHash, trade.role);
          await this.#cancel(); this.#guard(epoch); this.#fundingWallet = null;
          this.#wallet = value(await this.#native().connect(trade.bound, trade.role)); this.#guard(epoch); await this.#refresh(true);
        } else if (command.type === 'refresh') { await this.#refresh(); await this.#refreshProposals(); }
        else if (command.type === 'review.prepare') await this.#prepare(command);
        else if (command.type === 'funding.review.expire') {
          if (this.#review?.kind === 'funding' && this.#review.public.id === command.reviewId) await this.#cancel();
          fail('REVIEW_EXPIRED');
        }
        else if (command.type === 'review.confirm') await this.#confirm(command.reviewId);
        else if (command.type === 'review.cancel') { await this.#cancel(); await this.#refresh(); }
        else if (command.type === 'backup.export') extra.backupBytes = (await this.#backup.exportWithStatus(this.#session!.profileId, this.#abort.signal)).bytes;
        this.#guard(epoch);
      }
      this.#busy = false; return { ok: true, ...extra, snapshot: this.snapshot() };
    } catch (error) {
      const code = error instanceof SolanaUiFailure || error instanceof BackupError ? error.code : 'UNAVAILABLE';
      if (['LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE'].includes(code) || ['profile.create', 'profile.unlock', 'backup.restore'].includes(command.type)) this.#drop();
      // Do not replay a dismissed form's verification error through unsolicited snapshots.
      if (command.type !== 'backup.verify' || !this.#session) this.#error = code;
      if (command.type === 'backup.restore') {
        if (savedId) { this.#error = null; this.#busy = false; return { ok: true, restoredProfileId: savedId, snapshot: this.snapshot() }; }
        if (['CANCELLED', 'LOCKED', 'STORAGE_UNAVAILABLE', 'UNAVAILABLE'].includes(code)) this.#restoreUncertain = true;
      }
      this.#busy = false; return { ok: false, code, snapshot: this.snapshot() };
    } finally { this.#busy = false; if (command.type === 'backup.restore') command.bytes.fill(0); this.#emit(); }
  }
}
