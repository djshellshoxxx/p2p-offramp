/** Purpose-bound localnet Worker messages. No raw vault read, secret export or generic wallet command exists. */
import type { BackupVerificationReceipt } from '../../../../packages/schemas/index.ts';
import type { Eip1193Provider } from '../../../../packages/wallet/localnet.ts';
import type { StoragePersistenceSnapshot } from '../runtime/storage-persistence.ts';

export type LocalnetAction = 'offer' | 'accept' | 'approve' | 'fund' | 'release' | 'refund' | 'withdraw';
export interface ManualRiskDisclosure {
  readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly disclosureVersion: 'manual-v1';
}
export interface ManualRiskAcknowledgement extends ManualRiskDisclosure {
  readonly sellerWithholdingAcknowledged: true;
  readonly railReversibilityAcknowledged: true;
  readonly deadlineRiskAcknowledged: true;
}
export type LocalnetCommand =
  | { readonly type: 'status' | 'profile.lock' | 'wallet.connect' | 'refresh' | 'review.cancel' | 'backup.export' }
  | { readonly type: 'profile.create'; readonly passphrase: string }
  | { readonly type: 'profile.unlock'; readonly profileId: string; readonly passphrase: string }
  | { readonly type: 'backup.exportLocked'; readonly profileId: string; readonly uncheckedAcknowledged: true }
  | { readonly type: 'backup.verify'; readonly profileId: string; readonly bytes: Uint8Array; readonly passphrase: string }
  | { readonly type: 'profile.adoptRestored'; readonly profileId: string; readonly sourceProfileId: string; readonly passphrase: string; readonly confirmed: true }
  | { readonly type: 'backup.restore'; readonly bytes: Uint8Array; readonly sourcePassphrase: string; readonly destinationPassphrase: string }
  | { readonly type: 'ad.publish'; readonly assetId: string; readonly amountBaseUnits: string; readonly currency: string; readonly sourceAdKey?: string }
  | { readonly type: 'ad.take'; readonly adKey: string }
  | { readonly type: 'ad.withdraw'; readonly adKey: string; readonly eventId: string }
  | { readonly type: 'session.select'; readonly sessionId: string }
  | { readonly type: 'session.cancel' | 'session.reject'; readonly sessionId: string; readonly endId: string; readonly tradeId: string | null }
  /** Republishes the identical, already signed envelope of one unacknowledged message. Never signs, rebuilds or repeats itself. */
  | { readonly type: 'delivery.retry'; readonly sessionId: string; readonly rumorId: string }
  | { readonly type: 'receipt.check'; readonly tradeId: string; readonly hash: string }
  | { readonly type: 'withdrawal.check'; readonly tradeId: string; readonly hash: string }
  | { readonly type: 'approval.recover'; readonly tradeId: string; readonly intentId: string; readonly hash: string }
  | { readonly type: 'trade.resume'; readonly tradeId: string }
  | { readonly type: 'payment.check'; readonly tradeId: string }
  /** Permanently deletes this profile's record of one finished trade. The Worker re-checks chain state itself. */
  | { readonly type: 'trade.archive'; readonly tradeId: string; readonly confirmed: true }
  | { readonly type: 'review.prepare'; readonly action: 'offer'; readonly sessionId: string; readonly fiatMinorUnits: string;
      readonly fiatScale: number; readonly paymentInstructions: string; readonly acceptForSeconds?: number; readonly escrowForSeconds?: number }
  | { readonly type: 'review.prepare'; readonly action: 'accept'; readonly sessionId: string }
  | { readonly type: 'review.prepare'; readonly action: 'approve' | 'fund' | 'release' | 'refund' | 'withdraw'; readonly tradeId: string;
      /** Required only for release: the seller explicitly checked their bank account. Never inferred from chat. */
      readonly fiatReceiptConfirmed?: boolean }
  | { readonly type: 'review.confirm'; readonly reviewId: string; readonly manualRisk?: ManualRiskAcknowledgement }
  | { readonly type: 'chat.send'; readonly tradeId: string; readonly text: string }
  /** Republishes the identical, already signed gift wrap of one unacknowledged outbound chat message. Never re-signs or auto-retries. */
  | { readonly type: 'chat.retry'; readonly tradeId: string; readonly messageId: string }
  /** Persists strictly PII-redacted, SHA-256-committed local evidence state in the encrypted profile vault. Never grants settlement authority. */
  | { readonly type: 'evidence.save'; readonly tradeId: string; readonly stateJson: string }
  | { readonly type: 'evidence.clear'; readonly tradeId: string };

export interface LocalnetWalletRequest { readonly method: 'eth_signTypedData_v4' | 'eth_sendTransaction'; readonly params: readonly unknown[]; }
export interface LocalnetReview {
  readonly id: string; readonly action: LocalnetAction; readonly expiresAtMs: number;
  /** Always required for terms signatures. A legacy trade can renew missing consent during transaction review. */
  readonly manualRisk: ManualRiskDisclosure | null;
  /** Worker and document have different performance time origins. Compare timeOrigin + now() in each. */
  readonly monotonicExpiresAtMs: number;
  readonly fields: readonly { readonly label: string; readonly value: string }[];
  /** The exact, finite prompt sequence. The document bridge matches it byte for byte before each wallet request. */
  readonly walletRequests: readonly LocalnetWalletRequest[];
}
export interface LocalnetAdView {
  readonly key: string; readonly maker: string; readonly assetId: string; readonly amountBaseUnits: string;
  readonly currency: string; readonly expiresAtSeconds: string; readonly own: boolean;
  /** Current signed revision of this profile's localnet offer. A replacement uses the same key. */
  readonly withdrawEventId: string | null;
  /** Own listing only: true once a funded trade has consumed this listing so new take requests are refused. */
  readonly consumed?: boolean;
}
/** Fixed codes only: why this profile's own checks refused an offer from the seller of this negotiation. */
export type LocalnetOfferRefusal = 'REVIEW_FAILED' | 'AD_MISMATCH' | 'TERMS_MISMATCH' | 'EXPIRED';
export interface LocalnetSessionView {
  readonly id: string; readonly role: 'seller' | 'buyer'; readonly state: string;
  /** Current single UI selection; canonical seller intake pinning remains private to the exchange. */
  readonly selected: boolean;
  /** Bound to one explicit selection. Repeated takes can reuse a session ID. */
  readonly endId: string | null;
  readonly buyerAddress: string; readonly tradeId: string | null;
  /** Display only: the offer under negotiation, keyed as in `ads`. The rest is null once it is unlisted or no longer matches the terms. */
  readonly adKey: string; readonly assetId: string | null; readonly amountBaseUnits: string | null; readonly currency: string | null;
  /** True when the public listing moved to a newer version whose asset, amount, or currency no longer matches this unanswered request. */
  readonly adOutdated?: boolean;
  /** Buyer only, while no acceptable offer arrived. Memory only, never sent to the peer. */
  readonly refusedOffer: LocalnetOfferRefusal | null;
  /** The latest message of this negotiation that no relay acknowledged. Memory only: a lock or reload clears it. */
  readonly deliveryPending: { readonly rumorId: string; readonly retriesLeft: number } | null;
}
export interface LocalnetSettlement {
  readonly state: 'released' | 'refunded'; readonly recipient: string; readonly deferred: boolean;
  readonly hash: string; readonly payer: string; readonly feeWei: string; readonly block: string; readonly blockHash: string;
  readonly aggregateCredit: string; readonly observedBlock: string; readonly observedHash: string;
}
/** Independently verified `Withdrawn(recipient, caller, token, amount)` receipt for a deferred payout bucket. */
export interface LocalnetWithdrawalReceipt {
  readonly recipient: string; readonly caller: string; readonly asset: string; readonly withdrawnAmount: string;
  readonly withdrawalBlock: string; readonly withdrawalTxHash: string; readonly executionGasFeeWei: string;
  readonly finality: 'pending' | 'confirmed' | 'finalized';
}
/** The escrow's `pendingWithdrawals` for this recipient and asset, across every trade of the deployment. Never one trade's payout. */
export interface LocalnetRecipientCredit {
  readonly recipient: string; readonly assetId: string; readonly amountBaseUnits: string; readonly observedBlock: string;
}
/** Returned only in the result of a successful buyer check. Never stored or replayed by status snapshots. */
export interface LocalnetPayment {
  readonly termsHash: string; readonly instructions: string; readonly mixedScript: boolean;
  readonly startedAtMs: number; readonly monotonicStartedAtMs: number; readonly lifetimeMs: number;
}
export interface LocalnetTradeView {
  readonly settlement: LocalnetSettlement | null;
  /** Display only, for a finalized release or refund. `unavailable`: the read failed, so the credit is unknown and never zero. */
  readonly recipientCredit: LocalnetRecipientCredit | 'unavailable' | null;
  /** Verified `Withdrawn` receipt for this trade's fixed recipient and asset, if verified from a finalized withdraw intent or explicit check. */
  readonly withdrawalReceipt?: LocalnetWithdrawalReceipt | null;
  /** Earlier finalized aggregate `pendingWithdrawals` observation for this recipient/asset before a later change, if observed. */
  readonly priorCreditOf?: string | null;
  readonly id: string; readonly sessionId: string | null; readonly role: 'seller' | 'buyer'; readonly restored: boolean;
  readonly escrowAddress?: string;
  readonly seller: string; readonly buyer: string; readonly assetId: string; readonly amountBaseUnits: string;
  readonly fiatCurrency: string; readonly fiatMinorUnits: string; readonly fiatScale: number;
  readonly canCheckPayment: boolean; readonly payment: LocalnetPayment | null;
  readonly acceptBeforeSeconds: string; readonly escrowExpirySeconds: string;
  readonly peerAcceptance: string;
  /** Display only. Neither a peer signature nor evidence of fiat receipt. */
  readonly manualRiskAcknowledged: boolean;
  readonly resumption: 'not-required' | 'required' | 'ready' | 'unavailable' | 'blocked';
  readonly canResume: boolean;
  /** Display hint only: `trade.archive` repeats every check against finalized and latest state. */
  readonly canArchive: boolean;
  readonly chainState: 'absent' | 'funded' | 'released' | 'refunded' | null; readonly chainObservedAtMs: number | null;
  /** Display only: observation younger than the controller's 60 s action window, and the finalized anchor's timestamp. */
  readonly chainFresh: boolean; readonly chainTimeSeconds: string | null;
  /** Display only: device clock minus the latest block's timestamp at the last refresh. Chain time alone decides release and refund. */
  readonly chainLagSeconds: number | null;
  readonly intents: readonly { readonly id: string; readonly action: string; readonly state: string; readonly hash: string | null;
    readonly canRecoverApproval?: boolean;
    /** `state` reads as final but was not verified natively in this session. Never display or count it as settled. */
    readonly unsettled?: true;
    /** Display only, for a send without a hash or an unverified cancellation: the block that ends its hold, and the latest block at the last refresh. */
    readonly holdUntilBlock?: string; readonly latestBlock?: string | null }[];
  /** A transaction record of this trade could not be checked at the last refresh. Its actions stay closed; other trades are unaffected. */
  readonly recoveryUnresolved?: true;
  readonly chatUnavailable: boolean;
  /** The saved history holds its maximum, so further messages in either direction are refused. */
  readonly chatRefusal: 'CHAT_HISTORY_FULL' | null;
  readonly chat: readonly {
    readonly id: string;
    readonly direction: 'inbound' | 'outbound';
    readonly text: string;
    readonly createdAt: number;
    readonly deliveryState?: 'pending' | 'unknown' | 'accepted' | 'rejected' | 'expired';
    readonly retriesLeft?: number;
  }[];
  /** Strictly redacted, SHA-256-committed evidence JSON persisted inside the encrypted profile vault. Non-authoritative. */
  readonly evidenceJson?: string | null;
  readonly approval: { readonly token: string; readonly spender: string; readonly allowanceBaseUnits: string;
    readonly balanceBaseUnits: string; readonly settled: boolean; readonly nextAmountBaseUnits: string | null } | null;
  readonly tokenReadError: boolean;
  readonly canApprove: boolean; readonly canFund: boolean; readonly canRelease: boolean; readonly canRefund: boolean;
  readonly canWithdraw?: boolean;
}
/** A saved trade this build cannot act on. Read-only: no command accepts it, and it holds no payment instructions. */
export interface LocalnetQuarantinedTrade {
  readonly key: string;
  /** The escrow's trade ID. Null when no saved history or registered deployment establishes it; it is never guessed. */
  readonly termsHash: string | null;
  readonly reason: 'UNKNOWN_NETWORK' | 'UNKNOWN_DEPLOYMENT' | 'UNSUPPORTED_ASSET' | 'UNSUPPORTED_CAPABILITY' | 'DEPLOYMENT_CHANGED' | 'OVER_CAPACITY';
  readonly role: 'seller' | 'buyer'; readonly networkId: string; readonly deploymentId: string; readonly seller: string; readonly buyer: string;
  readonly assetKind: 'native' | 'erc20'; readonly asset: string; readonly amountBaseUnits: string; readonly escrowExpirySeconds: string;
}
export interface LocalnetSnapshot {
  readonly version: 1; readonly phase: 'locked' | 'ready' | 'working'; readonly profileIds: readonly string[];
  /** Public inventory information survives a lock even if the opening request was cancelled. */
  readonly restoredProfileId?: string; readonly restoreUncertain?: boolean;
  /** Only received peer messages are being applied. Commands that leave a trade or read the chain are still accepted. */
  readonly receiving?: true;
  readonly profileId: string | null; readonly publicKey: string | null;
  readonly wallet: { readonly account: string; readonly chainId: '31337' } | null;
  readonly relay: string; readonly ads: readonly LocalnetAdView[]; readonly sessions: readonly LocalnetSessionView[];
  readonly trades: readonly LocalnetTradeView[]; readonly review: LocalnetReview | null;
  /** Absent while locked and when every saved trade is supported. */
  readonly quarantinedTrades?: readonly LocalnetQuarantinedTrade[];
  /** Saved trades in the open profile, quarantined ones included. Absent while locked. */
  readonly tradeCapacity?: { readonly used: number; readonly limit: number };
  readonly error: string | null;
}
export type LocalnetResult =
  | { readonly ok: true; readonly snapshot: LocalnetSnapshot; readonly backupBytes?: Uint8Array; readonly backupAuthentication?: 'not-checked';
      readonly restoredProfileId?: string; readonly backupVerification?: BackupVerificationReceipt }
  | { readonly ok: false; readonly code: string; readonly snapshot: LocalnetSnapshot };

export interface LocalnetClient {
  readonly walletAvailable: boolean;
  /** Document-only choice. No account request, Worker transport or persistent binding. */
  selectLockedWallet(provider: Eip1193Provider): boolean;
  request(command: LocalnetCommand): Promise<LocalnetResult>;
  subscribe(listener: (snapshot: LocalnetSnapshot) => void): () => void;
  snapshot(): LocalnetSnapshot | null;
  storagePersistence?(): StoragePersistenceSnapshot;
  subscribeStoragePersistence?(listener: () => void): () => void;
  dispose(): void;
}

export type LocalnetWorkerInput =
  | { readonly kind: 'command'; readonly id: number; readonly command: LocalnetCommand }
  | { readonly kind: 'wallet.result'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: 'wallet.result'; readonly id: number; readonly ok: false; readonly code: number }
  | { readonly kind: 'wallet.event'; readonly event: 'accountsChanged' | 'chainChanged' | 'disconnect'; readonly value: unknown };
export type LocalnetWorkerOutput =
  | { readonly kind: 'result'; readonly id: number; readonly result: LocalnetResult }
  | { readonly kind: 'snapshot'; readonly snapshot: LocalnetSnapshot }
  | { readonly kind: 'wallet.request'; readonly id: number; readonly request: { readonly method: string; readonly params?: readonly unknown[] } };
