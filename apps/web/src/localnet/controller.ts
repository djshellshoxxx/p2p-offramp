/**
 * One local party per Worker. The encrypted vault, messaging key, exact accepted terms, D1 replay ledger and
 * transaction journal never leave this owner. Relay claims do not create chain authority; reviews grant one
 * finite wallet action and are consumed before any prompt. Restored journals are reconciled and never resent.
 */
import { BackupError, EncryptedVaultService, EncryptedBackupService, type VaultStore } from '../../../../packages/storage/index.ts';
import { decodeBase64url, encodeBase64url, decodeIdentityPayload, encodeIdentityPayload, IDENTITY_PROVIDER_ID, MAX_PAYLOAD_BYTES, MAX_VAULT_PROFILES,
  parseBackupVerificationReceipt, type BackupVerificationReceipt, type PrivateIdentityRecordV1, type VaultSession, type VaultSessionLease, type Intent, type CoreResult, type TradeBinding } from '../../../../packages/schemas/index.ts';
import { createCoreError, createOperationId, reviewTermsBytes, TERMS_REVIEW_FORMAT, encodePrivateAgreement, encodeCapabilities,
  checkFundingWindow, sha256Hex, TermsError, type EvmTradeTermsV1, type ReviewedEvmTerms, type PrivateAgreementV1 } from '../../../../packages/domain/index.ts';
import { createLifecycleJournal, createEvmTxLifecycle, evmFinalityPolicy, type EvmReconciliation, type EvmTxLifecycle, type LifecycleJournal, type PreparedEvmIntent } from '../../../../packages/domain/localnet.ts';
import { EvmChainReader, type LiveAnchor } from '../../../../packages/chain-evm/localnet.ts';
import { settlementView } from './settlement.ts';
import { paymentLifetimeMs, paymentRemainingMs } from './payment.ts';
import { checkDisplayText } from '../ui/trade/display-text.ts';
import { buildPendingWithdrawals, buildRefund, buildRelease, EvmWalletAdapter, createEvmPeerAcceptancePorts, createEip1193ChainReader, escrowCallFor, evmTermsFromReviewed, evmTermsHash,
  createEvmPaymentPreflight, peerAcceptanceTypedData, type Eip1193Provider, type WalletSession, type EvmPeerPorts, type PeerAcceptanceV1 } from '../../../../packages/wallet/localnet.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto, unwrapGiftWrap, KIND_PRIVATE_DIRECT_MESSAGE, MAX_RUMOR_JSON_BYTES } from '../../../../packages/nostr-crypto/index.ts';
import { createRelayPool, createOrderBook, createAdEvent, createDeletionEvent, parseDeletion, createRetransmitStore, AD_KIND, DELETION_KIND, MAX_REVISION, RETRANSMIT_LIMITS,
  type RelayPool, type OrderBook, type NostrEvent, type RelayConnector, type RelayFilter, type RelaySubscription, type VerifiedAd, type PublishResult, type RetransmitStore } from '../../../../packages/relay/index.ts';
import { createTermsExchange, adAddress, adBookKey, checkpointMatchesRequest, parseExchangeCheckpoint, parseEnvelopeV2, checkpointEnvelopeTags, MAX_ENVELOPE_BYTES,
  type FundingObservationPort, type TermsExchange, type SentMessage, type SessionView } from '../../../../packages/exchange/index.ts';
import { createDurableTradeChat, createDeliveryStateTracker, encodeMessage, DEFAULT_HISTORY_MESSAGES, MAX_MESSAGE_BYTES,
  type DurableTradeChat, type HistoryView, type DeliveryStateTracker, type BatchRelayOutcomeItem } from '../../../../packages/messaging/index.ts';
import type { LocalnetConfig } from './config.ts';
import type { LocalnetCommand, LocalnetOfferRefusal, LocalnetPayment, LocalnetQuarantinedTrade, LocalnetResult, LocalnetReview, LocalnetSessionView, LocalnetSnapshot, LocalnetTradeView, LocalnetWithdrawalReceipt, ManualRiskAcknowledgement, ManualRiskDisclosure } from './protocol.ts';
import { createLocalnetRelayRoute, LOCALNET_RELAY_ENDPOINT } from './relay-route.ts';
import { reviewedTermsRequest, reviewedTransactionRequest } from './review-requests.ts';
import { readFeePreview, transactionFeeFields } from './fee-preview.ts';
import { LocalnetFailure, clearVerificationInput, fail, fields, parseLocalnetCommand, parseManualRiskAcknowledgement } from './validation.ts';
import { HOLD_BLOCKS, holdUntilBlock, latestHead, type LatestHead } from './hold-status.ts';
import { erc20FundingReady, nextErc20Approval, readErc20FundingState, type Erc20FundingState } from './erc20-funding.ts';
import { loadTradeEvidenceState, localEvidenceStorageKey } from './evidence-pack.ts';

const TRADE_FORMAT = 'p2p-offramp/localnet-private-trade/v1';
const HISTORY_FORMAT = 'p2p-offramp/localnet-exchange-history/v1';
const CONSENT_FORMAT = 'p2p-offramp/localnet-manual-risk/v1';
const EVIDENCE_FORMAT = 'p2p-offramp/localnet-trade-evidence/v1';
interface ManualRiskConsent extends ManualRiskAcknowledgement {
  readonly version: 1; readonly acceptedAtLocalMs: number;
}
async function consentId(termsHash: string, role: ManualRiskDisclosure['role']): Promise<string> {
  return (await sha256Hex(new TextEncoder().encode(`${CONSENT_FORMAT}:${role}:${termsHash}`))).slice(0, 32);
}
async function evidenceId(tradeId: string): Promise<string> {
  return (await sha256Hex(new TextEncoder().encode(`${EVIDENCE_FORMAT}:${tradeId}`))).slice(0, 32);
}
/** Refused before anything was remembered or committed; the exchange documents that redelivery of the same wrap can succeed. */
const RETRYABLE: readonly string[] = ['BUSY', 'ACCEPTANCE_UNAVAILABLE', 'FUNDING_CHECK_UNAVAILABLE', 'LIMIT_EXCEEDED'];
/** Can also be the consequence of an earlier message that is still waiting for redelivery. */
const ORDER_DEPENDENT: readonly string[] = ['OUT_OF_ORDER', 'UNKNOWN_SESSION', 'HASH_MISMATCH'];
/** An offer that failed this buyer's local review. The exchange drops it, so without a notice only the seller sees an open offer. */
const OFFER_REFUSALS: readonly string[] = ['REVIEW_FAILED', 'AD_MISMATCH', 'TERMS_MISMATCH', 'EXPIRED'] satisfies readonly LocalnetOfferRefusal[];
const MAX_INBOX = 64, MAX_KEPT = 32, MAX_HANDLED = 1024;
const RESYNC = Object.freeze({ maxAttempts: 6, perMinute: 4, baseMs: 1000, ceilingMs: 30_000, windowMs: 60_000, busyPollMs: 250 });
/**
 * Chat runs beside commands, never inside them. `exitWaitMs` bounds what a command waits for one chat append or one protocol
 * message already in progress. `showMs` lets a finished command answer with the history it just asked for, when that is quick.
 */
const CHAT = Object.freeze({ stallMs: 10_000, sendMs: 10_000, showMs: 1000, exitWaitMs: 5000, maxQueued: 32 });
const REVIEW_MS = 30_000, IDLE_MS = 5 * 60_000, MAX_TRADES = 8, MAX_SESSIONS = 16;
/** Envelope lifetime given to the exchange, and how often one unacknowledged envelope may be republished on request. */
const MESSAGE_TTL_SECONDS = 900, MAX_DELIVERY_RETRIES = 5;
const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const random = (length: number): string => hex(crypto.getRandomValues(new Uint8Array(length)));
const ZERO = `0x${'0'.repeat(40)}`;
function value<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code?: string; readonly reason?: string; readonly error?: unknown }): T {
  if (result.ok) return result.value;
  if (result.reason === 'stale-block') return fail('STALE_BLOCK');
  let code = result.code;
  if (!code && result.error && typeof result.error === 'object') code = Object.getOwnPropertyDescriptor(result.error, 'code')?.value as string | undefined;
  if (!code && typeof result.error === 'string') code = result.error;
  return fail(code ?? 'UNAVAILABLE');
}
const domainOf = (reviewed: ReviewedEvmTerms) => ({ chainId: reviewed.network.chainId, verifyingContract: reviewed.deployment.address });
const idOf = (reviewed: ReviewedEvmTerms): string => evmTermsHash(domainOf(reviewed), evmTermsFromReviewed(reviewed));
const bindingOf = (reviewed: ReviewedEvmTerms): TradeBinding => ({ chain: 'evm', networkId: reviewed.network.id, deploymentId: reviewed.deployment.id, tradeId: idOf(reviewed) });
const expectedOf = (reviewed: ReviewedEvmTerms) => ({ seller: reviewed.seller, buyer: reviewed.buyer, asset: reviewed.asset.address ?? ZERO,
  amountBaseUnits: reviewed.amountBaseUnits, expirySeconds: reviewed.escrowExpirySeconds });
const pending = (intent: Intent): boolean => !['finalized', 'failed', 'expired', 'replaced'].includes(intent.state);
/**
 * Snapshot gate for funding, approval and resume: the G16 rule (`checkFundingWindow`, upper bound included) at the
 * finalized anchor time, exactly as `#resume` applies it. Guidance only: the spending preflight stays the authority. It
 * re-checks at the latest head time and with the 120 s D1 margin, so it can still refuse an offered action, and near the
 * 604800 s bound this gate can stay closed until the finalized block catches up (fail closed).
 */
function insideFundingWindow(reviewed: ReviewedEvmTerms, chainTimeSeconds: string): boolean {
  try { checkFundingWindow(reviewed.acceptBeforeSeconds, reviewed.escrowExpirySeconds, chainTimeSeconds); return true; }
  catch (error) { if (error instanceof TermsError) return false; throw error; }
}

/** Valid saved terms that this build's registry does not list. Every other review refusal means a damaged record. */
const UNLISTED_TERMS: readonly string[] = ['UNKNOWN_NETWORK', 'UNKNOWN_DEPLOYMENT', 'UNSUPPORTED_ASSET'] satisfies readonly LocalnetQuarantinedTrade['reason'][];

/** The chat work of one trade: strictly one operation at a time, in arrival order. Nothing outside chat waits for it unbounded. */
interface ChatLane {
  /** Authenticated wraps of this trade in relay order. The head stays until its receive settled. */
  readonly queue: NostrEvent[];
  /** Settles when the operation started last has settled. */
  tail: Promise<void>;
  /** The operation in progress. `abandoned`: its sender was already told that nothing was saved, so it must not append. */
  current: { abandoned: boolean; appending: boolean; waiting: boolean } | null;
  pump: Promise<void> | null; reload: boolean; stalled: boolean; timer: ReturnType<typeof setTimeout> | undefined;
}
interface Trade {
  readonly recordId: string; readonly bytes: Uint8Array; readonly reviewed: ReviewedEvmTerms; readonly role: 'seller' | 'buyer';
  readonly counterparty: string; readonly restored: boolean; sessionId: string | null; acceptance: string;
  manualRiskAcknowledged: boolean;
  paymentAnchor?: LiveAnchor; paymentConflict?: boolean;
  resumption: LocalnetTradeView['resumption'];
  state: LocalnetTradeView['chainState']; observedAt: number | null; chainTimestamp: string | null; tokenState: Erc20FundingState | null;
  observedAnchor?: LiveAnchor;
  checkedReceipt?: { anchor: LiveAnchor; view: NonNullable<LocalnetTradeView['settlement']> };
  settlement?: LocalnetTradeView['settlement']; recipientCredit?: LocalnetTradeView['recipientCredit'];
  withdrawalReceipt?: LocalnetWithdrawalReceipt | null;
  lastCredit?: { readonly amountBaseUnits: string; readonly observedBlock: string } | null;
  priorCreditOf?: string | null;
  tokenReadError: boolean; chat: DurableTradeChat; readonly lane: ChatLane;
  messages: LocalnetTradeView['chat'] | null;
  evidenceJson: string | null;
}
interface Review {
  readonly public: LocalnetReview; readonly epoch: number; readonly wallet: WalletSession; readonly created: number;
  readonly bytes: Uint8Array | null; readonly sessionId: string | null; readonly tradeId: string;
  readonly peerBinding: PeerAcceptanceV1 | null; readonly prepared: PreparedEvmIntent | null;
}
/** Session index into DeliveryStateTracker and RetransmitStore for unacknowledged negotiation messages. Memory only. */
interface SessionDelivery { readonly message: SentMessage; readonly eventId: string; readonly expiresAtSeconds: number }
/** Outbound chat message index into DeliveryStateTracker and RetransmitStore for this unlocked session. Memory only. */
interface ChatDelivery { readonly tradeId: string; readonly messageId: string; readonly eventId: string; readonly expiresAtSeconds: number }
/** One relay subscription this owner keeps open. Reopening is a read-only REQ and never publishes, signs or sends. */
interface Feed {
  readonly filter: () => RelayFilter; readonly onEvent: (event: NostrEvent) => void;
  sub: RelaySubscription | null; timer: ReturnType<typeof setTimeout> | undefined;
  openedAt: number; reopened: number[]; attempts: number; degraded: boolean;
}
export interface LocalnetControllerOptions {
  /** Tests inject an encrypted store and loopback socket connector. Neither capability crosses the document protocol. */
  readonly store?: VaultStore;
  readonly connectRelay?: RelayConnector;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly onSnapshot?: (snapshot: LocalnetSnapshot) => void;
  /** Tests only: a chat service that stalls or fails. It gets the same vault session and grants nothing else. */
  readonly createChat?: typeof createDurableTradeChat;
}
export class LocalnetController {
  readonly #config: LocalnetConfig; readonly #provider: Eip1193Provider; readonly #options: LocalnetControllerOptions;
  readonly #vault: EncryptedVaultService; readonly #backup: EncryptedBackupService;
  readonly #messaging = createLocalNobleNostrProvider(); readonly #adapter: EvmWalletAdapter;
  #session: VaultSession | null = null; #lease: VaultSessionLease | null = null; #secret: Uint8Array | null = null; #publicKey: string | null = null;
  #reader: ReturnType<typeof createEip1193ChainReader> | null = null;
  #wallet: WalletSession | null = null; #native: EvmChainReader | null = null; #ports: EvmPeerPorts | null = null;
  #journal: LifecycleJournal | null = null; #life: EvmTxLifecycle | null = null;
  #book: OrderBook | null = null; #pool: RelayPool | null = null; #eventCrypto: Awaited<ReturnType<typeof createRelayEventCrypto>> | null = null;
  #route: ReturnType<typeof createLocalnetRelayRoute> | null = null; #exchange: TermsExchange | null = null;
  #deliveryTracker: DeliveryStateTracker | null = null; #retransmit: RetransmitStore | null = null;
  /** Saved trades this build cannot act on, by terms hash or record digest. Display and capacity only: no command looks here. */
  #quarantined = new Map<string, LocalnetQuarantinedTrade>();
  #trades = new Map<string, Trade>(); #sessionIds = new Set<string>(); #selectedSessionId: string | null = null; #intents: readonly Intent[] = [];
  #selectedEndId: string | null = null;
  /** Journal records whose last reconciliation failed for their own reason. They hold their trade closed, not the others. */
  #unresolved = new Set<string>();
  #review: Review | null = null; #epoch = 0; #sequence = 0; #busy = false; #closed = false; #dropping = false;
  #preparing: AbortController | null = null;
  /** Set only while a confirmed terms review signs: true while that exact review may still open a wallet prompt. */
  #signable: (() => boolean) | null = null;
  #profileIds: readonly string[] = []; #error: string | null = null; #relay = 'closed';
  #restoredProfileId: string | null = null; #restoreUncertain = false;
  #operation = new AbortController(); #idle: ReturnType<typeof setTimeout> | undefined; #deadline = 0; #lastTime = 0;
  #inbox: NostrEvent[] = []; #draining = false; #emittedBook = '';
  /**
   * Every vault write names the revision it expects and a stale one locks the profile, so writers of this session never overlap.
   * Commands and the protocol drain exclude each other; journal writes can also follow a wallet event at any time. Those wait for
   * the drain's current message and for a chat append in progress, which both start only while no journal work runs. The drain never
   * uses the journal, so neither can wait for the other.
   */
  #journalOps = 0; #journalWaiting = 0; #appending = false; #waiters: (() => void)[] = [];
  /** Wraps held by a chat lane, so a relay replay does not queue them twice. `#chatMissed`: a full lane dropped one. */
  #chatQueued = new Set<string>(); #chatMissed = false; #chatCommand: symbol | null = null; #chatPublishing: Promise<unknown> | null = null;
  #feeds: Feed[] = []; #wraps: Feed | null = null;
  /** Wraps refused with a retryable code, how often each was tried, and ids that need no further processing. All bounded. */
  #kept = new Map<string, { readonly event: NostrEvent; readonly code: string }>(); #tries = new Map<string, number>(); #handled = new Set<string>();
  #receiving: string | null = null;
  #sessionDelivery = new Map<string, SessionDelivery>();
  #chatDelivery = new Map<string, ChatDelivery>();
  /** Latest refused offer per buyer session, as a fixed code. Bounded by the live sessions. */
  #refusedOffers = new Map<string, LocalnetOfferRefusal>();
  /** `missed`: a wrap was dropped at a bound and only relay replay can return it. `lost`: a kept wrap ran out of attempts. */
  #missed = false; #lost = false;
  #paymentGeneration = 0;
  /** Latest block of the last refresh. Display only: every gate and preflight reads the chain itself. */
  #head: LatestHead | null = null;
  #walletRevocation: Promise<void> = Promise.resolve();
  constructor(config: LocalnetConfig, provider: Eip1193Provider, options: LocalnetControllerOptions = {}) {
    if (config.ReleaseEnabled !== 0 || config.network.chainIdentity !== '31337' || config.network.deployments.length !== 1) fail('LOCALNET_CONFIG_INVALID');
    this.#config = config; this.#provider = provider; this.#options = options;
    this.#vault = new EncryptedVaultService(options.store, crypto, { lifecycle: false });
    this.#backup = new EncryptedBackupService(options.store);
    // The adapter awaits its own account and chain checks before a prompt. The review deadline is checked once more at the prompt itself.
    this.#adapter = new EvmWalletAdapter({
      request: args => args.method === 'eth_signTypedData_v4' && this.#signable?.() !== true
        ? Promise.reject(Object.assign(new Error('Wallet request refused.'), { code: 4100 })) : provider.request(args),
      ...(provider.on ? { on: (event, listener) => { provider.on!(event, listener); } } : {}),
      ...(provider.removeListener ? { removeListener: (event, listener) => { provider.removeListener!(event, listener); } } : {}),
    }, 'localnet-external-wallet', config.registry);
    this.#adapter.subscribe(() => {
      this.#wallet = null; this.#head = null; this.#clearReview(); this.#operation.abort(); this.#operation = new AbortController();
      for (const trade of this.#trades.values()) { trade.settlement = null; trade.recipientCredit = null; trade.withdrawalReceipt = null; }
      const life = this.#life;
      if (life) {
        // Synchronous invalidation happens inside walletChanged(null) before its first await; retain the tail so commands wait for durable cancellation.
        const revoked = life.walletChanged(null).catch(() => undefined);
        this.#walletRevocation = this.#walletRevocation.then(() => revoked, () => revoked);
      }
      this.#emit();
    });
  }
  #now = (): number => (this.#options.now ?? Date.now)();
  #seconds = (): number => Math.floor(this.#now() / 1000);
  #mono = (): number => (this.#options.monotonicNow ?? (() => performance.now()))();
  #current(epoch = this.#epoch): boolean {
    const now = this.#mono();
    if (!Number.isFinite(now) || now < this.#lastTime || this.#session && now >= this.#deadline) { this.#drop(); return false; }
    this.#lastTime = now;
    return !this.#closed && epoch === this.#epoch && this.#session !== null && !!this.#lease?.current();
  }
  #guard(epoch = this.#epoch): void { if (!this.#current(epoch)) fail('LOCKED'); }
  #touch(): void {
    if (!this.#session) return;
    if (this.#idle !== undefined) clearTimeout(this.#idle);
    this.#deadline = this.#mono() + IDLE_MS;
    this.#idle = setTimeout(() => { this.#drop(); this.#emit(); }, IDLE_MS);
  }
  #clearReview(): void { this.#review?.bytes?.fill(0); this.#review = null; }
  #drop(): void {
    if (this.#dropping) return;
    this.#dropping = true;
    this.#epoch++; this.#operation.abort(); this.#operation = new AbortController(); this.#walletRevocation = Promise.resolve();
    this.#clearReview(); this.#selectedEndId = null; this.#lease?.dispose(); this.#lease = null; this.#session = null;
    this.#pool?.close(); this.#pool = null; this.#route?.dispose(); this.#route = null;
    this.#exchange?.close(); this.#exchange = null; this.#ports?.dispose(); this.#ports = null;
    this.#life?.dispose(); this.#life = null; this.#journal?.dispose(); this.#journal = null; this.#native?.dispose(); this.#native = null; this.#reader = null;
    for (const trade of this.#trades.values()) { trade.bytes.fill(0); trade.chat.close(); if (trade.lane.timer !== undefined) clearTimeout(trade.lane.timer); }
    this.#chatQueued.clear(); this.#chatMissed = false; this.#chatCommand = null;
    this.#trades.clear(); this.#quarantined.clear(); this.#sessionIds.clear(); this.#selectedSessionId = null; this.#intents = []; this.#unresolved.clear(); this.#book = null; this.#emittedBook = ''; this.#eventCrypto?.dispose(); this.#eventCrypto = null; this.#inbox = [];
    for (const feed of this.#feeds) if (feed.timer !== undefined) clearTimeout(feed.timer);
    this.#feeds = []; this.#wraps = null; this.#kept.clear(); this.#tries.clear(); this.#handled.clear(); this.#missed = false; this.#lost = false;
    this.#deliveryTracker = null; this.#retransmit = null; this.#sessionDelivery.clear(); this.#chatDelivery.clear(); this.#refusedOffers.clear(); this.#head = null;
    this.#secret?.fill(0); this.#secret = null; this.#publicKey = null; this.#wallet = null; this.#relay = 'closed';
    this.#adapter.disconnect(); this.#vault.lockAll();
    if (this.#idle !== undefined) clearTimeout(this.#idle); this.#idle = undefined; this.#dropping = false; this.#wake();
  }
  dispose(): void { if (this.#closed) return; this.#drop(); this.#closed = true; this.#adapter.dispose(); this.#vault.dispose(); this.#backup.dispose(); }
  #emit(): void {
    try {
      const { snapshot, bookKey } = this.#snapshot();
      this.#emittedBook = bookKey;
      this.#options.onSnapshot?.(snapshot);
    } catch { /* Observation cannot grant authority. */ }
  }
  #wake(): void { const waiting = this.#waiters; this.#waiters = []; for (const wake of waiting) wake(); }
  /**
   * Resolves true once `claim` returned true, or false after `ms`. A claim that takes something must take it itself: other work
   * can run between its success and the caller's next statement.
   */
  async #when(claim: () => boolean, ms?: number): Promise<boolean> {
    let late = false;
    const timer = ms === undefined ? undefined : setTimeout(() => { late = true; this.#wake(); }, ms);
    try {
      while (!claim()) { if (late) return false; await new Promise<void>(resolve => { this.#waiters.push(resolve); }); }
      return true;
    } finally { clearTimeout(timer); }
  }
  /** Resolves with the result, or null after `ms`. The work itself is neither cancelled nor repeated. */
  async #within<T>(work: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]); }
    finally { clearTimeout(timer); }
  }
  #canCheckPayment(id: string, trade: Trade): boolean {
    return trade.role === 'buyer' && this.#wallet?.account === trade.reviewed.buyer && trade.manualRiskAcknowledged &&
      trade.acceptance !== 'invalid' && trade.acceptance !== 'withdrawn' &&
      !this.#review && !trade.paymentConflict && trade.state === 'funded' && !!trade.observedAnchor &&
      this.#intentsSettled(id);
  }
  /** No attempt can still change the chain: every intent is terminal and natively verified in this session. */
  #intentsSettled(id: string): boolean {
    return this.#intents.every(intent => intent.binding.tradeId !== id || !pending(intent) && !this.#unverified(intent));
  }
  /** A saved terminal label is a claim until this session proved it. Unverified, it still holds its nonce and its trade. */
  #unverified(intent: Intent): boolean { return this.#unresolved.has(intent.intentId) || !this.#journal!.isTerminalVerified(intent.intentId); }
  #canRecoverApproval(id: string, trade: Trade, intent: Intent): boolean {
    const { seller, asset, network, deployment } = trade.reviewed;
    return !this.#review && trade.role === 'seller' && this.#wallet?.account === seller && asset.kind === 'erc20' &&
      intent.account === seller && intent.binding.tradeId === id && intent.binding.chain === 'evm' &&
      intent.binding.networkId === network.id && intent.binding.deploymentId === deployment.id &&
      intent.version === 2 && intent.sendMarkedAt !== null && intent.action === 'approve' && intent.state === 'broadcast-unknown' &&
      intent.submission.chain === 'evm' && intent.submission.hash === null && intent.submission.nonce !== null;
  }
  #chatFull(trade: Trade): boolean { return (trade.messages?.length ?? 0) >= DEFAULT_HISTORY_MESSAGES; }
  #isOwnAdConsumed(entry: VerifiedAd): boolean {
    if (entry.author !== this.#publicKey || entry.ad.maker !== this.#publicKey || entry.ad.networkId !== this.#config.network.id) return false;
    if (this.#exchange?.isListingConsumed(entry.key)) return true;
    for (const trade of this.#trades.values()) {
      if (trade.role === 'seller' && trade.reviewed.orderId === entry.ad.orderId &&
          (trade.state === 'funded' || trade.state === 'released' || trade.state === 'refunded')) {
        return true;
      }
    }
    return false;
  }
  #recipientCreditBlocksArchive(trade: Trade): boolean {
    if (trade.state !== 'released' && trade.state !== 'refunded') return false;
    const recipient = trade.state === 'released' ? trade.reviewed.buyer : trade.reviewed.seller;
    const isRecipient = this.#wallet?.account === recipient || trade.reviewed[trade.role] === recipient;
    if (!isRecipient) return false;
    return trade.recipientCredit === null || trade.recipientCredit === undefined ||
      trade.recipientCredit === 'unavailable' || BigInt(trade.recipientCredit.amountBaseUnits) > 0n;
  }
  /** What a negotiation is about, from the public listing. A relisted offer that differs from the requested or agreed terms is not shown as theirs. */
  #offerContext(session: SessionView, listed: readonly VerifiedAd[]): Pick<LocalnetSessionView, 'adKey' | 'assetId' | 'amountBaseUnits' | 'currency' | 'adOutdated'> {
    const adKey = adBookKey(session.seller, session.orderId), ad = listed.find(entry => entry.key === adKey)?.ad, terms = session.terms?.reviewed;
    const snap = this.#exchange?.sessionAdSnapshot(session.id) ?? null;
    const matchesSnap = !snap || (ad !== undefined && ad.assetId === snap.assetId && ad.amountMin === snap.amountMin &&
      ad.amountMax === snap.amountMax && ad.currency === snap.currency);
    const matchesTerms = !terms || (ad !== undefined && terms.asset.id === ad.assetId &&
      terms.amountBaseUnits === ad.amountMin && terms.agreement.fiatCurrency === ad.currency);
    if (ad && matchesSnap && matchesTerms) {
      return { adKey, assetId: ad.assetId, amountBaseUnits: ad.amountMin, currency: ad.currency };
    }
    return ad && !terms && !matchesSnap
      ? { adKey, assetId: null, amountBaseUnits: null, currency: null, adOutdated: true }
      : { adKey, assetId: null, amountBaseUnits: null, currency: null };
  }
  /**
   * When reconciliation may classify a marked send that left no hash. The marker itself stays untouched. A cancelled preparation
   * whose proof ended with its session waits for the same block, and is only shown once this session read the chain.
   */
  #holdView(intent: Intent): Pick<LocalnetTradeView['intents'][number], 'holdUntilBlock' | 'latestBlock'> {
    const cancelled = intent.state === 'failed' && intent.version === 2 && intent.sendMarkedAt === null && this.#head !== null && this.#unverified(intent);
    const until = (intent.state === 'broadcast-unknown' || cancelled) && intent.submission.chain === 'evm' && intent.submission.hash === null
      ? holdUntilBlock(intent.preparedRequest) : null;
    return until === null ? {} : { holdUntilBlock: until, latestBlock: this.#head?.block ?? null };
  }
  #snapshot(payment?: LocalnetPayment): { readonly snapshot: LocalnetSnapshot; readonly bookKey: string } {
    const open = this.#current(), account = this.#wallet?.account;
    const listed = open ? (this.#book?.list() ?? []) : [];
    const nowMs = this.#now();
    const trades: LocalnetTradeView[] = open ? [...this.#trades].map(([id, trade]) => {
      const r = trade.reviewed, intents = this.#intents.filter(intent => intent.binding.tradeId === id);
      const fresh = trade.observedAt !== null && nowMs >= trade.observedAt && nowMs - trade.observedAt < 60_000;
      const seller = trade.role === 'seller' && account === r.seller;
      const ownWallet = account === r[trade.role];
      const canCheckPayment = this.#canCheckPayment(id, trade);
      // A terminal label alone proves nothing: an ambiguous record keeps its label without authority and still holds its nonce.
      const clear = this.#intentsSettled(id);
      const fundingWindow = trade.chainTimestamp !== null && insideFundingWindow(r, trade.chainTimestamp);
      const admission = seller && fresh && clear && fundingWindow && trade.state === 'absent' && trade.acceptance === 'both-verified' && trade.sessionId !== null &&
        (!trade.restored || trade.resumption === 'ready');
      const approval = r.asset.kind === 'erc20' && trade.tokenState ? { token: r.asset.address!, spender: r.deployment.address,
        ...trade.tokenState, nextAmountBaseUnits: nextErc20Approval(r.amountBaseUnits, trade.tokenState) } : null;
      const creditPositive = trade.recipientCredit !== undefined && trade.recipientCredit !== null &&
        trade.recipientCredit !== 'unavailable' && BigInt(trade.recipientCredit.amountBaseUnits) > 0n;
      const chat = (trade.messages ?? []).map(item => {
        if (item.direction !== 'outbound') return item;
        const tracked = this.#chatDelivery.get(item.id);
        if (!tracked || tracked.tradeId !== id) return item;
        const snap = this.#deliveryTracker?.getMessage(item.id, nowMs);
        if (!snap?.ok) return item;
        const retry = this.#retransmit?.canRetry(tracked.eventId, nowMs);
        const retriesLeft = snap.value.status === 'accepted'
          ? 0
          : retry?.ok && !retry.value.expired
            ? retry.value.retriesRemaining
            : 0;
        return { ...item, deliveryState: snap.value.status, retriesLeft };
      });
      return { id, sessionId: trade.sessionId, role: trade.role, restored: trade.restored, escrowAddress: r.deployment.address, seller: r.seller, buyer: r.buyer,
        assetId: r.asset.id, amountBaseUnits: r.amountBaseUnits, fiatCurrency: r.agreement.fiatCurrency, fiatMinorUnits: r.agreement.fiatMinorUnits,
        fiatScale: r.agreement.fiatScale, acceptBeforeSeconds: r.acceptBeforeSeconds, canCheckPayment,
        payment: canCheckPayment && fresh && payment?.termsHash === id &&
          paymentRemainingMs(payment, nowMs, performance.timeOrigin + this.#mono()) > 0 ? payment : null,
        escrowExpirySeconds: r.escrowExpirySeconds, peerAcceptance: trade.acceptance, resumption: trade.resumption,
        manualRiskAcknowledged: trade.manualRiskAcknowledged,
        canResume: trade.restored && trade.sessionId === null && ownWallet && fresh && clear && fundingWindow && trade.state === 'absent',
        canArchive: !this.#review && fresh && this.#intentsSettled(id) && !this.#recipientCreditBlocksArchive(trade) &&
          (trade.state === 'released' || trade.state === 'refunded' ||
            trade.state === 'absent' && BigInt(this.#seconds()) >= BigInt(r.acceptBeforeSeconds)),
        settlement: trade.settlement ?? null, recipientCredit: trade.recipientCredit ?? null,
        withdrawalReceipt: trade.withdrawalReceipt ?? null, priorCreditOf: trade.priorCreditOf ?? null,
        chainState: trade.state, chainObservedAtMs: trade.observedAt, chainFresh: fresh, chainTimeSeconds: trade.chainTimestamp,
        chainLagSeconds: this.#head?.lagSeconds ?? null,
        intents: intents.map(intent => ({ id: intent.intentId, action: intent.action, state: intent.state,
          hash: intent.submission.chain === 'evm' ? intent.submission.hash : null,
          ...this.#holdView(intent), ...(this.#canRecoverApproval(id, trade, intent) ? { canRecoverApproval: true } : {}),
          ...(!pending(intent) && this.#unverified(intent) ? { unsettled: true as const } : {}) })),
        ...(intents.some(intent => this.#unresolved.has(intent.intentId)) ? { recoveryUnresolved: true as const } : {}),
        chat, chatUnavailable: trade.messages === null, chatRefusal: this.#chatFull(trade) ? 'CHAT_HISTORY_FULL' : null,
        evidenceJson: trade.evidenceJson,
        approval, tokenReadError: trade.tokenReadError, canApprove: admission && approval !== null && approval.nextAmountBaseUnits !== null,
        canFund: admission && (r.asset.kind === 'native' || trade.tokenState !== null && erc20FundingReady(r.amountBaseUnits, trade.tokenState)),
        canRelease: seller && fresh && clear && trade.state === 'funded' && trade.chainTimestamp !== null && BigInt(trade.chainTimestamp) < BigInt(r.escrowExpirySeconds),
        canRefund: seller && fresh && clear && trade.state === 'funded' && trade.chainTimestamp !== null && BigInt(trade.chainTimestamp) >= BigInt(r.escrowExpirySeconds),
        canWithdraw: ownWallet && fresh && clear && (trade.state === 'released' || trade.state === 'refunded') && creditPositive,
      };
    }) : [];
    return {
      bookKey: listed.map(entry => entry.eventId).join(','),
      snapshot: { version: 1, phase: !open ? 'locked' : this.#busy || this.#draining ? 'working' : 'ready', profileIds: this.#profileIds,
        ...(open && this.#draining && !this.#busy ? { receiving: true as const } : {}),
        ...(this.#restoredProfileId ? { restoredProfileId: this.#restoredProfileId } : {}),
        ...(this.#restoreUncertain ? { restoreUncertain: true } : {}),
        profileId: open ? this.#session!.profileId : null, publicKey: open ? this.#publicKey : null,
        wallet: open && account ? { account, chainId: '31337' } : null, relay: this.#relayView(),
        ads: listed.map(entry => ({ key: entry.key, maker: entry.ad.maker, assetId: entry.ad.assetId, withdrawEventId: this.#withdrawEventId(entry),
          amountBaseUnits: entry.ad.amountMin, currency: entry.ad.currency, expiresAtSeconds: entry.ad.expiresAtSeconds, own: entry.ad.maker === this.#publicKey,
          ...(this.#isOwnAdConsumed(entry) ? { consumed: true } : {}) })),
        sessions: open ? [...this.#sessionIds].flatMap(id => { const session = this.#exchange?.session(id); return session ? [{ id, role: session.role,
          state: session.state, selected: id === this.#selectedSessionId, endId: this.#endIdFor(session),
          buyerAddress: session.buyerAddress, tradeId: session.terms?.hash ?? null, ...this.#offerContext(session, listed),
          refusedOffer: session.state === 'taken' ? this.#refusedOffers.get(id) ?? null : null, deliveryPending: this.#deliveryView(id) }] : []; }) : [],
        trades, review: open ? this.#review?.public ?? null : null,
        ...(open && this.#quarantined.size ? { quarantinedTrades: [...this.#quarantined.values()] } : {}),
        ...(open ? { tradeCapacity: { used: this.#trades.size + this.#quarantined.size, limit: MAX_TRADES } } : {}), error: this.#error },
    };
  }
  /** An open socket is not enough: say so when a subscription stayed closed or a message could not be recovered. Unlocking again replays. */
  #relayView(): string { return this.#relay === 'open' && (this.#lost || this.#feeds.some(feed => feed.degraded)) ? 'degraded' : this.#relay; }
  snapshot(): LocalnetSnapshot { return this.#snapshot().snapshot; }
  async dispatch(input: unknown): Promise<LocalnetResult> {
    const generation = ++this.#paymentGeneration;
    let command: LocalnetCommand;
    try { command = parseLocalnetCommand(input); } catch (error) { return { ok: false, code: error instanceof LocalnetFailure ? error.code : 'INVALID_INPUT', snapshot: this.snapshot() }; }
    finally { clearVerificationInput(input); }
    if (this.#closed) {
      if (command.type === 'backup.verify') command.bytes.fill(0);
      return { ok: false, code: 'LOCKED', snapshot: this.snapshot() };
    }
    if (command.type === 'profile.lock') { this.#drop(); this.#error = null; this.#emit(); return { ok: true, snapshot: this.snapshot() }; }
    if (command.type === 'review.cancel' && this.#preparing) {
      // The active prepare owns journal cleanup. Never race it with a second lifecycle operation.
      this.#preparing.abort(); this.#clearReview();
      return { ok: true, snapshot: this.snapshot() };
    }
    if (command.type === 'status') {
      const epoch = this.#epoch, checkingRestore = this.#restoreUncertain && !this.#busy;
      try {
        const inventory = value(await this.#vault.listProfiles());
        if (epoch === this.#epoch && !this.#busy) {
          this.#profileIds = inventory.profileIds;
          // Neither an old read nor an incomplete list can resolve an unacknowledged add.
          if (checkingRestore && !inventory.truncated) { this.#restoreUncertain = false; this.#error = null; }
        }
      } catch { this.#error = 'STORAGE_UNAVAILABLE'; }
      this.#emit(); return { ok: true, snapshot: this.snapshot() };
    }
    if (command.type === 'chat.send' || command.type === 'chat.retry') return this.#dispatchChat(command);
    if (this.#busy || this.#draining && !this.#yieldsTo(command)) {
      if (command.type === 'backup.verify') command.bytes.fill(0);
      return { ok: false, code: 'BUSY', snapshot: this.snapshot() };
    }
    this.#preparing = command.type === 'review.prepare' ? new AbortController() : null;
    this.#busy = true; this.#error = null; this.#emit();
    if (this.#draining || this.#appending) {
      // `#busy` already stops the drain after its current message and every new chat append, so at most one of each is waited for.
      const epoch = this.#epoch, free = await this.#when(() => !this.#draining && !this.#appending, CHAT.exitWaitMs);
      if (!free || epoch !== this.#epoch) {
        if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
        this.#preparing = null; this.#busy = false; this.#wake(); this.#emit(); void this.#drain();
        return { ok: false, code: free ? 'LOCKED' : 'BUSY', snapshot: this.snapshot() };
      }
    }
    let savedId: string | undefined;
    try {
      if (command.type === 'backup.verify') {
        const backupVerification = await this.#verifyBackup(command);
        this.#busy = false;
        const snapshot = this.snapshot();
        if (snapshot.profileId !== backupVerification.profileId || snapshot.phase !== 'ready') fail('LOCKED');
        return { ok: true, snapshot, backupVerification };
      }
      // G03 permits an unchecked export of one known, committed encrypted envelope.
      // No unlock, relay, account request or recovery operation is needed.
      if (command.type === 'backup.exportLocked') {
        if (this.#session || !this.#profileIds.includes(command.profileId)) fail('UNAUTHORIZED');
        const epoch = this.#epoch, signal = this.#operation.signal;
        const backup = await this.#backup.exportWithStatus(command.profileId, signal);
        if (signal.aborted || this.#closed || this.#epoch !== epoch || this.#session) return fail('LOCKED');
        return { ok: true, snapshot: this.snapshot(), backupBytes: backup.bytes, backupAuthentication: backup.authentication };
      }
      let payment: LocalnetPayment | undefined;
      let extra: { readonly backupBytes?: Uint8Array; readonly backupAuthentication?: 'not-checked'; readonly restoredProfileId?: string } = {};
      if (command.type === 'profile.create' || command.type === 'profile.unlock' || command.type === 'profile.adoptRestored' || command.type === 'backup.restore') {
        this.#drop(); const epoch = this.#epoch, signal = this.#operation.signal;
        const openingCurrent = (): void => { if (epoch !== this.#epoch || this.#closed || signal.aborted) fail('LOCKED'); };
        let session: VaultSession, source: string | undefined;
        if (command.type === 'backup.restore') {
          if (this.#restoreUncertain) fail('RESTORE_INVENTORY_REQUIRED');
          this.#restoredProfileId = null;
          const receipt = await this.#backup.restore(command.bytes, command.sourcePassphrase, command.destinationPassphrase, signal, openingCurrent);
          // G03 committed its byte-preserving add. Lock, cancellation or a later consumer failure cannot undo it.
          savedId = this.#restoredProfileId = receipt.newProfileId;
          this.#profileIds = [savedId, ...this.#profileIds.filter(id => id !== savedId)].slice(0, MAX_VAULT_PROFILES);
          extra = { restoredProfileId: savedId }; source = receipt.sourceProfileId;
          this.#emit(); openingCurrent();
          session = value(await this.#vault.unlock(savedId, command.destinationPassphrase, signal));
          if (session.profileId !== savedId) fail('INVALID_IDENTITY');
        } else if (command.type === 'profile.create') session = value(await this.#vault.create(command.passphrase, signal, openingCurrent));
        else {
          if (command.type === 'profile.adoptRestored') source = command.sourceProfileId;
          session = value(await this.#vault.unlock(command.profileId, command.passphrase, signal));
          if (session.profileId !== command.profileId) fail('INVALID_IDENTITY');
        }
        openingCurrent(); await this.#activate(session, source, signal); this.#guard(epoch);
        this.#profileIds = value(await this.#vault.listProfiles(signal)).profileIds;
        openingCurrent(); this.#guard(epoch);
      } else {
        let revocation: Promise<void>;
        do { revocation = this.#walletRevocation; await revocation; } while (revocation !== this.#walletRevocation);
        this.#guard(); const epoch = this.#epoch;
        value(await this.#vault.assertFresh(this.#session!.sessionId, this.#operation.signal)); this.#guard(epoch);
        if (command.type !== 'refresh') this.#touch();
        if (command.type === 'wallet.connect') {
          const session = value(await this.#adapter.connect(this.#config.network.id, this.#operation.signal)); this.#guard(epoch); this.#wallet = session;
          await this.#life!.walletChanged({ account: session.account, chainId: '31337', generation: session.generation }); this.#guard(epoch);
          await this.#refresh();
        } else if (command.type === 'ad.publish') await this.#advertise(command);
        else if (command.type === 'ad.withdraw') await this.#withdrawAd(command);
        else if (command.type === 'ad.take') {
          if (!this.#wallet) fail('WALLET_REQUIRED');
          const startedAt = this.#seconds();
          const sent = value(await this.#exchange!.take(command.adKey, this.#wallet.account, this.#secret!)); this.#guard(epoch);
          this.#syncSessions(sent.sessionId); await this.#publish(sent, startedAt);
        } else if (command.type === 'session.select') {
          const session = this.#exchange!.session(command.sessionId); if (!session) fail('SESSION_NOT_FOUND');
          // Exchange selection pins seller intake against eviction. The UI's single display selection also supports
          // buyers and must not be confused with that persistent, seller-only protocol fact.
          if (session.role === 'seller' && session.state === 'taken') {
            const pin = this.#exchange!.select(command.sessionId);
            // A withdrawn listing cannot pin seller intake for a new offer (exchange.offer still refuses AD_UNAVAILABLE),
            // but the seller must still be able to select an unanswered open take in the UI to obtain endId and cancel it.
            if (!pin.ok && pin.code !== 'AD_UNAVAILABLE') value(pin);
          }
          this.#sessionIds.add(command.sessionId); this.#selectedSessionId = command.sessionId; this.#selectedEndId = random(16);
        }
        else if (command.type === 'session.cancel' || command.type === 'session.reject') await this.#endSession(command);
        else if (command.type === 'delivery.retry') await this.#retryDelivery(command);
        else if (command.type === 'review.prepare') await this.#prepare(command, this.#preparing!.signal);
        else if (command.type === 'review.confirm') await this.#confirm(command);
        else if (command.type === 'review.cancel') await this.#cancelReview();
        else if (command.type === 'refresh') await this.#refresh();
        else if (command.type === 'receipt.check') await this.#checkReceipt(command.tradeId, command.hash);
        else if (command.type === 'withdrawal.check') await this.#checkWithdrawal(command.tradeId, command.hash);
        else if (command.type === 'approval.recover') await this.#recoverApproval(command);
        else if (command.type === 'trade.archive') await this.#archive(command.tradeId);
        else if (command.type === 'trade.resume') await this.#resume(command.tradeId);
        else if (command.type === 'payment.check') payment = await this.#checkPayment(command.tradeId, generation);
        else if (command.type === 'evidence.save') await this.#saveEvidence(command.tradeId, command.stateJson);
        else if (command.type === 'evidence.clear') await this.#clearEvidence(command.tradeId);
        else if (command.type === 'backup.export') {
          const exported = await this.#backup.exportWithStatus(this.#session!.profileId, this.#operation.signal);
          extra = { backupBytes: exported.bytes, backupAuthentication: exported.authentication };
        }
        else fail('UNSUPPORTED_COMMAND');
        this.#guard(epoch);
      }
      if (payment && generation !== this.#paymentGeneration) fail('CANCELLED');
      this.#busy = false; return { ok: true, ...extra, snapshot: this.#snapshot(payment).snapshot };
    } catch (error) {
      const code = error instanceof LocalnetFailure || error instanceof BackupError ? error.code : 'UNAVAILABLE';
      if (['LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE'].includes(code) || ['profile.create', 'profile.unlock', 'profile.adoptRestored', 'backup.restore'].includes(command.type)) this.#drop();
      // Recoverable file errors belong to the requesting form, which may have been dismissed.
      if (command.type !== 'backup.verify' || !this.#session) this.#error = code;
      if (command.type === 'backup.restore') {
        if (savedId) { this.#busy = false; return { ok: true, restoredProfileId: savedId, snapshot: this.snapshot() }; }
        if (['CANCELLED', 'LOCKED', 'STORAGE_UNAVAILABLE', 'UNAVAILABLE'].includes(code)) this.#restoreUncertain = true;
      }
      this.#busy = false; return { ok: false, code, snapshot: this.snapshot() };
    } finally {
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      this.#preparing = null; this.#busy = false; this.#emit(); void this.#drain(); this.#wake();
    }
  }
  /**
   * Commands that leave a trade or read the chain never wait for a queue of peer messages: the drain pauses after its current one.
   * Every other command, above all one that commits new funds, still runs only after all received messages were applied.
   */
  #yieldsTo(command: LocalnetCommand): boolean {
    if (command.type === 'review.prepare') return command.action === 'release' || command.action === 'refund' || command.action === 'withdraw';
    if (command.type === 'review.confirm') return ['release', 'refund', 'withdraw'].includes(this.#review?.public.action ?? '');
    return ['wallet.connect', 'refresh', 'review.cancel', 'approval.recover', 'receipt.check', 'withdrawal.check'].includes(command.type);
  }
  /** Chat holds no command slot and changes no trade state. One chat command at a time; its duration is bounded. */
  async #dispatchChat(command: Extract<LocalnetCommand, { type: 'chat.send' | 'chat.retry' }>): Promise<LocalnetResult> {
    if (!this.#current()) return { ok: false, code: 'LOCKED', snapshot: this.snapshot() };
    if (this.#busy || this.#chatCommand) return { ok: false, code: 'BUSY', snapshot: this.snapshot() };
    const epoch = this.#epoch, own = this.#chatCommand = Symbol('chat command');
    this.#touch(); this.#error = null; this.#emit();
    try {
      if (command.type === 'chat.send') await this.#sendChat(command.tradeId, command.text); else await this.#retryChat(command);
      this.#guard(epoch);
      return { ok: true, snapshot: this.snapshot() };
    } catch (error) {
      const code = !this.#current(epoch) ? 'LOCKED' : error instanceof LocalnetFailure ? error.code : 'UNAVAILABLE';
      // A command that started meanwhile owns the shown error.
      if (this.#current(epoch) && !this.#busy) this.#error = code;
      return { ok: false, code, snapshot: this.snapshot() };
    } finally { if (this.#chatCommand === own) this.#chatCommand = null; this.#emit(); }
  }
  /** Point-in-time evidence only. No restored profile, cached verification state or grant to spend. */
  async #verifyBackup(command: Extract<LocalnetCommand, { type: 'backup.verify' }>): Promise<BackupVerificationReceipt> {
    this.#guard();
    const session = this.#lease!.current() ?? fail('LOCKED');
    if (session.profileId !== command.profileId) fail('UNAUTHORIZED');
    if (this.#review) fail('REVIEW_PENDING');
    const epoch = this.#epoch, signal = this.#operation.signal;
    const guard = () => {
      this.#guard(epoch);
      if (signal.aborted || this.#review) fail('CANCELLED');
      const current = this.#lease!.current();
      if (!current || current.sessionId !== session.sessionId || current.revision !== session.revision) fail('CONFLICT');
    };
    const revision = value(await this.#vault.assertFresh(session.sessionId, signal)); guard();
    if (revision !== session.revision) fail('CONFLICT');
    this.#touch();
    const verified = await this.#vault.verifyBackup(session.sessionId, command.bytes, command.passphrase, signal, guard);
    if (!verified.ok && verified.error.code === 'CONFLICT' && this.#current(epoch)) {
      // A different file and an externally changed vault both report CONFLICT. Only a fresh row can keep its session.
      value(await this.#vault.assertFresh(session.sessionId, signal)); guard();
      fail('BACKUP_MISMATCH');
    }
    const receipt = parseBackupVerificationReceipt(value(verified)); guard();
    if (receipt.profileId !== session.profileId || receipt.revision !== session.revision) fail('CONFLICT');
    return receipt;
  }
  async #activate(session: VaultSession, restoreSource: string | undefined, signal: AbortSignal): Promise<void> {
    if (restoreSource && (session.revision !== 0 || restoreSource === session.profileId)) fail('INVALID_IDENTITY');
    const epoch = this.#epoch; this.#session = session; this.#deadline = this.#mono() + IDLE_MS;
    this.#lease = value(this.#vault.captureSession(session, () => { this.#drop(); this.#emit(); })); this.#touch();
    const records = value(await this.#vault.list(session.sessionId, 'identity')); this.#guard(epoch);
    let identity: PrivateIdentityRecordV1 | null = null;
    for (const record of records) {
      if (record.schemaVersion !== 1) fail('INVALID_IDENTITY');
      let candidate: PrivateIdentityRecordV1;
      try { candidate = decodeIdentityPayload(record.payload); } catch { fail('INVALID_IDENTITY'); }
      if (candidate.identityRecordId !== record.id) fail('INVALID_IDENTITY');
      if (candidate.state !== 'active') continue;
      if (identity) fail('INVALID_IDENTITY'); identity = candidate;
    }
    if (identity) {
      if (identity.profileId !== (restoreSource ?? session.profileId)) fail('INVALID_IDENTITY');
      const secret = decodeBase64url(identity.secretKey, 32, 32);
      try {
        if (await this.#messaging.publicKey(secret) !== identity.publicKey) fail('INVALID_IDENTITY'); this.#guard(epoch);
        if (restoreSource) {
          // Only the caller's independently expected source may be rebound, never a value inferred from this row.
          const id = identity.identityRecordId, payload = encodeIdentityPayload({ ...identity, profileId: session.profileId });
          value(await this.#vault.commit(session.sessionId, 0, [{ op: 'put', record: { id, kind: 'identity', schemaVersion: 1, payload } }], signal, () => this.#guard(epoch)));
          this.#guard(epoch);
          const rebound = value(await this.#vault.readPersisted(session.sessionId, signal)).find(record => record.id === id);
          this.#guard(epoch);
          if (rebound?.kind !== 'identity' || rebound.schemaVersion !== 1 || rebound.payload !== payload) fail('INVALID_IDENTITY');
        }
        if (signal.aborted) fail('LOCKED');
        this.#secret = secret; this.#publicKey = identity.publicKey;
      } catch (error) { secret.fill(0); throw error; }
    } else {
      // A new, empty profile can finish interrupted creation. Never invent an identity over restored history.
      if (restoreSource || session.revision !== 0 || value(await this.#vault.list(session.sessionId)).length !== 0) fail('INVALID_IDENTITY');
      this.#guard(epoch);
      const pair = await this.#messaging.generate();
      try {
        this.#guard(epoch);
        identity = { format: 'p2p-offramp-messaging-identity', version: 1, profileId: session.profileId, identityRecordId: random(16),
          purpose: 'messaging', providerId: IDENTITY_PROVIDER_ID, publicKey: pair.publicKey, secretKey: encodeBase64url(pair.secretKey), state: 'active' };
        value(await this.#vault.commit(session.sessionId, 0, [{ op: 'put', record: { id: identity.identityRecordId, kind: 'identity', schemaVersion: 1, payload: encodeIdentityPayload(identity) } }], signal, () => this.#guard(epoch)));
        this.#guard(epoch); this.#secret = pair.secretKey; this.#publicKey = pair.publicKey;
      } catch (error) { pair.secretKey.fill(0); throw error; }
    }
    const request = async (args: { readonly method: string; readonly params?: readonly unknown[] }): Promise<unknown> => {
      // RPC cancellation stays in the reader; AbortSignal cannot cross the Worker wallet bridge.
      this.#guard(epoch);
      const output = await this.#provider.request(args.params === undefined ? { method: args.method } : { method: args.method, params: args.params });
      this.#guard(epoch); return output;
    };
    const deployment = this.#config.network.deployments[0]!;
    this.#native = new EvmChainReader({ rpc: { request }, registry: this.#config.registry, escrowLayouts: this.#config.escrowLayouts, now: this.#now });
    this.#reader = createEip1193ChainReader({ request, escrow: deployment.address, now: this.#now });
    // Chain 31337 Anvil fixtures mine on demand; allow up to 24h anchor age on localnet while non-local networks stay at 900s.
    this.#ports = createEvmPeerAcceptancePorts({
      registry: this.#config.registry,
      request,
      vault: this.#vault,
      session,
      ...(this.#config.network.chainIdentity === '31337' ? { maxAnchorAgeSeconds: 86_400 } : {}),
    });
    this.#eventCrypto = await createRelayEventCrypto(this.#messaging, this.#secret!); this.#guard(epoch);
    this.#deliveryTracker = value(createDeliveryStateTracker({
      maxAttempts: MAX_DELIVERY_RETRIES + 1,
      minRetryIntervalMs: 0,
      maxTrackedMessages: 256,
      maxRelaysPerMessage: 2,
    }));
    this.#retransmit = value(createRetransmitStore({
      verifier: this.#eventCrypto,
      maxEntries: 64,
      maxRetriesPerEvent: MAX_DELIVERY_RETRIES,
      minRetryIntervalMs: 0,
      defaultTtlMs: MESSAGE_TTL_SECONDS * 1000,
    }));
    this.#book = createOrderBook({ verifier: this.#eventCrypto, nowSeconds: this.#seconds, maxOrders: 32 });
    const fundingObserver: FundingObservationPort = {
      observe: async (req, sig) => {
        if (!this.#current(epoch) || !this.#reader) return { ok: false, reason: 'closed' };
        const obsSignal = sig ? AbortSignal.any([this.#operation.signal, sig]) : this.#operation.signal;
        const obs = await this.#reader.escrowObservation(bindingOf(req.reviewed), {
          generation: epoch,
          requestSequence: ++this.#sequence,
          signal: obsSignal,
        });
        if (!this.#current(epoch)) return { ok: false, reason: 'closed' };
        if (!obs.ok) {
          return {
            ok: false,
            reason: obs.error.code === 'TIMEOUT' ? 'timeout'
              : obs.error.code === 'CANCELLED' ? 'cancelled'
                : 'observer-refused',
          };
        }
        const finalized = this.#trades.get(req.termsHash)?.observedAnchor;
        let canonical = true;
        if (finalized) {
          if (BigInt(obs.value.anchor.height) < BigInt(finalized.height)) canonical = false;
          else if (obs.value.anchor.height === finalized.height) canonical = obs.value.anchor.hash === finalized.hash;
          else {
            const atFinalized = await this.#reader.blockHashAt(finalized.height, obsSignal);
            if (!this.#current(epoch)) return { ok: false, reason: 'closed' };
            if (!atFinalized.ok) return { ok: false, reason: 'observer-refused' };
            canonical = atFinalized.value === finalized.hash;
          }
        }
        return {
          ok: true,
          value: {
            termsHash: req.termsHash,
            state: obs.value.state,
            finality: 'latest',
            anchorHeight: obs.value.anchor.height,
            anchorHash: obs.value.anchor.hash,
            canonical,
          },
        };
      },
    };
    this.#exchange = createTermsExchange({ provider: this.#messaging, selfPublicKey: this.#publicKey!, ads: this.#book, registry: this.#config.registry,
      hashTerms: idOf, now: this.#seconds, peerAcceptance: this.#ports, fundingObserver, maxSessions: MAX_SESSIONS, messageTtlSeconds: MESSAGE_TTL_SECONDS });
    const journal = createLifecycleJournal({ vault: this.#vault, session, validateCanonical: intent => this.#validateIntent(intent),
      isSetAside: intent => this.#quarantined.has(intent.binding.tradeId) });
    let journalTail: Promise<unknown> = Promise.resolve();
    const exclusive = async <T>(work: () => Promise<T>): Promise<T> => {
      if (this.#appending || this.#draining) {
        this.#journalWaiting++;
        try { await this.#when(() => { if (this.#appending || this.#draining) return false; this.#journalOps++; return true; }); }
        finally { this.#journalWaiting--; }
      } else this.#journalOps++;
      try { return await work(); } finally { this.#journalOps--; this.#wake(); void this.#drain(); }
    };
    const serialJournal = <T>(work: () => Promise<T>): Promise<T> => {
      const run = journalTail.then(() => exclusive(work));
      journalTail = run.then(() => undefined, () => undefined);
      return run;
    };
    // Encoding/native validation also runs for cancellation and reconciliation. Fresh communication and time gates
    // belong only to the two spending admission points; a lost/expired D1 session must never veto recovery or exits.
    this.#journal = Object.freeze({ ...journal,
      authorizeTerminal: (id: string, transition: Parameters<typeof journal.authorizeTerminal>[1], sig?: AbortSignal) => serialJournal(() => journal.authorizeTerminal(id, transition, sig)),
      reserve: (intent: Intent, revision: number, sig?: AbortSignal) => serialJournal(async () => {
        const admitted = await this.#spendingPreflight(intent); if (!admitted.ok) return admitted;
        return journal.reserve(intent, revision, sig);
      }),
      markSending: (id: string, sig?: AbortSignal) => serialJournal(async () => {
        const listed = await journal.list(sig); if (!listed.ok) return listed;
        const intent = listed.value.find(candidate => candidate.intentId === id);
        if (!intent) return { ok: false as const, error: createCoreError('CONFLICT', { operationId: createOperationId(), readOnly: false }) };
        const admitted = await this.#spendingPreflight(intent); if (!admitted.ok) return admitted;
        return journal.markSending(id, sig);
      }),
      recordBroadcast: (id: string, hash: string, sig?: AbortSignal) => serialJournal(() => journal.recordBroadcast(id, hash, sig)),
      reconcileNative: (id: string, sig?: AbortSignal) => serialJournal(() => journal.reconcileNative(id, sig)),
      unresolved: (binding: Parameters<typeof journal.unresolved>[0], account: string, sig?: AbortSignal) => serialJournal(() => journal.unresolved(binding, account, sig)),
      observe: (id: string, transition: Parameters<typeof journal.observe>[1], sig?: AbortSignal) => serialJournal(() => journal.observe(id, transition, sig)),
      list: (sig?: AbortSignal) => serialJournal(() => journal.list(sig)),
    });
    this.#life = createEvmTxLifecycle({ journal: this.#journal, reader: this.#reader,
      wallet: request, policy: evmFinalityPolicy(this.#config.network, 1, HOLD_BLOCKS), now: this.#now });
    await this.#loadTrades(); this.#guard(epoch);
    // Canonical recovery keeps value-moving prepares until their block lease expires. Unknown/broadcast intents retain provenance.
    value(await this.#life.recover(this.#operation.signal)); this.#guard(epoch); this.#intents = value(await this.#journal.list(this.#operation.signal));
    this.#route = createLocalnetRelayRoute(this.#config.relayUrl, () => this.#current(epoch), this.#options.connectRelay);
    this.#pool = createRelayPool({ broker: this.#route.broker, relays: [LOCALNET_RELAY_ENDPOINT], connect: this.#route.connect,
      verifier: this.#eventCrypto, nowSeconds: this.#seconds, maxRelays: 2, onStatus: status => { if (this.#current(epoch)) { this.#relay = status[0]?.state ?? 'closed'; this.#emit(); } } });
    const ingestBook = (event: NostrEvent): void => {
      if (!this.#current(epoch)) return;
      this.#book!.ingest(event);
      if (!this.#current(epoch)) return;
      const bookKey = this.#book!.list().map(entry => entry.eventId).join(',');
      if (bookKey !== this.#emittedBook) this.#emit();
    };
    // `since` is recomputed on every open, so a reopened feed keeps the same bounded history window.
    const since = (seconds: number): number => Math.max(0, this.#seconds() - seconds), self = this.#publicKey!;
    this.#follow(() => ({ kinds: [AD_KIND], '#t': ['p2p-offramp-ad-v1'], since: since(3600), limit: 50 }), ingestBook);
    this.#follow(() => ({ kinds: [DELETION_KIND], '#k': [String(AD_KIND)], since: since(3600), limit: 100 }), ingestBook);
    this.#wraps = this.#follow(() => ({ kinds: [1059], '#p': [self], since: since(250_000), limit: 100 }), event => {
      if (!this.#current(epoch) || this.#handled.has(event.id) || this.#kept.has(event.id) || this.#chatQueued.has(event.id) || this.#receiving === event.id || this.#inbox.some(queued => queued.id === event.id)) return;
      if (this.#inbox.length >= MAX_INBOX) this.#missed = true; else this.#inbox.push(event);
      void this.#drain();
    });
  }
  #follow(filter: Feed['filter'], onEvent: Feed['onEvent']): Feed {
    const feed: Feed = { filter, onEvent, sub: null, timer: undefined, openedAt: 0, reopened: [], attempts: 0, degraded: false };
    value(this.#subscribe(feed)); this.#feeds.push(feed); return feed;
  }
  #subscribe(feed: Feed): ReturnType<RelayPool['subscribe']> {
    const epoch = this.#epoch;
    const opened = this.#pool!.subscribe([feed.filter()], { onEvent: feed.onEvent,
      // A reconnect replays into the same subscription id, whose dedupe hides a missed wrap: only our own reopen clears that.
      onEose: () => { if (feed.degraded && this.#current(epoch) && !(feed === this.#wraps && (this.#missed || this.#chatMissed))) { feed.degraded = false; this.#emit(); } },
      onClosed: () => { if (this.#current(epoch)) this.#resync(feed); } });
    feed.openedAt = this.#mono(); feed.sub = opened.ok ? opened.value : null;
    return opened;
  }
  /**
   * The one bounded recovery path for an ended subscription, a refused wrap and an overflowed inbox: after a backoff, reopen
   * the feed under a new subscription id so the relay replays its history. At most `perMinute` reopens per feed. Consecutive
   * attempts end in a visible degraded state, except while a kept wrap still has attempts of its own (so other traffic cannot
   * spend them). A feed that stayed quiet for a window starts over.
   */
  #resync(feed: Feed): void {
    if (feed.timer !== undefined) return;
    const epoch = this.#epoch, now = this.#mono(), kept = feed === this.#wraps && this.#kept.size > 0;
    if (now - feed.openedAt >= RESYNC.windowMs) feed.attempts = 0;
    if (feed.attempts >= RESYNC.maxAttempts && !kept) { feed.degraded = true; this.#emit(); return; }
    feed.reopened = feed.reopened.filter(at => now - at < RESYNC.windowMs);
    const backoff = Math.min(RESYNC.ceilingMs, RESYNC.baseMs * 2 ** feed.attempts++);
    const capped = feed.reopened.length >= RESYNC.perMinute ? feed.reopened[0]! + RESYNC.windowMs - now : 0;
    const run = (): void => {
      feed.timer = undefined;
      if (!this.#current(epoch)) return;
      if (feed === this.#wraps && (this.#busy || this.#draining || this.#inbox.length)) {
        void this.#drain(); feed.timer = setTimeout(run, RESYNC.busyPollMs); return;
      }
      // A replay that only chat needs waits for room in the lanes. A stalled lane makes none, and protocol wraps never wait for chat.
      if (feed === this.#wraps && this.#chatMissed && !this.#missed && !this.#kept.size &&
          [...this.#trades.values()].some(trade => trade.lane.queue.length && !trade.lane.stalled)) {
        feed.timer = setTimeout(run, RESYNC.busyPollMs); return;
      }
      if (feed === this.#wraps) {
        // Kept wraps go first, in arrival order: a later message can depend on them, and the relay may have dropped them.
        this.#inbox = [...this.#kept.values()].map(entry => entry.event); this.#kept.clear(); this.#missed = false; this.#chatMissed = false;
      }
      // CLOSE and REQ leave together. The other feeds keep the pool's socket in use meanwhile.
      feed.sub?.close(); feed.reopened.push(this.#mono());
      if (!this.#current(epoch)) return; // closing reports status, which can observe an expired deadline
      if (!this.#subscribe(feed).ok) this.#resync(feed);
      void this.#drain();
    };
    feed.timer = setTimeout(run, Math.max(backoff, capped));
  }
  #settle(id: string): void {
    this.#tries.delete(id); this.#handled.add(id);
    if (this.#handled.size > MAX_HANDLED) this.#handled.delete(this.#handled.values().next().value!);
  }
  /** Keep one refused wrap for redelivery. Anonymous intake can cause LIMIT_EXCEEDED at will, so it never displaces another refusal. */
  #keep(event: NostrEvent, code: string): void {
    const tries = (this.#tries.get(event.id) ?? 0) + 1;
    if (tries >= RESYNC.maxAttempts) { this.#settle(event.id); this.#lost = true; return; }
    if (this.#kept.size >= MAX_KEPT) {
      this.#missed = true;
      const displaced = code === 'LIMIT_EXCEEDED' ? undefined : [...this.#kept].find(([, entry]) => entry.code === 'LIMIT_EXCEEDED');
      if (!displaced) { this.#tries.delete(event.id); return; }
      this.#kept.delete(displaced[0]); this.#tries.delete(displaced[0]);
    }
    this.#tries.set(event.id, tries); this.#kept.set(event.id, { event, code });
  }
  /** Consent is local to this encrypted profile. Old or unreadable preferences never hide a funded trade. */
  async #hasConsent(termsHash: string, role: Trade['role']): Promise<boolean> {
    const epoch = this.#epoch, id = await consentId(termsHash, role); this.#guard(epoch);
    const record = value(await this.#vault.read(this.#session!.sessionId, id)); this.#guard(epoch);
    if (record?.kind !== 'preference' || record.schemaVersion !== 1) return false;
    try {
      const bytes = decodeBase64url(record.payload, 1, 1024);
      try {
        const { version, acceptedAtLocalMs, ...rest } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const ack = parseManualRiskAcknowledgement(rest);
        return version === 1 && Number.isSafeInteger(acceptedAtLocalMs) && acceptedAtLocalMs >= 0 && ack.termsHash === termsHash && ack.role === role;
      } finally { bytes.fill(0); }
    } catch { return false; }
  }
  async #saveConsent(ack: ManualRiskAcknowledgement, guard: () => void): Promise<void> {
    const acceptedAtLocalMs = this.#now();
    if (!Number.isSafeInteger(acceptedAtLocalMs) || acceptedAtLocalMs < 0) fail('INVALID_INPUT');
    const consent: ManualRiskConsent = { version: 1, ...ack, acceptedAtLocalMs };
    const id = await consentId(ack.termsHash, ack.role); guard();
    const sessionId = this.#session!.sessionId;
    const previous = value(await this.#vault.read(sessionId, id)); guard();
    if (previous && (previous.kind !== 'preference' || previous.schemaVersion !== 1)) fail('INTEGRITY_FAILURE');
    const bytes = new TextEncoder().encode(JSON.stringify(consent));
    try {
      value(await this.#vault.commit(sessionId, this.#lease!.current()!.revision,
        [{ op: 'put', record: { id, kind: 'preference', schemaVersion: 1, payload: encodeBase64url(bytes) } }], this.#operation.signal, guard));
      guard();
    } finally { bytes.fill(0); }
  }
  /** Encrypted profile-scoped local evidence record. Corrupted or unreadable preference rows never block unlock. */
  async #loadEvidence(tradeId: string): Promise<string | null> {
    const epoch = this.#epoch, id = await evidenceId(tradeId); this.#guard(epoch);
    const record = value(await this.#vault.read(this.#session!.sessionId, id)); this.#guard(epoch);
    if (record?.kind !== 'preference' || record.schemaVersion !== 1) return null;
    try {
      const bytes = decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES);
      let stateJson: string;
      try {
        const parsed = fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), ['format', 'tradeId', 'stateJson']);
        if (parsed.format !== EVIDENCE_FORMAT || parsed.tradeId !== tradeId || typeof parsed.stateJson !== 'string') return null;
        stateJson = parsed.stateJson;
      } finally { bytes.fill(0); }
      const key = localEvidenceStorageKey(tradeId);
      if (!key) return null;
      const loaded = await loadTradeEvidenceState({ getItem: k => k === key ? stateJson : null, setItem() {}, removeItem() {} }, tradeId, tradeId);
      this.#guard(epoch);
      return loaded.found && loaded.state !== null && !loaded.recoveredFromCorruption ? JSON.stringify(loaded.state) : null;
    } catch { return null; }
  }
  async #saveEvidence(tradeId: string, stateJson: string): Promise<void> {
    const trade = this.#trades.get(tradeId); if (!trade) fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch, key = localEvidenceStorageKey(tradeId);
    if (!key) fail('INVALID_INPUT');
    const loaded = await loadTradeEvidenceState({ getItem: k => k === key ? stateJson : null, setItem() {}, removeItem() {} }, tradeId, tradeId);
    this.#guard(epoch);
    if (!loaded.found || loaded.state === null || loaded.recoveredFromCorruption || loaded.state.tradeId !== tradeId || loaded.state.termsHash !== tradeId) {
      fail('INVALID_INPUT');
    }
    const canonicalJson = JSON.stringify(loaded.state);
    const id = await evidenceId(tradeId); this.#guard(epoch);
    const sessionId = this.#session!.sessionId;
    const previous = value(await this.#vault.read(sessionId, id)); this.#guard(epoch);
    if (previous !== null && (previous.kind !== 'preference' || previous.schemaVersion !== 1)) fail('INTEGRITY_FAILURE');
    const bytes = new TextEncoder().encode(JSON.stringify({ format: EVIDENCE_FORMAT, tradeId, stateJson: canonicalJson }));
    try {
      if (bytes.length > MAX_PAYLOAD_BYTES) fail('LIMIT_EXCEEDED');
      const payload = encodeBase64url(bytes);
      if (previous?.payload !== payload) {
        value(await this.#vault.commit(sessionId, this.#lease!.current()!.revision,
          [{ op: 'put', record: { id, kind: 'preference', schemaVersion: 1, payload } }], this.#operation.signal, () => this.#guard(epoch)));
        this.#guard(epoch);
      }
      trade.evidenceJson = canonicalJson;
    } finally { bytes.fill(0); }
  }
  async #clearEvidence(tradeId: string): Promise<void> {
    const trade = this.#trades.get(tradeId); if (!trade) fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch, id = await evidenceId(tradeId); this.#guard(epoch);
    const sessionId = this.#session!.sessionId;
    const previous = value(await this.#vault.read(sessionId, id)); this.#guard(epoch);
    if (previous !== null) {
      if (previous.kind !== 'preference' || previous.schemaVersion !== 1) fail('INTEGRITY_FAILURE');
      value(await this.#vault.commit(sessionId, this.#lease!.current()!.revision,
        [{ op: 'delete', id }], this.#operation.signal, () => this.#guard(epoch)));
      this.#guard(epoch);
    }
    trade.evidenceJson = null;
  }
  async #loadTrades(): Promise<void> {
    const epoch = this.#epoch, records = value(await this.#vault.list(this.#session!.sessionId, 'trade')); this.#guard(epoch);
    for (const record of records) {
      let raw: Record<string, unknown>;
      try {
        const decoded = decodeBase64url(record.payload, 1, 100_000);
        try { const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
          if ((parsed as { format?: unknown })?.format !== TRADE_FORMAT) continue;
          raw = fields(parsed, ['format', 'terms', 'ownPublicKey', 'counterpartyPublicKey', 'role']);
        } finally { decoded.fill(0); }
      } catch { fail('INTEGRITY_FAILURE'); }
      if (record.schemaVersion !== 1 || raw.ownPublicKey !== this.#publicKey || typeof raw.counterpartyPublicKey !== 'string' || !/^[0-9a-f]{64}$/.test(raw.counterpartyPublicKey) ||
          raw.counterpartyPublicKey === this.#publicKey || raw.role !== 'seller' && raw.role !== 'buyer') fail('INTEGRITY_FAILURE');
      const bytes = decodeBase64url(raw.terms, 1, 64 * 1024);
      try {
        const result = await reviewTermsBytes(this.#config.registry, bytes); this.#guard(epoch);
        if (!result.ok && !UNLISTED_TERMS.includes(result.code)) return fail(result.code);
        // An unlisted result comes after every shape and hash check of the terms, so the same bytes hold canonical terms.
        const terms = result.ok ? evmTermsFromReviewed(result.value) : (JSON.parse(new TextDecoder().decode(bytes)) as { terms: EvmTradeTermsV1 }).terms;
        const deployment = this.#config.registry.deployment(terms.networkId, terms.deploymentId);
        const id = deployment && evmTermsHash({ chainId: this.#config.network.chainIdentity, verifyingContract: deployment.address }, terms);
        const acknowledged = id !== null && await this.#hasConsent(id, raw.role); this.#guard(epoch);
        // Terms name a deployment ID, not its address. Without consent at this hash, the signed history says which hash was agreed.
        const agreed = acknowledged ? id : await this.#agreedHash(bytes, terms.orderId); this.#guard(epoch);
        const termsHash = agreed ?? id, key = termsHash ?? await sha256Hex(Uint8Array.from(bytes)); this.#guard(epoch);
        if (this.#trades.has(key) || this.#quarantined.has(key)) fail('INTEGRITY_FAILURE');
        const reason = !result.ok ? result.code as LocalnetQuarantinedTrade['reason'] : result.value.unsupportedCapabilities.length ? 'UNSUPPORTED_CAPABILITY'
          : !this.#supported(result.value) ? 'UNSUPPORTED_ASSET' : termsHash !== id ? 'DEPLOYMENT_CHANGED'
          : this.#trades.size >= MAX_TRADES ? 'OVER_CAPACITY' : null;
        if (reason === null && result.ok) {
          const evidenceJson = await this.#loadEvidence(key); this.#guard(epoch);
          this.#trades.set(key, this.#newTrade(record.id, bytes, result.value, raw.role, raw.counterpartyPublicKey, null, true, acknowledged, evidenceJson));
        } else this.#quarantined.set(key, Object.freeze({ key, termsHash, reason: reason!, role: raw.role, networkId: terms.networkId, deploymentId: terms.deploymentId,
          seller: terms.seller, buyer: terms.buyer, assetKind: terms.assetKind, asset: terms.asset, amountBaseUnits: terms.amountBaseUnits,
          escrowExpirySeconds: terms.escrowExpirySeconds }));
      } finally { bytes.fill(0); }
    }
  }
  /**
   * The terms hash inside this profile's saved acceptance history whose signed offer carries exactly these terms, or null.
   * Read-only: unreadable or unrelated history is skipped, as on every unlock, and grants nothing.
   */
  async #agreedHash(terms: Uint8Array, orderId: string): Promise<string | null> {
    const epoch = this.#epoch, records = value(await this.#vault.list(this.#session!.sessionId, 'preference')); this.#guard(epoch);
    for (const record of records) {
      let raw: { format?: unknown; tradeId?: unknown; checkpoint?: unknown } | null;
      try {
        const bytes = decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES);
        try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } finally { bytes.fill(0); }
      } catch { continue; }
      if (raw?.format !== HISTORY_FORMAT) continue;
      const checkpoint = parseExchangeCheckpoint(raw.checkpoint), offer = checkpoint?.history[0];
      if (!offer || checkpoint.session.orderId !== orderId) continue;
      const opened = await unwrapGiftWrap(offer.wrap, this.#secret!, this.#messaging, { now: this.#seconds(),
        rumorLimits: { maxContentBytes: MAX_ENVELOPE_BYTES, maxTags: 4, maxTagItems: 2, maxTagItemBytes: 256,
          maxJsonBytes: MAX_RUMOR_JSON_BYTES, allowedKinds: [KIND_PRIVATE_DIRECT_MESSAGE] } }).catch(() => null);
      this.#guard(epoch);
      const env = opened && parseEnvelopeV2(opened.rumor.content);
      if (!env || env.type !== 'terms-offer' || env.sender !== opened.rumor.pubkey || env.sender !== checkpoint.session.seller ||
          !('terms' in env.body) || env.termsHash !== raw.tradeId || env.body.acceptance.binding.termsHash !== env.termsHash) continue;
      const offered = new TextEncoder().encode(env.body.terms);
      try { if (offered.length === terms.length && offered.every((byte, index) => byte === terms[index])) return env.termsHash; }
      finally { offered.fill(0); }
    }
    return null;
  }
  #newTrade(recordId: string, bytes: Uint8Array, reviewed: ReviewedEvmTerms, role: 'seller' | 'buyer', counterparty: string, sessionId: string | null, restored: boolean, manualRiskAcknowledged: boolean, evidenceJson: string | null = null): Trade {
    const lane: ChatLane = { queue: [], tail: Promise.resolve(), current: null, pump: null, reload: false, stalled: false, timer: undefined };
    const chat = value((this.#options.createChat ?? createDurableTradeChat)({ vault: this.#vault, session: this.#session!, provider: this.#messaging,
      binding: bindingOf(reviewed), participants: [this.#publicKey!, counterparty], selfPublicKey: this.#publicKey!, now: this.#seconds, nowMs: this.#now,
      shared: { append: write => this.#append(lane, write), assertFresh: (id, signal) => this.#vault.assertFresh(id, signal),
        yieldTurn: () => new Promise<void>(resolve => { setTimeout(resolve, 0); }) } }));
    return { recordId, bytes: Uint8Array.from(bytes), reviewed, role, counterparty, sessionId, restored, manualRiskAcknowledged, acceptance: restored ? 'recheck-required' : 'none',
      resumption: restored ? 'required' : 'not-required', state: null, observedAt: null, chainTimestamp: null, tokenState: null, tokenReadError: false, chat, lane, messages: [], evidenceJson };
  }
  #supported(reviewed: ReviewedEvmTerms): boolean {
    const asset = this.#config.network.assets.find(candidate => candidate.id === reviewed.asset.id), deployment = this.#config.network.deployments[0]!;
    return asset !== undefined && asset.kind === reviewed.asset.kind && asset.address === reviewed.asset.address && asset.transferPolicy === 'exact-transfer' &&
      reviewed.network.id === this.#config.network.id && reviewed.deployment.id === this.#config.network.deployments[0]!.id &&
      reviewed.deployment.address === deployment.address && deployment.supportedAssetIds.includes(reviewed.asset.id);
  }
  /** True when these terms would need a new record and none is free. A saved trade never needs a second one, quarantined or not. */
  #atCapacity(termsHash: string | null): boolean {
    if (termsHash !== null && this.#quarantined.has(termsHash)) return true;
    return this.#trades.size + this.#quarantined.size >= MAX_TRADES && (termsHash === null || !this.#trades.has(termsHash));
  }
  async #saveSession(sessionId: string): Promise<void> {
    const session = this.#exchange!.session(sessionId); if (!session?.terms) return;
    const { reviewed, bytes } = session.terms, id = idOf(reviewed), epoch = this.#epoch;
    try {
      if (!this.#supported(reviewed) || reviewed.unsupportedCapabilities.length) fail('UNSUPPORTED_ASSET');
      const existing = this.#trades.get(id);
      const acknowledged = await this.#hasConsent(id, session.role); this.#guard(epoch);
      if (existing) {
        if (existing.role !== session.role) fail('INTEGRITY_FAILURE');
        existing.manualRiskAcknowledged = acknowledged;
        // Relay redelivery can rebuild negotiation memory, but cannot authorize a restored trade implicitly.
        if (!existing.restored || existing.resumption === 'ready') existing.sessionId = sessionId;
        await this.#saveCheckpoint(existing, sessionId); return;
      }
      if (this.#atCapacity(id)) fail('LIMIT_EXCEEDED');
      const counterparty = session.role === 'seller' ? session.buyer : session.seller, recordId = random(16);
      const plaintext = new TextEncoder().encode(JSON.stringify({ format: TRADE_FORMAT, terms: encodeBase64url(bytes), ownPublicKey: this.#publicKey, counterpartyPublicKey: counterparty, role: session.role }));
      try {
        value(await this.#vault.commit(this.#session!.sessionId, this.#lease!.current()!.revision, [{ op: 'put', record: { id: recordId, kind: 'trade', schemaVersion: 1, payload: encodeBase64url(plaintext) } }], this.#operation.signal));
      } finally { plaintext.fill(0); }
      this.#guard(epoch); const trade = this.#newTrade(recordId, bytes, reviewed, session.role, counterparty, sessionId, false, acknowledged);
      this.#trades.set(id, trade); await this.#saveCheckpoint(trade, sessionId);
    } finally { bytes.fill(0); }
  }
  async #historyId(tradeId: string): Promise<string> {
    return (await sha256Hex(new TextEncoder().encode(`${HISTORY_FORMAT}:${tradeId}`))).slice(0, 32);
  }
  /** Complete authenticated ciphertext history only. Existing trade and D9 record formats stay untouched. */
  async #saveCheckpoint(trade: Trade, sessionId: string): Promise<void> {
    const checkpoint = this.#exchange!.checkpoint(sessionId);
    if (!checkpoint.ok) { if (checkpoint.code === 'OUT_OF_ORDER') return; value(checkpoint); return; }
    const epoch = this.#epoch, tradeId = idOf(trade.reviewed), recordId = await this.#historyId(tradeId); this.#guard(epoch);
    const bytes = new TextEncoder().encode(JSON.stringify({ format: HISTORY_FORMAT, tradeId, checkpoint: checkpoint.value }));
    try {
      if (bytes.length > MAX_PAYLOAD_BYTES) fail('LIMIT_EXCEEDED');
      const payload = encodeBase64url(bytes), previous = value(await this.#vault.read(this.#session!.sessionId, recordId)); this.#guard(epoch);
      if (previous?.kind === 'preference' && previous.schemaVersion === 1 && previous.payload === payload) return;
      if (previous !== null) {
        const oldBytes = decodeBase64url(previous.payload, 1, MAX_PAYLOAD_BYTES);
        try {
          const old = fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(oldBytes)), ['format', 'tradeId', 'checkpoint']);
          if (previous.kind !== 'preference' || previous.schemaVersion !== 1 || old.format !== HISTORY_FORMAT || old.tradeId !== tradeId) fail('INTEGRITY_FAILURE');
        } finally { oldBytes.fill(0); }
      }
      value(await this.#vault.commit(this.#session!.sessionId, this.#lease!.current()!.revision,
        [{ op: 'put', record: { id: recordId, kind: 'preference', schemaVersion: 1, payload } }], this.#operation.signal, () => this.#guard(epoch)));
      this.#guard(epoch);
    } finally { bytes.fill(0); }
  }
  async #fundingAcceptance(sessionId: string, tradeId: string): Promise<void> {
    const status = value(await this.#exchange!.acceptanceStatus(sessionId, 'fund', this.#operation.signal));
    if (status.state !== 'both-verified' || status.termsHash !== tradeId) fail('ACCEPTANCE_REQUIRED');
  }
  /** Explicit recovery rechecks old authorization; it never renews a peer signing epoch or enters the wallet. */
  async #resume(tradeId: string): Promise<void> {
    const trade = this.#trades.get(tradeId); if (!trade || !trade.restored) fail('RESUMPTION_UNAVAILABLE');
    const epoch = this.#epoch, wallet = this.#wallet;
    if (!wallet || wallet.account !== trade.reviewed[trade.role]) fail('UNAUTHORIZED');
    if (this.#review !== null) fail('REVIEW_PENDING');
    try {
      await this.#refresh(); this.#guard(epoch);
      if (this.#wallet !== wallet) fail('LOCKED');
      if (trade.state !== 'absent') fail('RESUMPTION_NOT_UNFUNDED');
      if (!this.#intentsSettled(tradeId)) fail('RECOVERY_SELECTION_REQUIRED');
      if (trade.chainTimestamp === null) fail('INTEGRITY_FAILURE');
      checkFundingWindow(trade.reviewed.acceptBeforeSeconds, trade.reviewed.escrowExpirySeconds, trade.chainTimestamp);
      if (trade.sessionId !== null && trade.resumption === 'ready') {
        await this.#fundingAcceptance(trade.sessionId, tradeId); this.#guard(epoch);
        if (this.#wallet !== wallet) fail('LOCKED'); return;
      }
      const recordId = await this.#historyId(tradeId); this.#guard(epoch);
      const record = value(await this.#vault.read(this.#session!.sessionId, recordId)); this.#guard(epoch);
      if (record === null) { trade.resumption = 'unavailable'; fail('RESUMPTION_HISTORY_UNAVAILABLE'); }
      if (record.kind !== 'preference' || record.schemaVersion !== 1) fail('INTEGRITY_FAILURE');
      const bytes = decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES);
      let checkpoint: unknown;
      try {
        const raw = fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), ['format', 'tradeId', 'checkpoint']);
        if (raw.format !== HISTORY_FORMAT || raw.tradeId !== tradeId) fail('INTEGRITY_FAILURE');
        checkpoint = raw.checkpoint;
      } finally { bytes.fill(0); }
      const session = value(await this.#exchange!.restoreCheckpoint(checkpoint, this.#secret!, this.#operation.signal)); this.#guard(epoch);
      try {
        if (this.#wallet !== wallet || session.role !== trade.role || session.terms?.hash !== tradeId ||
            session.seller !== (trade.role === 'seller' ? this.#publicKey : trade.counterparty) ||
            session.buyer !== (trade.role === 'buyer' ? this.#publicKey : trade.counterparty) ||
            session.terms.bytes.length !== trade.bytes.length || session.terms.bytes.some((byte, index) => byte !== trade.bytes[index])) fail('INTEGRITY_FAILURE');
        await this.#fundingAcceptance(session.id, tradeId); this.#guard(epoch);
        if (this.#wallet !== wallet) fail('ACCEPTANCE_REQUIRED');
        trade.sessionId = session.id; trade.acceptance = 'both-verified'; trade.resumption = 'ready'; this.#syncSessions(session.id);
      } finally { session.terms?.bytes.fill(0); }
    } catch (error) {
      if (this.#current(epoch)) {
        trade.sessionId = null; trade.acceptance = 'recheck-required';
        if (trade.resumption !== 'unavailable') trade.resumption = 'blocked';
      }
      if (error instanceof TermsError) fail(error.code);
      throw error;
    }
  }
  async #advertise(command: Extract<LocalnetCommand, { type: 'ad.publish' }>): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    const asset = this.#config.network.assets.find(entry => entry.id === command.assetId);
    if (!asset || !['native', 'erc20'].includes(asset.kind) || asset.transferPolicy !== 'exact-transfer' || !this.#config.network.deployments[0]!.supportedAssetIds.includes(asset.id)) fail('UNSUPPORTED_ASSET');
    if (!this.#wallet) fail('WALLET_REQUIRED');
    const epoch = this.#epoch, now = this.#seconds();
    let orderId = random(32), revision = 1, createdAt = now;
    let editedPrior: VerifiedAd | null = null;
    if (command.sourceAdKey !== undefined) {
      const found = this.#book!.revalidate(command.sourceAdKey);
      if (!found.ok) fail('AD_UNAVAILABLE');
      if (found.ad.author !== this.#publicKey || found.ad.ad.maker !== this.#publicKey || found.ad.ad.networkId !== this.#config.network.id) fail('UNAUTHORIZED');
      // Consumed listings refuse new takes under their original orderId, so editing one publishes a fresh orderId.
      if (!this.#isOwnAdConsumed(found.ad)) {
        if (found.ad.ad.revision >= MAX_REVISION) fail('LIMIT_EXCEEDED');
        orderId = found.ad.ad.orderId;
        revision = found.ad.ad.revision + 1;
        createdAt = Math.max(now, found.ad.createdAt);
        editedPrior = found.ad;
      }
    }
    const event = await createAdEvent(this.#eventCrypto!, { app: 'p2p-offramp', v: 1, orderId, revision, networkId: this.#config.network.id,
      assetId: asset.id, amountMin: command.amountBaseUnits, amountMax: command.amountBaseUnits, currency: command.currency, railClass: 'bank-transfer',
      expiresAtSeconds: String(createdAt + 3600), maker: this.#publicKey! }, createdAt);
    this.#guard(epoch);
    const ingested = this.#book!.ingest(event);
    if (ingested !== 'accepted' && ingested !== 'replaced') fail('AD_UNAVAILABLE');
    await this.#publishEvent(event);
    if (editedPrior) {
      // Compare each open take's own captured snapshot against the newly published terms so retries after RELAY_ACK_UNKNOWN
      // still cancel earlier mismatched takes while pure expiry refreshes leave matching takes untouched.
      const failure = await this.#cancelUnansweredTakes(editedPrior, id => {
        const snap = this.#exchange!.sessionAdSnapshot(id);
        return snap !== null && (snap.assetId !== asset.id || snap.amountMin !== command.amountBaseUnits ||
          snap.amountMax !== command.amountBaseUnits || snap.currency !== command.currency);
      });
      if (failure) {
        fail(failure === 'NEGOTIATION_STILL_OPEN' ? 'AD_EDIT_STILL_OPEN'
          : failure === 'NEGOTIATION_PARTLY_OPEN' ? 'AD_EDIT_PARTLY_OPEN'
          : failure);
      }
    }
  }
  #withdrawEventId(entry: VerifiedAd): string | null {
    return entry.author === this.#publicKey && entry.ad.networkId === this.#config.network.id ? entry.eventId : null;
  }
  async #withdrawAd(command: Extract<LocalnetCommand, { type: 'ad.withdraw' }>): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    const epoch = this.#epoch;
    const current = (): VerifiedAd => {
      this.#guard(epoch);
      const found = this.#book!.revalidate(command.adKey);
      if (!found.ok || found.ad.eventId !== command.eventId) fail('AD_UNAVAILABLE');
      if (this.#withdrawEventId(found.ad) === null) fail('UNAUTHORIZED');
      return found.ad;
    };
    // A kind-5 request targets the entire address through its timestamp, including a same-second ad.
    const entry = current(), createdAt = Math.max(entry.createdAt, this.#seconds());
    const event = await createDeletionEvent(this.#eventCrypto!, entry.author, entry.ad.orderId, createdAt);
    current();
    if (parseDeletion(event)?.key !== entry.key || event.created_at !== createdAt || this.#book!.ingest(event) !== 'accepted') fail('AD_UNAVAILABLE');
    // Keep the local discovery tombstone even without a relay acknowledgement. Private agreements are independent.
    try { await this.#publishEvent(event); } catch { this.#guard(epoch); fail('AD_WITHDRAWAL_DELIVERY_UNKNOWN'); }
    // Only after the relay confirmed the withdrawal: with an unconfirmed one, ending is final here and cannot be retried,
    // so the seller keeps each take open to end by hand once the relay is back.
    const failure = await this.#cancelUnansweredTakes(entry); if (failure) fail(failure);
  }
  /**
   * Tell each buyer whose take of this withdrawn ad is still unanswered, using the existing term-less cancel. A take has no
   * terms, so nothing is tombstoned and no wallet or chain work happens. Offered and accepted sessions keep their own end
   * rules. Best effort: one failed delivery never stops the rest. The result is one code for all takes, or null: some ended here
   * with an unconfirmed cancel, some are still open because their cancel could not be sent, or both.
   */
  async #cancelUnansweredTakes(ad: VerifiedAd, predicate?: (sessionId: string) => boolean): Promise<'NEGOTIATION_DELIVERY_UNKNOWN' | 'NEGOTIATION_STILL_OPEN' | 'NEGOTIATION_PARTLY_OPEN' | null> {
    const epoch = this.#epoch, address = adAddress(ad.author, ad.ad.orderId);
    const unanswered = (id: string): boolean => {
      const session = this.#exchange!.session(id);
      return session?.role === 'seller' && session.state === 'taken' && session.terms === null && session.ad === address &&
        (!predicate || predicate(id));
    };
    let delivered = true, open = false;
    for (const id of [...this.#sessionIds]) {
      if (!unanswered(id)) continue;
      // The previous publish holds its socket until the native close event. Ending is final here, so never end without a slot:
      // the rest of the takes stay open for the seller to end by hand.
      const free = await this.#pool!.publishSlot(this.#operation.signal); this.#guard(epoch);
      if (!unanswered(id)) continue;
      if (!free) { open = true; break; }
      const sent = await this.#exchange!.cancel(id, 'withdrawn', this.#secret!); this.#guard(epoch);
      // Answered or expired meanwhile: nothing left to end. Any other refusal ended nothing, so the take is still open.
      if (!sent.ok) { if (sent.code !== 'OUT_OF_ORDER' && sent.code !== 'AD_EXPIRED') open = true; continue; }
      if (this.#review?.sessionId === id && !this.#review.prepared) this.#clearReview();
      try { await this.#publish(sent.value); } catch { this.#guard(epoch); delivered = false; }
    }
    if (open) return delivered ? 'NEGOTIATION_STILL_OPEN' : 'NEGOTIATION_PARTLY_OPEN';
    return delivered ? null : 'NEGOTIATION_DELIVERY_UNKNOWN';
  }
  async #publishEvent(event: NostrEvent): Promise<void> {
    const epoch = this.#epoch; await this.#afterChatPublish(); this.#guard(epoch);
    const result = value(await this.#pool!.publish(event, this.#operation.signal)); this.#guard(epoch);
    if (!result.some(outcome => outcome.status === 'accepted')) fail('RELAY_ACK_UNKNOWN');
  }
  async #publishWithOutcomes(event: NostrEvent): Promise<readonly PublishResult[]> {
    const epoch = this.#epoch;
    const published = await this.#pool!.publish(event, this.#operation.signal);
    this.#guard(epoch);
    if (!published.ok) {
      return [Object.freeze({ eventId: event.id, relayId: LOCALNET_RELAY_ENDPOINT.endpointId, status: 'unknown' as const })];
    }
    return published.value;
  }
  /** The pool has one publish slot, and chat no longer waits for commands. Give a chat message already on its way time to free it. */
  async #afterChatPublish(): Promise<void> {
    if (!this.#chatPublishing) return;
    await this.#within(this.#chatPublishing, CHAT.exitWaitMs);
    await this.#pool?.publishSlot(this.#operation.signal);
  }
  #toTrackerOutcomes(outcomes: readonly PublishResult[]): readonly BatchRelayOutcomeItem[] {
    return outcomes.map(outcome => (
      outcome.status === 'unknown'
        ? { relayId: outcome.relayId, status: 'unknown', unknownReason: 'relay-unavailable' }
        : outcome.status === 'rejected'
          ? { relayId: outcome.relayId, status: 'rejected', rejectionCategory: 'rejected' }
          : { relayId: outcome.relayId, status: 'accepted' }
    ));
  }
  #dropSessionDelivery(sessionId: string): void {
    const prior = this.#sessionDelivery.get(sessionId);
    if (!prior) return;
    this.#sessionDelivery.delete(sessionId);
    this.#retransmit?.remove(prior.eventId);
    this.#deliveryTracker?.remove(prior.message.rumorId);
  }
  /** Free one oldest already-accepted chat slot so high chat volume cannot starve negotiation retry tracking. */
  #evictAcceptedChatSlot(nowMs: number): boolean {
    if (!this.#deliveryTracker) return false;
    for (const [id, entry] of this.#chatDelivery) {
      const snap = this.#deliveryTracker.getMessage(id, nowMs);
      if (!snap.ok) {
        this.#chatDelivery.delete(id);
        this.#retransmit?.remove(entry.eventId);
        continue;
      }
      if (snap.value.status === 'accepted') {
        this.#chatDelivery.delete(id);
        this.#retransmit?.remove(entry.eventId);
        if (this.#deliveryTracker.remove(id)) return true;
      }
    }
    return false;
  }
  /**
   * `startedAt`: device time before the exchange built the message, so the derived expiry is never later than the envelope's
   * own. Without it (cancel, reject) an unacknowledged message is not kept: ending a negotiation is final here.
   */
  async #publish(message: SentMessage, startedAt?: number): Promise<void> {
    const epoch = this.#epoch, { sessionId } = message;
    this.#dropSessionDelivery(sessionId); // superseded by this message
    let outcomes: readonly PublishResult[];
    try {
      await this.#afterChatPublish(); this.#guard(epoch);
      outcomes = await this.#publishWithOutcomes(message.recipientWrap);
    } catch (error) {
      if (!this.#current(epoch)) throw error;
      outcomes = [Object.freeze({ eventId: message.recipientWrap.id, relayId: LOCALNET_RELAY_ENDPOINT.endpointId, status: 'unknown' as const })];
    }
    const accepted = outcomes.some(outcome => outcome.status === 'accepted');
    const nowMs = this.#now();
    const session = this.#current(epoch) && startedAt !== undefined ? this.#exchange!.session(sessionId) : null;
    if (session && !accepted) {
      const acceptBefore = session.terms ? Number(session.terms.reviewed.acceptBeforeSeconds) : Infinity;
      const expiresAtSeconds = Math.min(startedAt! + MESSAGE_TTL_SECONDS, session.adExpiresAtSeconds, acceptBefore);
      const expiresAtMs = expiresAtSeconds * 1000;
      if (expiresAtMs > nowMs) {
        const ttlMs = Math.min(RETRANSMIT_LIMITS.maxTtlMs, Math.max(1, expiresAtMs - nowMs));
        const category = message.state === 'accepted' ? 'negotiation-accept' : 'negotiation-offer';
        this.#deliveryTracker!.pruneExpired(nowMs);
        this.#retransmit!.pruneExpired(nowMs);
        const registered = this.#retransmit!.register({
          event: message.recipientWrap,
          category,
          relayIds: [LOCALNET_RELAY_ENDPOINT.endpointId],
          registeredAtMs: nowMs,
          ttlMs,
          initialOutcomes: outcomes,
        });
        if (registered.ok) {
          const registerInput = {
            messageId: message.rumorId,
            signedEventId: message.recipientWrap.id,
            relayIds: [LOCALNET_RELAY_ENDPOINT.endpointId],
            createdAtMs: nowMs,
            expiresAtMs,
            initialStatus: 'pending' as const,
          };
          let tracked = this.#deliveryTracker!.registerMessage(registerInput);
          if (!tracked.ok && this.#evictAcceptedChatSlot(nowMs)) {
            tracked = this.#deliveryTracker!.registerMessage(registerInput);
          }
          if (tracked.ok) {
            this.#deliveryTracker!.recordBatchOutcomes(
              message.rumorId,
              message.recipientWrap.id,
              this.#toTrackerOutcomes(outcomes),
              nowMs,
            );
            this.#sessionDelivery.set(sessionId, { message, eventId: message.recipientWrap.id, expiresAtSeconds });
            if (this.#sessionDelivery.size > MAX_SESSIONS) {
              const oldestKey = this.#sessionDelivery.keys().next().value!;
              this.#dropSessionDelivery(oldestKey);
            }
          } else {
            this.#retransmit!.remove(message.recipientWrap.id);
          }
        }
      }
    }
    if (!accepted) fail('RELAY_ACK_UNKNOWN');
  }
  /** The held message, or null once anything made it obsolete. An obsolete message is forgotten and never comes back. */
  #sessionDeliveryFor(sessionId: string): { readonly held: SessionDelivery; readonly retriesLeft: number } | null {
    const held = this.#sessionDelivery.get(sessionId); if (!held) return null;
    const session = this.#exchange!.session(sessionId), trade = session?.terms ? this.#trades.get(session.terms.hash) : undefined;
    const stored = this.#retransmit?.get(held.eventId, this.#now());
    // The state after sending is the message's own state: any later message, end or new request changes or removes it.
    if (session?.state === held.message.state && this.#seconds() < held.expiresAtSeconds && stored?.ok && !stored.value.expired && (!session.terms ||
        trade?.sessionId === sessionId && trade.acceptance !== 'withdrawn' && (trade.state === null || trade.state === 'absent'))) {
      return { held, retriesLeft: stored.value.eligibility.retriesRemaining };
    }
    this.#dropSessionDelivery(sessionId);
    return null;
  }
  #deliveryView(sessionId: string): LocalnetSessionView['deliveryPending'] {
    const current = this.#sessionDeliveryFor(sessionId);
    return current && { rumorId: current.held.message.rumorId, retriesLeft: current.retriesLeft };
  }
  /** One explicit republication of the identical signed envelope. Nothing is signed, rebuilt or sent to the wallet or chain. */
  async #retryDelivery({ sessionId, rumorId }: Extract<LocalnetCommand, { type: 'delivery.retry' }>): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    const epoch = this.#epoch;
    const current = (): SessionDelivery => {
      this.#guard(epoch);
      const found = this.#sessionDeliveryFor(sessionId);
      if (!found || found.held.message.rumorId !== rumorId || found.retriesLeft < 1) return fail('DELIVERY_RETRY_UNAVAILABLE');
      return found.held;
    };
    const held = current(), termsHash = this.#exchange!.session(sessionId)!.terms?.hash;
    if (termsHash) {
      const status = value(await this.#ports!.replay.status(termsHash, this.#replayScope(this.#trades.get(termsHash)!)));
      if (current() !== held || status.tombstoned) { this.#dropSessionDelivery(sessionId); fail('DELIVERY_RETRY_UNAVAILABLE'); }
    }
    const nowMs = this.#now();
    const auth = this.#deliveryTracker!.beginUserResend({
      messageId: held.message.rumorId,
      signedEventId: held.eventId,
      userInitiated: true,
      nowMs,
    });
    if (!auth.ok) fail('DELIVERY_RETRY_UNAVAILABLE');
    const retried = await this.#retransmit!.triggerRetry(held.eventId, {
      manualTrigger: true,
      nowMs,
      expectedEventId: held.eventId,
      signal: this.#operation.signal,
      publish: async (immutableEvent: NostrEvent) => {
        await this.#afterChatPublish(); this.#guard(epoch);
        return this.#publishWithOutcomes(immutableEvent);
      },
    });
    this.#guard(epoch);
    const observedAtMs = Math.max(nowMs, this.#now());
    if (!retried.ok) {
      this.#deliveryTracker!.recordBatchOutcomes(
        held.message.rumorId,
        held.eventId,
        [{ relayId: LOCALNET_RELAY_ENDPOINT.endpointId, status: 'unknown', unknownReason: 'transport-aborted' }],
        observedAtMs,
      );
      if (retried.error === 'EXPIRED' || retried.error === 'ALREADY_ACCEPTED' || retried.error === 'NOT_FOUND') {
        this.#dropSessionDelivery(sessionId);
      }
      fail(retried.error === 'PUBLISH_FAILED' ? 'RELAY_ACK_UNKNOWN' : 'DELIVERY_RETRY_UNAVAILABLE');
    }
    this.#deliveryTracker!.recordBatchOutcomes(
      held.message.rumorId,
      held.eventId,
      this.#toTrackerOutcomes(retried.value.outcomes),
      observedAtMs,
    );
    if (!retried.value.outcomes.some(outcome => outcome.status === 'accepted')) fail('RELAY_ACK_UNKNOWN');
    this.#dropSessionDelivery(sessionId);
  }
  #syncSessions(sessionId?: string): void {
    // Bound the display index to the exchange's live slots, including after re-takes and intake eviction.
    for (const id of this.#sessionIds) {
      if (this.#exchange!.session(id)) continue;
      this.#sessionIds.delete(id); this.#refusedOffers.delete(id); this.#dropSessionDelivery(id);
      if (id === this.#selectedSessionId) { this.#selectedSessionId = null; this.#selectedEndId = null; }
      if (this.#review?.sessionId === id) this.#clearReview();
      for (const trade of this.#trades.values()) if (trade.sessionId === id) {
        trade.sessionId = null; trade.acceptance = 'recheck-required';
        if (trade.resumption === 'ready') trade.resumption = 'required';
      }
    }
    if (sessionId) this.#sessionIds.add(sessionId);
  }
  #endIdFor(session: SessionView): string | null {
    if (session.id !== this.#selectedSessionId || this.#seconds() >= session.adExpiresAtSeconds) return null;
    if (session.state === 'taken' && !session.terms) return this.#selectedEndId;
    if (session.state !== 'offered' || !session.terms) return null;
    const id = session.terms.hash, trade = this.#trades.get(id);
    if (!trade || trade.state !== null && trade.state !== 'absent' || trade.acceptance === 'both-verified' || trade.acceptance === 'withdrawn' ||
        !this.#intentsSettled(id)) return null;
    return this.#selectedEndId;
  }
  #recordEnd(sessionId: string, trade: Trade | undefined): void {
    if (this.#review?.sessionId === sessionId && !this.#review.prepared) this.#clearReview();
    // Preserve the trade for recovery while retiring its negotiation authority.
    if (trade) { trade.acceptance = 'withdrawn'; trade.sessionId = null; }
  }
  #recordFunding(trade: Trade, state: 'funded' | 'released' | 'refunded', finality: 'latest' | 'finalized', anchor: { readonly height: string; readonly hash: string }): void {
    const termsHash = idOf(trade.reviewed);
    if (trade.role === 'seller' && this.#publicKey) {
      this.#exchange?.markListingConsumed(adBookKey(this.#publicKey, trade.reviewed.orderId), termsHash);
    }
    const sid = trade.sessionId ?? [...this.#sessionIds].find(candidate => this.#exchange?.session(candidate)?.terms?.hash === termsHash) ?? null;
    if (sid !== null) {
      this.#exchange?.recordFundingObservation(sid, { termsHash, state, finality, anchorHeight: anchor.height, anchorHash: anchor.hash, canonical: true });
    }
  }
  /** After #observe: the latest block that also shows no escrow, on the same chain as the finalized read, or null. */
  async #latestAbsent(trade: Trade): Promise<{ readonly height: string; readonly hash: string } | null> {
    const epoch = this.#epoch, finalized = trade.observedAnchor;
    if (trade.state !== 'absent' || !finalized) return null;
    // Funding can appear before finality. A pending read can veto withdrawal but never authorize an exit.
    const latest = value(await this.#reader!.escrowObservation(bindingOf(trade.reviewed),
      { generation: epoch, requestSequence: ++this.#sequence, signal: this.#operation.signal })); this.#guard(epoch);
    if (latest.state !== 'absent') {
      if (BigInt(latest.anchor.height) >= BigInt(finalized.height) && (latest.state === 'funded' || latest.state === 'released' || latest.state === 'refunded')) {
        const canonical = latest.anchor.height === finalized.height ? latest.anchor.hash :
          value(await this.#reader!.blockHashAt(finalized.height, this.#operation.signal));
        this.#guard(epoch);
        if (canonical === finalized.hash) this.#recordFunding(trade, latest.state, 'latest', latest.anchor);
      }
      return null;
    }
    if (BigInt(latest.anchor.height) < BigInt(finalized.height)) return null;
    const canonical = latest.anchor.height === finalized.height ? latest.anchor.hash :
      value(await this.#reader!.blockHashAt(finalized.height, this.#operation.signal));
    this.#guard(epoch);
    return canonical === finalized.hash ? latest.anchor : null;
  }
  #replayScope({ role, counterparty, reviewed }: Trade) {
    return { ad: adAddress(role === 'seller' ? this.#publicKey! : counterparty, reviewed.orderId), peer: counterparty,
      acceptBeforeSeconds: reviewed.acceptBeforeSeconds, nowSeconds: this.#seconds(), closesAtSeconds: Number(reviewed.acceptBeforeSeconds), priority: true };
  }
  /**
   * Delete one finished trade's saved record to free its slot. Eligible only when no attempt is outstanding and the
   * finalized escrow is released/refunded, or no escrow exists and the latest block is already past the acceptance
   * deadline, after which the contract refuses funding. Journal, chat and replay records stay. No wallet request.
   */
  async #archive(id: string): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    const trade = this.#trades.get(id); if (!trade) return fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch, signal = this.#operation.signal, r = trade.reviewed;
    const guard = (): void => { this.#guard(epoch); if (signal.aborted) fail('CANCELLED'); };
    await this.#observe(trade); guard();
    if (trade.state !== 'released' && trade.state !== 'refunded') {
      const latest = await this.#latestAbsent(trade); guard();
      if (!latest) return fail('TRADE_NOT_ARCHIVABLE');
      // Read the time of the very block that showed no escrow, not of whichever block is latest now.
      const head = await this.#provider.request({ method: 'eth_getBlockByNumber', params: [`0x${BigInt(latest.height).toString(16)}`, false] }) as
        { hash?: unknown; timestamp?: unknown } | null; guard();
      if (head?.hash !== latest.hash || typeof head.timestamp !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(head.timestamp)) return fail('INTEGRITY_FAILURE');
      if (BigInt(head.timestamp) < BigInt(r.acceptBeforeSeconds)) fail('TRADE_NOT_ARCHIVABLE');
    }
    this.#intents = value(await this.#journal!.list(signal)); guard();
    if (!this.#intentsSettled(id)) fail('TRADE_NOT_ARCHIVABLE');
    if (this.#recipientCreditBlocksArchive(trade)) fail('DEFERRED_CREDIT_PENDING');
    const recordIds = [trade.recordId, await this.#historyId(id), await consentId(id, trade.role), await evidenceId(id)]; guard();
    // Block the terms durably first: a redelivered or repeated offer must not bring the deleted trade back.
    value(await this.#ports!.replay.tombstone(id, this.#replayScope(trade))); guard();
    value(await this.#vault.commit(this.#session!.sessionId, this.#lease!.current()!.revision,
      recordIds.map(recordId => ({ op: 'delete' as const, id: recordId })), signal, guard));
    this.#guard(epoch);
    this.#trades.delete(id); trade.bytes.fill(0); trade.chat.close(); clearTimeout(trade.lane.timer);
    for (const event of trade.lane.queue.splice(0)) { this.#chatQueued.delete(event.id); this.#settle(event.id); }
    for (const [messageId, tracked] of this.#chatDelivery) {
      if (tracked.tradeId !== id) continue;
      this.#chatDelivery.delete(messageId);
      this.#retransmit?.remove(tracked.eventId);
      this.#deliveryTracker?.remove(messageId);
    }
    for (const sessionId of this.#sessionIds) {
      if (this.#exchange!.session(sessionId)?.terms?.hash !== id) continue;
      this.#sessionIds.delete(sessionId);
      if (sessionId === this.#selectedSessionId) { this.#selectedSessionId = null; this.#selectedEndId = null; }
    }
  }
  async #endSession(command: Extract<LocalnetCommand, { type: 'session.cancel' | 'session.reject' }>): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    const epoch = this.#epoch, session = this.#exchange!.session(command.sessionId);
    if (!session || command.endId !== this.#endIdFor(session) || command.tradeId !== (session.terms?.hash ?? null)) fail('SESSION_CHANGED');
    if (command.type === 'session.reject' && (session.role !== 'buyer' || session.state !== 'offered')) fail('UNAUTHORIZED');
    const trade = session.terms ? this.#trades.get(session.terms.hash) : undefined;
    // Ending is final here, so never end without a free slot to send it (see #cancelUnansweredTakes). The chain reads below come
    // after the wait, so funding that appears meanwhile still vetoes the end.
    const free = await this.#pool!.publishSlot(this.#operation.signal); this.#guard(epoch);
    if (!free) fail('NEGOTIATION_END_NOT_SENT');
    if (trade) {
      await this.#observe(trade); this.#guard(epoch);
      if (!await this.#latestAbsent(trade) || this.#endIdFor(session) !== command.endId) fail('SESSION_CHANGED');
    }
    const sent = value(await (command.type === 'session.reject'
      ? this.#exchange!.reject(session.id, 'declined', this.#secret!)
      : this.#exchange!.cancel(session.id, 'withdrawn', this.#secret!)));
    this.#guard(epoch);
    // The exchange durably tombstones known terms before success. Relay delivery cannot undo that decision.
    this.#recordEnd(session.id, trade);
    try { await this.#publish(sent); } catch { this.#guard(epoch); fail('NEGOTIATION_DELIVERY_UNKNOWN'); }
  }
  async #draft(session: SessionView, command: Extract<LocalnetCommand, { type: 'review.prepare'; action: 'offer' }>): Promise<Uint8Array> {
    const found = this.#book!.revalidate(adBookKey(session.seller, session.orderId)); if (!found.ok) fail('AD_UNAVAILABLE');
    const ad = found.ad.ad, asset = this.#config.network.assets.find(entry => entry.id === ad.assetId);
    if (!asset || !['native', 'erc20'].includes(asset.kind) || asset.transferPolicy !== 'exact-transfer' ||
        !this.#config.network.deployments[0]!.supportedAssetIds.includes(asset.id) || !this.#wallet || session.role !== 'seller' || !session.selected) fail('UNAUTHORIZED');
    const epoch = this.#epoch, now = this.#seconds(), deployment = this.#config.network.deployments[0]!;
    const agreement: PrivateAgreementV1 = { v: 1, orderId: session.orderId, revision: '1', fiatCurrency: ad.currency,
      fiatMinorUnits: command.fiatMinorUnits, fiatScale: command.fiatScale, paymentInstructions: command.paymentInstructions, capabilities: [], agreementSalt: random(32) };
    const agreementBytes = encodePrivateAgreement(agreement), capabilityBytes = encodeCapabilities([]);
    try {
      const privateAgreementHash = await sha256Hex(agreementBytes), capabilitiesHash = await sha256Hex(capabilityBytes); this.#guard(epoch);
      const acceptBeforeSeconds = String(now + (command.acceptForSeconds ?? 900)), escrowExpirySeconds = String(now + (command.escrowForSeconds ?? 3600));
      checkFundingWindow(acceptBeforeSeconds, escrowExpirySeconds, String(now));
      return new TextEncoder().encode(JSON.stringify({ format: TERMS_REVIEW_FORMAT, terms: { orderId: session.orderId, revision: '1', networkId: this.#config.network.id,
        deploymentId: deployment.id, seller: this.#wallet.account, buyer: session.buyerAddress, assetKind: asset.kind, asset: asset.address ?? ZERO,
        amountBaseUnits: ad.amountMin, privateAgreementHash, capabilitiesHash, sellerNonce: random(32), acceptBeforeSeconds, escrowExpirySeconds }, privateAgreement: agreement }));
    } finally { agreementBytes.fill(0); capabilityBytes.fill(0); }
  }
  /**
   * D1 accepts plain accounts only. A delegated (EIP-7702) or contract account is refused before it signs anything, because the
   * peer would refuse its statement anyway. An unreadable account signs nothing new. Exits never come here.
   */
  async #requirePlainSigner(wallet: WalletSession): Promise<void> {
    const epoch = this.#epoch;
    const code = await this.#within(this.#provider.request({ method: 'eth_getCode', params: [wallet.account, 'latest'] })
      .then(found => typeof found === 'string' ? found.toLowerCase() : '', () => ''), CHAT.exitWaitMs);
    this.#guard(epoch); if (this.#wallet !== wallet) fail('LOCKED');
    if (code === '0x') return;
    if (code === null || !/^0x(?:[0-9a-f]{2})+$/.test(code)) fail('SIGNER_CHECK_UNAVAILABLE');
    fail(/^0xef0100[0-9a-f]{40}$/.test(code) ? 'SIGNER_DELEGATED' : 'SIGNER_CONTRACT');
  }
  async #cancelReview(): Promise<void> {
    this.#clearReview();
    if (this.#life) {
      await this.#life.walletChanged(null);
      if (this.#wallet) await this.#life.walletChanged({ account: this.#wallet.account, chainId: '31337', generation: this.#wallet.generation });
      this.#intents = value(await this.#journal!.list(this.#operation.signal));
    }
  }
  /**
   * A refused reservation wrote no record. When this session's vault row is still current and a saved attempt of this account can
   * still hold a nonce, that is all the conflict means: say so without locking away every other trade. Any other conflict returns
   * to the caller, which locks. The hold itself is untouched.
   */
  async #refuseHeldNonce(wallet: WalletSession): Promise<void> {
    const epoch = this.#epoch, signal = this.#operation.signal;
    value(await this.#vault.assertFresh(this.#session!.sessionId, signal)); this.#guard(epoch);
    const intents = value(await this.#journal!.list(signal)); this.#guard(epoch);
    if (this.#wallet !== wallet) fail('LOCKED');
    const followed = new Set(intents.map(intent => intent.replacementOf));
    if (!intents.some(intent => intent.account === wallet.account && (pending(intent) || this.#unverified(intent) ||
        ['expired', 'replaced'].includes(intent.state) && !followed.has(intent.intentId)))) return;
    this.#intents = intents; fail('NONCE_HELD');
  }
  async #prepare(command: Extract<LocalnetCommand, { type: 'review.prepare' }>, cancellation: AbortSignal): Promise<void> {
    if (!this.#wallet) fail('WALLET_REQUIRED');
    await this.#cancelReview(); const epoch = this.#epoch, wallet = this.#wallet!; this.#guard(epoch);
    if (cancellation.aborted) fail('CANCELLED');
    if (!wallet) fail('WALLET_REQUIRED');
    let reviewed: ReviewedEvmTerms, bytes: Uint8Array | null = null, sessionId: string | null = null, prepared: PreparedEvmIntent | null = null, peerBinding: PeerAcceptanceV1 | null = null;
      let supersedes: string | null = null, approvalAmount: string | null = null;
      let withdrawalInfo: { readonly recipient: string; readonly creditBaseUnits: string } | null = null;
      try {
      if (command.action === 'offer' || command.action === 'accept') {
        const session = this.#exchange!.session(command.sessionId); if (!session) fail('SESSION_NOT_FOUND'); sessionId = session.id;
        // Refuse before any wallet prompt or exchange change. Offered terms are always new; #saveSession stays the backstop.
        if (this.#atCapacity(command.action === 'offer' ? null : session.terms?.hash ?? null)) fail('LIMIT_EXCEEDED');
        if (command.action === 'offer') bytes = await this.#draft(session, command);
        else {
          if (session.role !== 'buyer' || !session.terms) fail('UNAUTHORIZED');
          const status = value(await this.#exchange!.acceptanceStatus(session.id, 'accept', this.#operation.signal)); this.#guard(epoch);
          if (status.termsHash !== session.terms.hash) fail('ACCEPTANCE_REQUIRED');
          bytes = Uint8Array.from(session.terms.bytes);
        }
        reviewed = value(await reviewTermsBytes(this.#config.registry, bytes)); this.#guard(epoch);
        if (!this.#supported(reviewed) || reviewed.unsupportedCapabilities.length || wallet.account !== reviewed[session.role]) fail('UNAUTHORIZED');
        if (!checkDisplayText(reviewed.agreement.paymentInstructions).ok) fail('UNSAFE_PAYMENT_TEXT');
        await this.#requirePlainSigner(wallet);
        peerBinding = value(await this.#exchange!.acceptanceStatement(session.id, bytes, reviewed.acceptBeforeSeconds)).binding; this.#guard(epoch);
      } else {
        const trade = this.#trades.get(command.tradeId); if (!trade) fail('TRADE_NOT_FOUND'); reviewed = trade.reviewed;
        if (command.action === 'withdraw') {
          if (wallet.account !== reviewed[trade.role]) fail('UNAUTHORIZED');
        } else if (trade.role !== 'seller' || wallet.account !== reviewed.seller) fail('UNAUTHORIZED');
        if (command.action === 'release' && command.fiatReceiptConfirmed !== true) fail('FIAT_RECEIPT_CONFIRMATION_REQUIRED');
        // The journal would refuse as well, but as a CONFLICT, which locks the profile and with it every other trade.
        if (this.#intents.some(intent => intent.binding.tradeId === command.tradeId && this.#unresolved.has(intent.intentId))) fail('RECOVERY_SELECTION_REQUIRED');
        await this.#observe(trade); this.#guard(epoch);
        if (command.action === 'fund' || command.action === 'approve') {
          if (!trade.sessionId || trade.restored && trade.resumption !== 'ready') fail('PEER_REACCEPTANCE_REQUIRED');
          await this.#fundingAcceptance(trade.sessionId, command.tradeId); this.#guard(epoch);
        }
        if (command.action === 'approve') {
          if (reviewed.asset.kind !== 'erc20') fail('UNSUPPORTED_ASSET');
          if (trade.tokenState === null) fail('TOKEN_READ_UNAVAILABLE');
          approvalAmount = nextErc20Approval(reviewed.amountBaseUnits, trade.tokenState);
          if (approvalAmount === null) fail('TOKEN_APPROVAL_UNAVAILABLE');
        } else if (command.action === 'fund' && reviewed.asset.kind === 'erc20' &&
            (trade.tokenState === null || !erc20FundingReady(reviewed.amountBaseUnits, trade.tokenState))) fail('TOKEN_ALLOWANCE_REQUIRED');
        let canonical: ReturnType<typeof escrowCallFor>;
        if (command.action === 'withdraw') {
          if (trade.state !== 'released' && trade.state !== 'refunded') fail('WITHDRAWAL_UNAVAILABLE');
          const credit = trade.recipientCredit;
          if (!credit || credit === 'unavailable' || BigInt(credit.amountBaseUnits) <= 0n) fail('WITHDRAWAL_UNAVAILABLE');
          const fixedRecipient = trade.state === 'released' ? reviewed.buyer : reviewed.seller;
          const fixedToken = reviewed.asset.address ?? ZERO;
          withdrawalInfo = { recipient: fixedRecipient, creditBaseUnits: credit.amountBaseUnits };
          canonical = escrowCallFor({ action: 'withdraw', escrow: reviewed.deployment.address, recipient: fixedRecipient, token: fixedToken, expectedEscrowState: trade.state });
        } else {
          canonical = escrowCallFor(command.action === 'approve' ? { action: 'approve', token: reviewed.asset.address!, spender: reviewed.deployment.address, amountBaseUnits: approvalAmount! }
            : command.action === 'fund' ? { action: 'fund', domain: domainOf(reviewed), terms: evmTermsFromReviewed(reviewed) }
            : { action: command.action, escrow: reviewed.deployment.address, tradeId: idOf(reviewed) });
        }
        const replaced = new Set(this.#intents.map(intent => intent.replacementOf).filter(id => id !== null));
        const successors = this.#intents.filter(intent => intent.binding.tradeId === command.tradeId && ['expired', 'replaced'].includes(intent.state) && !replaced.has(intent.intentId));
        if (successors.length > 1) fail('CONFLICT');
        supersedes = successors[0]?.intentId ?? null;
        if (cancellation.aborted) fail('CANCELLED');
        const reserved = await this.#life!.prepare({ binding: bindingOf(reviewed), action: command.action, ...canonical,
          ...(supersedes === null ? {} : { supersedes }) }, this.#operation.signal); this.#guard(epoch);
        if (!reserved.ok && reserved.error.code === 'CONFLICT') await this.#refuseHeldNonce(wallet);
        prepared = value(reserved);
        this.#intents = value(await this.#journal!.list(this.#operation.signal));
      }
      if (cancellation.aborted) fail('CANCELLED');
      if (this.#wallet !== wallet) fail('LOCKED');
      const fields = [
        { label: 'Action', value: command.action }, { label: 'Wallet account', value: wallet.account }, { label: 'Chain', value: '31337' },
        { label: 'Escrow', value: reviewed.deployment.address }, { label: 'Trade ID', value: idOf(reviewed) },
        { label: 'Seller', value: reviewed.seller }, { label: 'Buyer', value: reviewed.buyer }, { label: 'Asset', value: reviewed.asset.id },
        { label: 'Crypto base units', value: reviewed.amountBaseUnits }, { label: 'Fiat currency', value: reviewed.agreement.fiatCurrency },
        { label: 'Fiat minor units', value: reviewed.agreement.fiatMinorUnits }, { label: 'Fiat decimal places', value: String(reviewed.agreement.fiatScale) },
        ...(!prepared ? [{ label: 'Payment instructions', value: reviewed.agreement.paymentInstructions }] : []),
        { label: 'Accept before (unix seconds)', value: reviewed.acceptBeforeSeconds }, { label: 'Refund after (unix seconds)', value: reviewed.escrowExpirySeconds },
      ];
      if (reviewed.asset.kind === 'erc20') fields.push({ label: 'Token contract', value: reviewed.asset.address! });
      if (approvalAmount !== null) fields.push({ label: 'Allowance spender', value: reviewed.deployment.address },
        { label: 'New allowance in base units', value: approvalAmount }, { label: 'Allowance change', value: approvalAmount === '0' ? 'Reset existing allowance to zero.' : 'Approve only this trade\'s exact principal.' });
      if (command.action === 'release') fields.push({ label: 'Bank receipt', value: 'Seller explicitly confirmed receipt in their bank account.' });
      if (withdrawalInfo !== null) fields.push(
        { label: 'Withdrawal recipient', value: withdrawalInfo.recipient },
        { label: 'Waiting aggregate credit (base units)', value: withdrawalInfo.creditBaseUnits },
        { label: 'Withdrawal scope', value: 'withdraw(recipient, asset) drains the full pendingWithdrawals bucket for this recipient and asset and pays only the recorded recipient.' },
      );
      if (supersedes !== null) fields.push({ label: 'Supersedes reconciled intent', value: supersedes });
      const tradeId = idOf(reviewed), created = this.#mono(), expiresAtMs = this.#now() + REVIEW_MS;
      if (prepared) {
        const signal = AbortSignal.any([this.#operation.signal, cancellation]);
        const assertCurrent = (): void => {
          this.#guard(epoch);
          if (this.#wallet !== wallet || signal.aborted) fail('CANCELLED');
          if (this.#now() >= expiresAtMs || this.#mono() - created >= REVIEW_MS) fail('REVIEW_EXPIRED');
        };
        const quote = await readFeePreview({ prepared: prepared.request, signal, assertCurrent,
          request: async input => { const send = this.#provider.request; assertCurrent(); return send.call(this.#provider, input); } });
        assertCurrent();
        fields.push(...transactionFeeFields(prepared.request, quote));
      }
      const existingTrade = this.#trades.get(tradeId);
      const manualRisk: ManualRiskDisclosure | null = prepared && existingTrade?.manualRiskAcknowledged
        ? null : { termsHash: tradeId, role: peerBinding?.role ?? existingTrade?.role ?? 'seller', disclosureVersion: 'manual-v1' };
      const publicReview: LocalnetReview = { id: random(16), action: command.action, manualRisk, expiresAtMs,
        monotonicExpiresAtMs: performance.timeOrigin + created + REVIEW_MS, fields,
        walletRequests: prepared ? [reviewedTransactionRequest(prepared.request)] : [reviewedTermsRequest(wallet.account, domainOf(reviewed), evmTermsFromReviewed(reviewed)),
          { method: 'eth_signTypedData_v4', params: [wallet.account, peerAcceptanceTypedData(domainOf(reviewed), peerBinding!)] }] };
      this.#review = { public: publicReview, epoch, wallet, created, bytes, sessionId, tradeId, peerBinding, prepared }; bytes = null;
    } catch (error) {
      // A prepared, unpublished review cannot be confirmed. Retire it through the same journal path as Cancel.
      if (prepared && this.#current(epoch) && this.#wallet === wallet) await this.#cancelReview();
      throw error;
    } finally { bytes?.fill(0); }
  }
  async #confirm({ reviewId, manualRisk }: Extract<LocalnetCommand, { type: 'review.confirm' }>): Promise<void> {
    const review = this.#review;
    if (!review || review.public.id !== reviewId) fail('REVIEW_EXPIRED');
    const expired = (): boolean => this.#now() >= review.public.expiresAtMs || this.#mono() - review.created >= REVIEW_MS;
    const guard = (): void => {
      this.#guard(review.epoch);
      if (this.#wallet !== review.wallet || expired()) fail('REVIEW_EXPIRED');
    };
    /** Synchronous last check at the wallet boundary: this review, this wallet and this session are all still current. */
    const approved = (): boolean => this.#current(review.epoch) && this.#wallet === review.wallet && this.#adapter.inspect() === review.wallet && !expired();
    /** A refusal at the boundary reads as what it is. Never relabels an outcome in which a send marker may exist. */
    const settled = <T>(result: CoreResult<T>): T => {
      this.#guard(review.epoch);
      if (!result.ok && ['CANCELLED', 'UNAUTHORIZED'].includes(result.error.code) && expired()) fail('REVIEW_EXPIRED');
      return value(result);
    };
    guard();
    // Derive the requirement from private review state, never from the document's copy of the disclosure.
    const trade = this.#trades.get(review.tradeId);
    if (!review.prepared || !trade?.manualRiskAcknowledged) {
      if (!manualRisk || manualRisk.termsHash !== review.tradeId || manualRisk.role !== (review.peerBinding?.role ?? trade?.role ?? 'seller')) fail('UNAUTHORIZED');
    } else if (manualRisk) fail('INVALID_INPUT');
    this.#review = null; const epoch = this.#epoch; // one-shot before any awaited work or physical prompt
    try {
      if (review.prepared) {
        if (!trade || (review.public.action === 'withdraw' ? review.wallet.account !== trade.reviewed[trade.role] : trade.role !== 'seller')) fail('UNAUTHORIZED');
        if (manualRisk) { await this.#saveConsent(manualRisk, guard); guard(); trade.manualRiskAcknowledged = true; }
        settled(await this.#life!.submit(review.prepared, this.#operation.signal, approved));
      } else {
        const assertOfferAdAvailable = (): void => {
          if (review.public.action !== 'offer') return;
          const session = this.#exchange!.session(review.sessionId!);
          if (!session || session.state !== 'taken') fail('OUT_OF_ORDER');
          const key = adBookKey(session.seller, session.orderId);
          if (this.#exchange!.isListingConsumed(key)) fail('AD_UNAVAILABLE');
          const found = this.#book!.revalidate(key);
          if (!found.ok) fail('AD_UNAVAILABLE');
          const snap = this.#exchange!.sessionAdSnapshot(session.id);
          if (snap && (found.ad.ad.assetId !== snap.assetId || found.ad.ad.amountMin !== snap.amountMin ||
              found.ad.ad.amountMax !== snap.amountMax || found.ad.ad.currency !== snap.currency)) {
            fail('AD_UNAVAILABLE');
          }
        };
        const reviewed = value(await reviewTermsBytes(this.#config.registry, review.bytes!)); guard();
        const terms = evmTermsFromReviewed(reviewed), binding = review.peerBinding!;
        if (binding.termsHash !== review.tradeId || idOf(reviewed) !== review.tradeId) fail('INTEGRITY_FAILURE');
        assertOfferAdAvailable();
        await this.#saveConsent(manualRisk!, guard); guard(); assertOfferAdAvailable();
        await this.#requirePlainSigner(review.wallet); guard(); assertOfferAdAvailable();
        this.#signable = approved;
        const signature = settled(await this.#adapter.signTerms(review.wallet, domainOf(reviewed), terms, binding.role, this.#operation.signal)); guard();
        const peer = settled(await this.#adapter.signPeerAcceptance(review.wallet, terms, { role: binding.role, ownMessagingKey: binding.ownMessagingKey,
          counterpartyMessagingKey: binding.counterpartyMessagingKey, notAfterSeconds: binding.notAfterSeconds, nowSeconds: String(this.#seconds()) }, this.#operation.signal)); this.#signable = null;
        if (JSON.stringify(peer.binding) !== JSON.stringify(binding)) fail('INTEGRITY_FAILURE');
        assertOfferAdAvailable();
        const acceptance = { binding, termsSignature: `0x${hex(signature)}`, bindingSignature: `0x${hex(peer.bindingSignature)}` };
        const startedAt = this.#seconds();
        const message = value(await (review.public.action === 'offer' ? this.#exchange!.offerWithAcceptance(review.sessionId!, review.bytes!, acceptance, this.#secret!)
          : this.#exchange!.acceptWithAcceptance(review.sessionId!, review.bytes!, acceptance, this.#secret!))); this.#guard(epoch);
        await this.#saveSession(message.sessionId); this.#guard(epoch); await this.#publish(message, startedAt);
      }
      await this.#refresh();
    } catch (error) {
      if (this.#current(epoch)) this.#intents = value(await this.#journal!.list(this.#operation.signal));
      throw error;
    } finally { this.#signable = null; review.bytes?.fill(0); }
  }
  /** A wallet-history hash can locate evidence. The encrypted request remains the only source of the call. */
  async #recoverApproval({ tradeId, intentId, hash }: Extract<LocalnetCommand, { type: 'approval.recover' }>): Promise<void> {
    const trade = this.#trades.get(tradeId), intent = this.#intents.find(item => item.intentId === intentId);
    if (!trade || !intent || !this.#canRecoverApproval(tradeId, trade, intent)) return fail('UNAUTHORIZED');
    const epoch = this.#epoch, signal = this.#operation.signal;
    value(await this.#validateIntent(intent)); this.#guard(epoch);
    if (signal.aborted) fail('CANCELLED');
    const result = await this.#life!.recoverApproval(intentId, hash, signal);
    this.#guard(epoch);
    if (!result.ok) {
      const { code } = result.error;
      if (['LOCKED', 'CONFLICT', 'STORAGE_UNAVAILABLE', 'BROADCAST_UNKNOWN', 'CANCELLED'].includes(code)) fail(code);
      return fail('APPROVAL_UNVERIFIED');
    }
    if (signal.aborted) fail('CANCELLED');
    // The journal write has committed. Keep that fact even if a later read is unavailable.
    // #observe clears the old allowance synchronously. A receipt cannot replace that check or grant consent.
    this.#intents = this.#intents.map(item => item.intentId === intentId ? result.value.intent : item); this.#unresolved.delete(intentId);
    await this.#observe(trade); this.#guard(epoch);
    if (signal.aborted) fail('CANCELLED');
  }
  async #validateIntent(intent: Readonly<Intent>): Promise<CoreResult<void>> {
    try {
      this.#guard(); const epoch = this.#epoch, trade = this.#trades.get(intent.binding.tradeId);
      if (!trade || intent.binding.chain !== 'evm' || intent.binding.networkId !== trade.reviewed.network.id || intent.binding.deploymentId !== trade.reviewed.deployment.id) {
        fail('INTEGRITY_FAILURE');
      }
      const r = trade.reviewed;
      const expectedAccount = intent.action === 'withdraw' ? r[trade.role] : r.seller;
      if (intent.account !== expectedAccount) fail('INTEGRITY_FAILURE');
      const request = JSON.parse(intent.preparedRequest) as Record<string, unknown>;
      let canonical: ReturnType<typeof escrowCallFor>;
      if (intent.action === 'withdraw') {
        if (intent.expectedEscrowState !== 'released' && intent.expectedEscrowState !== 'refunded') fail('INTEGRITY_FAILURE');
        const fixedRecipient = intent.expectedEscrowState === 'released' ? r.buyer : r.seller;
        canonical = escrowCallFor({
          action: 'withdraw',
          escrow: r.deployment.address,
          recipient: fixedRecipient,
          token: r.asset.address ?? ZERO,
          expectedEscrowState: intent.expectedEscrowState,
        });
      } else {
        const approvalAmount = intent.action === 'approve' ? this.#approvalAmount(r, request.data) : null;
        canonical = escrowCallFor(intent.action === 'approve' ? { action: 'approve', token: r.asset.address!, spender: r.deployment.address, amountBaseUnits: approvalAmount! }
          : intent.action === 'fund' ? { action: 'fund', domain: domainOf(r), terms: evmTermsFromReviewed(r) }
          : { action: intent.action, escrow: r.deployment.address, tradeId: idOf(r) });
      }
      if (request.chainId !== '31337' || request.from !== expectedAccount || intent.expectedEscrowState !== canonical.expectedEscrowState ||
          request.to !== canonical.call.to || request.data !== canonical.call.data || request.value !== canonical.call.value) fail('INTEGRITY_FAILURE');
      value(await this.#native!.validateLive(r.network.id, r.deployment.id, this.#operation.signal)); this.#guard(epoch);
      return { ok: true, value: undefined };
    } catch (error) { return this.#preflightFailure(error); }
  }
  #approvalAmount(reviewed: ReviewedEvmTerms, data: unknown): string {
    if (reviewed.asset.kind !== 'erc20') fail('INTEGRITY_FAILURE');
    for (const amountBaseUnits of ['0', reviewed.amountBaseUnits]) {
      if (escrowCallFor({ action: 'approve', token: reviewed.asset.address!, spender: reviewed.deployment.address, amountBaseUnits }).call.data === data) return amountBaseUnits;
    }
    return fail('INTEGRITY_FAILURE');
  }
  #preflightFailure(error: unknown): CoreResult<never> {
    const code = error instanceof LocalnetFailure && ['LOCKED', 'CONFLICT', 'EXPIRED', 'UNAUTHORIZED'].includes(error.code) ? error.code as 'LOCKED' | 'CONFLICT' | 'EXPIRED' | 'UNAUTHORIZED' : 'INTEGRITY_FAILURE';
    return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: false }) };
  }
  async #spendingPreflight(intent: Readonly<Intent>): Promise<CoreResult<void>> {
    try {
      this.#guard(); const epoch = this.#epoch, trade = this.#trades.get(intent.binding.tradeId);
      if (!trade || intent.state !== 'prepared' || this.#wallet?.account !== intent.account) fail('UNAUTHORIZED');
      const r = trade.reviewed;
      const anchor = value(await this.#native!.validateLive(r.network.id, r.deployment.id, this.#operation.signal)); this.#guard(epoch);
      // Latest chain time (not UI labels) controls admission. Runtime/genesis were checked at the canonical anchor.
      const head = await this.#provider.request({ method: 'eth_getBlockByNumber', params: ['latest', false] }) as { timestamp?: unknown };
      this.#guard(epoch);
      if (typeof head?.timestamp !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(head.timestamp)) fail('INTEGRITY_FAILURE');
      const time = BigInt(head.timestamp);
      if (time < BigInt(anchor.timestampSeconds)) fail('INTEGRITY_FAILURE');
      if (intent.action === 'fund' || intent.action === 'approve') {
        checkFundingWindow(r.acceptBeforeSeconds, r.escrowExpirySeconds, time.toString());
        if (!trade.sessionId || trade.restored && trade.resumption !== 'ready') fail('UNAUTHORIZED');
        await this.#fundingAcceptance(trade.sessionId, intent.binding.tradeId); this.#guard(epoch);
        if (r.asset.kind === 'erc20') {
          const state = await this.#tokenState(r); this.#guard(epoch);
          if (intent.action === 'fund' ? !erc20FundingReady(r.amountBaseUnits, state) :
              nextErc20Approval(r.amountBaseUnits, state) !== this.#approvalAmount(r, (JSON.parse(intent.preparedRequest) as Record<string, unknown>).data)) fail('UNAUTHORIZED');
        } else if (intent.action === 'approve') fail('UNAUTHORIZED');
      } else if (intent.action === 'withdraw') {
        if (intent.expectedEscrowState !== 'released' && intent.expectedEscrowState !== 'refunded') fail('UNAUTHORIZED');
        const fixedRecipient = intent.expectedEscrowState === 'released' ? r.buyer : r.seller;
        const credit = await this.#native!.credit(bindingOf(r), fixedRecipient, r.asset.address ?? ZERO, this.#operation.signal); this.#guard(epoch);
        if (!credit.ok || BigInt(credit.value.aggregateCredit) <= 0n) fail('UNAUTHORIZED');
      } else if (intent.action === 'refund' && time < BigInt(r.escrowExpirySeconds) || intent.action === 'release' && time >= BigInt(r.escrowExpirySeconds)) fail('EXPIRED');
      return { ok: true, value: undefined };
    } catch (error) { return this.#preflightFailure(error); }
  }
  async #tokenState(reviewed: ReviewedEvmTerms, escrowAnchor?: LiveAnchor): Promise<Erc20FundingState> {
    if (reviewed.asset.kind !== 'erc20') fail('UNSUPPORTED_ASSET');
    const epoch = this.#epoch, anchor = escrowAnchor ?? value(await this.#native!.validateLive(reviewed.network.id, reviewed.deployment.id, this.#operation.signal)); this.#guard(epoch);
    return readErc20FundingState({ anchor, genesisHash: this.#config.network.genesisHash, token: reviewed.asset.address!, seller: reviewed.seller,
      spender: reviewed.deployment.address, signal: this.#operation.signal, assertCurrent: () => this.#guard(epoch),
      request: async request => { const send = this.#provider.request; this.#guard(epoch); const output = await send.call(this.#provider, request); this.#guard(epoch); return output; } });
  }
  async #checkReceipt(id: string, hash: string): Promise<void> {
    const epoch = this.#epoch, trade = this.#trades.get(id);
    if (!trade) return fail('TRADE_NOT_FOUND');
    trade.settlement = null;
    const state = trade.state, reviewed = trade.reviewed, observed = trade.observedAnchor, signal = this.#operation.signal;
    const eligible = () => {
      const now = this.#now();
      return trade.observedAt !== null && now >= trade.observedAt && now - trade.observedAt < 60_000 &&
        this.#intents.every(intent => {
          if (intent.binding.tradeId !== id) return true;
          if (pending(intent) || !this.#journal!.isTerminalVerified(intent.intentId)) return false;
          if (intent.state !== 'finalized' || intent.action !== (state === 'released' ? 'release' : 'refund')) return true;
          return intent.submission.chain === 'evm' && (intent.submission.hash === null || intent.submission.hash === hash);
        });
    };
    if (!observed || !eligible()) return fail('RECEIPT_UNVERIFIED');
    if (state !== 'released' && state !== 'refunded') return fail('INVALID_INPUT');
    const { seller, buyer, asset: token, amountBaseUnits: amount } = expectedOf(reviewed);
    const escrow = reviewed.deployment.address, released = state === 'released';
    const { to, data } = (released ? buildRelease : buildRefund)(escrow, id);
    const creditData = buildPendingWithdrawals(escrow, released ? buyer : seller, token).data;
    const proof = await this.#native!.settlement(bindingOf(reviewed), expectedOf(reviewed),
      { hash, state, to, data, creditData, observed, previous: trade.checkedReceipt?.anchor ?? observed }, signal);
    this.#guard(epoch);
    if (!proof.ok || !eligible() || signal.aborted || observed !== trade.observedAnchor) return fail('RECEIPT_UNVERIFIED');
    try {
      const view = settlementView({ id, state, escrow, seller, buyer, token, amount }, proof.value, trade.checkedReceipt?.view);
      trade.checkedReceipt = { anchor: proof.value.anchor, view };
      trade.settlement = view;
    } catch { fail('RECEIPT_UNVERIFIED'); }
  }
  async #verifyWithdrawal(trade: Trade, hash: string, state: 'released' | 'refunded'): Promise<LocalnetWithdrawalReceipt | null> {
    const epoch = this.#epoch, reviewed = trade.reviewed, signal = this.#operation.signal;
    const recipient = state === 'released' ? reviewed.buyer : reviewed.seller;
    const token = reviewed.asset.address ?? ZERO;
    const proof = await this.#native!.withdrawal({
      networkId: reviewed.network.id,
      deploymentId: reviewed.deployment.id,
      hash,
      recipient,
      token,
    }, signal);
    this.#guard(epoch);
    if (!proof.ok || signal.aborted) return null;
    return Object.freeze({
      recipient: proof.value.recipient,
      caller: proof.value.caller,
      asset: proof.value.token,
      withdrawnAmount: proof.value.amount,
      withdrawalBlock: proof.value.height,
      withdrawalTxHash: proof.value.transactionHash,
      executionGasFeeWei: proof.value.feeWei,
      finality: 'finalized' as const,
    });
  }
  async #checkWithdrawal(id: string, hash: string): Promise<void> {
    const epoch = this.#epoch, trade = this.#trades.get(id);
    if (!trade) return fail('TRADE_NOT_FOUND');
    trade.withdrawalReceipt = null;
    const state = trade.state, observed = trade.observedAnchor, signal = this.#operation.signal;
    const now = this.#now();
    const fresh = trade.observedAt !== null && now >= trade.observedAt && now - trade.observedAt < 60_000;
    if (!observed || !fresh || !this.#intentsSettled(id)) return fail('RECEIPT_UNVERIFIED');
    if (state !== 'released' && state !== 'refunded') return fail('INVALID_INPUT');
    const verified = await this.#verifyWithdrawal(trade, hash, state);
    this.#guard(epoch);
    if (!verified || signal.aborted || observed !== trade.observedAnchor) return fail('RECEIPT_UNVERIFIED');
    trade.withdrawalReceipt = verified;
  }
  /** The encrypted checkpoint is written only after both statements completed admission. Unlike unfunded
   * resumption, reading this history grants no signature authority and does not renew an acceptance deadline. */
  async #requireBuyerHistory(id: string, trade: Trade, guard: () => void): Promise<void> {
    const recordId = await this.#historyId(id); guard();
    const record = value(await this.#vault.read(this.#session!.sessionId, recordId)); guard();
    if (record?.kind !== 'preference' || record.schemaVersion !== 1) fail('ACCEPTANCE_REQUIRED');
    const bytes = decodeBase64url(record.payload, 1, MAX_PAYLOAD_BYTES);
    try {
      const raw = fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), ['format', 'tradeId', 'checkpoint']);
      const checkpoint = parseExchangeCheckpoint(raw.checkpoint), session = checkpoint?.session;
      if (raw.format !== HISTORY_FORMAT || raw.tradeId !== id || !checkpoint || !session || session.role !== 'buyer' ||
          session.buyer !== this.#publicKey || session.seller !== trade.counterparty || session.orderId !== trade.reviewed.orderId ||
          session.buyerAddress !== trade.reviewed.buyer || session.adAsset !== trade.reviewed.asset.id ||
          session.adNetwork !== trade.reviewed.network.id || session.adCurrency !== trade.reviewed.agreement.fiatCurrency ||
          BigInt(session.adMin) > BigInt(trade.reviewed.amountBaseUnits) || BigInt(session.adMax) < BigInt(trade.reviewed.amountBaseUnits) ||
          trade.sessionId !== null && session.id !== trade.sessionId) fail('ACCEPTANCE_REQUIRED');
      // Authenticate both stored senders and match the exact inner agreement. Outer wrap signatures alone
      // do not bind the terms. This is previously admitted local history, never a new peer authorization.
      for (const item of checkpoint.history) {
        const { rumor } = await unwrapGiftWrap(item.wrap, this.#secret!, this.#messaging, { now: this.#seconds(),
          rumorLimits: { maxContentBytes: MAX_ENVELOPE_BYTES, maxTags: 4, maxTagItems: 2, maxTagItemBytes: 256,
            maxJsonBytes: MAX_RUMOR_JSON_BYTES, allowedKinds: [KIND_PRIVATE_DIRECT_MESSAGE] } });
        guard();
        const env = parseEnvelopeV2(rumor.content), offer = item.type === 'terms-offer', role = offer ? 'seller' : 'buyer';
        if (!env || env.type !== item.type || env.sender !== rumor.pubkey || env.termsHash !== id ||
            !checkpointMatchesRequest(session, env.nonce) || env.ad !== session.ad || env.orderId !== session.orderId || env.sender !== session[role] ||
            env.recipient !== (offer ? session.buyer : session.seller) || JSON.stringify(rumor.tags) !== JSON.stringify(checkpointEnvelopeTags(session, env))) fail('INTEGRITY_FAILURE');
        const binding = env.body.acceptance.binding;
        if (binding.termsHash !== id || binding.role !== role || binding.account !== trade.reviewed[role] ||
            binding.ownMessagingKey !== env.sender || binding.counterpartyMessagingKey !== env.recipient ||
            BigInt(item.admittedAtSeconds) >= BigInt(binding.notAfterSeconds) ||
            BigInt(item.admittedAtSeconds) >= BigInt(trade.reviewed.acceptBeforeSeconds) ||
            BigInt(item.admittedAtSeconds) >= BigInt(env.expiresAtSeconds)) fail('INTEGRITY_FAILURE');
        if ('terms' in env.body) {
          const offered = new TextEncoder().encode(env.body.terms);
          try {
            if (!offer || offered.length !== trade.bytes.length || offered.some((byte, index) => byte !== trade.bytes[index])) fail('INTEGRITY_FAILURE');
          } finally { offered.fill(0); }
        } else if (offer || env.body.revision !== trade.reviewed.revision) fail('INTEGRITY_FAILURE');
      }
    } finally { bytes.fill(0); }
  }
  /** G18 is a read-only display check. No wallet prompt, signature, send or durable payment authorization. */
  async #checkPayment(id: string, generation: number): Promise<LocalnetPayment> {
    const trade = this.#trades.get(id), wallet = this.#wallet, epoch = this.#epoch, signal = this.#operation.signal;
    if (!trade || !wallet || !this.#canCheckPayment(id, trade)) fail('UNAUTHORIZED');
    const startedAtMs = this.#now(), monotonicStartedAtMs = performance.timeOrigin + this.#mono();
    const guard = () => {
      this.#guard(epoch);
      if (signal.aborted || generation !== this.#paymentGeneration || this.#wallet !== wallet ||
          this.#adapter.inspect() !== wallet || this.#inbox.length || this.#trades.get(id) !== trade) fail('CANCELLED');
    };
    const request = async (args: { readonly method: string; readonly params?: readonly unknown[] }) => {
      guard(); const result = await this.#provider.request(args); guard(); return result;
    };
    const checkBuyer = async () => {
      const accounts = await request({ method: 'eth_accounts' });
      const first = Array.isArray(accounts) ? Object.getOwnPropertyDescriptor(accounts, '0')?.value : null;
      if (typeof first !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(first) || first.toLowerCase() !== wallet.account) fail('UNAUTHORIZED');
      if (await request({ method: 'eth_chainId' }) !== '0x7a69') fail('WRONG_CHAIN');
    };
    await this.#requireBuyerHistory(id, trade, guard); guard();
    const reviewed = value(await reviewTermsBytes(this.#config.registry, trade.bytes)); guard();
    const display = checkDisplayText(reviewed.agreement.paymentInstructions);
    if (!display.ok || !display.text.trim()) fail('UNSAFE_PAYMENT_TEXT');
    if (!this.#supported(reviewed) || reviewed.unsupportedCapabilities.length || idOf(reviewed) !== id || reviewed.buyer !== wallet.account) fail('INTEGRITY_FAILURE');
    await checkBuyer(); guard();
    const binding = bindingOf(reviewed);
    const gate = value(createEvmPaymentPreflight({ registry: this.#config.registry, binding, terms: evmTermsFromReviewed(reviewed),
      request, monotonicNow: this.#mono }));
    try {
      const checked = value(await gate.read(signal)); guard();
      if (checked.decision !== 'allow-guidance') fail(checked.reason === 'near-expiry' ? 'PAYMENT_WINDOW_CLOSED' : 'PAYMENT_UNVERIFIED');
      // Rejoin the actual finalized escrow and journal after the latest-head veto. A different anchor needs a new check.
      await this.#observe(trade); guard();
      this.#intents = value(await this.#journal!.list(signal)); guard();
      await checkBuyer(); guard();
      value(await this.#vault.assertFresh(this.#session!.sessionId, signal)); guard();
      const current = value(gate.view());
      if (!this.#canCheckPayment(id, trade) || current.decision !== 'allow-guidance' || current.reason !== 'ok' ||
          current.termsHash !== id || current.binding.tradeId !== id || current.binding.networkId !== binding.networkId ||
          current.binding.deploymentId !== binding.deploymentId || current.finalizedAnchor !== trade.observedAnchor?.hash ||
          current.finalizedAnchor !== checked.finalizedAnchor || current.expiry !== reviewed.escrowExpirySeconds ||
          BigInt(current.checkedChainTime) < BigInt(trade.observedAnchor.timestampSeconds)) fail('PAYMENT_UNVERIFIED');
      const lifetimeMs = paymentLifetimeMs(current.expiry, current.checkedChainTime, startedAtMs);
      const payment = { termsHash: id, instructions: display.text, mixedScript: display.mixedScript, startedAtMs, monotonicStartedAtMs, lifetimeMs };
      if (!paymentRemainingMs(payment, this.#now(), performance.timeOrigin + this.#mono())) fail('PAYMENT_WINDOW_CLOSED');
      return payment;
    } finally { gate.dispose(); }
  }
  /**
   * Display only, for a settled trade: what the escrow still records for the party this trade paid. Needs no transaction hash,
   * so a buyer sees a deferred release too. The amount covers every trade of that recipient in this asset. Any failure, or a
   * block older than the settled escrow read, leaves it unknown. It never reads as zero and never vetoes the observation.
   */
  async #recipientCredit({ reviewed }: Trade, state: 'released' | 'refunded', settled: LiveAnchor): Promise<LocalnetTradeView['recipientCredit']> {
    const epoch = this.#epoch, signal = this.#operation.signal, { seller, buyer, asset } = expectedOf(reviewed);
    const recipient = state === 'released' ? buyer : seller;
    const read = await this.#native!.credit(bindingOf(reviewed), recipient, asset, signal); this.#guard(epoch);
    if (!read.ok || signal.aborted) return 'unavailable';
    const { anchor, assetId, aggregateCredit } = read.value;
    if (assetId !== reviewed.asset.id || BigInt(anchor.height) < BigInt(settled.height) ||
        anchor.height === settled.height && anchor.hash !== settled.hash) return 'unavailable';
    return { recipient, assetId, amountBaseUnits: aggregateCredit, observedBlock: anchor.height };
  }
  async #observe(trade: Trade): Promise<void> {
    trade.settlement = null; trade.recipientCredit = null; trade.withdrawalReceipt = null;
    delete trade.observedAnchor; trade.observedAt = null; trade.chainTimestamp = null; trade.tokenState = null; trade.tokenReadError = false;
    const epoch = this.#epoch, read = value(await this.#native!.read(bindingOf(trade.reviewed), { generation: epoch, requestSequence: ++this.#sequence,
      signal: this.#operation.signal }, expectedOf(trade.reviewed))); this.#guard(epoch);
    // Once funded, allowances are irrelevant to release/refund and must not add a new veto to either exit.
    if (trade.reviewed.asset.kind === 'erc20' && read.escrow.state === 'absent') {
      try { trade.tokenState = await this.#tokenState(trade.reviewed, read.anchor); this.#guard(epoch); }
      catch (error) {
        // Failure of this unfunded trade's token guidance cannot hide another trade's funded exit on refresh/unlock.
        // The escrow anchor was validated above, outside this fallback. Final identity checks and vault invalidation
        // still propagate; malformed/unavailable token guidance keeps only this trade's approval/funding disabled.
        this.#guard(epoch);
        if (error instanceof LocalnetFailure && !['INTEGRITY_FAILURE', 'UNAVAILABLE', 'TIMEOUT'].includes(error.code)) throw error;
        trade.tokenReadError = true;
      }
    }
    if (trade.role === 'buyer') {
      // A later endpoint cannot erase a terminal observation or roll back the finalized funding used for guidance.
      const previous = trade.paymentAnchor;
      if (read.escrow.state === 'released' || read.escrow.state === 'refunded' || previous && (BigInt(read.anchor.height) < BigInt(previous.height) ||
          BigInt(read.anchor.timestampSeconds) < BigInt(previous.timestampSeconds) ||
          read.anchor.height === previous.height && (read.anchor.hash !== previous.hash ||
            read.anchor.timestampSeconds !== previous.timestampSeconds || read.escrow.state !== trade.state) ||
          trade.state === 'funded' && read.escrow.state === 'absent')) trade.paymentConflict = true;
      trade.paymentAnchor = read.anchor;
    }
    trade.observedAnchor = read.anchor; trade.state = read.escrow.state; trade.observedAt = read.observation.observedAt; trade.chainTimestamp = read.anchor.timestampSeconds;
    if (read.escrow.state === 'funded' || read.escrow.state === 'released' || read.escrow.state === 'refunded') {
      this.#recordFunding(trade, read.escrow.state, 'finalized', read.anchor);
    }
    if (read.escrow.state === 'released' || read.escrow.state === 'refunded') {
      const credit = await this.#recipientCredit(trade, read.escrow.state, read.anchor); this.#guard(epoch);
      if (trade.observedAnchor === read.anchor) {
        trade.recipientCredit = credit;
        if (credit !== null && credit !== 'unavailable') {
          const prev = trade.lastCredit;
          if (prev && BigInt(credit.observedBlock) > BigInt(prev.observedBlock) && prev.amountBaseUnits !== credit.amountBaseUnits) {
            trade.priorCreditOf = prev.amountBaseUnits;
          }
          if (!prev || BigInt(credit.observedBlock) >= BigInt(prev.observedBlock)) {
            trade.lastCredit = { amountBaseUnits: credit.amountBaseUnits, observedBlock: credit.observedBlock };
          }
        }
        const tradeId = idOf(trade.reviewed);
        const finalizedWithdraw = [...this.#intents].reverse().find(
          intent => intent.binding.tradeId === tradeId && intent.action === 'withdraw' && intent.state === 'finalized' &&
            intent.submission.chain === 'evm' && intent.submission.hash !== null,
        );
        if (finalizedWithdraw && finalizedWithdraw.submission.chain === 'evm' && finalizedWithdraw.submission.hash !== null) {
          const verified = await this.#verifyWithdrawal(trade, finalizedWithdraw.submission.hash, read.escrow.state); this.#guard(epoch);
          if (trade.observedAnchor === read.anchor) trade.withdrawalReceipt = verified;
        }
      }
    }
  }
  async #displayAcceptance(trade: Trade): Promise<void> {
    const epoch = this.#epoch;
    const status = value(await this.#exchange!.acceptanceStatus(trade.sessionId!, 'display', this.#operation.signal)); this.#guard(epoch);
    trade.acceptance = status.termsHash === idOf(trade.reviewed) ? status.state : 'invalid';
  }
  /** One latest-block read for the hold and chain-clock notes. A failure only leaves them out. */
  async #readHead(): Promise<void> {
    const epoch = this.#epoch, signal = this.#operation.signal;
    let head: LatestHead | null = null;
    try { head = latestHead(await this.#provider.request({ method: 'eth_getBlockByNumber', params: ['latest', false] }), this.#seconds()); }
    catch { /* No note without a reading. */ }
    this.#guard(epoch); this.#head = signal.aborted ? null : head;
  }
  async #refresh(): Promise<void> {
    for (const trade of this.#trades.values()) { trade.settlement = null; trade.recipientCredit = null; trade.withdrawalReceipt = null; }
    const epoch = this.#epoch; this.#guard(epoch);
    const pruneNowMs = this.#now();
    this.#deliveryTracker?.pruneExpired(pruneNowMs);
    this.#retransmit?.pruneExpired(pruneNowMs);
    const pruneNowSeconds = Math.floor(pruneNowMs / 1000);
    for (const [id, entry] of this.#chatDelivery) {
      if (pruneNowSeconds >= entry.expiresAtSeconds && !this.#deliveryTracker?.getMessage(id, pruneNowMs).ok) {
        this.#chatDelivery.delete(id);
      }
    }
    const intents = value(await this.#journal!.list(this.#operation.signal)); this.#guard(epoch);
    const signal = this.#operation.signal;
    /** Null when this one record cannot be classified. Whatever ends the session, the wallet or the chain still ends the refresh. */
    const reconcile = async (intentId: string): Promise<EvmReconciliation | null> => {
      const result = await this.#life!.reconcile(intentId, signal); this.#guard(epoch);
      if (result.ok) { this.#unresolved.delete(intentId); return result.value; }
      if (signal.aborted) fail('CANCELLED');
      if (['LOCKED', 'CANCELLED', 'WRONG_CHAIN'].includes(result.error.code)) fail(result.error.code);
      this.#unresolved.add(intentId); return null;
    };
    for (const intent of intents) {
      if (!this.#trades.has(intent.binding.tradeId)) continue;
      const reconciled = await reconcile(intent.intentId);
      // An abandoned preparation first loses its imported label, then receives the native nonce classification.
      // Bound this catch-up to one additional read; neither pass can resend or waive the canonical block lease.
      if (intent.state === 'prepared' && reconciled?.intent.state === 'reorged') await reconcile(intent.intentId);
    }
    this.#intents = value(await this.#journal!.list(this.#operation.signal));
    this.#syncSessions();
    // G20: finish all native observations before reading optional, locally stored chat proofs.
    for (const trade of this.#trades.values()) { await this.#observe(trade); this.#guard(epoch); }
    if (this.#trades.size) await this.#readHead();
    for (const trade of this.#trades.values()) {
      if (trade.sessionId) { await this.#displayAcceptance(trade); this.#guard(epoch); }
    }
    // Chat loads run in their own lanes. Only a lane that was idle is given a moment, so a stalled one is waited for at most once.
    const loads = [...this.#trades.values()].flatMap(trade => {
      trade.lane.reload = true;
      return trade.lane.pump || trade.lane.current ? [] : [this.#pumpChat(trade)];
    });
    if (loads.length) { await this.#within(Promise.all(loads), CHAT.showMs); this.#guard(epoch); }
  }
  #chatLive(trade: Trade, epoch: number): boolean { return this.#current(epoch) && this.#trades.get(idOf(trade.reviewed)) === trade; }
  /** One append of a chat lane, while no command, protocol message or journal write is in progress. */
  async #append<T>(lane: ChatLane, write: () => Promise<T>): Promise<T> {
    const operation = lane.current; if (!operation) return fail('CANCELLED');
    operation.waiting = true;
    try {
      await this.#when(() => {
        if (operation.abandoned) return true;
        if (this.#busy || this.#draining || this.#journalOps > 0 || this.#appending) return false;
        this.#appending = true; operation.appending = true; return true;
      });
    } finally { operation.waiting = false; }
    if (!operation.appending) return fail('CANCELLED');
    try { return await write(); }
    finally { this.#appending = false; this.#wake(); void this.#drain(); }
  }
  /**
   * Run one chat operation after the previous one of this trade settled. An operation that outlasts `stallMs` keeps its place, so
   * nothing is reordered or lost, but its trade shows chat as unavailable until it settles. Callers bound their own wait.
   */
  #chatOperation<T>(trade: Trade, epoch: number, own: NonNullable<ChatLane['current']>, work: () => Promise<CoreResult<T>>): Promise<CoreResult<T> | null> {
    const { lane } = trade;
    const run = lane.tail.then(async (): Promise<CoreResult<T> | null> => {
      if (own.abandoned || !this.#chatLive(trade, epoch)) return null;
      lane.current = own;
      const watch = (): void => {
        lane.timer = setTimeout(() => {
          if (lane.current !== own || !this.#chatLive(trade, epoch)) return;
          if (own.waiting) { watch(); return; } // a long command holds the append back; the chat service itself is fine
          lane.stalled = true; trade.messages = null; this.#emit();
        }, CHAT.stallMs);
      };
      watch();
      try { return await work(); }
      catch { return { ok: false, error: createCoreError('UNAVAILABLE', { operationId: createOperationId(), readOnly: false }) }; }
      finally {
        lane.current = null; clearTimeout(lane.timer); lane.timer = undefined;
        if (lane.stalled) { lane.stalled = false; lane.reload = true; }
      }
    });
    lane.tail = run.then(() => undefined);
    return run.then(result => {
      // The lease is gone although no revocation arrived here: fail closed like every other vault user.
      if (result && !result.ok && result.error.code === 'LOCKED' && this.#chatLive(trade, epoch)) { this.#drop(); this.#emit(); }
      return result;
    });
  }
  /** Apply the queued wraps of one trade in order, then show its history. Single-flight. Never rejects and never sets an error. */
  #pumpChat(trade: Trade): Promise<void> {
    const { lane } = trade, epoch = this.#epoch;
    const operation = () => ({ abandoned: false, appending: false, waiting: false });
    return lane.pump ??= (async () => {
      await Promise.resolve();
      while (this.#chatLive(trade, epoch) && (lane.queue.length || lane.reload)) {
        const event = lane.queue[0];
        if (event) {
          const received = await this.#chatOperation(trade, epoch, operation(), () => trade.chat.receive(event, this.#secret!));
          if (!received || !this.#chatLive(trade, epoch)) return; // not settled: after the next unlock the relay replays it
          lane.queue.shift(); this.#chatQueued.delete(event.id); this.#settle(event.id);
          if (received.ok) lane.reload = true;
          else if (received.error.code === 'UNAVAILABLE' || received.error.code === 'CANCELLED') this.#lost = true;
          continue;
        }
        lane.reload = false;
        const history = await this.#chatOperation(trade, epoch, operation(), () => trade.chat.list(this.#secret!));
        if (!history || !this.#chatLive(trade, epoch)) return;
        this.#showChat(trade, history); this.#emit();
      }
    })().catch(() => { trade.messages = null; }).finally(() => { lane.pump = null; });
  }
  /** Null means unavailable: damaged, unsupported and failed histories read the same, and none of them is an error of the trade. */
  #showChat(trade: Trade, history: CoreResult<HistoryView>): void {
    trade.messages = !history.ok ? null
      : history.value.messages.map(item => ({ id: item.message.messageId, direction: item.direction, text: item.message.body, createdAt: item.message.createdAt }));
  }
  /**
   * Hand a wrap that is no protocol message to the lane of the trade it names. The tags only choose the lane: the trade's chat
   * service authenticates the whole wrap again. True when a lane now owns it, or was full and leaves it to a relay replay.
   */
  async #routeChat(event: NostrEvent): Promise<boolean> {
    const epoch = this.#epoch;
    const opened = await unwrapGiftWrap(event, this.#secret!, this.#messaging, { now: this.#seconds(),
      rumorLimits: { maxContentBytes: MAX_MESSAGE_BYTES, maxTags: 3, maxTagItems: 2, maxTagItemBytes: 64,
        maxJsonBytes: MAX_RUMOR_JSON_BYTES, allowedKinds: [KIND_PRIVATE_DIRECT_MESSAGE] } }).catch(() => null);
    this.#guard(epoch);
    const id = opened?.rumor.tags.find(tag => tag[0] === 'trade')?.[1], trade = id === undefined ? undefined : this.#trades.get(id);
    if (!opened || !trade || opened.rumor.pubkey !== trade.counterparty) return false;
    if (trade.lane.queue.length >= CHAT.maxQueued) { this.#chatMissed = true; return true; }
    trade.lane.queue.push(event); this.#chatQueued.add(event.id); void this.#pumpChat(trade);
    return true;
  }
  /** Save one message in its lane, publish it once, and show it. The wait is bounded; nothing is published after it ended. */
  async #sendChat(tradeId: string, text: string): Promise<void> {
    const trade = this.#trades.get(tradeId); if (!trade) fail('TRADE_NOT_FOUND'); const epoch = this.#epoch;
    if (trade.lane.stalled) fail('CHAT_UNAVAILABLE');
    const messageId = random(16), deadline = performance.now() + CHAT.sendMs, own = { abandoned: false, appending: false, waiting: false };
    const bytes = value(encodeMessage({ format: 'p2p-offramp-message', version: 1, binding: bindingOf(trade.reviewed), termsHash: tradeId,
      messageId, sender: this.#publicKey!, recipient: trade.counterparty, kind: 'text', createdAt: this.#now(), body: text }));
    const saving = this.#chatOperation(trade, epoch, own, () => trade.chat.send(bytes, this.#secret!)).finally(() => { bytes.fill(0); });
    const result = await this.#within(saving, CHAT.sendMs); this.#guard(epoch);
    if (!result) {
      // Before its append starts the message can still be withdrawn for certain. Afterwards it may be saved: say so, publish nothing.
      if (!own.appending) { own.abandoned = true; this.#wake(); fail('CHAT_UNAVAILABLE'); }
      void saving.then(late => {
        if (!late?.ok || !this.#chatLive(trade, epoch)) return;
        this.#trackChat(tradeId, messageId, late.value.recipientWrap, this.#unknownOutcome(late.value.recipientWrap));
        trade.lane.reload = true; void this.#pumpChat(trade);
      });
      fail('CHAT_DELIVERY_UNKNOWN');
    }
    if (!result.ok && result.error.code === 'LIMIT_EXCEEDED' && this.#chatFull(trade)) fail('CHAT_HISTORY_FULL');
    const { recipientWrap } = value(result);
    // A command that is running may need the only publish slot. Without one in time the message stays saved, for an explicit resend.
    const free = await this.#when(() => !this.#busy || !this.#current(epoch), Math.max(1, deadline - performance.now())); this.#guard(epoch);
    let outcomes = this.#unknownOutcome(recipientWrap);
    if (free) {
      const publishing = this.#publishChat(recipientWrap);
      try { outcomes = await publishing; } catch (error) { if (!this.#current(epoch)) throw error; }
    }
    this.#trackChat(tradeId, messageId, recipientWrap, outcomes);
    if (this.#trades.get(tradeId) === trade) { trade.lane.reload = true; await this.#within(this.#pumpChat(trade), CHAT.showMs); this.#guard(epoch); }
    if (!outcomes.some(outcome => outcome.status === 'accepted')) fail('CHAT_DELIVERY_UNKNOWN');
  }
  #unknownOutcome(event: NostrEvent): readonly PublishResult[] {
    return [Object.freeze({ eventId: event.id, relayId: LOCALNET_RELAY_ENDPOINT.endpointId, status: 'unknown' as const })];
  }
  /** Chat publishes on the session, not on `#operation`: a wallet change does not concern a chat message. Locking closes the pool. */
  async #publishChat(event: NostrEvent): Promise<readonly PublishResult[]> {
    const epoch = this.#epoch, pool = this.#pool!;
    const run = (async () => {
      await pool.publishSlot(); this.#guard(epoch);
      const published = await pool.publish(event); this.#guard(epoch);
      return published.ok ? published.value : this.#unknownOutcome(event);
    })();
    const done = run.then(() => undefined, () => undefined);
    this.#chatPublishing = done;
    try { return await run; } finally { if (this.#chatPublishing === done) this.#chatPublishing = null; }
  }
  #trackChat(tradeId: string, messageId: string, recipientWrap: NostrEvent, outcomes: readonly PublishResult[]): void {
    const nowMs = this.#now(), ttlMs = MESSAGE_TTL_SECONDS * 1000, expiresAtMs = nowMs + ttlMs;
    this.#deliveryTracker!.pruneExpired(nowMs);
    this.#retransmit!.pruneExpired(nowMs);
    const input = {
      messageId,
      signedEventId: recipientWrap.id,
      relayIds: [LOCALNET_RELAY_ENDPOINT.endpointId],
      createdAtMs: nowMs,
      expiresAtMs,
      initialStatus: 'pending' as const,
    };
    let tracked = this.#deliveryTracker!.registerMessage(input);
    if (!tracked.ok && this.#evictAcceptedChatSlot(nowMs)) tracked = this.#deliveryTracker!.registerMessage(input);
    if (!tracked.ok) return;
    this.#deliveryTracker!.recordBatchOutcomes(messageId, recipientWrap.id, this.#toTrackerOutcomes(outcomes), nowMs);
    if (!outcomes.some(outcome => outcome.status === 'accepted')) {
      this.#retransmit!.register({
        event: recipientWrap,
        category: 'chat-wrap',
        relayIds: [LOCALNET_RELAY_ENDPOINT.endpointId],
        registeredAtMs: nowMs,
        ttlMs,
        initialOutcomes: outcomes,
      });
    }
    this.#chatDelivery.set(messageId, { tradeId, messageId, eventId: recipientWrap.id, expiresAtSeconds: Math.floor(expiresAtMs / 1000) });
    if (this.#chatDelivery.size > 256) {
      const oldestKey = this.#chatDelivery.keys().next().value!;
      const oldest = this.#chatDelivery.get(oldestKey);
      this.#chatDelivery.delete(oldestKey);
      if (oldest) this.#retransmit?.remove(oldest.eventId);
      this.#deliveryTracker?.remove(oldestKey);
    }
  }
  async #retryChat({ tradeId, messageId }: Extract<LocalnetCommand, { type: 'chat.retry' }>): Promise<void> {
    if (this.#review) fail('REVIEW_PENDING');
    if (!this.#trades.has(tradeId)) fail('TRADE_NOT_FOUND');
    const epoch = this.#epoch;
    const tracked = this.#chatDelivery.get(messageId);
    if (!tracked || tracked.tradeId !== tradeId) fail('DELIVERY_RETRY_UNAVAILABLE');
    const nowMs = this.#now();
    const canRetry = this.#retransmit!.canRetry(tracked.eventId, nowMs);
    if (!canRetry.ok || !canRetry.value.eligible || canRetry.value.retriesRemaining < 1) {
      if (canRetry.ok && (canRetry.value.expired || canRetry.value.reason === 'already-accepted')) {
        this.#retransmit!.remove(tracked.eventId);
      }
      fail('DELIVERY_RETRY_UNAVAILABLE');
    }
    const auth = this.#deliveryTracker!.beginUserResend({
      messageId: tracked.messageId,
      signedEventId: tracked.eventId,
      userInitiated: true,
      nowMs,
    });
    if (!auth.ok) fail('DELIVERY_RETRY_UNAVAILABLE');
    const retried = await this.#retransmit!.triggerRetry(tracked.eventId, {
      manualTrigger: true,
      nowMs,
      expectedEventId: tracked.eventId,
      publish: async (immutableEvent: NostrEvent) => this.#publishChat(immutableEvent),
    });
    this.#guard(epoch);
    const observedAtMs = Math.max(nowMs, this.#now());
    if (!retried.ok) {
      this.#deliveryTracker!.recordBatchOutcomes(
        tracked.messageId,
        tracked.eventId,
        [{ relayId: LOCALNET_RELAY_ENDPOINT.endpointId, status: 'unknown', unknownReason: 'transport-aborted' }],
        observedAtMs,
      );
      if (retried.error === 'EXPIRED' || retried.error === 'ALREADY_ACCEPTED' || retried.error === 'NOT_FOUND') {
        this.#retransmit!.remove(tracked.eventId);
      }
      fail(retried.error === 'PUBLISH_FAILED' ? 'CHAT_DELIVERY_UNKNOWN' : 'DELIVERY_RETRY_UNAVAILABLE');
    }
    this.#deliveryTracker!.recordBatchOutcomes(
      tracked.messageId,
      tracked.eventId,
      this.#toTrackerOutcomes(retried.value.outcomes),
      observedAtMs,
    );
    if (!retried.value.outcomes.some(outcome => outcome.status === 'accepted')) fail('CHAT_DELIVERY_UNKNOWN');
    this.#retransmit!.remove(tracked.eventId);
  }
  /** Attribute a refused offer to the negotiation it answers. Only its authenticated seller can cause a notice, and no peer text is kept. */
  async #noteRefusedOffer(event: NostrEvent, code: LocalnetOfferRefusal): Promise<void> {
    const epoch = this.#epoch;
    const opened = await unwrapGiftWrap(event, this.#secret!, this.#messaging, { now: this.#seconds(),
      rumorLimits: { maxContentBytes: MAX_ENVELOPE_BYTES, maxTags: 4, maxTagItems: 2, maxTagItemBytes: 256,
        maxJsonBytes: MAX_RUMOR_JSON_BYTES, allowedKinds: [KIND_PRIVATE_DIRECT_MESSAGE] } }).catch(() => null);
    this.#guard(epoch);
    const env = opened && parseEnvelopeV2(opened.rumor.content);
    if (!env || env.type !== 'terms-offer') return;
    for (const id of this.#sessionIds) {
      const session = this.#exchange!.session(id);
      if (session?.role === 'buyer' && session.state === 'taken' && session.ad === env.ad && session.requestId === env.nonce &&
          session.seller === opened.rumor.pubkey) this.#refusedOffers.set(id, code);
    }
  }
  async #drain(): Promise<void> {
    if (this.#busy || this.#draining || this.#appending || this.#journalOps || this.#journalWaiting || !this.#inbox.length || !this.#current()) return;
    this.#draining = true; const epoch = this.#epoch;
    try {
      this.#emit();
      while (this.#inbox.length && this.#current(epoch) && !this.#busy && !this.#journalWaiting) {
        const event = this.#inbox.shift()!; this.#receiving = event.id;
        const result = await this.#exchange!.receive(event, this.#secret!); this.#guard(epoch);
        if (!result.ok && RETRYABLE.includes(result.code)) {
          if (result.reason === 'stale-block') this.#error = 'STALE_BLOCK';
          this.#keep(event, result.code); this.#emit(); continue;
        }
        // Chat leaves the protocol queue here: its lane settles the wrap, however long that takes.
        if (!result.ok && result.code !== 'DUPLICATE' && !OFFER_REFUSALS.includes(result.code) && await this.#routeChat(event)) continue;
        // While an earlier message is outstanding, leave a dependent one to the replay instead of finishing it.
        if (result.ok || !ORDER_DEPENDENT.includes(result.code) || !this.#kept.size && !this.#missed) this.#settle(event.id);
        if (result.ok && !('own' in result.value)) {
          const { sessionId, type } = result.value;
          if (type === 'take-request') this.#syncSessions(sessionId);
          else this.#sessionIds.add(sessionId);
          const ended = type === 'cancel' || type === 'terms-reject';
          const session = this.#exchange!.session(sessionId);
          // At capacity the terms stay in this session's negotiation, so later messages still arrive and they can be accepted once a slot is free.
          if (!ended && session?.terms && this.#atCapacity(session.terms.hash)) this.#error = 'LIMIT_EXCEEDED';
          else if (!ended) { await this.#saveSession(sessionId); this.#guard(epoch); }
          const trade = session?.terms ? this.#trades.get(session.terms.hash) : undefined;
          if (ended) this.#recordEnd(sessionId, trade);
          else if (trade?.sessionId === sessionId) { await this.#displayAcceptance(trade); this.#guard(epoch); }
          if (trade) await this.#observe(trade);
        } else if (!result.ok && result.code !== 'DUPLICATE') {
          if (OFFER_REFUSALS.includes(result.code)) await this.#noteRefusedOffer(event, result.code as LocalnetOfferRefusal);
        }
        this.#emit();
      }
    } catch (error) { if (this.#current(epoch)) { this.#error = error instanceof LocalnetFailure ? error.code : 'UNAVAILABLE'; this.#emit(); } }
    finally {
      this.#draining = false; this.#receiving = null; this.#emit(); this.#wake();
      if (this.#wraps && this.#current(epoch) && (this.#kept.size || this.#missed || this.#chatMissed)) this.#resync(this.#wraps);
    }
  }
}
