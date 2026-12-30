/** Purpose-bound seller funding and recovery. No generic RPC, secret read or acceptance command. */
import type { SolanaReservationIdentity, RebuildOption } from '../../../../packages/chain-solana/localnet.ts';
import type { SolanaPayoutRecipientBlock } from '../../../../packages/chain-solana/localnet.ts';
import type { SolanaIntentDiagnostic } from '../../../../packages/chain-solana/localnet.ts';
import type { BackupVerificationReceipt, TradeBinding } from '../../../../packages/schemas/index.ts';
import type { NativeSolanaFundingTerms, SolanaFundingProposalRecord } from './funding-proposal.ts';
import type { ComposedSolanaProposal, SolanaProposalInput } from './proposal-composer.ts';
import type { StoragePersistenceSnapshot } from '../runtime/storage-persistence.ts';
export type { StoragePersistenceSnapshot };
export type RecoveryAction = 'release' | 'refund' | 'payout';
export type SolanaRebuild = NonNullable<RebuildOption['rebuildOf']>;
export interface SolanaMigrationReview {
  readonly id: string; readonly expiresAtMs: number;
  readonly binding: TradeBinding; readonly revision: number; readonly recordCount: number;
  readonly fromVersion: 1; readonly toVersion: 2; readonly requiresUpgradedReader: true;
}
export interface SolanaRiskAcknowledgement {
  readonly termsHash: string; readonly role: 'seller' | 'buyer'; readonly disclosureVersion: 'manual-v1';
  readonly sellerWithholdingAcknowledged: true; readonly railReversibilityAcknowledged: true;
  readonly deadlineRiskAcknowledged: true;
}
export type SolanaCommand =
  | { readonly type: 'manualRisk.acknowledge'; readonly acknowledgement: SolanaRiskAcknowledgement }
  | { readonly type: 'journal.migration.prepare'; readonly tradeId: string }
  | { readonly type: 'journal.migration.confirm' | 'journal.migration.cancel'; readonly reviewId: string }
  | { readonly type: 'status' | 'profile.lock' | 'refresh' | 'review.cancel' | 'backup.export' }
  | { readonly type: 'profile.create'; readonly passphrase: string }
  | { readonly type: 'profile.unlock'; readonly profileId: string; readonly passphrase: string }
  | { readonly type: 'backup.exportLocked'; readonly profileId: string; readonly uncheckedAcknowledged: true }
  | { readonly type: 'backup.verify'; readonly profileId: string; readonly bytes: Uint8Array; readonly passphrase: string }
  | { readonly type: 'backup.restore'; readonly bytes: Uint8Array; readonly sourcePassphrase: string; readonly destinationPassphrase: string }
  | { readonly type: 'funding.proposal.import'; readonly text: string }
  | ({ readonly type: 'funding.proposal.compose' } & SolanaProposalInput)
  | { readonly type: 'funding.proposal.archive'; readonly proposalId: string; readonly confirmed: true; readonly unverifiedMismatchAcknowledged?: true }
  | { readonly type: 'funding.wallet.connect'; readonly proposalId: string }
  | { readonly type: 'funding.prepare'; readonly proposalId: string; readonly rebuildOf?: SolanaRebuild }
  | { readonly type: 'recovery.import'; readonly text: string; readonly role: 'seller' | 'buyer' }
  | { readonly type: 'recovery.export'; readonly tradeId: string }
  | { readonly type: 'recovery.archive'; readonly tradeId: string; readonly confirmed: true; readonly unverifiedMismatchAcknowledged?: true }
  | { readonly type: 'wallet.connect'; readonly tradeId: string }
  | { readonly type: 'review.prepare'; readonly tradeId: string; readonly action: RecoveryAction;
      readonly fiatReceiptConfirmed?: boolean; readonly maxRentTopUpLamports?: string; readonly rebuildOf?: SolanaRebuild }
  | { readonly type: 'review.confirm' | 'funding.review.expire'; readonly reviewId: string };
/** The complete watch-only surface. Anything absent here, including every later command, is refused without a wallet. */
export const WATCH_ONLY_COMMANDS: ReadonlySet<SolanaCommand['type']> = new Set<SolanaCommand['type']>([
  'status', 'profile.create', 'profile.unlock', 'profile.lock', 'backup.restore', 'backup.export', 'backup.exportLocked',
  'recovery.import', 'recovery.export', 'refresh',
]);
export type SolanaWalletRequest = { readonly method: 'connect' } | {
  readonly method: 'signTransaction'; readonly account: string; readonly chain: 'solana:localnet'; readonly transaction: string;
};
interface SolanaReviewBase {
  readonly id: string; readonly expiresAtMs: number;
  /** Compare timeOrigin + now() across the Worker and document time origins. */
  readonly monotonicExpiresAtMs: number;
  readonly fields: readonly { readonly label: string; readonly value: string }[];
  readonly walletRequest: Extract<SolanaWalletRequest, { method: 'signTransaction' }>;
}
/**
 * Display-only affordability hint for a funding review. It never gates, alters or retries anything: a read failure or an
 * unrecognized rent rule is `unknown`, and a shortfall only warns. `meets-minimum` is a necessary lower bound, never a
 * promise: the network fee and the seller wallet's own rent-exempt reserve are neither included nor estimated, so funding
 * can still fail.
 */
export interface SolanaFundingBalanceCheck {
  readonly status: 'meets-minimum' | 'insufficient' | 'unknown';
  /** Seller lamports in the finalized read (a missing account is `'0'`), or null when the read could not be established. */
  readonly balanceLamports: string | null;
  /** Principal plus the escrow rent-exempt minimum, before network fees (u64 decimal), or null when the rent rule is unknown. */
  readonly requiredLamports: string | null;
}
export type SolanaReview = (SolanaReviewBase & { readonly action: RecoveryAction })
  | (SolanaReviewBase & { readonly action: 'fund'; readonly proposalId: string; readonly balanceCheck: SolanaFundingBalanceCheck });
/**
 * Why one settlement exit is, or is not, open in the finalized snapshot. Display only: eligibility is still decided by the
 * `can*` flags. The first nine mirror chain-solana `RecoveryExitState['reason']`; the last two are added by the controller.
 */
export type SolanaExitReason = 'open' | 'not-funded' | 'deadline-margin' | 'before-deadline' | 'not-terminal' | 'paid-out'
  | 'vault-frozen' | 'rent-shortfall' | 'rent-unknown'
  /** Release and refund belong to the seller wallet in this app, so a buyer view never offers them. */
  | 'seller-only'
  /** No fresh finalized read: the reason cannot be stated. */
  | 'unverified';
export interface SolanaExitReasons {
  readonly release: SolanaExitReason; readonly refund: SolanaExitReason; readonly payout: SolanaExitReason;
}
export interface SolanaTradeView {
  readonly id: string; readonly role: 'seller' | 'buyer'; readonly seller: string; readonly buyer: string;
  readonly amountBaseUnits: string; readonly deadlineSeconds: string; readonly escrow: string;
  /** Display-only cluster identity from the verified recovery document, shown before any wallet prompt. */
  readonly networkId: string; readonly genesisHash: string; readonly walletChain: 'solana:localnet';
  /** Binding availability is data compatibility, never signing eligibility. Mismatched recovery records stay read-only. */
  readonly bindingStatus: 'available' | 'configuration-mismatch';
  readonly state: 'unverified' | 'funded' | 'released' | 'refunded'; readonly paidOut: boolean;
  readonly chainTimeSeconds: string | null; readonly restored: boolean;
  readonly manualRiskAcknowledged: boolean;
  readonly journalVersion: 1 | 2 | null;
  readonly intents: readonly { readonly id: string; readonly identity?: SolanaReservationIdentity; readonly action: string; readonly state: string;
    readonly signature: string | null; readonly canRebuild: boolean }[];
  /** Display only: why the last refresh could not settle an intent. Matches `intents` by id; grants and changes nothing. */
  readonly intentDiagnostics?: readonly SolanaIntentDiagnostic[];
  readonly payoutBlockedBy: readonly string[]; readonly rentTopUpLamports: string | null;
  /** Why the last payout review or confirmation was refused; null again after a new review or finalized read. */
  readonly payoutRecipientBlock: SolanaPayoutRecipientBlock | null;
  readonly canRelease: boolean; readonly canRefund: boolean; readonly canPayout: boolean;
  /** Display hint only: `recovery.archive` repeats every finalized chain and journal check. */
  readonly canArchive: boolean;
  /** Display hint only: explicit unverified removal is offered only for configuration-mismatch records after recovery export. */
  readonly canRemoveMismatched?: boolean;
  /** True once `recovery.export` succeeded for this trade in the current unlocked session. */
  readonly recoveryExported?: boolean;
  readonly exitReasons: SolanaExitReasons;
  /** Display-only: release stops this many finalized chain seconds before the deadline (u64 decimal). */
  readonly releaseMarginSeconds: string;
  /** Watch-only display of the exits a fresh finalized snapshot allows. Never eligibility to sign; empty when not fresh. */
  readonly exits?: readonly { readonly exit: RecoveryAction; readonly roles: readonly ('seller' | 'buyer')[]; readonly open: boolean; readonly reason: string }[];
}
export interface SolanaFundingProposalView {
  readonly id: string; readonly binding: SolanaFundingProposalRecord['binding'];
  readonly terms: NativeSolanaFundingTerms; readonly escrow: string | null; readonly restored: boolean;
  /** Binding availability is data compatibility, never funding eligibility or acceptance. */
  readonly bindingStatus: 'available' | 'configuration-mismatch' | 'unsupported';
  readonly recoveryRetained: boolean; readonly escrowConflict: boolean;
  /** Display hint only: `funding.proposal.archive` repeats every finalized chain and journal check. */
  readonly canArchive: boolean;
  /** Display hint only: explicit unverified removal is offered only for configuration-mismatch proposals. */
  readonly canRemoveMismatched?: boolean;
  readonly state: 'unverified' | 'absent' | 'funded' | 'released' | 'refunded';
  readonly chainTimeSeconds: string | null; readonly walletConnected: boolean;
  readonly manualRiskAcknowledged: boolean;
  readonly journalVersion: 1 | 2 | null;
  readonly intents: readonly { readonly id: string; readonly identity?: SolanaReservationIdentity; readonly action: string; readonly state: string;
    readonly signature: string | null; readonly replacementOf: string | null }[];
  readonly intentDiagnostics?: readonly SolanaIntentDiagnostic[];
}
export interface SolanaSnapshot {
  readonly version: 1; readonly phase: 'locked' | 'ready' | 'working'; readonly profileIds: readonly string[];
  /** A committed restore destination, reported even when opening it failed. Display only; never an unlock grant. */
  readonly restoredProfileId?: string;
  /** A restore add may have committed without acknowledgement. Another restore waits for a complete inventory check. */
  readonly restoreUncertain?: true;
  readonly profileId: string | null; readonly wallet: { readonly address: string; readonly tradeId: string } | null;
  /** Bindings usable with the active configuration. Others are counted in `readOnlyRecords` and take no slot here. */
  readonly proposals: readonly SolanaFundingProposalView[]; readonly tradeCapacity: { readonly used: number; readonly limit: 8 };
  /** Bindings this configuration cannot use (another local configuration, or unsupported terms), with their own bound. Absent when there are none. */
  readonly readOnlyRecords?: { readonly used: number; readonly limit: number };
  readonly migrationReview: SolanaMigrationReview | null;
  readonly trades: readonly SolanaTradeView[]; readonly review: SolanaReview | null; readonly error: string | null;
}
export type SolanaResult = { readonly ok: true; readonly snapshot: SolanaSnapshot; readonly backupBytes?: Uint8Array;
  readonly backupVerification?: BackupVerificationReceipt;
  readonly backupAuthentication?: 'not-checked'; readonly recoveryJson?: string; readonly restoredProfileId?: string;
  /** Unsaved text for the document only. The private agreement never enters a snapshot or the vault. */
  readonly composedProposal?: ComposedSolanaProposal }
  | { readonly ok: false; readonly code: string; readonly snapshot: SolanaSnapshot };
export interface SolanaBrowserClient {
  readonly exportOnly: boolean;
  readonly watchOnly: boolean;
  request(command: SolanaCommand): Promise<SolanaResult>;
  subscribe(listener: (snapshot: SolanaSnapshot) => void): () => void;
  snapshot(): SolanaSnapshot | null;
  /** Last known browser storage-persistence status from the window runtime. */
  storagePersistence?(): StoragePersistenceSnapshot;
  /** Subscribes to storage-persistence status updates independently of Worker snapshots. */
  subscribeStoragePersistence?(listener: () => void): () => void;
  dispose(): void;
}
export type SolanaWorkerInput = { readonly kind: 'command'; readonly id: number; readonly command: SolanaCommand }
  | { readonly kind: 'wallet.result'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: 'wallet.result'; readonly id: number; readonly ok: false; readonly code?: 'USER_REJECTED' }
  | { readonly kind: 'wallet.changed' };
export type SolanaWorkerOutput = { readonly kind: 'result'; readonly id: number; readonly result: SolanaResult }
  | { readonly kind: 'snapshot'; readonly snapshot: SolanaSnapshot }
  | { readonly kind: 'wallet.request'; readonly id: number; readonly request: SolanaWalletRequest };
