/** Explicit local funding and recovery facade. App imports are confined to the separate Solana localnet profile. */
export { createSolanaEscrowClient } from './src/compose.ts';
export type { SolanaEscrowClient, SolanaSubmission, PreparedSolanaAction, PreparedSolanaFunding } from './src/compose.ts';
export type { PreparedSolanaJournalMigration, SolanaJournalState, RebuildOption } from './src/compose.ts';
export { solanaPayoutBlock } from './src/compose.ts';
export type { SolanaPayoutRecipients } from './src/compose.ts';
export type { SolanaIntentDiagnostic } from './src/compose.ts';
export type { SolanaPayoutRecipientBlock } from './src/plan.ts';
export type { SolanaReservationIdentity, SolanaReservationRef } from './src/journal.ts';
export { SolanaVaultJournal } from './src/vaultjournal.ts';
export { projectNativeFundingReview } from './src/funding-review.ts';
export { createRecoveryDocument, parseRecoveryDocument, recoveryBinding, recoveryExits } from './src/recovery.ts';
export type { SolanaRecoveryDocument } from './src/recovery.ts';
export type { BoundSolanaTrade } from './src/bind.ts';
export type { SolanaWalletPort, SolanaWalletSession } from './src/wallet.ts';
export type { SolanaEscrowSnapshot, SolanaReadMethod, SolanaReadRpc } from './src/reader.ts';
export { isSolanaSendRpc } from './src/submit.ts';
export type { SolanaSendOptions, SolanaSendRpc } from './src/submit.ts';
export type { SolanaIntentRecord } from './src/intent.ts';
export { encodeBase64, unsignedTransaction } from './src/message.ts';
export { decodeBase64 } from './src/codec.ts';
/** Document-only recovery (contracts/solana/RECOVERY.md, steps 1 to 4): no app registry, journal, wallet or send port. */
export { bindRecoveryTrade, buildRecoveryMessage, recoveryRegistry, SOLANA_RECOVERY_FORMAT } from './src/recovery.ts';
export type { RecoveryExit, RecoveryExits, RecoveryExitState } from './src/recovery.ts';
export { SolanaChainReader } from './src/reader.ts';
export type { SolanaReaderOptions, SolanaReadRequest } from './src/reader.ts';
export type { SolanaPayoutPlan, SolanaPayoutReadiness } from './src/reader.ts';
export { readTrustedSnapshot } from './src/plan.ts';
export type { FundOptions, PayoutOptions, SolanaMargins, SolanaMessagePlan, SolanaRole } from './src/plan.ts';
/** Types a host needs to call createSolanaEscrowClient. */
export type { SolanaEscrowClientOptions } from './src/compose.ts';
export type { SolanaRegistryView } from './src/bind.ts';
export type { SolanaJournalPort } from './src/journal.ts';
export type { SolanaClockPort } from './src/submit.ts';
